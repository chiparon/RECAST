import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModuleProtocol, SearchCandidate, WorkspaceHistoryView } from '@forexplore/contracts';
import { buildModuleFunctionMapping, discoverExecutableFunctions, expandClassLevelFunctions } from '../../../scripts/module-function-mapping';
import { checkPythonEntries, type PublicEntryCheck } from '../../../services/translation-verifier/src/host/testing/python-entries';
import { contractPublicDeclarations } from './project-contract-test-draft';
import type { FunctionGroupVerificationInput, RequirementFunctionGroupVerificationInput, FunctionGroupVerificationResult } from '../../../services/translation-verifier/src/types';
import type { ProjectPipelineModule, ProjectVerifierBudget } from './project-pipeline-types';
import type { ContractTestDraft, PreparedTestSources, TestRetention, RetainedTestSuite, VerificationFunction, VerificationTestEvidence } from '../../../services/translation-verifier/src/types';
import { contractCallEvidence } from '../../../services/translation-verifier/src/host/verification/contract-call';

// Match the extension's existing runtime bridges: backend implementations are bundled,
// while their independent TypeScript projects retain their own compiler options.
export interface PipelineModel { apiKey: string; apiBase: string; model: string }
export interface PipelineModuleVerification {
  /** The failing caller's owning dependency will be checked after assembly. */
  deferredToModuleId?: string;
  /** Historical generation evidence after an accepted production repair. */
  supersededByRepairId?: string;
  /** A reproduced entry failure deferred the ordinary behavioral run. */
  awaitingBehaviorAfterEntryRepair?: boolean;
  disposition: 'verified' | 'not-applicable' | 'production-defect' | 'test-environment' | 'agent-uncertain';
  mode: 'requirement' | 'translation-fidelity';
  result?: FunctionGroupVerificationResult;
  attempts: FunctionGroupVerificationResult[];
  /** The complete assembled project hash, not just the module's owned files. */
  sourceHash?: string;
  testSuite?: RetainedTestSuite;
  /** Import/registration results are separate from behavioral test coverage. */
  publicEntries?: PublicEntryCheck[];
  uncheckedFiles?: string[];
  uncheckedBehaviors?: string[];
}

/** Bounded Agent work metadata the extension is allowed to forward to its output log. */
type VerifierWorkEvent = {
  event: string;
  turn?: number;
  status?: string;
  outcome?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  toolCallCount?: number;
  messageCount?: number;
};

type FunctionGroupVerifier = (
  input: FunctionGroupVerificationInput | RequirementFunctionGroupVerificationInput,
  strategy: 'single-agent-function-group' | 'requirement-function-group',
  phase: 'verify',
) => Promise<FunctionGroupVerificationResult>;

/** Options the extension passes to the LangChain function-group Host. */
type VerifierHostOptions = {
  model: unknown;
  contractTestDraft?: ContractTestDraft;
  frozenContractTests?: boolean;
  repositoryContractSuite?: boolean;
  preparedTestSources?: PreparedTestSources;
  contractPublicDeclarations?: string[];
  contractPublicRequirement?: string;
  allowPartialTargetEvidence?: boolean;
  behaviorBatch?: boolean;
  handoffReproducedFailures?: boolean;
  limits?: { maxDurationMs: number; maxTurns: number; maxToolCalls: number; maxContextCharacters: number; maxResponseCharacters: number };
  maxFeedbackRounds?: number;
  pythonInterpreter?: string;
  retainTests?: TestRetention;
  signal: AbortSignal;
  workLogger(event: VerifierWorkEvent): void;
};

/**
 * Load the LangChain verification path. The extension builds the framework chat
 * model and function-group Host here; it no longer constructs the retired model
 * protocol client or the retired Agent loop, and there is no fallback to them.
 *
 * These three boundary declarations mirror the verifier project's own exports.
 * The verifier keeps its own compiler settings, so the extension declares the
 * call contract at the boundary instead of type-checking that project inline.
 */
