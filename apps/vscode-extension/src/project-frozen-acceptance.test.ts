// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { compileWorkspace } from '../../../services/adaptation-service/src/workspace-compiler';
import { retainedTestDirectory } from '../../../services/translation-verifier/src/host/test-artifacts';
import type { RetainedTestSuite } from '../../../services/translation-verifier/src/types';
import { validateFrozenProject } from './project-frozen-acceptance';
import { suiteFingerprint } from './project-defect-repair';
import { retainedCaseId, runRetainedSuiteReplay } from './project-integration-guards';
import type { ProjectPipelineModule, ProjectPipelineRun } from './project-pipeline-types';

const command = (script: string) => ({ executable: process.execPath, args: ['-e', script] });

function project(): ProjectPipelineRun {
  return {
    id: 'project-run', repositoryId: 'repository', projectId: 'project', analysisRevision: 'r1', projectName: 'Fixture',
    requirement: 'The entry point returns the promised value.', stage: 'verifying', status: 'running',
    createdAt: '', updatedAt: '', modules: [], events: [], acceptance: 'unverified', reportAvailable: false,
    configuration: { compileCommand: command("console.error('build failed'); process.exitCode = 1"),
      verification: { command: command("console.error('public entry failed'); process.exitCode = 1"), protectedFiles: [] } },
  };
}

async function suite(root: string, id: string, body: string, staleReport?: string): Promise<RetainedTestSuite> {
  const directory = retainedTestDirectory(id), testPath = directory + '/tests/entry.test.cjs', runner = directory + '/run.cjs';
  const entry = "const { value } = require('../../../entry.cjs'); module.exports = value";
  const files = [{ path: testPath, content: entry }, { path: runner, content: body }];
  const manifest: RetainedTestSuite = { schemaVersion: 1, id, directory, framework: 'vitest',
    testRoots: [directory + '/tests'], testPaths: [testPath],
    files: files.map(({ path, content }) => ({ path, sha256: createHash('sha256').update(content).digest('hex') })),
    status: 'passed', command: 'node ' + runner };
  await mkdir(join(root, directory, 'tests'), { recursive: true });
  await mkdir(join(root, directory, 'results'), { recursive: true });
  for (const file of files) await writeFile(join(root, file.path), file.content);
  await writeFile(join(root, directory, 'manifest.json'), JSON.stringify(manifest));
  if (staleReport) await writeFile(join(root, directory, 'results/tests.json'), staleReport);
  return manifest;
}

