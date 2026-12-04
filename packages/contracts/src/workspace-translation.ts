/** Retrieval evidence is immutable; workspaceFiles are read live by the agents. */
export interface WorkspaceTranslationContext {
  id: string;
  kind: "source" | "interface" | "call-chain" | "configuration" | "dependency" | "summary";
  content: string;
  path?: string;
  repository?: string;
  revision?: string;
}

/**
 * A read-only history revision this run may query on demand. The trusted host
 * derives these from the selected module scope; a page never supplies them.
 */
export interface WorkspaceEvidenceScope {
  repositoryId: string;
  analysisRevision: string;
  projectId?: string;
}

/**
 * Host-created, read-only snapshot of the selected history module.  The
 * absolute root is an internal hand-off between the trusted extension host
 * and the local adaptation service; it is never accepted from the webview.
 * Only the listed repository-relative files may be copied into an Agent
 * staging workspace.
 */
export const MAX_SELECTED_HISTORY_MODULES = 3;

/** One selected module within a merged direct-read history view. */
export interface WorkspaceHistoryCandidate {
  /** Directory under history-view/source, e.g. candidate-1. */
  prefix: string;
  repositoryId: string;
  analysisRevision: string;
  projectId?: string;
  moduleId: string;
  name?: string;
  language?: string;
}

export interface WorkspaceHistoryView {
  root: string;
  files: string[];
  repositoryId: string;
  analysisRevision: string;
  projectId?: string;
  moduleId: string;
  manifestHash: string;
  /** Host-created manifest identity for the direct-read history hand-off. */
  runId?: string;
  generatedAt?: string;
  /** Multi-module views retain primary identity above for single-view callers. */
  candidates?: WorkspaceHistoryCandidate[];
}

/** Shared ceiling for revision-scoped history evidence queries. */
export const MAX_RETRIEVAL_SCOPES = 64;

/** How the host asks the workspace Agent to implement a translation. */
export type WorkspaceTranslationMode = "analyzer-translator" | "direct-translator";

/** The ordinary module workflow and the additive project integration pass use
 * the same Analyzer/Translator runtime but different task instructions. */
export type WorkspaceTranslationTaskKind = "module" | "repository-implementation" | "project-integration";

/** Identity of a selected history module, without its source tree or snapshot location. */
export interface WorkspaceRepositoryGuideSource {
  repositoryId: string;
  analysisRevision: string;
  moduleId: string;
  projectId?: string;
  name?: string;
  manifestHash?: string;
}

export interface WorkspaceRepositoryGuide {
  moduleId: string;
  moduleName: string;
  /** Project-relative production files owned by this original module. */
  sourceFiles: string[];
  status: "available" | "no-reference" | "failed";
  markdown: string;
  sources?: WorkspaceRepositoryGuideSource[];
}

export interface WorkspaceTranslationRequest {
  spec: string;
  sourceLanguage: string;
  targetLanguage: string;
  context: WorkspaceTranslationContext[];
  /** Exact workspace-relative paths available for live reads. */
  workspaceFiles: string[];
  /** Exact workspace-relative files that this task may create or update. */
  writeFiles: string[];
  /**
   * Bounded history revisions the legacy tool-loop agent may query through the
   * read-only semantic index. The Codex workspace runtime uses historyView
   * direct reads and never exposes query_evidence.
   */
  evidenceScopes?: WorkspaceEvidenceScope[];
  /** Optional host-created source snapshot for direct Agent inspection. */
  historyView?: WorkspaceHistoryView;
  /** Host-selected fallback when no usable historical implementation exists. */
  translationMode?: WorkspaceTranslationMode;
  /** Optional host-owned task kind; omitted requests remain module tasks. */
  taskKind?: WorkspaceTranslationTaskKind;
  /** Ordered Analyzer handoff for the original modules of a repository implementation. */
  repositoryGuides?: WorkspaceRepositoryGuide[];
  /** Optional bounded protocol view. It is task metadata, never target source. */
  moduleProtocol?: import('./global-protocol.js').ModuleProtocol;
  /** Full protocol is supplied only to the project integration task. */
  globalProtocol?: import('./global-protocol.js').GlobalProtocol;
}