function requireVerifierRuntime(): {
  createTranslationVerifierChatModel(options: PipelineModel & { maxOutputTokens: number; onOutputLimitRetry?: (attempt: number, maxRetries: number) => void }): unknown;
  createLangChainFunctionGroupAgentHost(options: VerifierHostOptions): unknown;
  createFunctionGroupVerifier(host: unknown): FunctionGroupVerifier;
} {
  return {
    createTranslationVerifierChatModel: (require('../../../services/translation-verifier/src/host/agent/chat-model') as {
      createTranslationVerifierChatModel(options: PipelineModel & { maxOutputTokens: number; onOutputLimitRetry?: (attempt: number, maxRetries: number) => void }): unknown;
    }).createTranslationVerifierChatModel,
    createLangChainFunctionGroupAgentHost: (require('../../../services/translation-verifier/src/host/agent/langchain-runtime') as {
      createLangChainFunctionGroupAgentHost(options: VerifierHostOptions): unknown;
    }).createLangChainFunctionGroupAgentHost,
    createFunctionGroupVerifier: (require('../../../services/translation-verifier/src/function-group-verify') as {
      createFunctionGroupVerifier(host: unknown): FunctionGroupVerifier;
    }).createFunctionGroupVerifier,
  };
}

/**
 * Route between translation-fidelity and requirement verification from the
 * mapping's own confidence: a complete, single-source-language mapping is
 * trustworthy enough to compare against the historical source.
 */
export function selectVerificationMode(input: {
  historyView?: WorkspaceHistoryView;
  candidates: readonly SearchCandidate[];
  mapping: { functions: readonly unknown[]; unmatchedFunctions: readonly unknown[] };
}): 'translation-fidelity' | 'requirement' {
  const trusted = Boolean(input.historyView && input.mapping.functions.length && !input.mapping.unmatchedFunctions.length &&
    input.candidates.every(candidate => candidate.language === input.candidates[0]?.language));
  return trusted ? 'translation-fidelity' : 'requirement';
}

/**
 * Map the Host's bounded work events onto user-visible log lines. An Agent
 * invocation ending is not a verification result, so completion, Host
 * revalidation, feedback continuation and the final outcome stay distinct.
 */
export function verifierWorkLogMessage(event: VerifierWorkEvent): string | undefined {
  const round = event.turn === undefined ? '' : `（第 ${event.turn} 轮）`;
  switch (event.event) {
    case 'contract-tests.replayed': return `Verifier：已在写回代码上重放首批契约测试，执行 ${event.toolCallCount ?? 0} 项（${event.status ?? '未知'}）。`;
    case 'run.started': return 'Verifier：验证运行开始';
    case 'agent.invocation.completed':
      if (event.outcome === 'replay-failure') return `Verifier：已发现失败用例${round}，宿主将独立重跑整套测试。`;
      return `Verifier：Agent 调用完成${round}，候选结论 ${event.status ?? '缺失'}，等待 Host 复验`;
    case 'host.revalidation.completed': {
      const tests = event.toolCallCount === undefined ? '' : `，执行 ${event.toolCallCount} 个测试`;
      const exit = event.exitCode === undefined || event.exitCode === null ? '' : `，退出码 ${event.exitCode}`;
      const verdict = event.outcome === 'handoff-failure' ? '已复现失败，交给原 Translator 修复' :
        event.outcome === 'accepted' ? '接受候选结论' : '需要追加反馈';
      return `Verifier：Host 复验${round}（${event.status ?? 'unknown'}${tests}${exit}）：${verdict}`;
    }
    case 'agent.feedback.appended':
      return `Verifier：向同一 Agent 追加反馈${round}（${event.messageCount ?? 0} 项）`;
    case 'test-change-review.started': return 'Verifier：正在检查失败测试的修改是否保留需求断言';
    case 'test-change-review.completed':
      return event.outcome === 'accepted' ? 'Verifier：测试纠错检查通过' : 'Verifier：测试纠错仍有未确认的失败证据';
    case 'run.completed': return `Verifier：验证运行完成，结论 ${event.outcome ?? 'unknown'}`;
    case 'run.failed': return 'Verifier：验证运行失败';
    default: return undefined;
  }
}

/**
 * Classify a failed verification run into the existing upstream buckets. Budget,
 * limit and context failures are unfinished runs, not production defects;
 * framework/model failures stay distinct from a broken test environment.
 */
