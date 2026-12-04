import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { retainedTestDirectory, RETAINED_TEST_README, RETAINED_TEST_RUNNER } from '../../../services/translation-verifier/src/host/test-artifacts';
import type { RetainedTestSuite } from '../../../services/translation-verifier/src/types';
import { repeatedRepairTradeoff, repairFileHash, suiteFingerprint } from './project-defect-repair';
import { reviewProjectRepairTests } from './project-defect-repair-backend';
import { correctedPytestExpectation, parseRepairTestReview } from './project-repair-test-review';
import type { ProjectDefectRepair, ProjectPipelineModule, ProjectPipelineRun, TestReplay } from './project-pipeline-types';

it('hands off only a repeated, actual regression on the same code and suite', () => {
  const tradeoff = { suiteId: 'guard', suiteHash: 'tests-1', lostCase: 'B', fixedCases: ['A'] };
  const older = { sourceHash: 'source-1', status: 'rejected' as const, tradeoff };
  const task = { attempts: [older] } as ProjectDefectRepair;
  expect(repeatedRepairTradeoff(task)).toBe(false);
  task.attempts.push({ ...older, sourceHash: 'source-2' });
  expect(repeatedRepairTradeoff(task)).toBe(false);
  task.attempts[1] = { ...older, tradeoff: { ...tradeoff, suiteHash: 'tests-2' } };
  expect(repeatedRepairTradeoff(task)).toBe(false);
  task.attempts[1] = { ...older, tradeoff: { ...tradeoff, lostCase: 'C' } };
  expect(repeatedRepairTradeoff(task)).toBe(false);
  task.attempts[1] = { ...older, tradeoff: { ...tradeoff, message: 'staged assertion failed' } };
  expect(repeatedRepairTradeoff(task)).toBe(true);
  task.attempts[0] = { ...older, testReview: { verdict: 'compatible', detail: 'Both rules can coexist.' } };
  expect(repeatedRepairTradeoff(task)).toBe(false);
});

it('confines correction to a cited case and replaces only its literal', () => {
  const id = 'checks#test_quote', path = 'test_checks.py';
  const content = "def test_quote():\n    assert quote('éléphant') == 'old'\n    assert quote('b') == 'b'\n";
  const quote = "quote('éléphant') returns 'new'.";
  const guard = { id, failure: 'different', files: [{ path, content }] };
  const evidence = { target: [], guard, publicSources: [{ path: 'README.md', text: quote }] };
  const change = { verdict: 'revise', side: 'guard', id, path, quote, line: 2, expected: "'new'", detail: 'Explicit example.' };
  expect(parseRepairTestReview(JSON.stringify(change), evidence)).toEqual(change);
  expect(parseRepairTestReview(JSON.stringify({ ...change, quote: 'invented' }), evidence).verdict).toBe('unresolved');
  expect(correctedPytestExpectation(content, id, 2, "'new'")).toBe(content.replace("'old'", "'new'"));
  for (const expression of ["'new'\nassert True", 'factory()', 'f"{side_effect()}"', 'answer = 3']) {
    expect(correctedPytestExpectation(content, id, 2, expression)).toBeUndefined();
  }
  expect(correctedPytestExpectation(content, id + '[case1]', 2, "'new'")).toBeUndefined();
  expect(correctedPytestExpectation(content, 'checks#test_other', 2, "'new'")).toBeUndefined();
});

