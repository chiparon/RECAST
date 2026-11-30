import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { integrationGuards, retainedCaseId, runRetainedSuiteReplay } from './project-integration-guards';
import { proposeProjectDefectRepair, reviewProjectRepairTests } from './project-defect-repair-backend';
import type { ProjectDefectPorts } from './project-defect-repair';
import type { IntegrationGuard } from '../../../services/adaptation-service/src/integration-repair-review';
import type { TranslatorPublicTests } from '../../../services/adaptation-service/src/codex-public-tests';
import type { FrozenRepairReplay } from '../../../services/adaptation-service/src/repository-project-tools';
import type { RepositoryReferences, RepositoryTaskInput } from '../../../services/adaptation-service/src/repository-references';
import type { RepositoryProvider } from '../../../services/adaptation-service/src/repository-provider';
import type { RepositoryModuleGuidanceInput, RepositoryModuleGuidanceResult } from '../../../services/adaptation-service/src/repository-guidance-analyzer';
import { setTimeout as delay } from 'node:timers/promises';
import { emptyGlobalProtocol, type GlobalProtocol, type WorkspaceTranslationRequest, type WorkspaceVerificationFeedback, type ProjectModule, type WorkspaceCompileCommand, type WorkspaceHistoryView, type WorkspaceTranslationRun } from '@forexplore/contracts';
export interface CodexRuntime {
  analyzeRepositoryModuleGuidance?(input: RepositoryModuleGuidanceInput, signal: AbortSignal): Promise<RepositoryModuleGuidanceResult>;
  start(request: WorkspaceTranslationRequest): WorkspaceTranslationRun;
  startVerificationRepair?(request: WorkspaceTranslationRequest, assignment: NonNullable<WorkspaceTranslationRun['verificationRepairOf']>, feedback: WorkspaceVerificationFeedback): WorkspaceTranslationRun;
  get(id: string): WorkspaceTranslationRun;
  repairAfterVerification(id: string, feedback: WorkspaceVerificationFeedback): WorkspaceTranslationRun;
  cancel(id: string): Promise<WorkspaceTranslationRun>;
  shutdown(): Promise<void>;
}
const codexService = () => require('../../../services/adaptation-service/src/codex-workspace-translation-runtime') as {
  CodexWorkspaceTranslationRuntime: new (options: { workspaceRoot: string; compileCommand: WorkspaceCompileCommand; codexHome: string; codexModel: string;
    codexCommand?: string; timeoutMs: number | null; maxVerificationRepairs: number; environment: NodeJS.ProcessEnv;
    integrationGuards?: IntegrationGuard[]; pythonInterpreter?: string; stagingProtectedFiles?: string[]; publicBuildFiles?: readonly string[]; deferForProviders?: Hooks['deferForProviders']; onTranslatorStart?(): void;
    repositorySession?: { id?: string; home?: string }; translatorPublicTests?: TranslatorPublicTests; frozenRepairReplay?: FrozenRepairReplay;
    repositoryReferences?: RepositoryReferences; repositoryTask?: RepositoryTaskInput; repositoryProvider?: RepositoryProvider }) => CodexRuntime;
};
import { prepareDeepSeekCodexHome, type CodexHomeHandle } from '../../../services/adaptation-service/src/codex-experiment-home';
const plannerService = () => require('../../../services/adaptation-service/src/integration-plan-agent') as {
  runIntegrationPlanAgent(input: { targetRoot: string; requirement: string; modules: ProjectModule[]; taskIdentity: string;
    model: { apiKey: string; modelConfig: { apiBase: string; model: string } }; signal: AbortSignal }): Promise<{ protocol: GlobalProtocol; warning?: string }>;
};
import { loadGlobalProtocol, mergeGlobalProtocol, persistGlobalProtocol, projectModuleProtocol, recordProtocolChecks } from '../../../services/adaptation-service/src/protocol-sidecar';
import { prepareProjectIntegrationContext } from '../../../services/adaptation-service/src/project-integration-context';
import type { ImplementationReferenceSelection } from '../../../services/adaptation-service/src/reference-selection-policy';
import type { CodeIntelligenceHost } from './code-intelligence-host';
import { ConfiguredModelReranker } from './model-reranker';
import { ProjectReferenceSelectionError } from './project-pipeline-types';
import { prepareDirectModuleTranslationScope, prepareIntegrationTranslationScope, prepareModuleTranslationScope } from './module-translation-handoff';
import { verifyPipelineModule, type PipelineModel, type PipelineModuleVerification } from './project-module-verifier';
import { draftContractTests, type ContractTestDraftInput } from './project-contract-test-draft';
import { contractDraftRequirement, readPublicContractDocuments } from './project-contract-requirements';
import { splitDraftedBehaviors, verificationSubjects } from './project-repository-workflow';
import type { ProjectVerificationBatch } from './project-pipeline-types';
import type { ProjectPipelinePorts } from './project-pipeline';
import type { ProjectGuidanceModule, ProjectPipelineModule, ProjectPipelineRun, ProjectPipelineStart, TestReplay } from './project-pipeline-types';
import { copyRetainedTestSuite, readRetainedTestSuite } from '../../../services/translation-verifier/src/host/test-artifacts';
import type { ContractTestDraft, PreparedTestSources, RetainedTestSuite, VerificationTestEvidence } from '../../../services/translation-verifier/src/types';
import { readProjectFile } from '../../../services/translation-verifier/src/host/tools/project-files';
import { PYTHON_EXPORT_TEST_FILE } from '../../../services/translation-verifier/src/host/testing/python-entries';

type Hooks = Parameters<ProjectPipelinePorts['generate']>[2];
type TestEnvironmentPreview = Pick<ContractTestDraftInput, 'framework' | 'testRoot'>;
// The benchmark Python launcher also recognizes this verification directory prefix.
const verificationRootPrefix = 'recast-verification-';

const defaultDrivers = {
  runtime: (options: ConstructorParameters<ReturnType<typeof codexService>['CodexWorkspaceTranslationRuntime']>[0]): CodexRuntime => new (codexService().CodexWorkspaceTranslationRuntime)(options),
  plan: (input: Parameters<ReturnType<typeof plannerService>['runIntegrationPlanAgent']>[0]) => plannerService().runIntegrationPlanAgent(input),
  verify: verifyPipelineModule,
  draft: draftContractTests,
};

function dependencyVerificationRequirement(requirement: string, module: ProjectPipelineModule): string {
  if (!module.providerChecks?.length && !module.generationPrerequisites?.length) return requirement;
  return [requirement, 'Exercise the consumer through its public entry point with the real project provider. Record inputs, observed result and provider used. Derive expected results from public requirements; the following calls are proposed test cases.',
    JSON.stringify({ providers: module.generationPrerequisites, publicCalls: module.providerChecks })].join('\n\n');
}

