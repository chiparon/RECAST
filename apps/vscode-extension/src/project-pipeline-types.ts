import type { PipelineModuleVerification } from './project-module-verifier';
import type { ImplementationReferenceSelection } from '../../../services/adaptation-service/src/reference-selection-policy';
import type { ModuleTarget, SearchCandidate, WorkspaceCompilation, WorkspaceCompileCommand, WorkspaceRepositoryGuide, WorkspaceTranslationPlan, WorkspaceTranslationRun, WorkspaceVerificationFeedback } from '@forexplore/contracts';
import type { ContractTestDraft, RequirementReproduction, RetainedTestSuite } from '../../../services/translation-verifier/src/types';

export type ProjectPipelineStage = 'modeling' | 'retrieving' | 'analyzing' | 'generating' | 'verifying' | 'publishing' | 'complete';
export class ProjectReferenceSelectionError extends Error {
  static readonly message = '自动参考选择未返回可审计结果，请检查模型配置后重试。';
  constructor() { super(ProjectReferenceSelectionError.message); }
}
export type TestReplay = WorkspaceCompilation & { cases?: { passed: string[]; failed: string[] }; testAuthoringFailures?: string[] };
export type ProjectDefectPhase = 'module' | 'provider-replay' | 'after-entry-repair' | 'final';
export type ProjectDefectOutcome = 'already-fixed' | 'needs-evidence' | 'environment' | 'rejected';
export type RepairTradeoff = {
  suiteId: string;
  suiteHash: string;
  lostCase: string;
  fixedCases: string[];
  message?: string;
};
export type RepairTestReview =
  | { verdict: 'compatible' | 'unresolved'; detail: string }
  | { verdict: 'corrected'; detail: string; suite: RetainedTestSuite; replay: TestReplay };
export interface ProjectRepairProposal {
  sourceHash: string;
  files: Array<{ path: string; before: string; after: string }>;
}
export interface ProjectDefectRepair {
  id: string;
  key: string;
  reporterId: string;
  ownerId?: string;
  sourcePath?: string;
  discoveries: Array<{ phase: ProjectDefectPhase; sourceHash?: string }>;
  suiteHash?: string;
  feedback: WorkspaceVerificationFeedback;
  reproduction?: RequirementReproduction;
  status: 'pending' | 'running' | 'prepared' | 'applied' | ProjectDefectOutcome;
  detail?: string;
  proposal?: ProjectRepairProposal;
  attempts: Array<{
    sourceHash: string;
    originalTranslationId?: string;
    runId?: string;
    sessionIds?: string[];
    changedFiles?: string[];
    status: 'running' | 'interrupted' | 'applied' | ProjectDefectOutcome;
    detail?: string;
    tradeoff?: RepairTradeoff;
    testReview?: { verdict: RepairTestReview['verdict']; detail: string };
    replays?: Array<{ suiteId: string; before: TestReplay; after?: TestReplay }>;
  }>;
}
export interface ProjectPipelineModule {
  id: string;
  name: string;
  target: ModuleTarget;
  dependsOn: string[];
  /** Code-observed or Analyzer-reported dependencies used for ordering, without write access. */
  generationPrerequisites?: string[];
  /** Saved across scheduling deferrals, retries and app restarts. */
  providerChecks?: NonNullable<WorkspaceTranslationPlan['providerChecks']>;
  pendingProviderReplay?: boolean;
  /** Callable signatures from the original indexed skeleton, independent of writeback. */
  publicDeclarations?: string[];
  /** Frozen early proposal for the same project revision, never a verification result. */
  contractTestDraft?: ContractTestDraft;
  status: 'pending' | 'running' | 'completed' | 'failed';
  candidates: SearchCandidate[];
  selectedCandidateId?: string;
  selectedCandidateIds?: string[];
  referenceSelection?: ImplementationReferenceSelection;
  /** Original module boundaries and their history analysis, retained across repository retries. */
  guidanceModules?: ProjectGuidanceModule[];
  /** Verification subjects only. Production edits always belong to the enclosing Translator. */
  verificationBatches?: ProjectVerificationBatch[];
  taskKind?: 'project-integration';
  authorizedFiles?: string[];
  moduleVerification?: PipelineModuleVerification;
  retainedTests?: RetainedTestSuite;
  repairReplays?: Array<{ attempt: number; suiteId: string; tests: string[]; suiteHash: string; before: TestReplay; after?: TestReplay }>;
  plan?: WorkspaceTranslationPlan;
  translation?: Pick<WorkspaceTranslationRun, 'id' | 'status' | 'compilations' | 'verification' | 'acceptance' | 'modelTurns' | 'error' | 'events' | 'evidenceQueries' | 'agent' | 'verificationRepairs' | 'deferredForProviders' | 'deferredIntegrationReview'>;
  changedFiles?: string[];
  repairDiagnostics?: string;
  attemptHistory?: Array<Pick<ProjectPipelineModule, 'plan' | 'translation' | 'moduleVerification' | 'changedFiles'> & { at: string; status: ProjectPipelineModule['status'] }>;
}
export type ProjectVerificationBatch = Pick<ProjectPipelineModule,
  'id' | 'name' | 'target' | 'publicDeclarations' | 'contractTestDraft' | 'moduleVerification' | 'retainedTests'> & {
    originalModuleId: string;
    scope?: 'repository';
    /** Public authoring inputs sealed before the Translator starts. */
    contractTestInput?: { requirement: string; framework?: ContractTestDraft['framework']; testRoot?: string; documentedCallBindings?: string[] };
  };
