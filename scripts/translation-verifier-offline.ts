/**
 * Offline verifier wiring shared by the module pipeline, completed-project
 * verification and the protocol handoff probe.
 *
 * These helpers are pure: importing them never builds a model, reaches a
 * provider or starts a pipeline, so the deterministic script tests exercise
 * the same mapping the real callers use.
 */
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentTask } from '../services/translation-verifier/src/host/agent/task.js';
import { messageText } from '../services/translation-verifier/src/host/agent/messages.js';
import type { TestWriteReceipt } from '../services/translation-verifier/src/host/tools/write-target-test.js';
import { assertTestPath, relativePath, resolveSafePath } from '../services/translation-verifier/src/host/tools/project-files.js';
import type { TranslationVerifierChatModelOptions } from '../services/translation-verifier/src/host/agent/chat-model.js';
import type { AgentTraceEvent } from '../services/translation-verifier/src/host/logging/trace-log.js';
import type { FunctionGroupTestRun } from '../services/translation-verifier/src/host/tools/common.js';
import { createTranslationVerifierChatModel } from '../services/translation-verifier/src/host/agent/chat-model.js';
import { contractPublicDeclarations, draftContractTests, type ContractTestDraftInput } from '../apps/vscode-extension/src/project-contract-test-draft.js';
import { contractDraftRequirement } from '../apps/vscode-extension/src/project-contract-requirements.js';
import { previewContractTestEnvironment } from '../services/translation-verifier/src/host/testing/test-environment.js';
import type {
  ContractTestDraft,
  FunctionGroupVerificationInput,
  RequirementFunctionGroupVerificationInput,
} from '../services/translation-verifier/src/types.js';

export type DraftRollbackRecord = { path: string; archive?: string; lastHostContent?: string };

/** Keep the original inode and its contents reviewable even if an editor races the move. */
async function archiveRolledBackDraft(root: string, file: TestWriteReceipt, snapshot?: string): Promise<DraftRollbackRecord> {
  const preserved = { path: file.path, lastHostContent: file.content };
  assertTestPath(relativePath(file.path), [file.testRoot]);
  const sourcePath = () => resolveSafePath(root, file.path);
  const sameVersion = async (absolute: string) => {
    const stat = await lstat(absolute, { bigint: true });
    return stat.isFile() && stat.nlink === 1n && stat.dev === file.dev && stat.ino === file.ino &&
      stat.size === BigInt(Buffer.byteLength(file.content)) && (await readFile(absolute)).equals(Buffer.from(file.content));
  };
  try {
    if (!await sameVersion(sourcePath())) return preserved;
    const archiveName = randomUUID() + '.txt';
    const localArchive = () => resolveSafePath(root, file.testRoot + '/.' + archiveName);
    let archive = snapshot ? join(snapshot, 'verifier-contract-tests', archiveName) : localArchive();
    if (snapshot) await mkdir(join(snapshot, 'verifier-contract-tests'), { recursive: true });
    try { await rename(sourcePath(), archive); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      // A snapshot on another drive cannot take ownership with a single rename.
      archive = localArchive();
      await rename(sourcePath(), archive);
    }
    if (await sameVersion(archive)) return { path: file.path, archive };
    // The pathname changed between inspection and rename. Restore it exclusively
    // when free. If an editor already recreated it, keep both versions intact.
    try { await link(archive, sourcePath()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ...preserved, archive };
      throw error;
    }
    await unlink(archive);
    return preserved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof Error && /linked (paths|files) are not allowed/i.test(error.message)) return preserved;
    throw error;
  }
}

/** Binds one module to the shared Translator's start notification. The draft stays
 * in memory until an eligible post-write verifier joins it. */