/** One on-demand evidence query, recorded so the run stays auditable. */
export interface WorkspaceEvidenceQuery {
  at: string;
  requirement: string;
  repositoryIds: string[];
  excerptCount: number;
  characters: number;
  error?: string;
}

export interface WorkspaceTranslationPlan {
  /** Analyzer prose preserved verbatim; legacy structured plans remain readable. */
  markdown?: string;
  summary: string;
  mappings: Array<{ source: string; targetPath: string; targetSymbol: string }>;
  dependencies: Array<{ name: string; strategy: "reuse" | "replace" | "adapt" | "translate"; detail: string }>;
  /** Public call chains to exercise against providers owned by this project. */
  providerChecks?: Array<{ providerPath: string; entryPoint: string; scenario: string }>;
  steps: Array<{ id: string; description: string; files: string[]; dependsOn: string[] }>;
  protocolRulesUsed?: string[];
  boundaryAssumptions?: string[];
  semanticRisks?: string[];
  protocolCandidates?: Array<{
    scope?: string[];
    topic: "state" | "identity" | "ordering" | "failure" | "retry" | "scope";
    rule: string;
    note?: string;
  }>;
}

/** Host-observed verifier feedback handed back to the same Translator run. */
export interface WorkspaceVerificationFeedback {
  attempt: number;
  status: "failure";
  reason?: string;
  issue?: { kind: "translation" | "test" | "environment" | "unknown"; description: string; sourcePath?: string };
  failingTests?: Array<{ id: string; message: string; versions: Array<{ path: string; sha256: string }> }>;
  functions?: Array<{
    source?: { path: string; name: string; signature?: string };
    target: { path: string; name: string; signature?: string };
    status: "passed" | "unverified";
    executed: boolean;
    lineCoverage: number | null;
    branchCoverage: number | null;
    reason?: string;
  }>;
  unmatchedFunctions?: Array<{ path: string; name: string; signature?: string }>;
}

/** Owned by the backend configuration, never by the model or HTTP payload. */
export interface WorkspaceCompileCommand {
  executable: string;
  args: string[];
  cwd?: string;
  /** Opt in for Windows tools that support an extended-length working directory. */
  windowsLongPaths?: boolean;
  timeoutMs?: number;
}

export interface WorkspaceCompilation {
  command: WorkspaceCompileCommand;
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  success: boolean;
  output: string;
  diagnostics: string[];
}

export type WorkspaceTranslationStatus =
  | "analyzing" | "translating" | "compiling" | "testing" | "completed"
  | "failed" | "cancelled" | "interrupted" | "rolling-back" | "rolled-back";

export interface WorkspaceTranslationChange {
  path: string;
  before: string | null;
  after: string;
  /** Recorded before writing so an interrupted write can be recovered. */
  applied: boolean;
  /** Last disk content while an update is journaled but not yet acknowledged. */
  pendingBefore?: string | null;
  rolledBack?: boolean;
}

