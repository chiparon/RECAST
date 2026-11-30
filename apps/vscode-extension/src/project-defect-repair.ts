import { createHash, randomUUID } from 'node:crypto';
import type { WorkspaceTranslationChange, WorkspaceTranslationRun } from '@forexplore/contracts';
import type { RetainedTestSuite, VerificationTestEvidence } from '../../../services/translation-verifier/src/types';
import { isTestAuthoringFailure } from '../../../services/translation-verifier/src/host/testing/test-authoring-failure';
import { retainedCaseId } from './project-integration-guards';
import type { PipelineModuleVerification } from './project-module-verifier';
import { scheduledPrerequisites } from './project-pipeline-plan';
import type { ProjectDefectOutcome, ProjectDefectPhase, ProjectDefectRepair, ProjectPipelineCheckpoint, ProjectPipelineModule, ProjectPipelineRun, ProjectRepairProposal, ProjectVerificationBatch, RepairTradeoff, RepairTestReview, TestReplay } from './project-pipeline-types';

export type ProposedRepair = { changes: WorkspaceTranslationChange[] } | { status: ProjectDefectOutcome; detail: string;
  regression?: { witness: RepairTradeoff; changes: WorkspaceTranslationChange[] } };
export interface ProjectDefectPorts {
  propose(task: ProjectDefectRepair, run: ProjectPipelineRun, hooks: {
    signal: AbortSignal;
    onRun(result: WorkspaceTranslationRun): Promise<void>;
    onReplay(replay: NonNullable<ProjectDefectRepair['attempts'][number]['replays']>[number]): void;
  }): Promise<ProposedRepair>;
  reviewTests?(task: ProjectDefectRepair, run: ProjectPipelineRun,
    regression: NonNullable<Extract<ProposedRepair, { status: ProjectDefectOutcome }>['regression']>, signal: AbortSignal): Promise<RepairTestReview>;
  stage(run: ProjectPipelineRun, task: ProjectDefectRepair, changes: WorkspaceTranslationChange[]): Promise<ProjectRepairProposal>;
  apply(run: ProjectPipelineRun, task: ProjectDefectRepair): Promise<ProjectPipelineCheckpoint>;
}

