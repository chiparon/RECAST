import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexWorkspaceTranslationRuntime } from './codex-workspace-translation-runtime';
import { runRepositoryTurn } from './repository-codex-turn';
import type { FrozenRepairReplay } from './repository-project-tools';

vi.mock('./repository-codex-turn', () => ({ runRepositoryTurn: vi.fn() }));

it.each([true, false])('builds a resumed repair with frozen public inputs (public tests enabled: %s)', async enabled => {
  const root = await mkdtemp(join(tmpdir(), 'repair-build-'));
  const command = { executable: process.execPath, args: ['checks/build.cjs'] };
  await mkdir(join(root, 'checks'));
  await writeFile(join(root, 'main.txt'), 'wrong');
  await writeFile(join(root, 'checks/build.cjs'), `const fs=require('node:fs');
if(fs.existsSync('private.txt')) throw Error('private verifier artifact leaked');
if(fs.readFileSync('main.txt','utf8')!=='fixed') throw Error('wrong implementation');
console.log('ran trusted build');`);
  await writeFile(join(root, 'private.txt'), 'private verifier artifact');
  const runtime = new CodexWorkspaceTranslationRuntime({
    workspaceRoot: root, compileCommand: command, codexCommand: process.execPath, repositorySession: { id: 'owner' },
    stagingProtectedFiles: ['checks/build.cjs','private.txt'], publicBuildFiles: ['checks/build.cjs'],
    ...(enabled ? { translatorPublicTests: { command, protectedFiles: ['checks/build.cjs'] } } : {}),
  });
  vi.mocked(runRepositoryTurn).mockImplementationOnce(async options => {
    expect(options.sessionId).toBe('owner');
    const call = options.execute;
    expect(await call('compile', {})).toMatchObject({ success: false, output: expect.stringContaining('wrong implementation') });
    const { hash } = await call('read_file', { path: 'main.txt' }) as { hash: string };
    await call('write_file', { path: 'main.txt', expectedHash: hash, content: 'fixed' });
    expect(await call('compile', {})).toMatchObject({ success: true, output: expect.stringContaining('ran trusted build') });
    for (const file of ['checks/build.cjs','private.txt']) {
      await expect(call('read_file', { path: file })).rejects.toThrow('outside readable inventory');
    }
    return { sessionId: 'owner', startedAt: new Date().toISOString(), lastMessage: 'fixed', durationMs: 1, calls: [], usage: undefined, exitCode: 0 };
  });
  try {
    let run = runtime.startVerificationRepair({ spec: 'Fix main.txt', sourceLanguage:'Text',targetLanguage:'Text',
      workspaceFiles:['main.txt'],writeFiles:['main.txt'],context:[] }, { taskId:'task',ownerModuleId:'repo' },
      { attempt:1,status:'failure',issue:{kind:'translation',description:'wrong implementation'},
        failingTests:[{id:'public behavior',message:'expected fixed',versions:[]}] });
    while (!['completed','failed','cancelled','interrupted'].includes(run.status)) {
      await new Promise(resolve=>setTimeout(resolve,20)); run = runtime.get(run.id);
    }
    expect(run.error).toBeUndefined();
    expect(run.status).toBe('completed');
    expect(await readFile(join(root,'main.txt'),'utf8')).toBe('fixed');
  } finally { await runtime.shutdown(); await rm(root,{recursive:true,force:true}); }
});