export function classifyVerifierError(error: unknown): {
  reason: 'agent-timeout' | 'model-failure' | 'test-environment-failure';
  issueKind: 'unknown' | 'environment';
} {
  const failure = error as { reason?: unknown; message?: unknown } | undefined;
  const declared = typeof failure?.reason === 'string' ? failure.reason.toLowerCase() : '';
  if (declared === 'test-environment-failure') return { reason: 'test-environment-failure', issueKind: 'environment' };
  const description = `${declared} ${typeof failure?.message === 'string' ? failure.message : String(error)}`;
  if (declared === 'budget' || declared === 'context' ||
    /budget|exhausted|limit (?:exceeded|reached)|timeout|timed out/i.test(description)) {
    return { reason: 'agent-timeout', issueKind: 'unknown' };
  }
  if (declared === 'model' ||
    /\bmodel (?:request|call|failure|provider|response)|\bcompletion (?:request|failed)|api key|unauthor|rate limit|context length/i.test(description)) {
    return { reason: 'model-failure', issueKind: 'unknown' };
  }
  return { reason: 'test-environment-failure', issueKind: 'environment' };
}

export function verifierDisposition(result: FunctionGroupVerificationResult): PipelineModuleVerification['disposition'] {
  if (result.status === 'success') return result.testEvidence?.failures.some(item => item.status === 'unresolved') ? 'agent-uncertain' : 'verified';
  if (result.issue?.kind === 'test' || result.issue?.kind === 'environment' || ['test-environment-failure', 'coverage-unavailable'].includes(result.reason ?? '')) return 'test-environment';
  if (result.issue?.kind === 'unknown' || ['agent-timeout', 'model-failure', 'mapping-invalid'].includes(result.reason ?? '')) return 'agent-uncertain';
  return 'production-defect';
}

const behaviorName = (target: VerificationFunction) => (target.signature ?? target.name).split('(')[0]!;
const behaviorKey = (target: VerificationFunction) => target.path + '#' + (target.signature ?? target.name);
const words = (text: string) => new Set(text.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []);
const publicBehaviorTargetLimit = 12;

/** Only source-discovered callables can become coverage targets. Package
 * bindings and indexed exports distinguish public calls from internal helpers. */
export function selectPublicBehaviorTargets(
  discovered: readonly VerificationFunction[], module: ProjectPipelineModule, requirement: string,
  publicEntries: readonly PublicEntryCheck[], draft?: ContractTestDraft,
): VerificationFunction[] {
  return planPublicBehavior(discovered, module, requirement, publicEntries, draft).selected;
}