it('runs fixed public checks after compilation fails and collects fresh evidence from every frozen suite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recast-frozen-'));
  try {
    await writeFile(join(root, 'entry.cjs'), "exports.value = require('./worker.cjs').value;");
    await writeFile(join(root, 'worker.cjs'), 'exports.value = 7;');
    const report = JSON.stringify({ testResults: [{ name: 'entry.test.cjs', assertionResults: [
      { fullName: 'honors the contract', status: 'passed' },
    ] }] });
    const assertionRunner = `
const value = require('./tests/entry.test.cjs');
const result = { testResults: [{ name: 'entry.test.cjs', assertionResults: [
  { fullName: 'honors the contract', status: value === 42 ? 'passed' : 'failed', failureMessages: value === 42 ? [] : ['Expected 42, received ' + value] }
] }] };
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'results/tests.json'), JSON.stringify(result));
process.exitCode = value === 42 ? 0 : 1;
`;
    const assertion = await suite(root, 'entry', assertionRunner);
    const stale = await suite(root, 'stale', '', report);
    const selection = assertion.testPaths[0]!;
    const sandboxCase = ['C:', 'Temp', '#sandbox', selection.replaceAll('/', '\\')].join('\\') + '#preserves # in a title';
    expect(retainedCaseId(sandboxCase, assertion)).toBe(selection + '#preserves # in a title');
    const run = project();
    const ports = {
      assertWriteScope: async () => {}, sourceHash: async () => 'assembled', protectedHashes: async () => [],
      testSuites: async () => [assertion, stale],
      compile: (check: NonNullable<ProjectPipelineRun['configuration']>['compileCommand'], signal: AbortSignal) => compileWorkspace(root, check, signal),
      replay: (check: RetainedTestSuite, signal: AbortSignal) => runRetainedSuiteReplay(root, check, signal),
    };
    const validate = () => validateFrozenProject(run, new AbortController().signal, ports);
    const failed = await validate();

    expect(failed.compilation).toMatchObject({ success: false, output: expect.stringContaining('build failed') });
    expect(failed.verification).toMatchObject({ success: false, output: expect.stringContaining('public entry failed') });
    expect(failed.retainedTestFailures).toEqual(['entry', 'stale']);
    expect(failed.frozenSuites?.[0]?.replay.cases?.failed).toEqual(['entry.test.cjs#honors the contract']);
    expect(failed.retainedTests?.output).toContain('Expected 42, received 7');
    expect(failed.frozenSuites?.[1]?.replay.cases).toBeUndefined();
    expect(failed.frozenSuites?.[1]?.replay.success).toBe(false);
    expect(failed.modules).toBeUndefined();

    const id = 'entry.test.cjs#honors the contract';
    run.defectRepairs = [{ id: 'ticket', key: 'ticket', reporterId: 'entry', discoveries: [],
      suiteHash: suiteFingerprint(assertion), status: 'needs-evidence', feedback: { attempt: 2, status: 'failure' },
      attempts: [{ sourceHash: 'assembled', status: 'rejected', tradeoff: { suiteId: 'guard', suiteHash: 'guard', lostCase: 'b', fixedCases: [id] },
        testReview: { verdict: 'unresolved', detail: 'The requirements conflict.' } }] }];
    const ambiguous = await validateFrozenProject(run, new AbortController().signal, { ...ports, testSuites: async () => [assertion] });
    expect(ambiguous.retainedTests?.success).toBe(false);
    expect(ambiguous.retainedTestFailures).toEqual(['entry']);
    expect(ambiguous.retainedTestBlockingFailures).toEqual([]);
    expect(ambiguous.verification?.success).toBe(false);
    const mixed = await validate();
    expect(mixed.retainedTestBlockingFailures).toEqual(['stale']);
    delete run.defectRepairs;

    await writeFile(join(root, 'worker.cjs'), 'exports.value = 42;');
    run.configuration!.compileCommand = command('');
    run.configuration!.verification!.command = command('');
    const repaired = await validateFrozenProject(run, new AbortController().signal, { ...ports, testSuites: async () => [assertion] });
    expect(repaired).toMatchObject({ sourceHash: 'assembled', verification: { success: true }, retainedTests: { success: true }, retainedTestFailures: [] });

    const module: ProjectPipelineModule = {
      id: 'entry', name: 'Entry', status: 'completed', candidates: [], dependsOn: [], retainedTests: assertion,
      target: { id: 'entry', kind: 'module', name: 'Entry', language: 'TypeScript', path: 'entry.cjs', signature: 'value' },
    };
    run.modules = [module];
    const version = assertion.files[0]!;
    module.moduleVerification = { mode: 'requirement', disposition: 'verified', attempts: [],
      result: { status: 'success', functions: [], testEvidence: {
        failures: [], revisions: [], runs: [{ id: 'before', status: 'success', tests: { passed: 1, failed: 0, skipped: 0, executed: 1 },
          versions: [{ ...version, artifactPath: version.path }],
          testCases: [{ id: 'entry.test.cjs#previously executed but absent', status: 'passed' }] }],
      } } };
    const missing = await validateFrozenProject(run, new AbortController().signal, { ...ports, testSuites: async () => [assertion] });
    expect(missing.retainedTests?.success).toBe(false);
    expect(missing.retainedTests?.output).toContain('原冻结用例未在本次重放执行：entry.test.cjs#previously executed but absent');

    const replaced = await suite(root, 'entry', '');
    const changed = await validateFrozenProject(run, new AbortController().signal, { ...ports, testSuites: async () => [replaced] });
    expect(changed).toMatchObject({ verification: { success: true }, retainedTests: { success: false }, retainedTestFailures: ['entry'] });
    expect(changed.retainedTests?.output).toContain('验证重放文件与修前记录不一致');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