export type ProjectGuidanceModule = Pick<ProjectPipelineModule, 'id' | 'name' | 'target' | 'referenceSelection' | 'selectedCandidateIds' | 'selectedCandidateId'> & {
  candidateCount?: number;
  guide?: WorkspaceRepositoryGuide;
};
export interface ProjectPipelineCheckpoint {
  sourceHash: string;
  files: Record<string, string>;
  activeModuleId?: string;
}
export interface ProjectPipelineValidation {
  compilation: WorkspaceCompilation; verification?: WorkspaceCompilation; protectedFilesUnchanged: boolean; sourceHash: string; coverage: null;
  modules?: Array<{ id: string; verification: PipelineModuleVerification }>;
  retainedTests?: WorkspaceCompilation;
  retainedTestFailures?: string[];
  retainedTestBlockingFailures?: string[];
  frozenSuites?: Array<{ id: string; replay: TestReplay }>;
}
export interface ProjectVerifierBudget {
  maxDurationMs: number;
  maxFeedbackRounds: number;
  /** Includes the first patch for each reproducible defect. */
  maxRepairAttempts?: number;
}
export interface ProjectPipelineRun {
  id: string;
  repositoryId: string;
  projectId: string;
  analysisRevision: string;
  analysisHash?: string;
  projectName: string;
  requirement: string;
  topK?: number;
  resumeCount?: number;
  checkpoint?: ProjectPipelineCheckpoint;
  configuration?: {
    workflow?: 'repository' | 'modules';
    compileCommand: WorkspaceCompileCommand;
    verification?: { command: WorkspaceCompileCommand; protectedFiles: string[]; translatorRunTests?: boolean };
    verifierBudget?: ProjectVerifierBudget;
  };
  stage: ProjectPipelineStage;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  createdAt: string;
  updatedAt: string;
  modules: ProjectPipelineModule[];
  currentModuleId?: string;
  events: Array<{ id: string; at: string; stage: ProjectPipelineStage; moduleId?: string; message: string }>;
  outputRoot?: string;
  baselineCommit?: string;
  commit?: string;
  validation?: ProjectPipelineValidation;
  validationHistory?: ProjectPipelineValidation[];
  defectRepairs?: ProjectDefectRepair[];
  acceptance: 'unverified' | 'compilation-only' | 'behavior-verified';
  reportAvailable: boolean;
  error?: string;
  failureKind?: 'module-retrieval';
}
export interface ProjectPipelineStart {
  repositoryId: string; projectId: string; requirement: string; topK: number;
}
