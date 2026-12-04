import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { createLangChainAgentHost } from './agent/langchain-runtime.js';
import { ScriptedChatModel } from '../../test-support/scripted-chat-model.js';
import { AIMessage } from '@langchain/core/messages';
import { messageText } from './agent/messages.js';
import { createWriteTargetTestTool } from './tools/write-target-test.js';
import { createTestArtifactRecorder } from './test-artifact-recorder.js';
import { copyRetainedTestSuite, readRetainedTestSuite, recoverRetainedTestDelivery, retainedTestDirectory, RETAINED_TEST_RUNNER, upgradeRetainedTestRunner } from './test-artifacts.js';
import type { ToolRuntimeContext, ToolState } from './tools/common.js';

const roots: string[] = [], exec = promisify(execFile);
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function temporary(inRepository = false) {
  const root = await mkdtemp(join(inRepository ? process.cwd() : tmpdir(), '.recast-retention-')); roots.push(root); return root;
}
async function fixture() {
  const root = await temporary(true), source = join(root, 'source'), output = join(root, 'output');
  await mkdir(source); await mkdir(output);
  const directory = retainedTestDirectory('prices'), testRoot = `${directory}/tests`, testPath = `${testRoot}/price.test.mjs`;
  await mkdir(join(source, testRoot), { recursive: true });
  await writeFile(join(source, 'price.mjs'), 'export const price = value => value * 2;\n');
  await writeFile(join(source, 'package.json'), JSON.stringify({ type: 'module', devDependencies: { vitest: '*' } }));
  await writeFile(join(source, testPath), `import { expect, test } from 'vitest'; import { price } from '../../../price.mjs'; test('doubles a price',()=>expect(price(3)).toBe(6));\n`);
  const runtime: ToolRuntimeContext = { sourceLanguage: 'JavaScript', targetLanguage: 'JavaScript', sourceProjectPath: source, targetProjectPath: source,
    sourcePath: 'price.mjs', targetPath: 'price.mjs', targetFunction: { path: 'price.mjs', name: 'price' }, sourceDirectory: '.', targetDirectory: '.',
    testRoots: [testRoot], testRunner: 'vitest', targetTest: { executable: 'npm', args: ['test', '--'] } };
  const state: ToolState = { functionGroupTests: [{ status: 'success', testPaths: [testPath], tests: { executed: 1, passed: 1, failed: 0, skipped: 0 }, functions: [], failures: [], stdout: '', stderr: '', exitCode: 0 }] };
  const record = createTestArtifactRecorder(runtime, state, { id: 'prices' });
  await record(); const suite = (await readRetainedTestSuite(source, 'prices'))!;
  return { root, source, output, testPath, directory, record, suite, state };
}

it('keeps frozen test bytes in a fresh checkout with Git newline conversion enabled', async () => {
  const { source, output, suite } = await fixture();
  const git = (...args: string[]) => exec('git', ['-c', 'core.autocrlf=true', '-C', source, ...args]);
  await git('init', '-q');
  await git('add', '--force', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'core.hooksPath=', 'commit', '--no-gpg-sign', '-qm', 'delivery');
  await git('clone', '-q', '--local', source, output);
  expect(await readRetainedTestSuite(output, suite.id)).toEqual(suite);
});

it('replays independent suites after a failure and reports every failing owner at the end', async () => {
  const root = await temporary(), runner = join(root, '.recast-tests', 'run.cjs');
  await mkdir(dirname(runner));
  await writeFile(runner, RETAINED_TEST_RUNNER);
  const ids = ['invoice', 'tax', 'receipt'];
  for (const [index, id] of ids.entries()) {
    const dir = join(dirname(runner), String(index).padStart(24, '0'));
    await mkdir(dir);
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ id }));
    await writeFile(join(dir, 'run.cjs'), 'console.log("observed '+id+'"); process.exitCode='+ (index === 1 ? 0 : 1));
  }
  const outcome = await exec(process.execPath, [runner]).catch(error => error);
  expect(outcome.code).toBe(1);
  for (const id of ids) expect(outcome.stdout).toContain('observed '+id);
  expect(outcome.stderr.trim().split(/\r?\n/)).toEqual(['RECAST_SUITE_FAILED "invoice"', 'RECAST_SUITE_FAILED "receipt"']);
});