it('replays a corrected generated assertion and preserves the other case and the production bytes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'repair-review-'));
  try {
    const inventory: Record<string, string> = {};
    const put = async (file: string, content: string) => {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
      inventory[file] = repairFileHash(content);
    };
    const code = "def quote():\n    return 'legacy'\n";
    const patch = "def quote():\n    return 'current'\n";
    const requirement = "quote() returns 'current'.";
    await put('billing.py', code);
    await put('.recast-tests/run.cjs', RETAINED_TEST_RUNNER);
    await put('.recast-tests/README.md', RETAINED_TEST_README);
    async function suite(id: string, expected: string) {
      const directory = retainedTestDirectory(id), testRoot = directory + '/tests';
      const file = testRoot + '/test_quote.py', runner = directory + '/run.cjs';
      const test = `def test_quote():\n    assert quote() == '${expected}'\ndef test_stable():\n    assert True\n`;
      await put(file, test);
      const xmlId = id + '.module';
      await put(runner, `const fs = require('node:fs');
const test = fs.readFileSync(${JSON.stringify(file)}, 'utf8');
const source = fs.readFileSync('billing.py', 'utf8');
const value = /return '(\\w+)'/.exec(source)[1];
const expectation = /quote\\(\\) == '(\\w+)'/.exec(test)[1];
const failure = value === expectation ? '' : '<failure>Expected '+expectation+'; observed '+value+'</failure>';
fs.mkdirSync(${JSON.stringify(directory + '/results')}, { recursive: true });
fs.writeFileSync(${JSON.stringify(directory + '/results/tests.xml')}, '<testsuite><testcase classname="${xmlId}" name="test_quote">'+failure+'</testcase><testcase classname="${xmlId}" name="test_stable"/></testsuite>');
process.exitCode = failure ? 1 : 0;\n`);
      const manifest: RetainedTestSuite = { id, directory, schemaVersion: 1, framework: 'pytest', testRoots: [testRoot], testPaths: [file],
        files: [file, runner].map(path => ({ path, sha256: inventory[path]! })), status: 'failed', command: 'fixture' };
      await put(directory + '/manifest.json', JSON.stringify(manifest));
      return { manifest, file, test, id: xmlId + '#test_quote', stable: xmlId + '#test_stable' };
    }
    const target = await suite('target', 'current'), guard = await suite('guard', 'legacy');
    const owner: ProjectPipelineModule = { id: 'owner', name: 'Billing', status: 'completed', dependsOn: [], candidates: [],
      target: { id: 'owner', kind: 'module', name: 'Billing', language: 'Python', path: 'billing.py', signature: 'quote()',
        module: { sourceFiles: ['billing.py'], coreApis: ['quote'], dependsOn: [] } } };
    owner.verificationBatches = [target, guard].map(test => ({ id: test.manifest.id, originalModuleId: owner.id,
      name: test.manifest.id, target: owner.target, retainedTests: test.manifest }));
    const compile = { executable: 'node', args: [] };
    const results = (passed: string[], failed: string[]): TestReplay => ({ command: compile, durationMs: 1, startedAt: '',
      success: !failed.length, exitCode: failed.length ? 1 : 0, output: '', diagnostics: [], cases: { passed, failed } });
    const witness = { suiteId: 'guard', suiteHash: suiteFingerprint(guard.manifest), lostCase: guard.id, fixedCases: [target.id] };
    const task = { id: 'task', key: 'task', reporterId: 'target', ownerId: owner.id, discoveries: [], suiteHash: suiteFingerprint(target.manifest),
      feedback: { attempt: 2, status: 'failure', failingTests: [{ id: target.id, message: 'Observed legacy', versions: target.manifest.files }] },
      status: 'rejected', attempts: [{ sourceHash: 's', status: 'rejected', tradeoff: witness,
        replays: [{ suiteId: 'target', before: results([target.stable], [target.id]), after: results([target.stable, target.id], []) },
          { suiteId: 'guard', before: results([guard.stable, guard.id], []), after: results([guard.stable], [guard.id]) }] }] } satisfies ProjectDefectRepair;
    const run: ProjectPipelineRun = { id: 'run', repositoryId: 'repo', projectId: 'billing', analysisRevision: 'r',
      projectName: 'Billing', stage: 'verifying', status: 'running', createdAt: '', updatedAt: '', events: [],
      acceptance: 'unverified', reportAvailable: false, outputRoot: root, requirement,
      configuration: { workflow: 'repository', compileCommand: compile }, modules: [owner], checkpoint: { sourceHash: 's', files: inventory } };
    const regression = { witness, changes: [{ path: 'billing.py', before: code, after: patch, applied: true }] };
    const model = { apiBase: 'https://example.invalid/v1', apiKey: 'unused', model: 'fixture' };
    const signal = new AbortController().signal;
    const decide = vi.fn(async () => ({ verdict: 'revise' as const, side: 'guard' as const, id: guard.id, path: guard.file,
      line: 2, quote: requirement, expected: "'current'", detail: 'The published result is current.' }));
    const review = await reviewProjectRepairTests(task, run, regression, signal, model, undefined, decide);
    expect(review.verdict).toBe('corrected');
    expect(await readFile(path.join(root, guard.file), 'utf8')).toBe(guard.test.replace("'legacy'", "'current'"));
    expect(await readFile(path.join(root, target.file), 'utf8')).toBe(target.test);
    expect(await readFile(path.join(root, 'billing.py'), 'utf8')).toBe(code);
    expect(decide).toHaveBeenCalledOnce();
  } finally { await rm(root, { recursive: true, force: true }); }
});