export interface WorkspaceTranslationRun {
  id: string;
  workspaceRoot: string;
  status: WorkspaceTranslationStatus;
  request: WorkspaceTranslationRequest;
  createdAt: string;
  updatedAt: string;
  plan?: WorkspaceTranslationPlan;
  /** A project scheduler stopped this attempt before its first Translator invocation. */
  deferredForProviders?: boolean;
  completedSteps: string[];
  changes: WorkspaceTranslationChange[];
  compilations: WorkspaceCompilation[];
  /** Every on-demand history query this run performed, in order. */
  evidenceQueries?: WorkspaceEvidenceQuery[];
  modelTurns: number;
  events?: WorkspaceTranslationEvent[];
  error?: string;
  /** A passing fixed test suite is evidence, not a proof of all behaviors. */
  acceptance: "compilation-only" | "behavior-verified";
  /** Replay record and checks whose result the integration host could not establish. */
  deferredIntegrationReview?: { record: string; checks: string[] };
  /** Latest host verifier failure awaiting repair by this same Translator. */
  latestVerificationFeedback?: WorkspaceVerificationFeedback;
  /** Host-assigned production repair in a separate staged Translator run. */
  verificationRepairOf?: { taskId: string; ownerModuleId: string; originalTranslationId?: string };
  verificationRepairs?: Array<{
    at: string;
    attempt: number;
    feedback: WorkspaceVerificationFeedback;
    status: "requested" | "completed" | "failed";
    /** Host-observed distinction: a repaired test fixture is not a production-code repair. */
    disposition?: "production-code" | "test-environment";
  }>;
  verification?: {
    command: WorkspaceCompileCommand;
    criteria: Array<{ path: string; hash: string }>;
    runs: Array<WorkspaceCompilation & { sourceSnapshot: string; planHash: string; filesUnchanged: boolean }>;
  };
  /** Runtime provenance for audit/debugging; never contains prompts or source. */
  agent?: {
    kind: "codex" | "legacy-tool-loop";
    command: string;
    model?: string;
    startedAt: string;
    durationMs?: number;
    exitCode?: number | null;
    inputChars?: number;
    outputChars?: number;
    usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
    historyView?: { repositoryId: string; analysisRevision: string; moduleId: string; files: number; manifestHash: string; runId?: string; generatedAt?: string; candidates?: WorkspaceHistoryCandidate[] };
    /** Per-stage provenance. Prompts and source contents are intentionally omitted. */
    stages?: Array<{
      stage: "analyzer" | "translator";
      sandbox: "read-only" | "workspace-write";
      command: string;
      model?: string;
      startedAt: string;
      durationMs: number;
      sessionId?: string;
      exitCode?: number | null;
      inputChars?: number;
      outputChars?: number;
      usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
      /** Files made available to the stage; this is not a receipt for successful reads. */
      readFiles?: string[];
      /** Bounded command metadata from Codex JSONL; command output is omitted. */
      commands?: Array<{ command: string; exitCode?: number | null }>;
      projectTools?: { entry: 'app-server'; reasoningEffort: 'high'; calls: number; historyRoots: string[]; guideRead: boolean };
      /** Fixed patch entry results. Patch source and environment are never recorded. */
      patchTool?: { attempts: number; failures: number; durationMs: number; errors: string[] };
      /** Host-checked Analyzer excerpts handed to this stage; stale sources require fresh reads. */
      analysisEvidence?: { entries: number; stalePaths: string[]; excerptChars: number };
      /** Digest of the exact staged guide packet and number of guides per result. */
      repositoryGuides?: { sha256: string; available: number; noReference: number; failed: number };
      /** Output-limit continuations share the original task deadline and staging copy. */
      outputLimitRecovery?: { attempt: number; maxRetries: number; status: 'retrying' | 'recovered' | 'exhausted' | 'configuration' };
      /** Bounded Analyzer final output retained for invalid-plan diagnosis. */
      analyzerOutput?: string;
      /** Final coding-agent report; observed commands/compilation remain the facts. */
      finalMessage?: string;
      /** Bounded Agent-authored integration artifacts, not a verification verdict. */
      integrationEvidence?: {
        files: Array<{ path: string; content: string; truncated: boolean }>;
        omissions: string[];
      };
      analyzerOutputTruncated?: boolean;
      analyzerOutputError?: string;
      /** How the host resolved the Analyzer stage. */
      analyzerStatus?: "accepted" | "fallback";
      analyzerFallbackReason?: string;
    }>;
    /** Number of changed source lines across the accepted diff. */
    incrementalLines?: number;
  };
}
export interface WorkspaceTranslationEvent { at: string; phase: WorkspaceTranslationStatus; message: string; }