/** Window-owned adapter around the production pipeline components. No dataset, DB or CLI-driver defaults. */
export class ProjectPipelineBackend {
  private home?: CodexHomeHandle;
  private model?: PipelineModel;
  private protocol = emptyGlobalProtocol();
  private protocolPath = '';
  private runtime?: CodexRuntime;
  private readonly verificationRoots = new Map<string, string>();
  private repairBaselineKey?: string;
  private readonly repairBaselines = new Map<string, TestReplay>();
  private readonly batchPreparations = new Map<string, { controller: AbortController; tests: Promise<PreparedTestSources | undefined> }>();
  private readonly contractRequirements = new Map<string, string>();
  private verificationOutput?: string;
  private readonly history = new Map<string, WorkspaceHistoryView>();
  private references?: RepositoryReferences;
  private repositorySession?: { id?: string; home?: string };
  constructor(private readonly options: {
    codeIntelligence: Pick<CodeIntelligenceHost, 'searchHistoricalImplementations' | 'createHistoryModulesView'> & Partial<Pick<CodeIntelligenceHost, 'translatorReferences'>>;
    repositoryTask?: RepositoryTaskInput;
    endpoint(): string; ensureStarted(): Promise<unknown>; model(): Promise<PipelineModel>;
    compileCommand(): WorkspaceCompileCommand;
    pythonInterpreter?(): string | undefined;
    protectedFiles(): string[];
    codexCommand?: string; codexHome?: string;
  }, private readonly drivers: Omit<typeof defaultDrivers, 'draft'> & { draft?: typeof draftContractTests } = defaultDrivers) {}

  async prepare(run: ProjectPipelineRun, signal: AbortSignal, log: (message: string) => void, resume = false): Promise<void> {
    await this.close(); signal.throwIfAborted();
    this.verificationOutput = run.outputRoot;
    this.model = await this.options.model();
    if (!this.model.apiKey.trim()) throw new Error('请先在设置中配置模型 API Key。');
    this.home = await prepareDeepSeekCodexHome({ apiKey: this.model.apiKey, model: this.model.model, baseUrl: this.model.apiBase, explicitHome: this.options.codexHome });
    this.repositorySession = undefined;
    if (run.configuration?.workflow === 'repository') {
      // Keep the owner conversation alongside its pipeline record, outside the delivered source tree.
      const home = path.join(path.dirname(run.outputRoot!), 'translator-session');
      await mkdir(home, { recursive: true, mode: 0o700 });
      const owner = run.modules.find(module => module.id === 'repository-implementation');
      const id = resume ? owner?.translation?.agent?.stages?.filter(stage => stage.projectTools?.entry === 'app-server').at(-1)?.sessionId : undefined;
      this.repositorySession = { home, id };
    }
    if (this.repositorySession) {
      this.references = await this.options.codeIntelligence.translatorReferences?.(signal);
      if (this.references) log(`整仓 Translator 可只读访问 ${this.references.roots.length} 个历史仓。`);
    }
    this.protocolPath = path.join(path.dirname(run.outputRoot!), 'global-protocol.json');
    if (resume) {
      const loaded = await loadGlobalProtocol(this.protocolPath, run.id);
      this.protocol = loaded.protocol;
      if (loaded.error) log('原任务协议文件不可用，将依据原需求和目标契约继续，并重新执行最终验收。');
      log('已恢复原任务协议与输出工程；继续使用当前配置的模型。');
      return;
    }
    this.protocol = emptyGlobalProtocol();
    if (run.configuration?.workflow === 'repository') {
      await persistGlobalProtocol(this.protocolPath, this.protocol);
      return;
    }
    const modules: ProjectModule[] = run.modules.map(module => ({ id: module.id, name: module.name, kind: 'feature',
      description: module.target.documentation ?? module.name, sourceFiles: module.target.module!.sourceFiles,
      coreApis: module.target.module?.coreApis ?? [], symbolKeys: [], evidenceIds: [], dependsOn: module.dependsOn }));
    log('正在制定项目 Integration Plan 与跨模块协议。');
    const planned = await this.drivers.plan({ targetRoot: run.outputRoot!, requirement: run.requirement, modules,
      taskIdentity: run.id, model: { apiKey: this.model.apiKey, modelConfig: { apiBase: this.model.apiBase, model: this.model.model } }, signal });
    signal.throwIfAborted();
    if (planned.warning) log(`Integration Plan 未完整生成，保留未确定项：${planned.warning}`);
    this.protocol = mergeGlobalProtocol(this.protocol, planned.protocol, run.id);
    await persistGlobalProtocol(this.protocolPath, this.protocol);
  }

  async search(module: ProjectGuidanceModule, input: ProjectPipelineStart, signal: AbortSignal): Promise<ProjectPipelineModule['candidates']> {
    let selection: ImplementationReferenceSelection | undefined;
    const reranker = new ConfiguredModelReranker(this.options.endpoint, this.options.ensureStarted, undefined,
      () => JSON.stringify({ endpoint: this.options.endpoint(), model: this.model?.model }), { onSelection: value => { selection = value; } });
    // Retain all selected references even when the single-module UI's display width is one.
    const candidates = await this.options.codeIntelligence.searchHistoricalImplementations({ target: module.target,
      requirement: input.requirement, topK: Math.max(4, input.topK) }, signal, reranker);
    signal.throwIfAborted();
    if (candidates.length && (!selection || candidates.length < selection.selected.length)) throw new ProjectReferenceSelectionError();
    module.referenceSelection = selection;
    module.selectedCandidateIds = candidates.slice(0, selection?.selected.length ?? 0).map(candidate => candidate.id);
    module.selectedCandidateId = module.selectedCandidateIds[0];
    return candidates;
  }

  private createHistoryView(root: string, module: ProjectGuidanceModule, candidates: ProjectPipelineModule['candidates']) {
    return this.options.codeIntelligence.createHistoryModulesView({ workspaceRoot: root,
      candidates: candidates.map(candidate => {
        const source = candidate.sourceModule;
        if (!source) throw new Error('自动选择的历史参考缺少模块身份。');
        return { repositoryId: source.repositoryId, analysisRevision: source.analysisRevision, projectId: source.projectId,
          moduleId: source.moduleId, name: source.name, language: candidate.language, sourceFiles: source.sourceFiles ?? [candidate.path],
          preferredFiles: candidate.moduleMatch?.previewFiles, relevanceTerms: [module.name, module.target.signature] };
      }) });
  }

