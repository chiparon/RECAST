import type { WorkspaceCompilation, WorkspaceCompileCommand } from '@forexplore/contracts';
import type { RetainedTestSuite } from '../../../services/translation-verifier/src/types';
import { retainedCaseId } from './project-integration-guards';
import { verificationSubjects } from './project-repository-workflow';
import { deferredRepairCases, suiteFingerprint } from './project-defect-repair';
import type { ProjectPipelineRun, ProjectPipelineValidation, TestReplay } from './project-pipeline-types';

interface FrozenAcceptancePorts {
  assertWriteScope(): Promise<void>;
  sourceHash(): Promise<string>;
  protectedHashes(): Promise<string[]>;
  testSuites(): Promise<RetainedTestSuite[]>;
  compile(command: WorkspaceCompileCommand, signal: AbortSignal): Promise<WorkspaceCompilation>;
  replay(suite: RetainedTestSuite, signal: AbortSignal): Promise<TestReplay>;
}

async function execute<T extends WorkspaceCompilation>(
  command: WorkspaceCompileCommand, signal: AbortSignal, operation: () => Promise<T>,
): Promise<T | WorkspaceCompilation> {
  const started = Date.now();
  try {
    const result = await operation();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    const output = error instanceof Error ? error.message : String(error);
    return { command, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started,
      success: false, exitCode: null, output, diagnostics: [output] };
  }
}

export async function validateFrozenProject(
  run: ProjectPipelineRun, signal: AbortSignal, ports: FrozenAcceptancePorts, log?: (message: string) => void,
): Promise<ProjectPipelineValidation> {
  const config = run.configuration;
  if (!config) throw new Error('缺少已保存的项目验收配置。');
  signal.throwIfAborted();
  await ports.assertWriteScope();
  const sourceHash = await ports.sourceHash();
  const protectedBefore = await ports.protectedHashes();
  // The fixed public command is an independent gate, even when compilation fails.
  const compilation = await execute(config.compileCommand, signal, () => ports.compile(config.compileCommand, signal));
  const fixed = config.verification?.command;
  const verification = fixed ? await execute(fixed, signal, () => ports.compile(fixed, signal)) : undefined;
  const suites = await ports.testSuites();
  const frozenSuites: Array<{ id: string; replay: TestReplay }> = [];
  const separatelyReviewed = new Map<string, Set<string>>();
  const expected = new Map(suites.map(suite => [suite.id, suite]));
  const modules = new Map(verificationSubjects(run).map(module => [module.id, module]));
  for (const module of modules.values()) {
    const pinned = module.retainedTests ?? module.moduleVerification?.testSuite;
    if (pinned) expected.set(module.id, pinned);
  }
  for (const [id, suite] of expected) {
    const command = { executable: process.execPath, args: [suite.directory + '/run.cjs'], timeoutMs: 7_200_000 };
    const replay = await execute(command, signal, async () => {
      if (!suite.testPaths.length) throw new Error('冻结套件未选择可执行用例。');
      const result = await ports.replay(suite, signal);
      const evidence = modules.get(id)?.moduleVerification?.result?.testEvidence;
      const versions = new Map(suite.files.map(file => [file.path, file.sha256]));
      const priorCases = (evidence?.runs ?? []).filter(record => record.versions.length &&
        record.versions.some(version => suite.testPaths.includes(version.path)) &&
        record.versions.every(version => versions.get(version.path) === version.sha256))
        .flatMap(record => record.testCases.filter(test => test.status !== 'skipped').map(test => retainedCaseId(test.id, suite)));
      const executed = new Set([...(result.cases?.passed ?? []), ...(result.cases?.failed ?? [])]);
      const missingCases = [...new Set(priorCases)].filter(test => !executed.has(test));
      if (missingCases.length) {
        return { ...result, success: false, diagnostics: [...result.diagnostics,
          ...missingCases.map(test => '原冻结用例未在本次重放执行：' + test)] };
      }
      if (result.success && (!result.cases?.passed.length || result.cases.failed.length)) {
        return { ...result, success: false, diagnostics: [...result.diagnostics, '冻结套件没有可确认的全通过用例报告。'] };
      }
      const held = new Set([...deferredRepairCases(run, id, suiteFingerprint(suite)), ...(result.testAuthoringFailures ?? [])]);
      if (held.size) separatelyReviewed.set(id, held);
      return result;
    });
    frozenSuites.push({ id, replay });
    log?.(`冻结测试重放 ${id}：${replay.success ? '通过' : '失败'}。`);
  }
  await ports.assertWriteScope();
  const protectedFilesUnchanged = JSON.stringify(protectedBefore) === JSON.stringify(await ports.protectedHashes());
  if (sourceHash !== await ports.sourceHash()) throw new Error('最终验证期间生产代码或交付测试发生变化，禁止发布。');

  const failures = frozenSuites.filter(({ replay }) => !replay.success);
  const blockingFailures = failures.filter(({ id, replay }) => {
    const held = separatelyReviewed.get(id);
    return !replay.success && !(replay.exitCode === 1 && replay.cases?.failed.length &&
      replay.cases.failed.every(test => held?.has(test)) && !replay.diagnostics.some(line => line.startsWith('原冻结用例未在本次重放执行：')));
  });
  const base = { compilation, verification, protectedFilesUnchanged, sourceHash, coverage: null };
  const first = frozenSuites[0];
  if (!first) return base;
  const retainedTests: WorkspaceCompilation = {
    // The delivered entry point for the collection. Individual executed
    // commands and their outputs are recorded separately in frozenSuites.
    command: { executable: process.execPath, args: ['.recast-tests/run.cjs'] },
    startedAt: first.replay.startedAt,
    durationMs: frozenSuites.reduce((total, { replay }) => total + replay.durationMs, 0),
    exitCode: failures.length ? 1 : 0,
    success: failures.length === 0,
    output: (failures.length ? failures : frozenSuites).map(({ id, replay }) =>
      [`[${id}]`, ...(replay.cases?.failed ?? []), ...replay.diagnostics, replay.output].join('\n')).join('\n'),
    diagnostics: failures.flatMap(({ id, replay }) => replay.diagnostics.map(diagnostic => `[${id}] ${diagnostic}`)),
  };
  return { ...base, frozenSuites, retainedTests, retainedTestFailures: failures.map(({ id }) => id),
    ...(failures.length > blockingFailures.length ? { retainedTestBlockingFailures: blockingFailures.map(({ id }) => id) } : {}) };
}