export function offlineContractDraft(input: {
  root: string; moduleId: string; target: ContractTestDraftInput['target']; requirement: string;
  publicDeclarations?: string[]; protectedFiles: readonly string[]; env: NodeJS.ProcessEnv;
  rollbackDrafts?: boolean; log?: (message: string) => void;
}, generate = draftContractTests) {
  const controller = new AbortController(), signal = controller.signal;
  let pending: Promise<ContractTestDraft | undefined> | undefined;
  let contractPublicRequirement = input.requirement;
  const created = new Map<string, TestWriteReceipt>();
  const onTestWritten = (file: TestWriteReceipt) => {
    const previous = created.get(file.path);
    if (file.exclusiveDraft || previous && previous.dev === file.dev && previous.ino === file.ino) created.set(file.path, file);
  };
  const start = async () => {
    const [requirement, environment] = await Promise.all([
      contractDraftRequirement(input.root, input.requirement, input.target, input.protectedFiles, signal),
      previewContractTestEnvironment(input.root, input.target.language),
    ]);
    signal.throwIfAborted();
    contractPublicRequirement = requirement;
    return generate({ model: { apiKey: input.env.DEEPSEEK_API_KEY!, model: input.env.DEEPSEEK_MODEL || 'deepseek-v4-flash',
      apiBase: input.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com/v1' }, signal, target: input.target,
      publicDeclarations: input.publicDeclarations, requirement, ...environment },
      async (_model, messages, requestSignal) => {
        const chat = createTranslationVerifierChatModel({ ...offlineVerifierModelOptions(input.env), maxOutputTokens: 4096, maxOutputLimitRetries: 0 });
        return messageText(await chat.invoke(messages, { signal: requestSignal }));
      });
  };
  return {
    onTranslatorStart() {
      if (pending || signal.aborted || !input.env.DEEPSEEK_API_KEY) return;
      input.log?.('Translator 已启动，Verifier 同时起草首批契约测试。');
      pending = start().then(draft => {
        if (!signal.aborted) input.log?.(draft ? `首批契约草稿完成（${draft.scenarios.length} 个场景，${draft.files.length} 个测试文件）。`
          : '首批契约草稿为空，继续常规验证。');
        return draft;
      }).catch(() => {
        if (!signal.aborted) input.log?.('首批契约草稿未完成，继续常规验证。');
        return undefined;
      });
    },
    async forVerifier() {
      const contractTestDraft = await pending;
      return contractTestDraft ? { contractTestDraft, contractTestModuleId: input.moduleId,
        contractPublicDeclarations: contractPublicDeclarations(input.target, input.publicDeclarations), contractPublicRequirement,
        ...(input.rollbackDrafts ? { onTestWritten } : {}) } : {};
    },
    async rollback(snapshot?: string) {
      const records: DraftRollbackRecord[] = [];
      for (const [path, file] of created) {
        records.push(await archiveRolledBackDraft(input.root, file, snapshot));
        created.delete(path);
      }
      return records;
    },
    async close() { controller.abort(); await pending; },
  };
}

const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
const DEFAULT_REQUEST_ATTEMPTS = 3;
const DEFAULT_REQUEST_RETRY_DELAY_MS = 750;

function integer(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Map the existing offline environment onto the framework model options.
 * The credential stays a caller-owned value and never becomes prompt text.
 */
export function offlineVerifierModelOptions(
  env: NodeJS.ProcessEnv,
  request?: typeof globalThis.fetch,
): TranslationVerifierChatModelOptions {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('Configured verifier model credential is required.');
  return {
    apiKey,
    ...(env.DEEPSEEK_API_BASE ? { apiBase: env.DEEPSEEK_API_BASE } : {}),
    ...(env.DEEPSEEK_MODEL ? { model: env.DEEPSEEK_MODEL } : {}),
    maxOutputTokens: integer(env.TRANSLATION_VERIFIER_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
    requestRetry: {
      maxAttempts: integer(env.TRANSLATION_VERIFIER_REQUEST_ATTEMPTS, DEFAULT_REQUEST_ATTEMPTS),
      delayMs: integer(env.TRANSLATION_VERIFIER_REQUEST_RETRY_DELAY_MS, DEFAULT_REQUEST_RETRY_DELAY_MS),
    },
    ...(request ? { request } : {}),
  };
}

/** Build the framework chat model used by the offline LangChain Hosts. */
export function createOfflineVerifierChatModel(
  env: NodeJS.ProcessEnv,
  request?: typeof globalThis.fetch,
): ReturnType<typeof createTranslationVerifierChatModel> {
  return createTranslationVerifierChatModel(offlineVerifierModelOptions(env, request));
}

/**
 * Events worth keeping in the offline verifier evidence file. The LangChain
 * Host bounds tool payloads to 24k characters; the accepted observation still
 * comes from `host.revalidation.completed`, never from the Agent's own run.
 */
export const OFFLINE_VERIFIER_LOG_EVENTS: readonly string[] = [
  'tool.started',
  'tool.completed',
  'tool.failed',
  'agent.invocation.completed',
  'host.revalidation.completed',
  'agent.feedback.appended',
  'run.completed',
  'run.failed',
];

/** Test tools worth recording; the removed terminal tools are gone. */
export const OFFLINE_VERIFIER_TOOL_NAMES: readonly string[] = [
  'write_target_test',
  'run_function_group_tests',
];

export function isOfflineVerifierTraceEvent(
  event: Pick<AgentTraceEvent, 'event'> & { toolName?: unknown },
): boolean {
  if (!OFFLINE_VERIFIER_LOG_EVENTS.includes(event.event)) return false;
  if (event.event.startsWith('tool.') && !OFFLINE_VERIFIER_TOOL_NAMES.includes(String(event.toolName))) {
    return false;
  }
  return true;
}

export type OfflineVerifierFailure = {
  reason: 'agent-timeout' | 'model-failure' | 'test-environment-failure';
  kind: 'environment' | 'unknown';
};

/** The Host failure type carries the operational reason; wrappers keep it as a cause. */
type TypedRunFailure = Error & { reason?: unknown; cause?: unknown };

function runFailureReason(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    const reason = (current as TypedRunFailure).reason;
    if (reason === 'budget' || reason === 'context' || reason === 'model') return reason;
    current = (current as TypedRunFailure).cause;
  }
  return undefined;
}

/**
 * Map a failed verifier run onto the existing public failure reasons. Budget,
 * context/response exhaustion and model transport errors stay operational
 * failures, never a production defect or an environment verdict.
 *
 * A typed Host failure decides from its own reason; the historical message
 * classification stays as a fallback for wrapped or foreign errors.
 */
export function classifyOfflineVerifierFailure(error: unknown): OfflineVerifierFailure {
  const reason = runFailureReason(error);
  if (reason === 'budget' || reason === 'context') return { reason: 'agent-timeout', kind: 'unknown' };
  if (reason === 'model') return { reason: 'model-failure', kind: 'unknown' };
  const description = error instanceof Error ? error.message : String(error);
  const text = description.toLowerCase();
  if (
    text.includes('exhausted its') ||
    text.includes('budget exhausted') ||
    text.includes('turn budget') ||
    text.includes('tool-call budget') ||
    text.includes('time budget') ||
    text.includes('feedback rounds') ||
    /context.*budget/.test(text)
  ) {
    return { reason: 'agent-timeout', kind: 'unknown' };
  }
  if (
    text.includes('model request') ||
    text.includes('invalid completion') ||
    text.includes('api key') ||
    text.includes('model failure') ||
    text.includes('api connection') ||
    text.includes('rate limit') ||
    text.includes('authentication')
  ) {
    return { reason: 'model-failure', kind: 'unknown' };
  }
  return { reason: 'test-environment-failure', kind: 'environment' };
}

/** One generated test file captured for later review. */
export type OfflineTestVersion = {
  path: string;
  /** Missing when neither the bounded payload nor the written file was readable. */
  content?: string;
  source: 'tool-input' | 'written-file';
};

export type OfflineToolFailure = { toolName: string; message?: string; errorType?: string };

export type OfflineVerifierEvidence = {
  /** Agent-side test-run observations kept for existing artifact consumers. */
  testRuns: FunctionGroupTestRun[];
  /** Generated test files, captured from the bounded payload or the written file. */
  testVersions: OfflineTestVersion[];
  toolFailures: OfflineToolFailure[];
  /** Fresh Host observation of the last revalidation round; the authoritative evidence. */
  finalObservation?: FunctionGroupTestRun;
  finalObservationRound?: number;
  /** Started write intents of this run only, correlated with their completion by tool call id. */
  pendingWrites: Map<string, PendingWrite>;
};

/** Narrow hooks: the scripts supply filesystem access, the evidence logic stays pure. */
export type OfflineVerifierEvidenceHooks = {
  /** Read a written test file by project-relative path; undefined when unavailable. */
  readTestFile?: (path: string) => string | undefined;
};

export function createOfflineVerifierEvidence(): OfflineVerifierEvidence {
  return { testRuns: [], testVersions: [], toolFailures: [], pendingWrites: new Map() };
}

type PendingWrite = { path?: string; content?: string };

function parseWriteInput(input: unknown): PendingWrite {
  const value = typeof input === 'string' ? parseJsonObject(input) : input;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.path === 'string' ? { path: record.path } : {}),
    ...(typeof record.content === 'string' ? { content: record.content } : {}),
  };
}

