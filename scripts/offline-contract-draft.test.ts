import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { offlineContractDraft } from './translation-verifier-offline.js';
import { defaultToolContextResolver } from '../services/translation-verifier/src/host/testing/tool-context.js';
import { bindFunctionGroupTestRunner, bindTestRunner } from '../services/translation-verifier/src/host/testing/test-runner.js';
import { prepareContractTestBaseline } from '../services/translation-verifier/src/host/testing/contract-test-baseline.js';
import { writeTargetTest } from '../services/translation-verifier/src/host/tools/write-target-test.js';
import { runFunctionGroupTests } from '../services/translation-verifier/src/host/tools/run-function-group-tests.js';
import type { ContractTestDraftInput } from '../apps/vscode-extension/src/project-contract-test-draft.js';
import type { ContractTestDraft } from '../services/translation-verifier/src/types.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function project() { const root = await mkdtemp(join(tmpdir(), 'offline-draft-')); roots.push(root); return root; }

function moduleInput(root: string, id: string) {
  return { root, moduleId: id, requirement: id + '(2) returns 4.', env: { DEEPSEEK_API_KEY: 'offline' }, protectedFiles: [],
    target: { language: 'Python' as const, name: id, signature: id + '(x)', module: { sourceFiles: [id + '.py'], coreApis: [], dependsOn: [] } } };
}

it('starts drafting once on Translator entry, returns no draft if a module was skipped, and cancels a pending draft on failure', async () => {
  const root = await project(), input = moduleInput(root, 'double');
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const draft = vi.fn(async ({ signal }: ContractTestDraftInput) => {
    entered();
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    throw new Error('unreachable');
  });
  const skipped = offlineContractDraft(input, draft);
  await expect(skipped.forVerifier()).resolves.toEqual({});
  await skipped.close(); skipped.onTranslatorStart();
  const current = offlineContractDraft(input, draft);
  current.onTranslatorStart(); current.onTranslatorStart(); await started;
  await current.close();
  expect(draft).toHaveBeenCalledTimes(1);
  expect(draft.mock.calls[0]![0].testRoot).toBe('tests/translation-verifier');
  await expect(current.forVerifier()).resolves.toEqual({});
});

it.runIf(process.env.RECAST_TEST_VERIFIER_PYTHON).each([false, true])('runs two modules with the same proposed pytest basename (rollback = %s)', async rollback => {
  const root = await project();
  for (const [index, id] of ['twice', 'square'].entries()) {
    const input = moduleInput(root, id);
    const current = offlineContractDraft({ ...input, rollbackDrafts: rollback }, async ({ requirement, testRoot }) => {
      expect(testRoot).toBe('tests/translation-verifier');
      return { framework: 'pytest', scenarios: [{ input: id + '(2)', expected: '4', requirementQuote: requirement }],
        files: [{ name: 'test_contract.py', content: `from ${id} import ${id}\ndef test_contract():\n    assert ${id}(2) == 4\n` }] } satisfies ContractTestDraft;
    });
    current.onTranslatorStart();
    const options = await current.forVerifier();
    expect(options.contractTestDraft?.files).toHaveLength(1);
    await writeFile(join(root, id + '.py'), `def ${id}(x):\n    return ${index === 0 ? 'x + x' : 'x * x'}\n`);
    const target = { path: id + '.py', name: id };
    const group = { schemaVersion: '3.1' as const, mode: 'requirement' as const, sourceLanguage: 'Python', targetLanguage: 'Python',
      targetProjectPath: root, requirement: input.requirement, functions: [{ target }] };
    const runtime = await defaultToolContextResolver({ sourceLanguage: 'Python', targetLanguage: 'Python', sourceProjectPath: root,
      targetProjectPath: root, sourcePath: target.path, targetPath: target.path, targetFunction: target, functionGroup: group });
    try {
      const context = { runtime, runner: bindTestRunner({ runtime }), functionGroupRunner: bindFunctionGroupTestRunner({ runtime }), onTestWritten: options.onTestWritten };
      const result = await prepareContractTestBaseline(context, options.contractTestDraft!, options.contractTestModuleId, options.contractPublicDeclarations);
      expect(result.observation?.tests).toMatchObject({ passed: rollback ? 1 : index + 1, failed: 0 });
      if (rollback) {
        if (index === 1) expect(await readFile(join(root, 'twice.py'), 'utf8')).toContain('NotImplementedError');
        const revision = options.contractTestDraft!.files[0]!.content + `\ndef test_zero():\n    assert ${id}(0) == 0\n`;
        await writeTargetTest(context, { path: result.observation!.testPaths[0]!, content: revision });
        expect((await runFunctionGroupTests(context)).tests).toMatchObject({ passed: 2, failed: 0 });
        await writeFile(join(root, id + '.py'), `def ${id}(x):\n    raise NotImplementedError\n`);
        const [archived] = await current.rollback(join(root, 'snapshot', id));
        expect(await readFile(archived!.archive!, 'utf8')).toBe(revision);
        await expect(readFile(join(root, archived!.path))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    } finally { await current.close(); await runtime.cleanup?.(); }
  }
}, 30_000);

it('only rolls back host-created files whose identity and contents still match', async () => {
  const root = await project(), input = moduleInput(root, 'twice');
  const draft: ContractTestDraft = { bindingVersion: 1, framework: 'maven', scenarios: [{ input: '2', expected: '4', requirementQuote: input.requirement }],
    files: [{ name: 'ExistingTest.java', content: 'class ExistingTest {}' }, { name: 'NewTest.java', content: 'class NewTest {}' }] };
  for (const replaced of [false, true]) {
    const current = offlineContractDraft({ ...input, rollbackDrafts: true }, async () => draft);
    current.onTranslatorStart();
    const options = await current.forVerifier();
    const target = { path: 'src/Twice.java', name: 'twice' };
    const testRoot = 'tests/' + (replaced ? 'replaced' : 'edited');
    await mkdir(join(root, testRoot), { recursive: true });
    const a = join(root, testRoot, 'ExistingTest.java'), b = join(root, testRoot, 'NewTest.java');
    await writeFile(a, draft.files[0]!.content);
    const runtime = { sourceLanguage: 'Java', targetLanguage: 'Java', sourceProjectPath: root, targetProjectPath: root,
      sourcePath: target.path, targetPath: target.path, targetFunction: target, sourceDirectory: 'src', targetDirectory: 'src',
      testRoots: [testRoot], testRunner: 'maven' as const, targetTest: { executable: process.execPath, args: [] } };
    // Simulate a runner error after staging. Ownership must already have been recorded.
    await expect(prepareContractTestBaseline({ runtime, runner: bindTestRunner({ runtime }), onTestWritten: options.onTestWritten }, options.contractTestDraft!, options.contractTestModuleId))
      .rejects.toThrow('requires a function-group test runner');
    if (replaced) { await rename(b, b + '.old'); await writeFile(b, draft.files[1]!.content); }
    else await writeFile(b, '// manual edit');
    const records = await current.rollback(join(root, 'snapshot'));
    expect(records.map(file => file.path)).toEqual([testRoot + '/NewTest.java']);
    expect(records[0]!.archive).toBeUndefined();
    expect(await readFile(a, 'utf8')).toBe(draft.files[0]!.content);
    expect(await readFile(b, 'utf8')).toBe(replaced ? draft.files[1]!.content : '// manual edit');
    await current.close();
  }
});