it('upgrades a resumed delivery with the original runner and preserves an unrecognized file', async () => {
  const root = await temporary(), runner = join(root, '.recast-tests', 'run.cjs');
  await mkdir(dirname(runner));
  // Exact bytes delivered by the original Host. The checksum prevents replacing user edits.
  const original = `'use strict';
const fs = require('node:fs'), path = require('node:path'), {spawnSync} = require('node:child_process');
const suites = fs.readdirSync(__dirname).sort().filter(name => /^[a-f0-9]{24}$/.test(name) && fs.existsSync(path.join(__dirname,name,'manifest.json')));
if (!suites.length) { console.error('No retained RECAST test suites.'); process.exit(1); }
for (const suite of suites) {
 const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,suite,'manifest.json'),'utf8'));
 console.log('Running RECAST test suite: '+manifest.id);
 const result = spawnSync(process.execPath,[path.join(__dirname,suite,'run.cjs')],{cwd:path.dirname(__dirname),stdio:'inherit',shell:false,windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
 if (result.error) console.error(result.error.message);
 if (result.error || result.status !== 0) {console.error('RECAST_SUITE_FAILED '+JSON.stringify(manifest.id));process.exit(result.status || 1);}
}
`;
  await writeFile(runner, original);
  await upgradeRetainedTestRunner(root);
  await upgradeRetainedTestRunner(root);
  expect(await readFile(runner, 'utf8')).toBe(RETAINED_TEST_RUNNER);
  await writeFile(runner, '// custom');
  await expect(upgradeRetainedTestRunner(root)).rejects.toThrow();
  expect(await readFile(runner, 'utf8')).toBe('// custom');
});

it('retains tests through a model interruption, isolates existing tests and checkpoints every write', async () => {
  const root = await temporary(), output = join(root, 'output'); await mkdir(output);
  await mkdir(join(root, 'tests')); await writeFile(join(root, 'tests', 'enterprise_test.py'), 'DO NOT CHANGE');
  let testPath = '', updates = 0;
  const host = createLangChainAgentHost({ retainTests: { id: 'module', onUpdate: async (from, suite) => { updates++; await copyRetainedTestSuite(from, output, suite); } },
    model: new ScriptedChatModel([async messages => {
      const prompt = messages.map(message => messageText(message)).join('\n');
      testPath = `${prompt.match(/Authorized test roots: ([^\n]+)/)![1]}/test_price.py`;
      return new AIMessage({ content: '', tool_calls: [{ id: 'write', name: 'write_target_test', args: { path: testPath, content: 'def test_price():\n    assert 2 == 2\n' }, type: 'tool_call' }] });
    }, () => { throw new Error('model interrupted'); }]),
  });
  await expect(host.run({
    taskContext: { sourceLanguage: 'Python', targetLanguage: 'Python', sourceProjectPath: root, targetProjectPath: root, sourcePath: 'price.py', targetPath: 'price.py', targetFunction: { path: 'price.py', name: 'price' } },
    systemPrompt: 'test', userPrompt: 'test', tools: [createWriteTargetTestTool()] })).rejects.toThrow('model interrupted');
  expect(await readFile(join(root, 'tests', 'enterprise_test.py'), 'utf8')).toBe('DO NOT CHANGE');
  expect(await readFile(join(output, testPath), 'utf8')).toContain('assert 2 == 2');
  expect((await readRetainedTestSuite(output, 'module'))?.status).toBe('not-run'); expect(updates).toBeGreaterThanOrEqual(2);
});