function parseJsonObject(text: string): unknown {
  // A bounded payload ends with "...(truncated)"; it is not JSON and must never
  // be stored as the test content.
  if (text.endsWith('...(truncated)')) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function completedWritePath(output: unknown): string | undefined {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return undefined;
  const path = (output as Record<string, unknown>).path;
  return typeof path === 'string' && path.length > 0 ? path : undefined;
}

/**
 * Record one filtered trace event. Returns true when the event contributed
 * evidence so callers can persist selectively.
 */
export function recordOfflineVerifierEvent(
  evidence: OfflineVerifierEvidence,
  event: AgentTraceEvent,
  hooks: OfflineVerifierEvidenceHooks = {},
): boolean {
  if (event.event === 'host.revalidation.completed' && event.observation) {
    evidence.finalObservation = event.observation as FunctionGroupTestRun;
    evidence.finalObservationRound = typeof event.round === 'number' ? event.round : undefined;
    return true;
  }
  if (event.event === 'tool.started' && event.toolName === 'write_target_test') {
    evidence.pendingWrites.set(writeKey(event), parseWriteInput(event.input));
    return true;
  }
  if (event.event === 'tool.failed') {
    const message = typeof event.error === 'string'
      ? event.error
      : typeof event.message === 'string' ? event.message : undefined;
    evidence.toolFailures.push({
      toolName: String(event.toolName),
      ...(message === undefined ? {} : { message }),
      ...(typeof event.errorType === 'string' ? { errorType: event.errorType } : {}),
    });
    // A failed write never wrote its payload: drop the intent so a later
    // completion cannot record the rejected content as the current test.
    if (event.toolName === 'write_target_test') clearWriteIntent(evidence, event);
    return true;
  }
  if (event.event !== 'tool.completed') return false;
  if (event.toolName === 'run_function_group_tests') {
    const observation = event.output as FunctionGroupTestRun | undefined;
    if (observation?.tests) evidence.testRuns.push(observation);
    return true;
  }
  if (event.toolName === 'write_target_test') {
    const key = writeKey(event);
    const pending = evidence.pendingWrites.get(key) ?? evidence.pendingWrites.get('write_target_test');
    clearWriteIntent(evidence, event);
    const path = completedWritePath(event.output) ?? pending?.path;
    if (path === undefined) return false;
    const payloadContent = pending?.content;
    const content = payloadContent ?? hooks.readTestFile?.(path);
    evidence.testVersions.push({
      path,
      ...(content === undefined ? {} : { content }),
      source: payloadContent === undefined ? 'written-file' : 'tool-input',
    });
    return true;
  }
  return false;
}

function clearWriteIntent(
  evidence: OfflineVerifierEvidence,
  event: Pick<AgentTraceEvent, 'event'> & { toolCallId?: unknown },
): void {
  evidence.pendingWrites.delete(writeKey(event));
  evidence.pendingWrites.delete('write_target_test');
}

function writeKey(event: Pick<AgentTraceEvent, 'event'> & { toolCallId?: unknown }): string {
  return typeof event.toolCallId === 'string' ? event.toolCallId : 'write_target_test';
}

export type OfflineVerifierTaskInputs = {
  requirement: RequirementFunctionGroupVerificationInput;
  translation: FunctionGroupVerificationInput;
};

/**
 * Read the business input from the task context only; the Host receives it
 * through `taskContext.functionGroup` and the task carries no duplicate copy.
 */
export function verifierTaskInputs(tasks: {
  requirement: AgentTask;
  translation: AgentTask;
}): OfflineVerifierTaskInputs {
  const requirement = tasks.requirement.taskContext.functionGroup;
  const translation = tasks.translation.taskContext.functionGroup;
  if (requirement === undefined || translation === undefined) {
    throw new Error('Verifier task is missing its function-group context.');
  }
  return {
    requirement: requirement as RequirementFunctionGroupVerificationInput,
    translation: translation as FunctionGroupVerificationInput,
  };
}