it('edits and replays the pinned assertion twice inside one resumed Translator turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repair-witness-'));
  const testPath = 'tests/assigned.txt', testSource = 'the answer equals 4';
  const initial = 'wrong';
  await mkdir(join(root, 'tests'));
  await writeFile(join(root, testPath), testSource);
  await writeFile(join(root, 'answer.txt'), initial);
  const observed: string[] = [];
  const replay: FrozenRepairReplay = async (changes, signal, check) => {
    signal.throwIfAborted();
    expect(await readFile(join(root, 'answer.txt'), 'utf8')).toBe(initial);
    const answer = changes.get('answer.txt') ?? initial;
    if (check && 'call' in check) {
      expect(check).toEqual({ call: 'billing.quote(1)', requirementQuote: 'Quoted public example.' });
      return { success: true, outcome: 'changed', cases: [],
        comparison: { call: check.call, baseline: '3', staged: { status: 'value', value: answer } } };
    }
    observed.push(answer);
    const success = answer === '4';
    return { success, outcome: success ? 'passed' : 'failed',
      cases: [{ id: 'answer', status: success ? 'passed' : 'failed', message: success ? undefined : 'observed ' + answer }] };
  };
  replay.publicCalls = true;
  const runtime = new CodexWorkspaceTranslationRuntime({
    workspaceRoot: root, codexCommand: process.execPath, compileCommand: { executable: process.execPath, args: ['--version'] },
    repositorySession: { id: 'original-owner' }, stagingProtectedFiles: [testPath], frozenRepairReplay: replay,
  });
  vi.mocked(runRepositoryTurn).mockImplementationOnce(async options => {
    expect(options.sessionId).toBe('original-owner');
    expect(options.prompt).toContain('run_tests({"module":"frozen"})');
    expect(options.prompt).toContain('locate the layer that owns the behavior');
    expect(options.prompt).toContain('public calls that exercise the edited path differently');
    const call = options.execute;
    expect(await call('list_files', {})).toMatchObject({ moduleTests: ['frozen', 'public-call'] });
    expect(await call('read_file', { path: testPath })).toMatchObject({ content: testSource });
    await expect(call('write_file', { path: testPath, content: 'pass' })).rejects.toThrow('read-only');
    await expect(call('run_tests', {})).rejects.toThrow('No public project tests configured');
    await expect(call('run_tests', { module: 'some-other-suite' })).rejects.toThrow('Unknown');
    await expect(call('run_tests', { module: 'frozen', command: 'override' })).rejects.toThrow('only a listed');
    const edit = async (content: string) => {
      const { hash } = await call('read_file', { path: 'answer.txt' }) as { hash: string };
      await call('write_file', { path:'answer.txt', expectedHash: hash, content });
    };
    await edit('3');
    expect(await call('run_tests', { module: 'frozen' })).toMatchObject({ success: false, cases: [{ message: 'observed 3' }] });
    await edit('4');
    expect(await call('run_tests', { module: 'frozen' })).toMatchObject({ success: true, cases: [{ id: 'answer', status: 'passed' }] });
    expect(await call('run_tests', { module: 'public-call', call: 'billing.quote(1)', requirementQuote: 'Quoted public example.' }))
      .toMatchObject({ outcome: 'changed', comparison: { baseline: '3', staged: { value: '4' } } });
    await expect(call('run_tests', { module: 'public-call', call: 'billing.quote(1)', requirementQuote: 'quote', command: 'override' }))
      .rejects.toThrow('Invalid public-call');
    return { sessionId: 'original-owner', startedAt: new Date().toISOString(), lastMessage: 'Fixed and replayed the assertion.',
      durationMs: 1, calls: [], usage: undefined, exitCode: 0 };
  });
  try {
    let run = runtime.startVerificationRepair({ spec: 'The answer equals 4.', sourceLanguage: 'Text', targetLanguage: 'Text',
      workspaceFiles: ['answer.txt'], writeFiles: ['answer.txt'], context: [] }, { taskId: 'task', ownerModuleId: 'repo' },
      { attempt: 1, status: 'failure', issue: {kind: 'translation', description: 'wrong answer'}, failingTests: [
        { id: 'answer', message: 'expected 4', versions: [{ path: testPath, sha256: createHash('sha256').update(testSource).digest('hex') }] },
      ] });
    while (!['completed','failed','cancelled','interrupted'].includes(run.status)) {
      await new Promise(resolve => setTimeout(resolve, 20)); run = runtime.get(run.id);
    }
    expect(run.status, run.error).toBe('completed');
    expect(run.agent?.stages?.map(stage => stage.sessionId)).toEqual(['original-owner']);
    expect(observed).toEqual(['3', '4']);
    expect(await readFile(join(root, 'answer.txt'), 'utf8')).toBe('4');
    expect(await readFile(join(root, testPath), 'utf8')).toBe(testSource);
    const audit = await readFile(join(root, '.forexplore/workspace-translations', run.id + '.project-tools.ndjson'), 'utf8');
    expect(audit.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.module === 'frozen' && row.success)
      .map(row => row.outcome)).toEqual(['failed', 'passed']);
    expect(audit.trim().split('\n').map(line => JSON.parse(line)).find(row => row.module === 'public-call' && row.success))
      .toMatchObject({ outcome: 'changed' });
  } finally { await runtime.shutdown(); await rm(root, { recursive:true, force:true }); }
});