it('replays a delivered Vitest suite after relocation and fails when the actual production behavior regresses', async () => {
  const f = await fixture();
  await cp(join(f.source, 'package.json'), join(f.output, 'package.json')); await cp(join(f.source, 'price.mjs'), join(f.output, 'price.mjs'));
  await copyRetainedTestSuite(f.source, f.output, f.suite);
  // No reference to the verifier temporary tree is needed by the project.
  await rm(f.source, { recursive: true, force: true });
  const result = await exec(process.execPath, ['.recast-tests/run.cjs'], { cwd: f.output, windowsHide: true, timeout: 30_000 });
  expect(result.stdout).toContain('Retained RECAST suite passed');
  await writeFile(join(f.output, 'price.mjs'), 'export const price = value => value;\n');
  await expect(exec(process.execPath, ['.recast-tests/run.cjs'], { cwd: f.output, windowsHide: true, timeout: 30_000 })).rejects.toMatchObject({ code: 1 });
}, 60_000);

it('updates a fixed suite without duplication and recovers a partially applied delivery from its staged bytes', async () => {
  const f = await fixture(); await copyRetainedTestSuite(f.source, f.output, f.suite);
  await writeFile(join(f.source, f.testPath), (await readFile(join(f.source, f.testPath), 'utf8')) + '// second attempt\n');
  await f.record(); const next = (await readRetainedTestSuite(f.source, 'prices'))!;
  const pending = join(f.output, '.recast-tests-delivery', f.directory.split('/')[1]!);
  await cp(f.source, join(pending, 'files'), { recursive: true }); await writeFile(join(pending, 'ready'), 'prices');
  await writeFile(join(f.output, f.testPath), 'partial update');
  await recoverRetainedTestDelivery(f.output, 'prices');
  expect(await readRetainedTestSuite(f.output, 'prices')).toEqual(next);
  expect(next.testPaths).toEqual([f.testPath]);
  await expect(readFile(join(pending, 'ready'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects changed artifacts, path escalation and collisions with existing enterprise tests', async () => {
  const f = await fixture();
  const manifest = join(f.source, f.directory, 'manifest.json');
  await writeFile(join(f.source, f.testPath), 'unexpected changed test');
  await expect(readRetainedTestSuite(f.source, 'prices')).rejects.toThrow('changed');
  await f.record();
  const forged = JSON.parse(await readFile(manifest, 'utf8'));
  forged.files.push({ path: 'price.mjs', sha256: createHash('sha256').update(await readFile(join(f.source, 'price.mjs'))).digest('hex') });
  await writeFile(manifest, JSON.stringify(forged));
  await expect(readRetainedTestSuite(f.source, 'prices')).rejects.toThrow('Invalid retained test file');
  // Existing roots receive a module namespace, and even a matching name cannot
  // overwrite an enterprise-owned file unless a prior Host manifest owns it.
  const testRoot = `tests/recast/${f.directory.split('/')[1]}`;
  const path = `${testRoot}/existing.test.mjs`;
  await mkdir(join(f.source, testRoot), { recursive: true }); await mkdir(join(f.output, testRoot), { recursive: true });
  await writeFile(join(f.source, path), 'generated'); await writeFile(join(f.output, path), 'enterprise');
  await rm(manifest);
  const runtime: ToolRuntimeContext = { sourceLanguage: 'JavaScript', targetLanguage: 'JavaScript', sourceProjectPath: f.source, targetProjectPath: f.source, sourcePath: 'price.mjs', targetPath: 'price.mjs', targetFunction: { path: 'price.mjs', name: 'price' }, sourceDirectory: '.', targetDirectory: '.', testRoots: [testRoot], testRunner: 'vitest', targetTest: { executable: 'npm', args: [] } };
  await createTestArtifactRecorder(runtime, {}, { id: 'prices' })();
  await expect(copyRetainedTestSuite(f.source, f.output, (await readRetainedTestSuite(f.source, 'prices'))!)).rejects.toThrow('overwrite');
  expect(await readFile(join(f.output, path), 'utf8')).toBe('enterprise');
});