function planPublicBehavior(
  discovered: readonly VerificationFunction[], module: ProjectPipelineModule, requirement: string,
  publicEntries: readonly PublicEntryCheck[], draft?: ContractTestDraft,
) {
  const contract = words(requirement);
  const commandNames = new Set(requirement.split(/[^\p{L}\p{N}_$-]+/u));
  const declarations = new Set((module.publicDeclarations ?? []).flatMap(declaration => {
    const [file, name] = declaration.split(' · ');
    return file && name ? [file + '#' + name] : [];
  }));
  const callEvidence = contractCallEvidence(contractPublicDeclarations(module.target, module.publicDeclarations), requirement);
  const owners = new Map<string, { id: string; coreApis: Set<string> }>();
  for (const unit of module.guidanceModules ?? []) {
    const coreApis = words((unit.target.module?.coreApis ?? []).join('\n'));
    for (const path of unit.target.module?.sourceFiles ?? []) if (!owners.has(path)) owners.set(path, { id: unit.id, coreApis });
  }
  const coreApis = words((module.target.module?.coreApis ?? []).join('\n'));
  const pythonImports = [...requirement.matchAll(/^[ \t]*from[ \t]+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)[ \t]+import[ \t]+([^\r\n#]+)/gm)]
    .map(([, source, names]) => ({ path: source!.replaceAll('.', '/'), names: words(names!.replace(/\bas\s+\w+/g, '')) }));
  const draftCalls = new Set(draft?.bindingVersion === 1 ? draft.scenarios
    .filter(scenario => requirement.includes(scenario.requirementQuote) && callEvidence.supportsInput(scenario.input))
    .flatMap(scenario => [...words(scenario.input)]) : []);
  const ranked = discovered.flatMap(target => {
    const qualified = behaviorName(target), owner = qualified.split('.').at(-2);
    const constructor = target.name === '__init__' || target.name === 'constructor';
    const name = constructor ? owner ?? target.name : target.name;
    const own = declarations.has(target.path + '#' + qualified) ||
      !!owner && declarations.has(target.path + '#' + qualified.slice(0, qualified.lastIndexOf('.')));
    const command = publicEntries.find(entry => entry.kind === 'command' && entry.status === 'passed' &&
      entry.path === target.path && entry.target === qualified);
    const binding = publicEntries.some(entry => {
      if (entry.status !== 'passed' || entry.kind !== 'export') return false;
      if (entry.name !== name && entry.name !== owner) return false;
      if (entry.path === target.path) return true;
      const packageDirectory = entry.path.replace(/__init__\.py$/, '');
      return packageDirectory !== entry.path && target.path.startsWith(packageDirectory) &&
        discovered.filter(other => other.path.startsWith(packageDirectory) && behaviorName(other) === qualified).length === 1;
    });
    const publicImport = target.path.endsWith('.py') && pythonImports.some(entry =>
      (('/' + target.path).endsWith('/' + entry.path + '.py') || ('/' + target.path).endsWith('/' + entry.path + '/__init__.py')) &&
      (entry.names.has(name) || !!owner && entry.names.has(owner)));
    const indexNames = owners.get(target.path)?.coreApis ?? coreApis;
    const indexedApi = indexNames.has(name) || !!owner && indexNames.has(owner);
    if (!own && !binding && !command && !publicImport && !indexedApi) return [];
    const namedInContract = contract.has(name);
    const documented = publicImport || namedInContract || !!owner && contract.has(owner) || !!command && commandNames.has(command.name);
    const boundDraft = draftCalls.has(name);
    return [{ target, documented: boundDraft || documented,
      score: (boundDraft ? 16 : 0) + (publicImport ? 8 : 0) + (namedInContract ? 4 : documented ? 2 : 0) + (binding || command ? 1 : 0) }];
  }).sort((a, b) => b.score - a.score);
  const pathsWithContract = new Set(ranked.filter(item => item.documented).map(item => item.target.path));
  const groups = new Map<string, typeof ranked>();
  for (const item of ranked) {
    const path = item.target.path;
    if (!item.documented && pathsWithContract.has(path)) continue;
    const id = owners.get(path)?.id ?? path;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(item);
  }
  const selected: VerificationFunction[] = [];
  const fileCounts = new Map<string, number>();
  const names = new Set<string>();
  while (groups.size && selected.length < publicBehaviorTargetLimit) {
    for (const [id, group] of groups) {
      // Rotate original modules, then prefer a previously untested file in
      // each module. Rank by public contract evidence within that constraint.
      group.sort((a, b) => (fileCounts.get(a.target.path) ?? 0) - (fileCounts.get(b.target.path) ?? 0) || b.score - a.score);
      const item = group.shift()!;
      if (!group.length) groups.delete(id);
      const { target, documented } = item;
      const count = fileCounts.get(target.path) ?? 0;
      const name = behaviorKey(target);
      if (names.has(name) || !documented && count) continue;
      selected.push(target);
      names.add(name);
      fileCounts.set(target.path, count + 1);
      if (selected.length === publicBehaviorTargetLimit) break;
    }
  }
  return { selected, eligible: ranked.map(item => item.target) };
}

/** The same function mapping and LangChain function-group Host used by the offline pipeline. */
export async function verifyPipelineModule(input: {
  root: string; module: ProjectPipelineModule; requirement: string; model: PipelineModel;
  candidates: SearchCandidate[]; historyView?: WorkspaceHistoryView; protocol?: ModuleProtocol;
  signal: AbortSignal; previous?: PipelineModuleVerification; log(message: string): void;
  budget?: ProjectVerifierBudget;
  pythonInterpreter?: string;
  retainTests?: TestRetention;
  contractTestDraft?: ContractTestDraft;
  frozenContractTests?: boolean;
  repositoryContractSuite?: boolean;
  preparedTestSources?: PreparedTestSources;
  contractPublicRequirement?: string;
  publicContractDocuments?: ReadonlyArray<{ path: string; text: string }>;
  testEvidence?: VerificationTestEvidence;
  publicBehavior?: boolean;
  behaviorBatch?: boolean;
}): Promise<PipelineModuleVerification> {
  input.signal.throwIfAborted();
  const files = [...new Set([...(input.module.target.module?.sourceFiles ?? []), ...(input.module.changedFiles ?? [])])];
  const contents = Object.fromEntries(await Promise.all(files.map(async file => [file, await readFile(join(input.root, file), 'utf8')])));
  const sourceModules = input.candidates.flatMap(candidate => {
    const source = candidate.sourceModule; if (!source) return [];
    const view = input.historyView?.candidates?.find(view => view.repositoryId === source.repositoryId && view.analysisRevision === source.analysisRevision && view.moduleId === source.moduleId);
    return [{ sourceFiles: (source.sourceFiles ?? []).map(file => view?.prefix ? `${view.prefix}/${file}` : file).filter(file => input.historyView?.files.includes(file)), coreApis: source.coreApis ?? [] }];
  });
  const discovered = discoverExecutableFunctions(contents);
  const mapping = input.publicBehavior ? undefined : buildModuleFunctionMapping({ id: input.module.id, name: input.module.name, kind: 'feature', description: input.module.name, dependsOn: [], evidenceIds: [], symbolKeys: [], sourceFiles: files, coreApis: input.module.target.module?.coreApis ?? [] },
    { sourceFiles: sourceModules.flatMap(module => module.sourceFiles), coreApis: sourceModules.flatMap(module => module.coreApis) }, contents, discovered.length ? discovered : undefined);
  if (mapping) mapping.unmatchedFunctions = expandClassLevelFunctions(mapping.unmatchedFunctions, file => contents[file]);
  const mode = mapping ? selectVerificationMode({ historyView: input.historyView, candidates: input.candidates, mapping }) : 'requirement';
  const fidelity = mode === 'translation-fidelity';
  const attempts = [...(input.previous?.attempts ?? [])];
  if (input.frozenContractTests && !input.contractTestDraft?.files.length) {
    input.log('独立 Verifier 未交付可执行测试，公开行为仍待验证。');
    return { mode, attempts, disposition: 'agent-uncertain' };
  }
  input.signal.throwIfAborted();
  let publicEntries: PublicEntryCheck[] = [];
  let entryInspectionFailed = false;
  const pythonFiles = files.filter(file => file.endsWith('.py'));
  const publicSpecification = input.publicContractDocuments?.length
    ? [input.requirement, ...input.publicContractDocuments.map(document => `# ${document.path}\n\n${document.text}`)].join('\n\n')
    : input.contractPublicRequirement ?? input.requirement;
  if (pythonFiles.length) {
    try { publicEntries = await checkPythonEntries(input.root, pythonFiles, input.previous?.publicEntries ?? [], input.pythonInterpreter, input.signal,
      input.publicBehavior ? publicSpecification : undefined); }
    catch (error) {
      input.signal.throwIfAborted();
      input.log(`公开入口检查未完成：${error instanceof Error ? error.message : String(error)}`);
      entryInspectionFailed = true;
    }
  }
  const publicPlan = mapping ? undefined
    : planPublicBehavior(discovered, input.module, publicSpecification, publicEntries, input.contractTestDraft);
  let functions = mapping ? [...mapping.unmatchedFunctions, ...mapping.functions.map(item => item.target)] : publicPlan!.selected;
  if (input.behaviorBatch && publicPlan && input.contractTestDraft?.scenarios.length) {
    const calls = words(input.contractTestDraft.scenarios.map(s => s.input + '\n' + s.requirementQuote).join('\n'));
    const named = publicPlan.eligible.filter(target => calls.has(target.name) || behaviorName(target).split('.').some(part => calls.has(part)));
    if (named.length) functions = named.slice(0, publicBehaviorTargetLimit);
  }
  const coveredFiles = new Set([...functions.map(item => item.path), ...publicEntries.map(entry => entry.path), ...(mapping?.nonExecutableFunctions ?? []).map(item => item.path)]);
  const uncheckedFiles = files.filter(file => !coveredFiles.has(file) || entryInspectionFailed && pythonFiles.includes(file));
  const behaviorScope = (result?: FunctionGroupVerificationResult) => {
    const executed = result?.functions.filter(item => item.executed && item.status === 'passed').map(item => item.target) ?? [];
    const executedFiles = new Set(executed.map(item => item.path));
    const executedNames = new Set(executed.map(behaviorKey));
    return { publicEntries, uncheckedFiles: files.filter(file => !executedFiles.has(file)),
      uncheckedBehaviors: discovered.map(behaviorKey).filter(name => !executedNames.has(name)) };
  };
  const scope = input.publicBehavior ? behaviorScope() : { publicEntries, uncheckedFiles };
  const missing = (!input.publicBehavior && uncheckedFiles.length > 0) || entryInspectionFailed || publicEntries.some(entry => entry.status === 'unverified');
  if (publicPlan) input.log(`公开行为需求验证抽样 ${functions.length}/${publicPlan.eligible.length} 个调用目标，涉及 ${new Set(functions.map(item => item.path)).size} 个文件。`);
  else if (uncheckedFiles.length) input.log(`未覆盖的源文件：${uncheckedFiles.join('、')}`);
  for (const entry of publicEntries) input.log(`公开入口 ${entry.path}#${entry.name}（${entry.kind}）：${entry.status}${entry.detail ? ' '+entry.detail : ''}`);
  const previousEvidence = input.testEvidence ?? input.previous?.result?.testEvidence;
  if (!input.frozenContractTests && publicPlan && input.retainTests && publicEntries.some(entry => entry.source === 'public-requirement' && entry.status === 'unverified')) {
    try {
      const { capturePythonExportWitness } = require('../../../services/translation-verifier/src/host/testing/python-export-witness') as {
        capturePythonExportWitness(options: {
          root: string; entries: PublicEntryCheck[]; ownedPaths: readonly string[]; retention: TestRetention; interpreter?: string;
          signal: AbortSignal; previousEvidence?: VerificationTestEvidence;
        }): Promise<FunctionGroupVerificationResult | undefined>;
      };
      const result = await capturePythonExportWitness({ root: input.root, entries: publicEntries,
        ownedPaths: input.module.target.module?.sourceFiles ?? [], retention: input.retainTests,
        interpreter: input.pythonInterpreter, signal: input.signal, previousEvidence });
      input.signal.throwIfAborted();
      if (result) return { mode, result, attempts: [...attempts, result], ...scope,
        awaitingBehaviorAfterEntryRepair: true, disposition: 'production-defect' };
    } catch (error) {
      input.signal.throwIfAborted();
      input.log(`公开入口失败未能在独立测试中重放：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const draftWithoutTarget = !functions.length && !!(input.contractTestDraft?.files.length || input.contractTestDraft?.scenarios.length);
  if (draftWithoutTarget) input.log('首批契约场景没有可绑定的行为入口，尚未验证。');
  if (!functions.length) return { mode, attempts, ...scope, disposition: input.publicBehavior || missing || draftWithoutTarget ? 'agent-uncertain' : publicEntries.length ? 'verified'
    : mapping?.nonExecutableFunctions.length ? 'not-applicable' : 'agent-uncertain' };
  const runtime = requireVerifierRuntime();
  const host = runtime.createLangChainFunctionGroupAgentHost({
    model: runtime.createTranslationVerifierChatModel({ ...input.model, maxOutputTokens: 16_384,
      onOutputLimitRetry: (attempt, maxRetries) => input.log(`Verifier 单次输出达到 Token 上限，已丢弃不完整回复，正在小步重试（${attempt}/${maxRetries}）`),
    }),
    retainTests: input.retainTests,
    contractTestDraft: input.contractTestDraft,
    frozenContractTests: input.frozenContractTests,
    repositoryContractSuite: input.repositoryContractSuite,
    preparedTestSources: input.preparedTestSources,
    contractPublicDeclarations: contractPublicDeclarations(input.module.target, input.module.publicDeclarations),
    contractPublicRequirement: input.contractPublicRequirement,
    allowPartialTargetEvidence: input.publicBehavior,
    behaviorBatch: input.behaviorBatch,
    handoffReproducedFailures: input.publicBehavior,
    pythonInterpreter: input.pythonInterpreter,
    limits: { maxDurationMs: input.budget?.maxDurationMs ?? 30 * 60_000, maxTurns: 96, maxToolCalls: 640,
      maxContextCharacters: 3_000_000, maxResponseCharacters: 2_200_000 },
    maxFeedbackRounds: input.budget?.maxFeedbackRounds ?? 8,
    signal: input.signal,
    workLogger: (event: VerifierWorkEvent) => { const message = verifierWorkLogMessage(event); if (message) input.log(message); },
  });
  const requirement = input.publicBehavior ? [
    input.requirement,
    ...(input.behaviorBatch ? [
      'Verification assignment: ' + input.module.name + ' (' + files.join(', ') + ').',
      'Exercise the assigned public behavior with a concrete input or sequence and check its caller-visible outcome. Follow real collaborators when the requirement specifies a sequence. Write the relevant assertions before running the new tests.',
      'For an assigned scenario, use the public contract to decide which distinct inputs or caller-visible outcomes need assertions. Where applicable, cover ordinary behavior, boundaries, errors, and state transitions within the assigned scenario. Use enough examples to distinguish these outcomes and avoid inputs that only repeat a proven rule. Leave independently assigned behaviors to their own batches.',
      ...(input.contractTestDraft?.scenarios.length ? input.contractTestDraft.scenarios.map(s =>
        JSON.stringify({ proposedCall: s.input, expected: s.expected, publicPassage: s.requirementQuote })) :
        ['Use the published requirements to select distinct behaviors in this scope, including specified state changes and error cases.',
          publicSpecification.slice(input.requirement.length, input.requirement.length + 8000)]),
    ] : []),
    'Verify each selected behavior through a normal public import, public method, or documented command.',
    'Start with bound contract examples and consult the published specification for other targets. Name the public expectation the test exercises.',
    'Assert the public contract’s supported returned value, state change, error, user-visible output, or property of the outcome. Use an explicit edge case when the contract describes one.',
    'Import, registration, type-only assertions, and invoking a function for coverage alone do not verify behavior.',
    'Do not infer expected results from the candidate or replace unsupported assertions with smoke checks.',
    'If a selected target has no public oracle, the Host can accept an uncertain result after the entire meaningful test suite passes. Name the unsupported expectation even when that target has no execution evidence.',
    'The selected targets are a sample of public behavior.',
    ...publicEntries.map(entry => `${entry.kind} ${entry.name} (${entry.path})`),
  ].join('\n') : input.requirement;
  const common = { schemaVersion: '3.1' as const, targetLanguage: input.module.target.language,
    targetProjectPath: input.root, requirement, moduleProtocol: input.protocol,
    ...(previousEvidence ? { testEvidence: previousEvidence } : {}) };
  let result: FunctionGroupVerificationResult;
  try {
    result = await runtime.createFunctionGroupVerifier(host)(fidelity ? {
      ...common, sourceLanguage: input.candidates[0]!.language, sourceProjectPath: join(input.historyView!.root, 'source'), functions: mapping!.functions,
    } : { ...common, mode: 'requirement', sourceLanguage: input.module.target.language, functions: functions.map(target => ({ target })) },
    fidelity ? 'single-agent-function-group' : 'requirement-function-group', 'verify');
  } catch (error) {
    input.signal.throwIfAborted();
    const description = error instanceof Error ? error.message : String(error);
    const { reason, issueKind } = classifyVerifierError(error);
    const testEvidence = (error as { testEvidence?: FunctionGroupVerificationResult['testEvidence'] })?.testEvidence ?? common.testEvidence;
    result = { status: 'failure', reason, issue: { kind: issueKind, description },
      ...(testEvidence ? { testEvidence } : {}), functions: functions.map(target => ({ target, status: 'unverified', executed: false, lineCoverage: null, branchCoverage: null, reason })) };
  }
  input.signal.throwIfAborted();
  if (result.reason === 'test-environment-failure' && result.issue?.description) {
    input.log('Verifier：验证环境未就绪：' + result.issue.description);
  }
  attempts.push(result);
  const disposition = verifierDisposition(result);
  const finalScope = publicPlan ? behaviorScope(result) : scope;
  const checked = new Set(result.functions.filter(item => item.executed && item.status === 'passed').map(item => behaviorKey(item.target)));
  const uncheckedProductionFiles = new Set(finalScope.uncheckedFiles);
  const assigned = input.behaviorBatch ? functions : publicPlan?.eligible;
  const uncheckedCallables = assigned?.filter(target => !checked.has(behaviorKey(target))).length ?? 0;
  const uncheckedExecutableFiles = publicPlan ? new Set(discovered.filter(item => uncheckedProductionFiles.has(item.path)).map(item => item.path)).size : 0;
  const incomplete = uncheckedCallables > 0 || uncheckedExecutableFiles > 0;
  if (incomplete) input.log(`公开行为验收仍未完成：${uncheckedCallables} 个公开调用缺少通过证据，${uncheckedExecutableFiles} 个含可执行行为的文件未获通过证据。`);
  return { mode, result, attempts, ...finalScope,
    disposition: disposition === 'verified' && !input.repositoryContractSuite && (missing || incomplete) ? 'agent-uncertain' : disposition };
}
