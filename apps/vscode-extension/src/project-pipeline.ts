import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { WorkspaceTranslationPlan, WorkspaceTranslationRun } from '@forexplore/contracts';
import type { ProjectPipelineCheckpoint, ProjectPipelineModule, ProjectPipelineRun, ProjectPipelineStart } from './project-pipeline-types';
import { ProjectReferenceSelectionError } from './project-pipeline-types';
import { createProjectPipelineGraph, type ProjectPipelineGraphSteps } from './project-pipeline-graph';
import { nextGenerationModule, scheduledPrerequisites } from './project-pipeline-plan';
import { affectedRepairModules, deferredRepairCases, passedFrozenWitness, recordProjectDefect, repeatedRepairTradeoff, suiteFingerprint, type ProjectDefectPorts } from './project-defect-repair';
import { incompleteRepositoryVerification, planVerificationBatches, verificationSubjects } from './project-repository-workflow';
import type { ProjectDefectPhase, ProjectVerificationBatch } from './project-pipeline-types';

export interface ProjectPipelinePorts {
  prepareBatchTests?(batch: ProjectVerificationBatch, run: ProjectPipelineRun, signal: AbortSignal,
    log: (message: string) => void): Promise<void>;
  verifyBatch?(batch: ProjectVerificationBatch, run: ProjectPipelineRun, signal: AbortSignal,
    log: (message: string) => void, checkpoint: () => Promise<void>): Promise<NonNullable<ProjectPipelineModule['moduleVerification']>>;
  initialize?(run: ProjectPipelineRun, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  restore?(run: ProjectPipelineRun, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  checkpoint?(run: ProjectPipelineRun): Promise<ProjectPipelineCheckpoint>;
  replayProviders?(module: ProjectPipelineModule, run: ProjectPipelineRun, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  defects?: ProjectDefectPorts;
  finish?(): Promise<void>;
  proactiveIntegration?: boolean;
  prepare(input: ProjectPipelineStart, signal: AbortSignal, log: (message: string) => void): Promise<{
    projectName: string; analysisRevision: string; analysisHash: string; outputRoot: string; baselineCommit: string; modules: ProjectPipelineModule[]; configuration?: ProjectPipelineRun['configuration'];
  }>;
  search(module: ProjectPipelineModule, input: ProjectPipelineStart, signal: AbortSignal): Promise<ProjectPipelineModule['candidates']>;
  prepareRepositoryGuides?(owner: ProjectPipelineModule, input: ProjectPipelineStart, run: ProjectPipelineRun, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  generate(module: ProjectPipelineModule, run: ProjectPipelineRun, hooks: {
    signal: AbortSignal; dispatchesDefects?: boolean; onCheckpoint?(): Promise<void>; onProgress?(stage: ProjectPipelineRun['stage'], message: string): void; onPlan(plan: WorkspaceTranslationPlan): Promise<void>; deferForProviders?(plan: WorkspaceTranslationPlan): Promise<boolean>; onRun(run: WorkspaceTranslationRun): void | Promise<void>;
  }): Promise<WorkspaceTranslationRun>;
  validate(run: ProjectPipelineRun, signal: AbortSignal, log?: (message: string) => void): Promise<NonNullable<ProjectPipelineRun['validation']>>;
  sourceHash(run: ProjectPipelineRun): Promise<string>;
  publish(run: ProjectPipelineRun, signal: AbortSignal): Promise<string>;
  save(run: ProjectPipelineRun): Promise<void>;
  changed(run: ProjectPipelineRun): void;
}

const active = new Set<ProjectPipelineRun['status']>(['running']);

/** The host owns execution; a page only supplies intent and opaque IDs. */
export class ProjectPipeline {
  private run?: ProjectPipelineRun;
  private executing = false;
  private controller?: AbortController;
  private done?: Promise<void>;
  private saving: Promise<void> = Promise.resolve();
  private persistenceError?: Error;
  constructor(private readonly ports: ProjectPipelinePorts) {}
  get current(): ProjectPipelineRun | undefined { return this.run ? structuredClone(this.run) : undefined; }
  get busy(): boolean { return this.executing || Boolean(this.run && active.has(this.run.status)); }

  start(input: ProjectPipelineStart): ProjectPipelineRun {
    if (this.busy) throw new Error('已有项目流水线正在运行，请先完成或取消。');
    if (!input.requirement.trim() || input.requirement.length > 8000) throw new Error('需求正文必须为 1..8000 字。');
    const at = new Date().toISOString();
    const run: ProjectPipelineRun = { id: randomUUID(), ...input, requirement: input.requirement.trim(), analysisRevision: '', projectName: '',
      stage: 'modeling', status: 'running', createdAt: at, updatedAt: at, modules: [], events: [], acceptance: 'unverified', reportAvailable: false,
      ...(this.ports.defects ? { defectRepairs: [] } : {}) };
    this.executing = true; this.run = run; this.controller = new AbortController(); this.persistenceError = undefined;
    this.event('项目流水线已启动，正在固定目标项目版本与模块范围。');
    this.done = this.execute(input, this.controller.signal);
    return structuredClone(run);
  }
  async idle(): Promise<void> { await this.done; await this.saving; }
  resume(previous: ProjectPipelineRun, moduleId?: string): ProjectPipelineRun {
    if (this.busy) throw new Error('已有项目流水线正在运行，请先完成或取消。');
    if (!['failed', 'cancelled', 'interrupted'].includes(previous.status)) throw new Error('只能继续已失败、取消或中断的任务。');
    if (!previous.outputRoot || !previous.baselineCommit || !previous.modules.length) throw new Error('尚未形成可恢复的项目快照，请重新开始项目任务。');
    const run = structuredClone(previous);
    const failed = new Set(run.modules.filter(module => module.status === 'failed' || module.status === 'running').map(module => module.id));
    const finalDiagnostics = new Map<string, string[]>();
    const trackedDefects = Boolean(this.ports.defects && run.defectRepairs);
    const retryableDefects = (run.defectRepairs ?? []).filter(task => !['applied', 'already-fixed'].includes(task.status));
    for (const module of trackedDefects ? [] : run.validation?.modules ?? []) {
      if (module.verification.disposition !== 'production-defect') continue;
      const result = module.verification.result;
      const source = result?.issue?.sourcePath;
      const owners = source && run.modules.filter(other => !other.taskKind && other.target.module?.sourceFiles.includes(source));
      const owner = owners && owners.length === 1 ? owners[0]!.id : module.id;
      failed.add(owner);
      if (result?.issue) {
        const notes = finalDiagnostics.get(owner) ?? [];
        notes.push(JSON.stringify({ caller: module.id, issue: result.issue,
          failingTests: result.testEvidence?.failures.filter(test => test.status === 'unresolved').map(test => test.testId) }));
        finalDiagnostics.set(owner, notes);
      }
    }
    if (!trackedDefects) for (const id of run.validation?.retainedTestFailures ?? []) failed.add(id);
    const retryingDefect = trackedDefects && moduleId && retryableDefects.some(task => task.ownerId === moduleId || task.reporterId === moduleId);
    if (moduleId && !failed.has(moduleId) && !retryingDefect) throw new Error('只能重试本任务中失败或未完成的模块。');
    const reset = new Set(moduleId ? failed.has(moduleId) ? [moduleId] : [] : failed);
    if (this.ports.defects) {
      run.defectRepairs ??= [];
      for (const task of retryableDefects) {
        if (task.status === 'running') {
          task.attempts.at(-1)!.status = 'interrupted';
          task.status = 'pending';
        } else if ((!moduleId || task.ownerId === moduleId || task.reporterId === moduleId) && ['environment', 'rejected'].includes(task.status)) {
          task.status = 'pending';
        }
      }
    }
    const failedModule = run.modules.find(module => module.id === previous.currentModuleId);
    const retryingRetrieval = previous.stage === 'retrieving' && reset.size === 1 && failedModule && reset.has(failedModule.id) &&
      !failedModule.plan && !failedModule.translation &&
      (previous.failureKind === 'module-retrieval' || previous.error === ProjectReferenceSelectionError.message);
    // A regenerated dependency invalidates downstream implementations, while
    // retrying a read-only retrieval does not invalidate existing implementations.
    for (let size = -1; !retryingRetrieval && size !== reset.size;) {
      size = reset.size;
      for (const module of run.modules) if (scheduledPrerequisites(module).some(id => reset.has(id)) || (module.taskKind && run.modules.some(item => !item.taskKind && reset.has(item.id)))) reset.add(module.id);
    }
    for (const module of run.modules) if (reset.has(module.id)) {
      if (!module.taskKind && run.validation) module.repairDiagnostics = finalDiagnostics.get(module.id)?.join('\n');
      if (module.id.startsWith('pipeline-integration-repair') && !module.repairDiagnostics) module.repairDiagnostics = [run.validation?.compilation.output, run.validation?.verification?.output].filter(Boolean).join('\n').slice(-16000);
      if (module.translation || module.plan || module.moduleVerification) (module.attemptHistory ??= []).push({ at: new Date().toISOString(), status: module.status,
        plan: module.plan, translation: module.translation, moduleVerification: module.moduleVerification, changedFiles: module.changedFiles });
      module.status = 'pending'; delete module.plan; delete module.translation;
      for (const batch of module.verificationBatches ?? []) delete batch.moduleVerification;
      module.candidates = []; delete module.referenceSelection; delete module.selectedCandidateId; delete module.selectedCandidateIds;
    }
    run.resumeCount = (run.resumeCount ?? 0) + 1;
    run.status = 'running'; run.acceptance = 'unverified'; run.reportAvailable = false; delete run.error; delete run.failureKind; delete run.commit; delete run.currentModuleId; delete run.validation;
    this.executing = true; this.run = run; this.controller = new AbortController(); this.persistenceError = undefined;
    this.event(retryingDefect && !reset.size ? `准备重放 ${moduleId} 的返修任务。` :
      moduleId ? `准备重试模块：${moduleId}；已完成且不受影响的模块将保留。` : '准备从断点继续，已完成模块将保留。');
    const input = { repositoryId: run.repositoryId, projectId: run.projectId, requirement: run.requirement, topK: run.topK ?? 4 };
    this.done = this.execute(input, this.controller.signal, structuredClone(previous));
    return structuredClone(run);
  }
  async flush(): Promise<void> { await this.saving; if (this.persistenceError) throw this.persistenceError; }
  cancel(runId: string): void {
    this.requireRun(runId);
    if (!this.busy) return;
    this.controller?.abort(new Error('用户取消项目流水线。'));
  }
  private requireRun(id: string): ProjectPipelineRun {
    if (!this.run || this.run.id !== id) throw new Error('项目运行不存在或不属于本窗口。');
    return this.run;
  }
  private event(message: string): void {
    const run = this.run!; run.updatedAt = new Date().toISOString();
    run.events.push({ id: randomUUID(), at: run.updatedAt, stage: run.stage, ...(run.currentModuleId ? { moduleId: run.currentModuleId } : {}), message });
    // Retain the full trace in the host report, rather than inventing progress percentages.
    this.changed();
  }
  private changed(): void {
    const snapshot = structuredClone(this.run!);
    this.saving = this.saving.then(() => this.ports.save(snapshot)).catch(error => {
      this.persistenceError = error instanceof Error ? error : new Error(String(error));
      this.controller?.abort(this.persistenceError);
    });
    this.ports.changed(snapshot);
  }
  private async captureCheckpoint(record?: () => void): Promise<void> {
    const run = this.run!;
    if (run.outputRoot && run.baselineCommit && this.ports.checkpoint) run.checkpoint = await this.ports.checkpoint(structuredClone(run));
    record?.();
    this.changed(); await this.flush();
  }
  private recordTranslation(module: ProjectPipelineModule, result: WorkspaceTranslationRun): void {
    module.translation = translationEvidence(result);
    module.changedFiles = [...new Set([...(module.changedFiles ?? []), ...result.changes.filter(item => item.applied && !item.rolledBack).map(item => item.path)])];
    module.authorizedFiles = [...new Set([...(module.authorizedFiles ?? module.target.module?.sourceFiles ?? []), ...result.request.writeFiles])];
  }
  private async repairDefects(signal: AbortSignal): Promise<boolean> {
    const run = this.run!, ports = this.ports.defects;
    if (!ports) return false;
    const previousModule = run.currentModuleId;
    let changedSources = false;
    try {
      const tasks = run.defectRepairs ?? [];
      const queue = [...tasks.filter(item => item.status === 'prepared'), ...tasks.filter(item => item.status === 'pending')];
      for (const task of queue) {
        if (!['pending', 'prepared'].includes(task.status)) continue;
        const participants = run.modules.filter(module => module.id === task.ownerId || module.id === task.reporterId);
        const prerequisites = new Set(participants.flatMap(scheduledPrerequisites));
        if (task.status !== 'prepared' && (participants.some(module => module.status !== 'completed') ||
            run.modules.some(module => prerequisites.has(module.id) && module.status !== 'completed'))) continue;
        const owner = run.modules.find(module => module.id === task.ownerId)!;
        signal.throwIfAborted();
        run.currentModuleId = owner.id;
        if (task.status === 'pending') {
          if (!run.checkpoint) throw new Error('缺少返修所需的输出快照。');
          const attempt: typeof task.attempts[number] = { sourceHash: run.checkpoint.sourceHash,
            originalTranslationId: owner.translation?.id, status: 'running' };
          task.status = 'running'; delete task.detail; task.attempts.push(attempt);
          this.event(`正在重放 ${task.reporterId} 报告的原用例，生产文件归 ${owner.name}。`);
          await this.flush();
          const result = await ports.propose(structuredClone(task), structuredClone(run), { signal,
            onRun: async result => {
              const first = !attempt.runId;
              attempt.runId = result.id;
              attempt.sessionIds = result.agent?.stages?.flatMap(stage => stage.sessionId ? [stage.sessionId] : []);
              if (first) this.event(`已启动 ${owner.name} 的 Translator 返修会话 ${result.id}。`);
              else this.changed();
              await this.flush();
            },
            onReplay: replay => {
              const replays = attempt.replays ??= [];
              const index = replays.findIndex(item => item.suiteId === replay.suiteId);
              if (index < 0) replays.push(replay); else replays[index] = replay;
            },
          });
          signal.throwIfAborted();
          if (!('changes' in result)) {
            task.status = attempt.status = result.status;
            task.detail = attempt.detail = result.detail;
            const report = verificationSubjects(run).find(module => module.id === task.reporterId)?.moduleVerification;
            if (result.status === 'already-fixed' && report?.awaitingBehaviorAfterEntryRepair) report.supersededByRepairId = task.id;
            this.event(`${owner.name} 返修：${result.detail}`);
            if (run.configuration?.workflow === 'repository' && result.regression && ports.reviewTests) {
              attempt.tradeoff = result.regression.witness;
              if (repeatedRepairTradeoff(task)) {
                this.event(`两次候选均修好目标却使同一旧用例失败，交回 Verifier 复核：${attempt.tradeoff.lostCase}`);
                await this.flush();
                const review = await ports.reviewTests(structuredClone(task), structuredClone(run), result.regression, signal);
                signal.throwIfAborted();
                attempt.testReview = { verdict: review.verdict, detail: review.detail };
                task.detail = review.detail;
                this.event(`Verifier 断言复核：${review.detail}`);
                if (review.verdict === 'unresolved') {
                  task.status = 'needs-evidence';
                  await this.flush();
                  continue;
                }
                if (review.verdict === 'corrected') {
                  const subject = verificationSubjects(run).find(item => item.id === review.suite.id)!;
                  subject.retainedTests = review.suite;
                  const old = subject.moduleVerification;
                  subject.moduleVerification = { ...old, mode: old?.mode ?? 'requirement', disposition: 'agent-uncertain',
                    attempts: old?.attempts ?? [], testSuite: review.suite, result: undefined,
                    awaitingBehaviorAfterEntryRepair: undefined, supersededByRepairId: undefined };
                  for (const stale of tasks.filter(item => item.reporterId === subject.id &&
                    !['applied', 'already-fixed'].includes(item.status))) {
                    stale.status = 'needs-evidence';
                    stale.detail = review.detail;
                  }
                  await this.captureCheckpoint(() => {
                    recordProjectDefect(run, subject, subject.moduleVerification!, 'module', review.replay);
                  });
                  changedSources = true; // Acceptance is pinned to both production and test bytes.
                  if (subject.id !== task.reporterId) task.status = 'pending';
                  queue.push(...tasks.filter(item => item.status === 'pending' && (item === task || item.reporterId === subject.id)));
                  await this.flush();
                  continue;
                }
              }
            }
            if (result.status === 'rejected' && attempt.replays?.some(replay => replay.after?.cases) &&
                task.attempts.length < (run.configuration?.verifierBudget?.maxRepairAttempts ?? 1)) {
              task.status = 'pending';
              queue.push(task);
            }
            await this.flush();
            continue;
          }
          task.proposal = await ports.stage(structuredClone(run), structuredClone(task), result.changes);
          task.status = 'prepared';
          this.event(`${owner.name} 的候选补丁已通过原用例与相关回归，正在写回。`);
          await this.flush();
          signal.throwIfAborted();
        }
        const checkpoint = await ports.apply(structuredClone(run), structuredClone(task));
        const files = task.proposal!.files.map(file => file.path);
        run.checkpoint = checkpoint;
        owner.changedFiles = [...new Set([...(owner.changedFiles ?? []), ...files])];
        const affected = affectedRepairModules(run, task);
        for (const module of verificationSubjects(run)) {
          if (module.moduleVerification && affected.has(module.id) &&
              (!owner.verificationBatches || module.id === task.reporterId)) module.moduleVerification.supersededByRepairId = task.id;
        }
        const applied = task.attempts.at(-1)!;
        task.status = applied.status = 'applied';
        applied.changedFiles = files;
        changedSources = true;
        run.currentModuleId = previousModule;
        this.event(`${owner.name} 已合入返修，原失败用例已通过，改动 ${files.length} 个生产文件。`);
        await this.flush();
      }
    } finally {
      run.currentModuleId = previousModule;
    }
    return changedSources;
  }
  private async deferForProviders(module: ProjectPipelineModule, plan: WorkspaceTranslationPlan, modules: ProjectPipelineModule[]): Promise<boolean> {
    const checks = (plan.providerChecks ?? []).filter(check => modules.some(other =>
      other.id !== module.id && other.target.module?.sourceFiles.includes(check.providerPath)));
    if (!checks.length) return false;
    const providers = modules.filter(other => checks.some(check => other.target.module?.sourceFiles.includes(check.providerPath)));
    const unique = new Map([...(module.providerChecks ?? []), ...checks].map(check => [JSON.stringify(check), check]));
    module.providerChecks = [...unique.values()];
    module.generationPrerequisites = [...new Set([...(module.generationPrerequisites ?? []), ...providers.map(other => other.id)])];
    module.plan = plan;
    await this.captureCheckpoint();
    return providers.some(other => other.status !== 'completed') && nextGenerationModule(modules)?.id !== module.id;
  }
  private async generateIntegration(module: ProjectPipelineModule, signal: AbortSignal): Promise<void> {
    const run = this.run!;
    run.currentModuleId = module.id; module.status = 'running'; run.stage = 'generating';
    this.event(`执行项目集成：${module.name}`); await this.captureCheckpoint(); signal.throwIfAborted();
    const diagnostics = module.repairDiagnostics ?? (module.id.startsWith('pipeline-integration-repair')
      ? [run.validation?.compilation.output, run.validation?.verification?.output].filter(Boolean).join('\n').slice(-16000) : '');
    const result = await this.ports.generate(module, { ...structuredClone(run), requirement: `${run.requirement}${diagnostics ? `\n\n宿主联合验收诊断（仅作为待修复证据）：\n${diagnostics}` : ''}` }, {
      signal, onCheckpoint: async () => { this.changed(); await this.flush(); },
      onPlan: async plan => { module.plan = plan; this.changed(); await this.flush(); },
      onRun: result => { this.recordTranslation(module, result); this.changed(); },
      onProgress: (stage, message) => { run.stage = stage; this.event(message); },
    });
    signal.throwIfAborted(); this.recordTranslation(module, result);
    module.status = result.status === 'completed' ? 'completed' : 'failed';
    if (result.status !== 'completed') throw new Error(result.error ?? '项目 Integration 未完成。');
    await this.captureCheckpoint();
  }
  private async execute(input: ProjectPipelineStart, signal: AbortSignal, previous?: ProjectPipelineRun): Promise<void> {
    const run = this.run!;
    let recoveryReady = !previous;
    let modules: ProjectPipelineModule[] = [];
    let integrations: ProjectPipelineModule[] = [];
    const pendingProviders = (module: ProjectPipelineModule) => scheduledPrerequisites(module).filter(id =>
      modules.some(other => other.id === id && other.status !== 'completed'));
    const prepareNextBatch = async (owner: ProjectPipelineModule, reporterId: string) => {
      const batches = owner.verificationBatches;
      if (!this.ports.prepareBatchTests || owner.status !== 'completed' || !batches) return;
      const index = batches.findIndex(batch => batch.id === reporterId);
      if (index < 0) return;
      const next = batches.slice(index + 1).find(batch => !batch.moduleVerification);
      if (next && !next.retainedTests) await this.ports.prepareBatchTests(next, structuredClone(run), signal, message => this.event(message));
    };
    const replayReady = async () => {
      for (const module of modules) {
        if (!this.ports.replayProviders || !module.pendingProviderReplay || module.status !== 'completed' || pendingProviders(module).length) continue;
        run.stage = 'verifying';
        this.event(`依赖模块已就绪，使用真实实现联测：${module.name}`);
        await this.ports.replayProviders(module, structuredClone(run), signal, message => this.event(message));
        signal.throwIfAborted();
        delete module.pendingProviderReplay;
        await this.captureCheckpoint(() => {
          if (this.ports.defects && module.moduleVerification) recordProjectDefect(run, module, module.moduleVerification, 'provider-replay');
        });
      }
      if (!this.ports.defects) return;
      const pendingRepair = run.defectRepairs?.find(task => task.status === 'pending');
      const repairOwner = modules.find(owner => owner.id === pendingRepair?.ownerId);
      if (repairOwner && pendingRepair) await prepareNextBatch(repairOwner, pendingRepair.reporterId);
      await this.repairDefects(signal);
      for (const owner of modules) {
        if (owner.status !== 'completed' || !owner.verificationBatches?.length) continue;
        if (!this.ports.verifyBatch) throw new Error('缺少已保存的分批验证任务执行器。');
        for (const [index, batch] of owner.verificationBatches.entries()) {
          const verify = async (phase: ProjectDefectPhase) => {
            run.stage = 'verifying'; run.currentModuleId = owner.id;
            this.event(`验证批次 ${index + 1}/${owner.verificationBatches!.length} · ${batch.name} · ${batch.contractTestDraft?.scenarios.map(s => s.requirementQuote).join(' / ') || batch.target.path}`);
            batch.moduleVerification = await this.ports.verifyBatch!(batch, run, signal, message => this.event(message), async () => { this.changed(); await this.flush(); });
            signal.throwIfAborted();
            await this.captureCheckpoint(() => recordProjectDefect(run, batch, batch.moduleVerification!, phase));
            if (run.defectRepairs?.some(task => task.reporterId === batch.id && task.status === 'pending')) {
              await prepareNextBatch(owner, batch.id);
            }
            await this.repairDefects(signal);
          };
          if (!batch.moduleVerification) await verify('module');
          if (batch.moduleVerification?.awaitingBehaviorAfterEntryRepair && batch.moduleVerification.supersededByRepairId) {
            await verify('after-entry-repair');
          }
        }
      }
      for (const module of modules) {
        const report = module.moduleVerification;
        if (!report?.awaitingBehaviorAfterEntryRepair || !report.supersededByRepairId || !this.ports.replayProviders) continue;
        run.stage = 'verifying';
        this.event(`公开入口的原失败断言已通过，继续验证调用后的实际行为：${module.name}`);
        await this.ports.replayProviders(module, structuredClone(run), signal, message => this.event(message));
        signal.throwIfAborted();
        await this.captureCheckpoint(() => {
          if (module.moduleVerification) recordProjectDefect(run, module, module.moduleVerification, 'after-entry-repair');
        });
        await this.repairDefects(signal);
      }
    };
    try {
      const steps: ProjectPipelineGraphSteps = {
        prepare: async () => {
          if (previous) {
            await this.ports.restore?.(previous, signal, message => this.event(message));
            recoveryReady = true;
            run.configuration = previous.configuration;
            for (const restored of previous.modules) {
              const module = run.modules.find(module => module.id === restored.id)!;
              if (restored.authorizedFiles) module.authorizedFiles = [...new Set([...(module.authorizedFiles ?? []), ...restored.authorizedFiles])];
              if (restored.changedFiles) module.changedFiles = [...new Set([...(module.changedFiles ?? []), ...restored.changedFiles])];
            }
            this.event(`断点已恢复，保留 ${run.modules.filter(module => !module.taskKind && module.status === 'completed').length} 个已完成模块。`);
          } else {
            const prepared = await this.ports.prepare(input, signal, message => this.event(message));
            Object.assign(run, prepared); signal.throwIfAborted();
            if (this.ports.verifyBatch && this.ports.defects && run.configuration?.workflow === 'repository') {
              for (const owner of run.modules.filter(module => !module.taskKind)) owner.verificationBatches = planVerificationBatches(owner);
            }
            await this.captureCheckpoint();
            await this.ports.initialize?.(structuredClone(run), signal, message => this.event(message));
          }
          if (!run.modules.length) throw new Error('目标项目没有可执行的生产代码模块。请完成项目建模后重试。');
          this.event(run.configuration?.workflow === 'repository'
            ? `整仓实现：${run.projectName}，同一 Translator 负责 ${run.modules[0]!.target.module!.sourceFiles.length} 个生产文件。`
            : `建模完成：${run.projectName}，共 ${run.modules.length} 个模块，按依赖顺序串行执行。`);
          await this.flush(); signal.throwIfAborted();
          modules = run.modules.filter(module => !module.taskKind);
          // A pending publication can precede a process crash. Recover it before
          // any new verifier can change the source/test checkpoint it is bound to.
          if (run.defectRepairs?.some(task => task.status === 'prepared')) await this.repairDefects(signal);
          else if (previous && run.defectRepairs?.some(task => task.status === 'pending')) await this.captureCheckpoint();
          await replayReady();
          return modules.length;
        },
        moduleCompleted: index => modules[index]!.status === 'completed',
        nextModule: () => {
          const next = nextGenerationModule(modules);
          return next ? modules.indexOf(next) : modules.length;
        },
        retrieve: async index => {
          const module = modules[index]!;
          if (module.guidanceModules && this.ports.prepareRepositoryGuides) {
            signal.throwIfAborted(); run.currentModuleId = module.id; module.status = 'running'; run.stage = 'analyzing';
            this.event(`并行检索与分析 ${module.guidanceModules.length} 个原始模块的历史参考。`);
            await this.captureCheckpoint();
            await this.ports.prepareRepositoryGuides(module, input, run, signal, message => this.event(message));
            await this.flush(); signal.throwIfAborted(); return;
          }
          signal.throwIfAborted(); run.currentModuleId = module.id; module.status = 'running'; run.stage = 'retrieving'; this.event(`开始检索模块：${module.name}`);
          await this.captureCheckpoint(); signal.throwIfAborted();
          if (module.translation?.deferredForProviders) {
            this.event('依赖计划已固定，本次沿用原历史参考选择。');
            return;
          }
          for (let attempt = 0; ; attempt++) {
            try {
              module.candidates = await this.ports.search(module, input, signal);
              break;
            } catch (error) {
              signal.throwIfAborted();
              const message = error instanceof Error ? error.message : String(error);
              const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
              const retryable = error instanceof ProjectReferenceSelectionError ||
                /timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|HTTP 50[234]/i.test(`${code} ${message}`);
              if (attempt >= 2 || !retryable) {
                if (!module.translation && !module.plan) run.failureKind = 'module-retrieval';
                throw error;
              }
              this.event(`模块检索遇到临时故障，正在自动重试（${attempt + 1}/2）：${message}`);
              await this.flush();
              await delay(250 * 2 ** attempt, undefined, { signal });
            }
          }
          signal.throwIfAborted();
          module.selectedCandidateId = module.selectedCandidateIds === undefined ? module.candidates[0]?.id : module.selectedCandidateIds[0];
          this.event(`找到 ${module.candidates.length} 个候选${module.candidates.length ? `，已自动选择 ${module.selectedCandidateIds?.length ?? 1} 份参考。` : '，将依据需求和目标契约直接生成。'}`);
          await this.flush(); signal.throwIfAborted();
        },
        generate: async index => {
          const module = modules[index]!;
          if (module.guidanceModules) {
            run.stage = 'generating'; this.event('将各模块的历史借鉴指南交给同一整仓 Translator。');
          } else {
            run.stage = 'analyzing'; this.event(`正在分析 ${module.name} 的接口映射与修改计划。`);
          }
          const result = await this.ports.generate(module, structuredClone(run), { signal, dispatchesDefects: Boolean(this.ports.defects),
            onCheckpoint: async () => { this.changed(); await this.flush(); },
            deferForProviders: plan => this.deferForProviders(module, plan, modules),
            onProgress: (stage, message) => { run.stage = stage; this.event(message); },
            onPlan: async plan => {
              module.plan = plan; run.stage = 'analyzing';
              this.changed(); await this.flush(); signal.throwIfAborted();
              run.stage = 'generating'; this.event(`开始生成与编译修复：${module.name}`);
            },
            onRun: result => {
              this.recordTranslation(module, result);
              const latest = result.events?.at(-1);
              if (latest) this.event(latest.message);
              else this.changed();
            },
          });
          signal.throwIfAborted(); this.recordTranslation(module, result);
          if (result.deferredForProviders && result.status === 'interrupted') {
            module.status = 'pending';
            this.event(`已暂存 ${module.name} 的依赖计划，先生成提供方：${pendingProviders(module).join('、')}`);
            await this.captureCheckpoint();
            return;
          }
          if (result.status !== 'completed') { module.status = 'failed'; throw new Error(result.error || `模块 ${module.name} 生成未完成：${result.status}`); }
          if (pendingProviders(module).length) module.pendingProviderReplay = true;
          module.status = 'completed';
          await this.captureCheckpoint(() => {
            if (this.ports.defects && module.moduleVerification) recordProjectDefect(run, module, module.moduleVerification, 'module');
            this.event(`模块已完成：${module.name}，改动 ${module.changedFiles?.length ?? 0} 个文件。`);
          });
          await replayReady();
        },
        prepareIntegration: () => {
          if (this.ports.proactiveIntegration && !run.modules.some(module => module.id === 'pipeline-integration')) {
            const first = run.modules[0]!;
            const integration: ProjectPipelineModule = { id: 'pipeline-integration', taskKind: 'project-integration', name: '项目 Integration',
              dependsOn: run.modules.map(module => module.id), status: 'running', candidates: [],
              target: { ...first.target, module: { ...first.target.module!, sourceFiles: [...new Set(run.modules.flatMap(module => module.target.module?.sourceFiles ?? []))] } } };
            run.modules.push(integration);
          }
          integrations = run.modules.filter(module => module.taskKind && module.status !== 'completed');
          return integrations.length;
        },
        integrate: index => this.generateIntegration(integrations[index]!, signal),
        startValidation: () => {
          delete run.currentModuleId; run.stage = 'verifying'; this.event('正在对完整输出项目执行编译与最终验证。');
        },
        validate: async () => {
          for (let round = 0; ; round++) {
            run.validation = await this.ports.validate(structuredClone(run), signal, message => this.event(message)); signal.throwIfAborted();
            (run.validationHistory ??= []).push(structuredClone(run.validation));
            if (!run.validation.protectedFilesUnchanged) throw new Error('固定验收文件发生变化，禁止发布输出。');
            const batches = modules.flatMap(module => module.verificationBatches ?? []);
            const frozenFailures = (run.validation.frozenSuites ?? []).flatMap(({ id, replay }) => {
              const batch = batches.find(item => item.id === id);
              const suite = batch?.retainedTests ?? batch?.moduleVerification?.testSuite;
              const held = deferredRepairCases(run, id, suite && suiteFingerprint(suite));
              return batch?.moduleVerification && replay.exitCode === 1 && replay.cases?.failed.some(test =>
                !held.includes(test) && !replay.testAuthoringFailures?.includes(test)) ? [{ batch, replay }] : [];
            });
            if (!this.ports.defects || !frozenFailures.length && !run.validation.modules?.some(report => report.verification.disposition === 'production-defect')) break;
            await this.captureCheckpoint(() => {
              for (const { batch, replay } of frozenFailures) recordProjectDefect(run, batch, batch.moduleVerification!, 'final', replay);
              for (const report of run.validation!.modules ?? []) {
                const module = modules.find(item => item.id === report.id);
                if (module) recordProjectDefect(run, module, report.verification, 'final');
              }
            });
            if (round >= 2 || !await this.repairDefects(signal)) {
              if (frozenFailures.length) throw new Error('整仓重放仍有批次断言失败，原 Translator 的返修记录已保留。');
              break;
            }
            this.event('已合入针对具体缺陷的修复，重新验收当前项目。');
          }
          if (run.configuration?.workflow === 'repository') {
            const { compilation, verification, frozenSuites } = run.validation;
            const unavailable = frozenSuites?.find(({ replay }) => !replay.success && !replay.cases?.failed.length);
            if (unavailable) throw new Error(`无法重放冻结套件 ${unavailable.id}：${unavailable.replay.diagnostics.join('\n') || unavailable.replay.output}`);
            if ([compilation, verification].some(check => check && !check.success && check.exitCode === null)) {
              throw new Error('验收命令未能执行：' + [compilation, verification].filter(check => check && check.exitCode === null).map(check => check!.output).join('\n'));
            }
            const retainedBlocked = run.validation.retainedTestBlockingFailures ?
              run.validation.retainedTestBlockingFailures.length > 0 : run.validation.retainedTests?.success === false;
            if (!compilation.success || verification?.success === false || retainedBlocked) return false;
            // Clearing a stale finding requires the same versioned witness to pass.
            for (const module of verificationSubjects(run)) {
              const report = module.moduleVerification;
              if (report?.disposition !== 'production-defect') continue;
              const suite = report.testSuite ?? module.retainedTests;
              const replay = frozenSuites?.find(item => item.id === module.id)?.replay;
              if (!passedFrozenWitness(report, suite, replay)) {
                const held = deferredRepairCases(run, module.id, suite && suiteFingerprint(suite));
                if (replay?.exitCode === 1 && replay.cases?.failed.length &&
                    replay.cases.failed.every(test => held.includes(test) || replay.testAuthoringFailures?.includes(test)) &&
                    held.length && run.validation.retainedTestBlockingFailures?.length === 0) continue;
                throw new Error('已报告的生产缺陷缺少通过的原始断言：' + (report.result?.issue?.description ?? module.name));
              }
            }
            return true;
          }
          if (run.validation.retainedTests && !run.validation.retainedTests.success) throw new Error('交付目录中的生成测试未通过，已保留代码、测试和诊断，禁止发布。');
          return run.validation.compilation.success && (!run.validation.verification || run.validation.verification.success);
        },
        repair: async attempt => {
          if (attempt >= 2) throw new Error('联合验收在集成修复后仍未通过，请查看报告中的实际诊断。');
          const files = [...new Set(run.modules.flatMap(module => module.target.module?.sourceFiles ?? []))];
          if (files.length > 128) throw new Error('联合验收未通过，项目修复范围超过 128 个文件；请细化项目范围后重试。');
          const first = run.modules[0]!;
          const repairNumber = 1 + Math.max(0, ...run.modules.map(module => Number(/^pipeline-integration-repair-(\d+)$/.exec(module.id)?.[1] ?? 0)));
          const repair: ProjectPipelineModule = { id: `pipeline-integration-repair-${repairNumber}`, taskKind: 'project-integration', name: `项目集成修复 ${repairNumber}`, dependsOn: run.modules.map(module => module.id),
            status: 'running', candidates: [], target: { ...first.target, id: `pipeline-integration-repair-${repairNumber}`, name: '完整项目集成修复',
              module: { ...first.target.module!, sourceFiles: files, dependsOn: [] } } };
          run.modules.push(repair); run.currentModuleId = repair.id; run.stage = 'analyzing';
          this.event(`联合验收未通过，开始第 ${attempt + 1} 次项目集成修复；固定测试和构建配置不可修改。`);
          const validation = run.validation!;
          repair.repairDiagnostics = run.configuration?.workflow === 'repository'
            ? [validation.compilation, validation.verification, validation.retainedTests].filter(check => check && !check.success)
              .map(check => [...check!.diagnostics.slice(0, 8), check!.output.slice(-3500)].join('\n')).join('\n').slice(0, 16000)
            : [validation.compilation.output, validation.verification?.output].filter(Boolean).join('\n').slice(-16000);
          await this.generateIntegration(repair, signal);
          delete run.currentModuleId; run.stage = 'verifying'; this.event('重新执行完整项目联合验收。');
        },
        publish: async () => {
          const validation = run.validation!;
          const finalModules = validation.modules;
          if (finalModules?.some(item => item.verification.disposition === 'production-defect')) throw new Error('最终模块验证仍发现生产代码缺陷，已保留输出和证据，禁止发布。');
          const expected = run.modules.filter(module => !module.taskKind);
          const allVerified = finalModules?.length === expected.length && expected.length > 0 && expected.every(module =>
            finalModules?.some(item => item.id === module.id && item.verification.sourceHash === validation.sourceHash && ['verified', 'not-applicable'].includes(item.verification.disposition)));
          const verifiedBehavior = finalModules?.some(({ verification }) => verification.disposition === 'verified' &&
            (!verification.publicEntries?.length || verification.result?.functions.some(target => target.executed)));
          const behaviorPassed = finalModules ? allVerified && (verifiedBehavior || validation.verification?.success)
            : validation.verification?.success || validation.frozenSuites?.some(({ replay }) => replay.success && replay.cases?.passed.length);
          const deferred = run.modules.flatMap(module => module.translation?.deferredIntegrationReview ?? []);
          for (const review of deferred) this.event(`集成检查待复验：${review.checks.join('、')}（${review.record}）`);
          const partial = !finalModules && run.configuration?.workflow === 'repository' && incompleteRepositoryVerification(run);
          if (partial) this.event('已执行的测试有独立记录，整仓 Verifier 仍有未覆盖或未完成的检查。');
          run.acceptance = deferred.length || partial ? 'unverified' : behaviorPassed ? 'behavior-verified' : 'compilation-only';
          this.event(run.acceptance === 'behavior-verified' ? '最终项目的配置验收门槛已通过；详细行为证据见报告。' : '项目编译通过；部分行为验证未完成或不可用，详见报告。');
          await this.flush(); signal.throwIfAborted();
          run.stage = 'publishing';
          if (await this.ports.sourceHash(run) !== validation.sourceHash) throw new Error('验收后的输出文件发生变化，请重新执行验证。');
          await this.saving; if (this.persistenceError) throw this.persistenceError;
          run.commit = await this.ports.publish(structuredClone(run), signal);
          run.status = 'completed'; run.stage = 'complete'; this.event('项目已在独立输出副本中原子提交；验收报告已生成。');
        },
      };
      // start/resume have always entered preparation before queued saves settle.
      // Let the first graph node adopt that operation without delaying its start.
      const preparation = steps.prepare();
      void preparation.catch(() => {}); // Observed by the graph, including early failures.
      const graph = createProjectPipelineGraph({ ...steps, prepare: () => preparation });
      // Finite module lists and the existing repair limit bound execution. Do not
      // add LangGraph's default step cap as a new project-size gate. Cancellation
      // stays with the operations above so finally cannot overtake a running child.
      await graph.invoke({}, { recursionLimit: Number.MAX_SAFE_INTEGER });
    } catch (cause) {
      run.status = signal.aborted ? 'cancelled' : 'failed';
      run.error = cause instanceof Error ? cause.message : String(cause);
      const module = run.modules.find(item => item.id === run.currentModuleId); if (module?.status === 'running') module.status = 'failed';
      this.event(run.error);
    } finally {
      try { await this.ports.finish?.(); } catch (error) { this.event(`运行资源清理失败：${error instanceof Error ? error.message : String(error)}`); }
      // Capture partial applied production writes after children have stopped.
      // A failed preflight must not bless externally changed bytes as a checkpoint.
      if (recoveryReady && !run.defectRepairs?.some(task => task.status === 'prepared')) try { await this.captureCheckpoint(); } catch (error) {
        run.status = 'failed'; run.error = `${run.error ? `${run.error}\n` : ''}断点保存失败：${error instanceof Error ? error.message : String(error)}`;
      }
      run.reportAvailable = true; this.changed(); await this.saving;
      if (this.persistenceError) { run.status = 'failed'; run.error = `运行记录持久化失败：${this.persistenceError.message}`; run.reportAvailable = false; this.ports.changed(structuredClone(run)); }
      this.executing = false;
    }
  }
}

function translationEvidence(run: WorkspaceTranslationRun): ProjectPipelineModule['translation'] {
  return structuredClone({ id: run.id, status: run.status, deferredForProviders: run.deferredForProviders, deferredIntegrationReview: run.deferredIntegrationReview, agent: run.agent, verificationRepairs: run.verificationRepairs, compilations: run.compilations, verification: run.verification, acceptance: run.acceptance, modelTurns: run.modelTurns, error: run.error, events: run.events, evidenceQueries: run.evidenceQueries });
}

function referenceSummary(module: ProjectPipelineModule): string {
  if (!module.guidanceModules) return module.candidates.find(candidate => candidate.id === module.selectedCandidateId)?.title ?? '按需求直接生成';
  const available = module.guidanceModules.filter(item => item.guide?.status === 'available').length;
  return `按模块分析，${available}/${module.guidanceModules.length} 个模块取得可用指南`;
}

function projectPipelineSummary(run: ProjectPipelineRun): string {
  const safe = (value: string) => value.replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  return `# RECAST 项目验收报告\n\n运行：${run.id}\n\n项目：${run.projectName || run.projectId}\n\n状态：${run.status} · ${run.acceptance}\n\n索引版本：${run.analysisRevision || '尚未固定'}\n\n输出提交：${run.commit || '尚未发布'}\n\n## 需求原文\n\n${run.requirement}\n\n## 需求与实现追溯\n\n下列模块均以完整需求文档为输入；模块覆盖不等同于每条需求的行为证明，最终行为结论以最终项目快照上的模块 Verifier 和已配置固定测试为准。\n\n| 模块 | 状态 | 历史参考 | 生成运行 | 修改文件 |\n| --- | --- | --- | --- | --- |\n${run.modules.map(module => `| ${safe(module.name)} | ${module.status} | ${safe(referenceSummary(module))} | ${module.translation?.id ?? '—'} | ${safe(module.changedFiles?.join('、') ?? '—')} |`).join('\n')}\n\n## 联合验收证据\n\n编译：${run.validation ? run.validation.compilation.success ? '通过' : '失败' : '未执行'}\n\n固定行为测试：${run.validation?.verification ? run.validation.verification.success ? '通过' : '失败' : '未配置 / 未执行'}\n\n保护文件：${run.validation ? run.validation.protectedFilesUnchanged ? '未变化' : '发生变化' : '未检查'}\n\n覆盖率：未采集，不能由编译成功或测试退出码推断。\n\n输出快照：${run.validation?.sourceHash ?? '—'}\n\n${run.validation ? '```text\n' + (run.validation.compilation.output + '\n' + (run.validation.verification?.output ?? '')).replaceAll('```', '~~~') + '\n```\n' : ''}\n\n## 工作轨迹\n\n${run.events.map(event => `- ${event.at} · ${event.stage}${event.moduleId ? ` / ${event.moduleId}` : ''} · ${safe(event.message)}`).join('\n')}\n\n${run.error ? `## 未完成原因\n\n${run.error}\n` : ''}`;
}

export function projectPipelineMarkdown(run: ProjectPipelineRun): string {
  const fenced = (value: unknown) => '```text\n' + (typeof value === 'string' ? value : JSON.stringify(value, null, 2)).replaceAll('```', '~~~') + '\n```\n';
  const details = run.modules.map(module => {
    const candidates = module.candidates.filter(candidate => module.selectedCandidateIds?.includes(candidate.id) ?? (candidate.id === module.selectedCandidateId));
    const checks = module.translation?.compilations ?? [];
    return `\n### ${module.name.replace(/[\r\n]/g, ' ')}\n\n`
      + '文件范围与依赖：\n\n' + fenced({ files: module.target.module?.sourceFiles ?? [], dependsOn: module.dependsOn,
        generationPrerequisites: module.generationPrerequisites, providerChecks: module.providerChecks, pendingProviderReplay: module.pendingProviderReplay })
      + (module.guidanceModules ? '\n各模块历史借鉴指南：\n\n' + fenced(module.guidanceModules.map(unit => ({
        module: unit.name, files: unit.target.module?.sourceFiles, candidates: unit.candidateCount,
        selection: unit.referenceSelection, guide: unit.guide ?? '分析待完成',
      }))) : '\n历史参考追溯：\n\n' + fenced(candidates.length ? candidates.map(candidate => ({ repository: candidate.repository, candidateId: candidate.id, path: candidate.path,
        repositoryId: candidate.sourceModule?.repositoryId, analysisRevision: candidate.sourceModule?.analysisRevision, projectId: candidate.sourceModule?.projectId, moduleId: candidate.sourceModule?.moduleId })) : '按需求与目标上下文直接生成')
      + '\n自动参考选择：\n\n' + fenced(module.referenceSelection ?? '无历史参考'))
      + (module.contractTestDraft?.clarifications?.length ? '\n契约待澄清：\n\n' + fenced(module.contractTestDraft.clarifications) : '')
      + (module.verificationBatches ? '\n各批次验证记录：\n\n' + fenced(module.verificationBatches.map(batch => ({
        id: batch.id, module: batch.originalModuleId, subject: batch.name, scenarios: batch.contractTestDraft?.scenarios,
        clarifications: batch.contractTestDraft?.clarifications,
        disposition: batch.moduleVerification?.disposition, suite: batch.retainedTests ?? batch.moduleVerification?.testSuite,
        replay: run.validation?.frozenSuites?.find(suite => suite.id === batch.id)?.replay,
      }))) : '\n模块 Verifier 证据（生成阶段）：\n\n' + fenced(module.moduleVerification ?? '未执行'))
      + (module.verificationBatches ? '' : '\n最终模块 Verifier：\n\n' + fenced(run.validation?.modules?.find(item => item.id === module.id)?.verification ?? '未执行 / 不适用')
        + '\n随项目交付的测试与运行入口：\n\n' + fenced(run.validation?.modules?.find(item => item.id === module.id)?.verification.testSuite ?? module.retainedTests ?? module.moduleVerification?.testSuite ?? '无生成测试'))
      + '\nCodex 与 Integration 运行证据：\n\n' + fenced(module.translation?.agent ?? '未执行')
      + '\n修改计划：\n\n' + fenced(module.plan ?? '未生成计划')
      + '\n实际编译检查：\n\n' + (checks.length ? checks.map(check => fenced({ command: check.command, success: check.success, exitCode: check.exitCode, durationMs: check.durationMs, output: check.output, diagnostics: check.diagnostics })).join('\n') : '未执行\n')
      + '\n生成运行事件：\n\n' + fenced(module.translation?.events ?? [])
      + '\n按需历史查询：\n\n' + fenced(module.translation?.evidenceQueries ?? [])
      + (module.repairReplays?.length ? '\n返修前后固定测试的重放记录：\n\n' + fenced(module.repairReplays) : '')
      + '\n重试前的模块记录：\n\n' + fenced(module.attemptHistory ?? []);
  }).join('\n');
  return projectPipelineSummary(run) + '\n## 交付测试重放\n\n' + fenced(run.validation?.retainedTests ?? '无生成测试 / 未执行')
    + '\n项目根目录执行：`node .recast-tests/run.cjs`；各模块目录的 manifest.json 记录测试文件、内容指纹与生成时状态。\n'
    + (run.defectRepairs?.length ? '\n## 生产缺陷返修记录\n\n' + fenced(run.defectRepairs) : '')
    + '\n## 联合验收尝试历史\n\n' + fenced(run.validationHistory ?? []) + '\n## 模块详细证据\n' + details;
}