export function repeatedRepairTradeoff(task: ProjectDefectRepair): boolean {
  const attempt = task.attempts.at(-1);
  if (!attempt?.tradeoff) return false;
  const key = ({ suiteId, suiteHash, lostCase, fixedCases }: RepairTradeoff) => JSON.stringify([suiteId, suiteHash, lostCase, fixedCases]);
  const previous = task.attempts.slice(0, -1).filter(item => item.status === 'rejected' &&
    item.sourceHash === attempt.sourceHash && item.tradeoff && key(item.tradeoff) === key(attempt.tradeoff!));
  return previous.length > 0 && !previous.some(item => item.testReview);
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const repairFileHash = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const pathKey = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
export const suiteFingerprint = (suite: RetainedTestSuite) =>
  digest([suite.id, suite.framework, [...suite.testPaths].sort(), [...suite.files].sort((a, b) => a.path.localeCompare(b.path))]);

export function deferredRepairCases(run: ProjectPipelineRun, reporterId: string, fingerprint: string | undefined): string[] {
  return (run.defectRepairs ?? []).filter(task => task.reporterId === reporterId && task.suiteHash === fingerprint &&
    task.status === 'needs-evidence').flatMap(task => task.attempts.filter(attempt => attempt.testReview?.verdict === 'unresolved')
      .flatMap(attempt => attempt.tradeoff?.fixedCases ?? []));
}

export function repairWritableFiles(run: ProjectPipelineRun, ownerId: string | undefined): string[] {
  const owner = run.modules.find(module => !module.taskKind && module.id === ownerId);
  const protectedPaths = new Set(run.configuration?.verification?.protectedFiles.map(pathKey));
  return (owner?.target.module?.sourceFiles ?? []).filter(file => !protectedPaths.has(pathKey(file)));
}

/** Use the same witness for dispatch and final replay, including older saved reports. */
export function witnessedFailures(evidence: VerificationTestEvidence | undefined, repository: boolean) {
  const latest = repository ? evidence?.runs.at(-1) : undefined;
  if (latest) return latest.testCases.filter(test => test.status === 'failed' && !isTestAuthoringFailure(test.id, test.message)).map(test => ({
    testId: test.id, message: test.message ?? 'Assertion failed', versions: latest.versions,
  }));
  return evidence?.failures.filter(test => test.status === 'unresolved') ?? [];
}

export function passedFrozenWitness(report: PipelineModuleVerification, suite: RetainedTestSuite | undefined, replay: TestReplay | undefined): boolean {
  const failures = witnessedFailures(report.result?.testEvidence, true);
  return !!suite && !!replay?.success && failures.length > 0 && failures.every(test => test.versions.length > 0 &&
    test.versions.some(version => suite.testPaths.includes(version.path)) &&
    test.versions.every(version => suite.files.some(file => file.path === version.path && file.sha256 === version.sha256)) &&
    replay.cases?.passed.includes(retainedCaseId(test.testId, suite)));
}

export function recordProjectDefect(run: ProjectPipelineRun, reporter: ProjectPipelineModule | ProjectVerificationBatch, verification: PipelineModuleVerification, phase: ProjectDefectPhase, replay?: TestReplay): void {
  const result = verification.result;
  const replayFailures = replay?.cases?.failed.filter(id =>
    run.configuration?.workflow !== 'repository' || !replay.testAuthoringFailures?.includes(id)) ?? [];
  if (replay ? replay.exitCode !== 1 || !replayFailures.length :
      verification.disposition !== 'production-defect' || !result || (result.issue && result.issue.kind !== 'translation')) return;
  const issue = (replay ? undefined : result?.issue) ?? { kind: 'translation' as const,
    description: replay ? 'Previously frozen behavior failed on the assembled project.' : 'Verifier reported a production defect.' };
  const source = issue.sourcePath;
  const evidencePaths = source ? [source] : (result?.functions ?? []).filter(item => item.executed && item.status === 'unverified').map(item => item.target.path);
  const owners = run.modules.filter(module => repairWritableFiles(run, module.id).some(file => evidencePaths.some(path => pathKey(file) === pathKey(path))));
  const repository = run.configuration?.workflow === 'repository';
  const ownerId = repository ? run.modules.find(module => module.verificationBatches?.some(batch => batch.id === reporter.id))?.id ?? reporter.id
    : owners.length === 1 ? owners[0]!.id : undefined;
  const sourcePath = source && ownerId ? repairWritableFiles(run, ownerId).find(file => pathKey(file) === pathKey(source)) : source;
  const suite = verification.testSuite ?? reporter.retainedTests;
  const fingerprint = suite && suiteFingerprint(suite);
  const reproduction = issue.reproduction;
  const failures = replay ? replayFailures.map(id => ({ testId: id,
    message: replay.diagnostics.find(line => line.startsWith(id + ':')) ?? replay.output,
    versions: suite?.files.filter(file => suite.testRoots.some(root => file.path.startsWith(root + '/'))) ?? [],
  })) : witnessedFailures(result?.testEvidence, repository);
  const failingTests = suite ? failures.flatMap(failure => {
    const id = retainedCaseId(failure.testId, suite);
    if (!repository && reproduction && id !== retainedCaseId(reproduction.testId, suite)) return [];
    const versions = failure.versions.map(({ path, sha256 }) => ({ path, sha256 }));
    if (!suite.testPaths.length || !versions.some(version => suite.testPaths.includes(version.path)) ||
        !versions.every(version => suite.files.some(file => file.path === version.path && file.sha256 === version.sha256))) return [];
    return [{ id, message: failure.message.slice(0, 2500), versions }];
  }) : [];
  const deferred = deferredRepairCases(run, reporter.id, fingerprint);
  const tests = [...new Map(failingTests.filter(test => !deferred.includes(test.id)).map(test => [test.id, test])).values()];
  if (deferred.length && !tests.length) return;
  const key = digest([reporter.id, ownerId, sourcePath, fingerprint, tests.map(test => test.id).sort()]);
  const sourceHash = run.checkpoint?.sourceHash ?? verification.sourceHash;
  const existing = run.defectRepairs?.find(task => task.key === key);
  const discovery = { phase, sourceHash };
  if (existing) {
    const known = existing.discoveries.some(item => item.phase === phase && item.sourceHash === sourceHash);
    if (!known) existing.discoveries.push(discovery);
    const lastAttempt = existing.attempts.at(-1);
    if (!known && ownerId && tests.length && sourceHash && lastAttempt && lastAttempt.sourceHash !== sourceHash &&
        ['applied', 'already-fixed', 'environment', 'needs-evidence'].includes(existing.status)) {
      existing.status = 'pending';
      delete existing.proposal;
    }
    return;
  }
  const detail = !ownerId ? '产出缺陷的文件还无法定位到唯一的生产模块。' :
    !tests.length ? '缺少与原断言版本匹配的可执行测试。' : undefined;
  (run.defectRepairs ??= []).push({ id: randomUUID(), key, reporterId: reporter.id, ownerId, sourcePath,
    discoveries: [discovery], suiteHash: fingerprint, reproduction, feedback: { attempt: 1, status: 'failure',
      reason: replay ? 'test-failed' : result?.reason, issue: { kind: 'translation', description: issue.description, sourcePath }, failingTests: tests },
    status: detail ? 'needs-evidence' : 'pending', detail, attempts: [] });
}

/** Known consumers of these files must recheck their previously passing cases. */
export function affectedRepairModules(run: ProjectPipelineRun, task: ProjectDefectRepair): Set<string> {
  const affected = new Set([task.reporterId]);
  if (task.ownerId) affected.add(task.ownerId);
  for (const batch of run.modules.find(module => module.id === task.ownerId)?.verificationBatches ?? []) {
    if (batch.retainedTests?.testPaths.length) affected.add(batch.id);
  }
  for (let previous = -1; previous !== affected.size;) {
    previous = affected.size;
    for (const module of run.modules) if (!module.taskKind && scheduledPrerequisites(module).some(id => affected.has(id))) affected.add(module.id);
  }
  return affected;
}