  async prepareRepositoryGuides(owner: ProjectPipelineModule, input: ProjectPipelineStart, run: ProjectPipelineRun,
    signal: AbortSignal, log: (message: string) => void): Promise<void> {
    const pending = (owner.guidanceModules ?? []).filter(unit => !unit.guide || unit.guide.status === 'failed');
    signal.throwIfAborted();
    if (!pending.length) return;
    const root = run.outputRoot!;
    const protectedFiles = this.options.protectedFiles();
    const runtime = this.drivers.runtime({ workspaceRoot: root, compileCommand: this.options.compileCommand(), stagingProtectedFiles: protectedFiles,
      codexHome: this.home!.path, codexModel: this.model!.model, codexCommand: this.options.codexCommand, timeoutMs: null,
      maxVerificationRepairs: 0, environment: { ...this.home!.environment, ELECTRON_RUN_AS_NODE: '1' } });
    const analyze = async (unit: ProjectGuidanceModule) => {
      const sourceFiles = unit.target.module!.sourceFiles;
      let view: WorkspaceHistoryView | undefined;
      let failure = 'The history search or candidate selection did not complete.';
      const entry = { moduleId: unit.id, moduleName: unit.name, sourceFiles };
      try {
        delete unit.selectedCandidateId; delete unit.selectedCandidateIds; delete unit.referenceSelection; delete unit.candidateCount;
        const candidates = await this.search(unit, input, signal);
        unit.candidateCount = candidates.length;
        const selected = candidates.filter(candidate => unit.selectedCandidateIds?.includes(candidate.id));
        if (!selected.length) {
          unit.guide = { ...entry, status: 'no-reference', markdown: 'No reusable historical candidate was selected for this module.' };
        } else {
          failure = 'The selected historical source could not be prepared for inspection.';
          view = await this.createHistoryView(root, unit, selected);
          signal.throwIfAborted();
          const { manifestHash } = view;
          const sources = (view.candidates ?? [view]).map(({ repositoryId, analysisRevision, projectId, moduleId }) =>
            ({ repositoryId, analysisRevision, projectId, moduleId, manifestHash }));
          failure = 'The read-only Analyzer could not produce a module guide.';
          const requirements = await contractDraftRequirement(root, input.requirement, unit.target, protectedFiles, signal, true);
          if (!runtime.analyzeRepositoryModuleGuidance) throw new Error(failure);
          const guide = await runtime.analyzeRepositoryModuleGuidance({ ...entry, targetFiles: sourceFiles,
            requirements: [unit.target.documentation, unit.target.signature, requirements].filter(Boolean).join('\n\n'), historyView: view }, signal);
          signal.throwIfAborted();
          unit.guide = { ...entry, status: guide.status, markdown: guide.markdown, sources };
        }
      } catch {
        signal.throwIfAborted();
        unit.guide = { ...entry, status: 'failed', markdown: failure };
      } finally {
        if (view) await removeHistory(view.root);
      }
      signal.throwIfAborted();
      const labels = { available: '已生成借鉴指南', 'no-reference': '无可借鉴参考', failed: '参考分析失败' };
      log(`${unit.name}：${labels[unit.guide.status]}（候选 ${unit.candidateCount ?? '未知'}，选中 ${unit.selectedCandidateIds?.length ?? 0}）。`);
    };
    try {
      // Wait for every reader to release its private staging directory before closing the shared runtime.
      const results = await Promise.allSettled(pending.map(analyze));
      signal.throwIfAborted();
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally { await runtime.shutdown(); }
  }

  async generate(module: ProjectPipelineModule, run: ProjectPipelineRun, hooks: Hooks): Promise<WorkspaceTranslationRun> {
    hooks.signal.throwIfAborted();
    const root = run.outputRoot!;
    const integration = module.taskKind === 'project-integration' || module.id.startsWith('pipeline-integration-repair');
    const repository = !integration && run.configuration?.workflow === 'repository';
    let selected = module.candidates.filter(candidate => module.selectedCandidateIds?.includes(candidate.id) ?? (candidate.id === module.selectedCandidateId));
    const protocol = projectModuleProtocol(this.protocol, { moduleId: module.id, moduleName: module.name,
      relatedModules: module.dependsOn, relatedInterfaces: module.target.module?.coreApis, ownedFiles: module.target.module?.sourceFiles });
    let scope: Awaited<ReturnType<typeof prepareDirectModuleTranslationScope>>;
    if (integration) {
      hooks.onProgress?.('generating', '执行主动项目 Integration：检查公共需求、真实调用链和跨模块契约。');
      const prepared = await prepareProjectIntegrationContext(root);
      const permitted = new Set(run.modules.flatMap(item => [...(item.authorizedFiles ?? item.target.module?.sourceFiles ?? []), ...(item.taskKind ? item.changedFiles ?? [] : [])]));
      const protectedFiles = new Set(this.options.protectedFiles());
      const writeFiles = prepared.writeFiles.filter(file => permitted.has(file) && !protectedFiles.has(file));
      const writable = new Set(writeFiles);
      const pinnedFiles = run.checkpoint?.files ?? {};
      const readOnlyFiles = [...prepared.readOnlyFiles, ...prepared.writeFiles.filter(file =>
        Object.hasOwn(pinnedFiles, file) && !file.split('/').some(part => part.startsWith('.')) &&
        !writable.has(file) && !protectedFiles.has(file))];
      scope = await prepareIntegrationTranslationScope({ workspaceRoot: root, targetLanguage: module.target.language,
        ...prepared, writeFiles, readOnlyFiles, requirement: `${run.requirement}\n\n${prepared.requirement}`, globalProtocol: this.protocol });
    } else {
      let historyView: WorkspaceHistoryView | undefined;
      if (selected.length) {
        try { historyView = this.history.get(module.id) ?? await this.createHistoryView(root, module, selected);
        this.history.set(module.id, historyView);
        const identities = historyView.candidates ?? [historyView];
        selected = selected.filter(candidate => identities.some(view => view.repositoryId === candidate.sourceModule!.repositoryId &&
          view.analysisRevision === candidate.sourceModule!.analysisRevision && view.moduleId === candidate.sourceModule!.moduleId && view.projectId === candidate.sourceModule!.projectId));
        } catch (error) {
          if (!/有效的源文件清单|source files|source file|ENOENT/i.test(error instanceof Error ? error.message : String(error))) throw error;
          selected = []; hooks.onProgress?.('analyzing', '所选历史源码不可用，改为根据公共需求与目标契约直接实现。');
        }
        module.selectedCandidateIds = selected.map(candidate => candidate.id); module.selectedCandidateId = selected[0]?.id;
      }
      const relatedWriteFiles = run.modules.filter(other => module.dependsOn.includes(other.id)).flatMap(other => other.target.module?.sourceFiles ?? [])
        .filter(file => !this.options.protectedFiles().includes(file));
      const deferred = run.modules.filter(caller => caller.moduleVerification?.deferredToModuleId === module.id)
        .map(caller => ({ caller: caller.id, issue: caller.moduleVerification?.result?.issue,
          failingTests: caller.moduleVerification?.result?.testEvidence?.failures.filter(item => item.status === 'unresolved').map(item => item.testId) }));
      const notes = [module.referenceSelection && JSON.stringify(module.referenceSelection),
        module.repairDiagnostics && 'Evidence from final project verification: ' + module.repairDiagnostics,
        deferred.length ? 'Previously observed failures from dependent callers: ' + JSON.stringify(deferred) : ''].filter(Boolean);
      const waiting = run.modules.filter(other => module.generationPrerequisites?.includes(other.id) && other.status !== 'completed');
      if (waiting.length) notes.push('Providers in this dependency cycle are still being generated: ' + waiting.map(other => other.name).join(', ') +
        '. Implement against their declared interfaces. Use temporary substitutes only in tests; the host will recheck the real assembled providers.');
      const common = { workspaceRoot: root, target: module.target, requirement: run.requirement, relatedWriteFiles,
        moduleProtocol: protocol, decisionNotes: notes.join('\n') };
      scope = selected.length ? await prepareModuleTranslationScope({ ...common, candidates: selected, historyView }) : await prepareDirectModuleTranslationScope(common);
      // Target discovery can omit a provider in large projects. Make an
      // identified handoff visible without authorizing writes to its source.
      const providers = run.modules.filter(other => module.generationPrerequisites?.includes(other.id));
      const providerPaths = new Set(providers.flatMap(other => other.target.module?.sourceFiles ?? []));
      const confirmed = (module.providerChecks ?? []).map(check => check.providerPath).filter(file => providerPaths.has(file));
      const visible = new Set(scope.profile.writeFiles);
      for (const file of [...confirmed, ...providerPaths]) {
        if (visible.size >= 256) break;
        if (!this.options.protectedFiles().includes(file)) visible.add(file);
      }
      scope.profile.workspaceFiles = [...new Set([...visible, ...scope.profile.workspaceFiles])].slice(0, 256);
    }
    if (repository) scope.spec = run.requirement;
    const batched = repository && !!module.verificationBatches?.length;
    const publicContractDocuments = repository && !batched ? await readPublicContractDocuments(root, run.requirement,
      module.target, this.options.protectedFiles(), hooks.signal, true) : undefined;
    module.authorizedFiles = scope.profile.writeFiles;
    await hooks.onCheckpoint?.(); hooks.signal.throwIfAborted();
    const draftController = new AbortController();
    const draftSignal = AbortSignal.any([hooks.signal, draftController.signal]);
    let drafting: Promise<ContractTestDraft | undefined> | undefined;
    let batchDrafts: Promise<void> | undefined;
    const startDraft = () => {
      if (integration || module.contractTestDraft || drafting || batchDrafts || draftSignal.aborted || !this.drivers.draft) return;
      if (batched) {
        batchDrafts = this.draftBatches(module, run, draftSignal, this.drivers.draft, message => hooks.onProgress?.('generating', message));
        return;
      }
      hooks.onProgress?.('generating', `Translator 已启动，Verifier 同时按公开契约编写 ${module.name} 的首批测试。`);
      drafting = this.prepareContractDraft(module, run, draftSignal, this.drivers.draft).then(draft => {
        module.contractTestDraft = draft;
        return draft;
      }).catch(() => undefined);
    };
    const publicTests = run.configuration?.verification;
    this.runtime = this.drivers.runtime({ workspaceRoot: root, compileCommand: this.options.compileCommand(),
      repositoryTask: this.options.repositoryTask,
      ...(repository ? { repositoryReferences: this.references,
        repositoryProvider: { baseUrl: this.model!.apiBase, apiKey: this.model!.apiKey } } : {}),
      ...(!integration && publicTests?.translatorRunTests ? {
        translatorPublicTests: { command: publicTests.command, protectedFiles: publicTests.protectedFiles },
      } : {}),
      ...(integration ? { integrationGuards: [
        ...await integrationGuards(root, verificationSubjects(run).map(item => item.id)),
        ...(run.configuration?.verification ? [{ id: 'configured-acceptance', command: run.configuration.verification.command,
          files: run.configuration.verification.protectedFiles }] : []),
      ], pythonInterpreter: this.options.pythonInterpreter?.() } : {}),
      repositorySession: integration ? undefined : this.repositorySession, codexHome: this.home!.path, codexModel: this.model!.model, codexCommand: this.options.codexCommand, timeoutMs: null, maxVerificationRepairs: 4,
      onTranslatorStart: startDraft, deferForProviders: hooks.deferForProviders,
      environment: { ...this.home!.environment, ELECTRON_RUN_AS_NODE: '1' } });
    const runtime = this.runtime;
    let id: string | undefined;
    const abort = () => { if (id) void runtime.cancel(id).catch(() => undefined); };
    hooks.signal.addEventListener('abort', abort, { once: true });
    try {
      hooks.signal.throwIfAborted();
      const started = runtime.start({ spec: scope.spec, sourceLanguage: scope.profile.sourceLanguage, targetLanguage: scope.profile.targetLanguage,
        workspaceFiles: scope.profile.workspaceFiles, writeFiles: scope.profile.writeFiles, context: scope.context,
        translationMode: repository ? 'direct-translator' : scope.translationMode,
        taskKind: repository ? 'repository-implementation' : scope.taskKind, moduleProtocol: scope.moduleProtocol,
        globalProtocol: scope.globalProtocol, historyView: scope.historyView, evidenceScopes: scope.evidenceScopes,
        ...(repository && module.guidanceModules ? { repositoryGuides: module.guidanceModules.map(unit => {
          if (!unit.guide) throw new Error(`模块 ${unit.name} 尚未完成历史参考分析。`);
          return unit.guide;
        }) } : {}) });
      id = started.id;
      let result = await this.wait(runtime, id, hooks);
      if (result.plan?.protocolCandidates?.length) {
        this.protocol = mergeGlobalProtocol(this.protocol, { invariants: result.plan.protocolCandidates.map(candidate => ({
          scope: candidate.scope?.length ? candidate.scope : [module.id], rule: candidate.rule, source: 'observed', status: 'proposed', note: candidate.note,
        })) }, run.id);
      }
      if (!integration && result.status === 'completed' && result.compilations.at(-1)?.success) {
        if (batched) {
          await batchDrafts;
          hooks.signal.throwIfAborted();
          // The pipeline checkpoints the completed writer before verifying or resuming any batch.
          module.verificationBatches = module.verificationBatches!.flatMap(splitDraftedBehaviors);
          return result;
        }
        if (drafting) {
          module.contractTestDraft = await drafting;
          hooks.signal.throwIfAborted();
          const draft = module.contractTestDraft;
          hooks.onProgress?.('verifying', draft
            ? `契约草稿就绪：${draft.scenarios.length} 个场景，${draft.files.length} 个测试文件。`
            : '首批测试编写未完成，Verifier 将在写回代码上继续编写和验证。');
          await hooks.onCheckpoint?.();
        }
        const providerIds = new Set([...(module.generationPrerequisites ?? []), ...module.dependsOn]);
        const waitingForProvider = run.modules.some(other => providerIds.has(other.id) && other.status !== 'completed');
        const publicRequirement = waitingForProvider ? run.requirement : await this.draftReviewRequirement(module, run, hooks.signal);
        if (waitingForProvider && module.contractTestDraft?.scenarios.length) hooks.onProgress?.('verifying', '保留首批契约测试，等真实依赖就绪后执行。');
        let retriedModelFailure = false;
        verification: for (let attempt = 1; attempt <= 5; attempt++) {
          module.changedFiles = result.changes.filter(change => change.applied && !change.rolledBack).map(change => change.path);
          hooks.onProgress?.('verifying', `正在验证 ${module.name}，第 ${attempt} 轮。`);
          module.moduleVerification = await this.drivers.verify({ root: await this.verificationRoot(root, module.id, hooks.signal), module, requirement: dependencyVerificationRequirement(run.requirement, module), model: this.model!, candidates: selected,
            historyView: this.history.get(module.id), protocol, signal: hooks.signal, previous: module.moduleVerification, publicBehavior: repository, publicContractDocuments,
            pythonInterpreter: this.options.pythonInterpreter?.(), budget: run.configuration?.verifierBudget,
            contractTestDraft: waitingForProvider ? undefined : module.contractTestDraft, contractPublicRequirement: publicRequirement,
            retainTests: this.testRetention(module.id, async suite => { module.retainedTests = suite; await hooks.onCheckpoint?.(); }),
            testEvidence: await this.verifierEvidence(module.id),
            log: message => hooks.onProgress?.('verifying', message) });
          await this.preserveVerificationEvidence(module.id);
          module.moduleVerification.testSuite = await readRetainedTestSuite(root, module.id);
          hooks.onProgress?.('verifying', `${module.name}：${module.moduleVerification.disposition}`);
          const verification = module.moduleVerification.result;
          this.protocol = recordProtocolChecks(this.protocol, verification?.protocolChecks, module.id);
          if (!verification || module.moduleVerification.disposition === 'verified') break;
          if (verification.reason === 'model-failure' && !retriedModelFailure && attempt < 5) {
            retriedModelFailure = true;
            continue;
          }
          if (module.moduleVerification.disposition !== 'production-defect') break;
          const sourcePath = verification.issue?.sourcePath;
          const owners = sourcePath && run.modules.filter(owner => !owner.taskKind && owner.target.module?.sourceFiles.includes(sourcePath));
          if (owners && owners.length === 1 && owners[0]!.id !== module.id) {
            if (!hooks.dispatchesDefects || owners[0]!.status !== 'completed') module.moduleVerification.deferredToModuleId = owners[0]!.id;
            if (!hooks.dispatchesDefects) module.moduleVerification.disposition = 'agent-uncertain';
            if (owners[0]!.status !== 'completed') {
              module.generationPrerequisites = [...new Set([...(module.generationPrerequisites ?? []), owners[0]!.id])];
              module.pendingProviderReplay = true;
            }
            if (owners[0]!.status !== 'completed') hooks.onProgress?.('verifying', `${sourcePath} 归 ${owners[0]!.name}，等真实实现就绪后重放调用方。`);
            break;
          }
          if (hooks.dispatchesDefects) break;
          if (attempt === 5) break;
          let failingTests = verification.testEvidence?.failures.filter(failure => failure.status === 'unresolved')
            .map(failure => ({ id: failure.testId, message: failure.message, versions: failure.versions.map(({ path, sha256 }) => ({ path, sha256 })) }));
          const suite = module.moduleVerification.testSuite;
          let record: NonNullable<ProjectPipelineModule['repairReplays']>[number] | undefined;
          const requiredPasses = new Set<string>();
          if (failingTests?.length && !suite?.testPaths.length) {
            module.moduleVerification.disposition = 'agent-uncertain';
            hooks.onProgress?.('verifying', '缺少原失败用例的固定测试，保留诊断至整仓复验。');
            break;
          }
          if (suite && failingTests?.length) {
            const before = await this.replayRepairTests(root, module, suite, hooks.signal);
            const tests = failingTests.map(test => retainedCaseId(test.id, suite));
            record = { attempt, suiteId: suite.id, tests,
              suiteHash: createHash('sha256').update(JSON.stringify(suite.files)).digest('hex'), before };
            (module.repairReplays ??= []).push(record);
            if (before.exitCode !== 1 || !tests.every(test => before.cases?.failed.includes(test)) ||
                failingTests.some(test => test.versions.some(version => !suite.files.some(file => file.path === version.path && file.sha256 === version.sha256)))) {
              module.moduleVerification.disposition = 'agent-uncertain';
              hooks.onProgress?.('verifying', '原断言未在相同测试下复现，保留诊断至整仓复验。');
              break;
            }
            for (const test of [...before.cases!.failed, ...before.cases!.passed]) requiredPasses.add(test);
          }
          for (;;) {
            runtime.repairAfterVerification(id, { attempt, status: 'failure', reason: verification.reason, issue: verification.issue,
              functions: verification.functions, ...(failingTests?.length ? { failingTests } : {}) });
            hooks.onProgress?.('generating', `Verifier 已发现生产代码问题，正在交回同一 Translator 修复 ${module.name}。`);
            result = await this.wait(runtime, id, hooks);
            if (result.status !== 'completed' || !result.compilations.at(-1)?.success) break verification;
            if (!record || !suite) break;
            const after = await this.replayRepairTests(root, module, suite, hooks.signal);
            record.after = after;
            const missing = [...requiredPasses].filter(test => !after.cases?.passed.includes(test) && !after.cases?.failed.includes(test));
            if (missing.length) {
              after.success = false;
              after.diagnostics.push('固定用例未执行：' + missing.join(', '));
            }
            if (after.success) { hooks.onProgress?.('verifying', '修订后原失败用例与已有通过用例均通过。'); break; }
            hooks.onProgress?.('verifying', '修订未通过固定用例重放。' + (after.diagnostics.at(-1) ?? ''));
            if (!after.cases?.failed.length || missing.length || after.exitCode !== 1) {
              module.moduleVerification.disposition = 'agent-uncertain';
              break verification;
            }
            if (attempt >= 4) break verification;
            for (const test of after.cases.passed) requiredPasses.add(test);
            for (const test of after.cases.failed) requiredPasses.add(test);
            failingTests = after.cases.failed.map(test => failingTests?.find(item => retainedCaseId(item.id, suite) === test)
              ?? { id: test, message: '原测试套件重放时此断言失败', versions: [] });
            record = { attempt: ++attempt, suiteId: suite.id, suiteHash: record.suiteHash, tests: [...after.cases.failed], before: after };
            module.repairReplays!.push(record);
          }
        }
      }
      await persistGlobalProtocol(this.protocolPath, this.protocol);
      return result;
    } finally {
      draftController.abort();
      await Promise.allSettled([drafting, batchDrafts]);
      hooks.signal.removeEventListener('abort', abort);
      await runtime.shutdown(); this.runtime = undefined;
    }
  }

  async proposeDefectRepair(task: Parameters<ProjectDefectPorts['propose']>[0], run: ProjectPipelineRun, hooks: Parameters<ProjectDefectPorts['propose']>[2]) {
    const pythonInterpreter = this.options.pythonInterpreter?.();
    const key = JSON.stringify([run.id, task.id, run.checkpoint?.sourceHash, pythonInterpreter]);
    if (this.repairBaselineKey !== key) {
      this.repairBaselineKey = key;
      this.repairBaselines.clear();
    }
    return proposeProjectDefectRepair(task, run, hooks, {
      pythonInterpreter, baselines: this.repairBaselines,
      start: async (root, request, assignment, feedback, protectedFiles, frozenRepairReplay) => {
        const publicTests = run.configuration?.verification;
        const runtime = this.drivers.runtime({ workspaceRoot: root, compileCommand: this.options.compileCommand(), stagingProtectedFiles: protectedFiles, frozenRepairReplay,
          publicBuildFiles: publicTests?.protectedFiles,
          ...(publicTests?.translatorRunTests ? { translatorPublicTests: { command: publicTests.command, protectedFiles: publicTests.protectedFiles } } : {}),
          repositoryReferences: this.references, repositoryTask: this.options.repositoryTask,
          ...(this.repositorySession ? { repositoryProvider: { baseUrl: this.model!.apiBase, apiKey: this.model!.apiKey } } : {}),
          pythonInterpreter: this.options.pythonInterpreter?.(), codexHome: this.home!.path, codexModel: this.model!.model,
          repositorySession: this.repositorySession, codexCommand: this.options.codexCommand, timeoutMs: null, maxVerificationRepairs: 4,
          environment: { ...this.home!.environment, ELECTRON_RUN_AS_NODE: '1' } });
        try {
          hooks.signal.throwIfAborted();
          if (!runtime.startVerificationRepair) throw new Error('当前 Translator 未接入项目返修会话。');
          const started = runtime.startVerificationRepair(request, assignment, feedback);
          return await this.wait(runtime, started.id, { signal: hooks.signal, onPlan: async () => {}, onRun: hooks.onRun });
        } finally { await runtime.shutdown(); }
      },
    });
  }

  async reviewRepairTests(...[task, run, regression, signal]: Parameters<NonNullable<ProjectDefectPorts['reviewTests']>>) {
    try {
      return await reviewProjectRepairTests(task, run, regression, signal, this.model!, this.options.pythonInterpreter?.());
    } catch (error) {
      signal.throwIfAborted();
      return { verdict: 'unresolved' as const,
        detail: '断言复核未完成：' + (error instanceof Error ? error.message : String(error)) };
    }
  }

  private async draftReviewRequirement(module: ProjectPipelineModule | ProjectVerificationBatch, run: ProjectPipelineRun, signal: AbortSignal,
    root = run.outputRoot!): Promise<string> {
    const cacheId = 'originalModuleId' in module ? module.target.id : module.id;
    const cached = this.contractRequirements.get(cacheId);
    if (cached !== undefined) return cached;
    const repository = run.configuration?.workflow === 'repository';
    if (!repository && !module.contractTestDraft && !module.moduleVerification?.result?.testEvidence?.contractTestPaths?.length) return run.requirement;
    // A restarted task recovers the same public documents used for argument binding.
    try {
      const requirement = await contractDraftRequirement(root, run.requirement, module.target, this.options.protectedFiles(), signal, repository);
      this.contractRequirements.set(cacheId, requirement);
      return requirement;
    }
    catch { signal.throwIfAborted(); return run.requirement; }
  }

  private async draftBatches(owner: ProjectPipelineModule, run: ProjectPipelineRun, signal: AbortSignal, draft: typeof draftContractTests, log: (message: string) => void) {
    const pending = owner.verificationBatches!.filter(batch => !batch.contractTestDraft);
    const queue = pending.values();
    log(`Verifier 开始按原模块准备 ${pending.length} 组公开行为场景。`);
    const worker = async () => {
      for (const batch of queue) {
        if (signal.aborted) return;
        try { batch.contractTestDraft = await this.prepareContractDraft(batch, run, signal, draft); }
        catch (error) {
          if (signal.aborted) return;
          log(`${batch.name} 的测试草稿未完成，正式验证将读取公开需求：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
  }

  /** Pin inputs before repair begins. Only the test sources cross into formal verification. */
  async prepareBatchTests(batch: ProjectVerificationBatch, run: ProjectPipelineRun, signal: AbortSignal, log: (message: string) => void): Promise<void> {
    if (this.batchPreparations.has(batch.id)) return;
    let root: string | undefined;
    try {
      root = await mkdtemp(path.join(tmpdir(), verificationRootPrefix));
      await this.copyVerificationSnapshot(run.outputRoot!, root, signal);
      await this.copyVerificationBuild(run.outputRoot!, root);
      signal.throwIfAborted();
      if (await readRetainedTestSuite(root, batch.id)) {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
        return;
      }
    } catch (error) {
      if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      signal.throwIfAborted();
      log(`${batch.name} 未能准备独立测试副本：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const workspace = root;
    const controller = new AbortController();
    const authoringSignal = AbortSignal.any([signal, controller.signal]);
    const module: ProjectPipelineModule = { ...batch, status: 'completed', dependsOn: [], candidates: [] };
    const tests = (async () => {
      log(`Verifier 在独立副本准备下一批测试：${batch.name}`);
      const requirement = await this.draftReviewRequirement(batch, run, authoringSignal, workspace);
      const report = await this.drivers.verify({ root: workspace, module, model: this.model!, signal: authoringSignal, log: () => {}, candidates: [], publicBehavior: true,
        behaviorBatch: true, requirement: run.requirement, contractPublicRequirement: requirement,
        pythonInterpreter: this.options.pythonInterpreter?.(), budget: run.configuration?.verifierBudget,
        contractTestDraft: batch.contractTestDraft, retainTests: { id: batch.id } });
      authoringSignal.throwIfAborted();
      const suite = await readRetainedTestSuite(workspace, batch.id);
      if (!suite) return;
      const stagedSource = (file: string) => suite.testRoots.some(dir => file.startsWith(dir + '/')) &&
        !file.endsWith('/.gitattributes') && !PYTHON_EXPORT_TEST_FILE.test(path.posix.basename(file));
      if (!suite.testPaths.some(stagedSource)) return;
      const draftPaths = new Set(report.result?.testEvidence?.contractTestPaths);
      const files = await Promise.all(suite.files.filter(file => stagedSource(file.path)).map(async ({ path: file }) => ({
        path: file, content: await readProjectFile(workspace, file), contractDraft: draftPaths.has(file),
      })));
      log(`${batch.name} 的独立副本已写入 ${files.length} 个测试或辅助文件，等待在最新实现上复验。`);
      const finalRun = report.result?.testEvidence?.runs.at(-1);
      const passed = new Set(finalRun?.testCases.filter(test => test.status === 'passed').map(test => retainedCaseId(test.id, suite)));
      const completed = suite.status === 'passed' && report.disposition === 'verified' && report.result?.status === 'success' &&
        finalRun?.status === 'success' && passed.size > 0 && passed.size === finalRun.tests.executed;
      return { framework: suite.framework, ...(completed ? { passedCaseIds: [...passed] } : {}), files };
    })().finally(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 })).catch(error => {
      if (!authoringSignal.aborted) log(`${batch.name} 未能完成预写，将进入正式验证：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });
    this.batchPreparations.set(batch.id, { controller, tests });
  }

  async verifyBatch(batch: ProjectVerificationBatch, run: ProjectPipelineRun, signal: AbortSignal,
    log: (message: string) => void, checkpoint: () => Promise<void>): Promise<PipelineModuleVerification> {
    const output = run.outputRoot!;
    const requirement = await this.draftReviewRequirement(batch, run, signal);
    const module: ProjectPipelineModule = { ...batch, status: 'completed', dependsOn: [], candidates: [] };
    const root = await this.verificationRoot(output, batch.id, signal);
    try {
      const preparedTestSources = await this.batchPreparations.get(batch.id)?.tests;
      this.batchPreparations.delete(batch.id);
      signal.throwIfAborted();
      const verify = async () => this.drivers.verify({ root, module, model: this.model!, signal, log, candidates: [], publicBehavior: true,
        behaviorBatch: true, requirement: run.requirement, contractPublicRequirement: requirement,
        pythonInterpreter: this.options.pythonInterpreter?.(), budget: run.configuration?.verifierBudget,
        previous: batch.moduleVerification, contractTestDraft: batch.contractTestDraft, preparedTestSources, testEvidence: await this.verifierEvidence(batch.id),
        retainTests: this.testRetention(batch.id, async suite => { batch.retainedTests = suite; await checkpoint(); }, true) });
      let report = await verify();
      if (report.result?.reason === 'model-failure') { signal.throwIfAborted(); report = await verify(); }
      report.testSuite = await readRetainedTestSuite(output, batch.id);
      log(`${batch.name}：${report.disposition}`);
      return report;
    } finally {
      await this.preserveVerificationEvidence(batch.id);
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
      this.verificationRoots.delete(batch.id);
    }
  }

  private async prepareContractDraft(module: ProjectPipelineModule | ProjectVerificationBatch, run: ProjectPipelineRun, signal: AbortSignal, draft: typeof draftContractTests) {
    const root = run.outputRoot!;
    const { previewContractTestEnvironment } = require('../../../services/translation-verifier/src/host/testing/test-environment') as {
      previewContractTestEnvironment(root: string, language: string, moduleId: string): Promise<TestEnvironmentPreview>;
    };
    const [requirement, environment] = await Promise.all([
      contractDraftRequirement(root, run.requirement, module.target, this.options.protectedFiles(), signal, run.configuration?.workflow === 'repository'),
      previewContractTestEnvironment(root, module.target.language, module.id),
    ]);
    signal.throwIfAborted();
    this.contractRequirements.set(module.id, requirement);
    const { name, language, signature, module: boundary } = module.target;
    const target = { name, language, signature, module: boundary && { sourceFiles: boundary.sourceFiles, coreApis: boundary.coreApis, dependsOn: boundary.dependsOn } };
    return draft({ target, requirement, publicDeclarations: module.publicDeclarations, ...environment, model: this.model!, signal,
      separateScenarios: 'originalModuleId' in module });
  }

  /** Integration may change earlier modules. Revalidate the final assembled bytes before claiming behavior success. */
  async verifyFinal(run: ProjectPipelineRun, sourceHash: string, signal: AbortSignal, log: (message: string) => void, onlyModuleId?: string): Promise<ProjectPipelineModule[]> {
    const modules = structuredClone(run.modules.filter(module => !module.taskKind && !module.id.startsWith('pipeline-integration-repair')));
    const owned = new Set(modules.flatMap(module => [...(module.target.module?.sourceFiles ?? []), ...(module.changedFiles ?? [])]));
    const added = run.modules.filter(module => module.taskKind === 'project-integration').flatMap(module => module.changedFiles ?? []).filter(file => !owned.has(file));
    if (modules[0]) modules[0].changedFiles = [...new Set([...(modules[0].changedFiles ?? []), ...added])];
    const selected = onlyModuleId ? modules.filter(module => module.id === onlyModuleId) : modules;
    for (const module of selected) {
      signal.throwIfAborted(); log(`验证最终项目中的模块：${module.name}`);
      const candidates = module.candidates.filter(candidate => module.selectedCandidateIds?.includes(candidate.id));
      if (candidates.length && !this.history.has(module.id)) {
        // History views are temporary. Recreate them from the pinned selection
        // when a restarted run skips this module's generation stage.
        try {
          const history = await this.options.codeIntelligence.createHistoryModulesView({ workspaceRoot: run.outputRoot!, candidates: candidates.map(candidate => {
            const source = candidate.sourceModule!;
            return { repositoryId: source.repositoryId, analysisRevision: source.analysisRevision, projectId: source.projectId,
              moduleId: source.moduleId, name: source.name, language: candidate.language, sourceFiles: source.sourceFiles ?? [candidate.path],
              preferredFiles: candidate.moduleMatch?.previewFiles, relevanceTerms: [module.name, module.target.signature] };
          }) });
          this.history.set(module.id, history);
        } catch { log(`${module.name} 的固定历史视图不可用，最终验证改用公共需求与目标契约。`); }
      }
      module.moduleVerification = await this.drivers.verify({ root: await this.verificationRoot(run.outputRoot!, module.id, signal), module, requirement: dependencyVerificationRequirement(run.requirement, module), model: this.model!, candidates,
        ...(run.configuration?.workflow === 'repository' ? { publicBehavior: true, publicContractDocuments: await readPublicContractDocuments(
          run.outputRoot!, run.requirement, module.target, this.options.protectedFiles(), signal, true) } : {}),
        contractTestDraft: module.contractTestDraft, contractPublicRequirement: await this.draftReviewRequirement(module, run, signal),
        historyView: this.history.get(module.id), signal, previous: module.moduleVerification,
        pythonInterpreter: this.options.pythonInterpreter?.(), budget: run.configuration?.verifierBudget,
        retainTests: this.testRetention(module.id, async suite => { module.retainedTests = suite; }),
        testEvidence: await this.verifierEvidence(module.id),
        protocol: projectModuleProtocol(this.protocol, { moduleId: module.id, relatedModules: module.dependsOn, ownedFiles: module.target.module?.sourceFiles }), log });
      await this.preserveVerificationEvidence(module.id);
      module.moduleVerification.testSuite = await readRetainedTestSuite(run.outputRoot!, module.id);
      module.moduleVerification.sourceHash = sourceHash;
    }
    return selected;
  }

  private async wait(runtime: CodexRuntime, id: string, hooks: Hooks): Promise<WorkspaceTranslationRun> {
    let last = '', planRecorded = false;
    for (;;) {
      hooks.signal.throwIfAborted();
      const run = runtime.get(id), key = `${run.status}:${run.events?.length}:${run.changes.length}`;
      if (run.plan && !planRecorded) { planRecorded = true; await hooks.onPlan(run.plan); }
      if (key !== last) { last = key; await hooks.onRun(run); }
      if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return run;
      await delay(200, undefined, { signal: hooks.signal });
    }
  }

  private testRetention(moduleId: string, updated?: (suite: RetainedTestSuite) => Promise<void>, requireSelection = false) {
    return { id: moduleId, onUpdate: async (root: string, suite: RetainedTestSuite, evidence?: VerificationTestEvidence) => {
      if (!this.verificationOutput) throw new Error('测试交付目录尚未绑定。');
      if (requireSelection && !suite.testPaths.length) return;
      if (evidence) {
        await this.copyVerificationEvidence(path.join(root, '.forexplore', 'translation-verifier-evidence'), this.verificationArchive(moduleId));
        const file = path.join(this.verificationArchive(moduleId), 'test-evidence.json');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(`${file}.tmp`, JSON.stringify(evidence)); await rename(`${file}.tmp`, file);
      }
      await copyRetainedTestSuite(root, this.verificationOutput, suite);
      await updated?.(suite);
    } };
  }
  private async replayRepairTests(output: string, module: ProjectPipelineModule, suite: RetainedTestSuite, signal: AbortSignal) {
    return runRetainedSuiteReplay(await this.verificationRoot(output, module.id, signal), suite, signal, this.options.pythonInterpreter?.());
  }

  private async verifierEvidence(moduleId: string): Promise<VerificationTestEvidence | undefined> {
    try { return JSON.parse(await readFile(path.join(this.verificationArchive(moduleId), 'test-evidence.json'), 'utf8')) as VerificationTestEvidence; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  }

  /** Verify in isolation, but publish runnable Host-owned tests after every
   * write/run. Restore retained suites and refresh production before retries. */
  private async verificationRoot(output: string, moduleId: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    let root = this.verificationRoots.get(moduleId);
    if (!root) {
      root = await mkdtemp(path.join(tmpdir(), verificationRootPrefix));
      this.verificationRoots.set(moduleId, root);
      await this.copyVerificationSnapshot(output, root, signal);
      await this.copyVerificationEvidence(this.verificationArchive(moduleId), path.join(root, '.forexplore', 'translation-verifier-evidence'));
    }
    const sources = await prepareProjectIntegrationContext(output);
    for (const file of sources.writeFiles) {
      signal.throwIfAborted(); const destination = path.join(root, file);
      await mkdir(path.dirname(destination), { recursive: true }); await cp(path.join(output, file), destination);
    }
    // Maven's isolated test harness references the real, freshly compiled
    // classes/JAR. Build output stays in the verification copy, never delivery.
    await this.copyVerificationBuild(output, root);
    return root;
  }

  private async copyVerificationSnapshot(output: string, root: string, signal: AbortSignal): Promise<void> {
    const excluded = new Set(['.git', '.forexplore', '.forexpore', '.agent-tmp', '.translation-verifier-tests', '.translation-verifier-coverage', '.recast-build', 'bin', 'obj', 'target', 'dist', 'coverage']);
    await cp(output, root, { recursive: true, filter: from => { signal.throwIfAborted(); return !path.relative(output, from).split(path.sep).some(part => excluded.has(part)); } });
  }

  private async copyVerificationBuild(output: string, root: string): Promise<void> {
    try { await cp(path.join(output, 'target'), path.join(root, 'target'), { recursive: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  private verificationArchive(moduleId: string): string {
    return path.join(this.verificationOutput!, '.forexplore', 'project-pipeline-verifier', createHash('sha256').update(moduleId).digest('hex'));
  }
  private async copyVerificationEvidence(from: string, to: string): Promise<void> {
    try { await readdir(from); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    await mkdir(to, { recursive: true }); await cp(from, to, { recursive: true, errorOnExist: false, force: false });
  }
  private async preserveVerificationEvidence(moduleId: string): Promise<void> {
    const root = this.verificationRoots.get(moduleId);
    if (root && this.verificationOutput) await this.copyVerificationEvidence(path.join(root, '.forexplore', 'translation-verifier-evidence'), this.verificationArchive(moduleId));
  }

  async close(): Promise<void> {
    const errors: unknown[] = [];
    for (const { controller } of this.batchPreparations.values()) controller.abort();
    await Promise.allSettled([...this.batchPreparations.values()].map(({ tests }) => tests));
    this.batchPreparations.clear();
    try { await this.runtime?.shutdown(); } catch (error) { errors.push(error); }
    this.runtime = undefined;
    this.references = undefined;
    for (const moduleId of this.verificationRoots.keys()) try { await this.preserveVerificationEvidence(moduleId); } catch (error) { errors.push(error); }
    const results = await Promise.allSettled([
      ...[...this.history.values()].map(view => removeHistory(view.root)),
      ...[...this.verificationRoots.values()].map(root => rm(root, { recursive: true, force: true })),
      this.home?.cleanup(),
    ]);
    errors.push(...results.filter(result => result.status === 'rejected').map(result => result.reason));
    this.contractRequirements.clear(); this.history.clear(); this.verificationRoots.clear(); this.verificationOutput = undefined; this.home = undefined; this.model = undefined;
    if (errors.length) throw new Error('部分运行资源未能清理，请检查运行目录权限。');
  }
}

async function removeHistory(root: string): Promise<void> {
  await chmod(root, 0o755);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) await removeHistory(child); else await chmod(child, 0o644);
  }
  await rm(root, { recursive: true, force: true });
}
