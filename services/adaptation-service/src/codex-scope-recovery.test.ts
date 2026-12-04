import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexWorkspaceTranslationRuntime } from './codex-workspace-translation-runtime';

async function fixture(script: string, integration = false) {
  const root = await mkdtemp(join(tmpdir(), 'recast-scope-recovery-'));
  const project = join(root, 'project'); await mkdir(project);
  await writeFile(join(project, 'main.js'), 'exports.answer = () => 0;\n');
  await writeFile(join(project, 'dependency.js'), 'exports.contract = 7;\n');
  await writeFile(join(project, 'acceptance.cjs'), "require('node:assert/strict').equal(require('./main.js').answer(), 42);\n");
  const state = join(root, 'calls.json'), cli = join(root, 'codex.mjs');
  await writeFile(cli, `import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
const prompt=readFileSync(0,'utf8'), state=process.env.RECAST_SCOPE_STATE;
const calls=existsSync(state)?JSON.parse(readFileSync(state,'utf8')):[];
calls.push({root:process.cwd(),source:readFileSync('target/main.js','utf8'),dependency:readFileSync('target/dependency.js','utf8'),feedback:prompt.includes('WORKSPACE SCOPE CORRECTION')});
writeFileSync(state,JSON.stringify(calls));
const finish=()=>writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1],'Completed');
${script}
`);
  const runtime = new CodexWorkspaceTranslationRuntime({ workspaceRoot: project, codexCommand: cli,
    environment: { RECAST_SCOPE_STATE: state }, maxModelTurns: 2, timeoutMs: 30_000,
    compileCommand: { executable: process.execPath, args: ['--check', 'main.js'] },
    verification: { command: { executable: process.execPath, args: ['acceptance.cjs'] }, protectedFiles: ['acceptance.cjs'] },
  });
  return { project, runtime,
    calls: async (): Promise<Array<{ root: string; source: string; dependency: string; feedback: boolean }>> => JSON.parse(await readFile(state,'utf8')),
    run: async () => {
      const started = runtime.start({ spec: 'answer returns 42; preserve the dependency contract', sourceLanguage: 'JavaScript', targetLanguage: 'JavaScript', context: [], workspaceFiles: ['main.js', 'dependency.js'], writeFiles: ['main.js'], translationMode: 'direct-translator', ...(integration ? { taskKind: 'project-integration' } : {}) });
      const deadline = Date.now()+20_000;
      while (Date.now()<deadline) {
        const run=runtime.get(started.id);
        if (['completed','failed','cancelled'].includes(run.status)) return run;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      throw new Error('Scope recovery did not finish');
    },
    close: async () => { await runtime.shutdown(); await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}); },
  };
}

describe('internal recovery of staging file mistakes', () => {
  it.each([false, true])('publishes only the intended source when self-checks create caches (integration=%s)', async integration => {
    const f=await fixture(`import { mkdirSync } from 'node:fs';
      writeFileSync('target/main.js','exports.answer = () => 42;');
      mkdirSync('target/pkg/__pycache__',{recursive:true});
      for (const module of ['__init__','base','helper','operator','anyset']) writeFileSync('target/pkg/__pycache__/'+module+'.cpython-312.pyc',Buffer.from([0,1,2]));
      mkdirSync('target/.pytest_cache/v/cache',{recursive:true});
      writeFileSync('target/.pytest_cache/v/cache/nodeids','[]'); writeFileSync('target/check.tsbuildinfo','{}'); finish();`, integration);
    try {
      const done=await f.run();
      expect(done.error).toBeUndefined(); expect(done.acceptance).toBe('behavior-verified');
      expect(await f.calls()).toHaveLength(1); expect(done.changes.map(c=>c.path)).toEqual(['main.js']);
      for (const path of ['pkg/__pycache__/base.cpython-312.pyc','.pytest_cache/v/cache/nodeids','check.tsbuildinfo'])
        await expect(readFile(join(f.project,path))).rejects.toMatchObject({code:'ENOENT'});
    } finally { await f.close(); }
  });

  it('restores a changed baseline cache and discards new cache contents before verification', async () => {
    const f=await fixture(`
      writeFileSync('target/main.js','exports.answer = () => 42;');
      writeFileSync('target/__pycache__/fixture.pyc',Buffer.from([0,9]));
      writeFileSync('target/__pycache__/extra.js','exports.extra=42;');
      writeFileSync('target/__pycache__/new.cpython-312.pyc',Buffer.from([0,2]));
    finish();`, true);
    try {
      await mkdir(join(f.project,'__pycache__'));
      await writeFile(join(f.project,'__pycache__/fixture.pyc'),Buffer.from([0,7]));
      const done=await f.run(); expect(done.error).toBeUndefined(); expect(done.acceptance).toBe('behavior-verified');
      expect(await f.calls()).toHaveLength(1); expect(done.changes.map(c=>c.path)).toEqual(['main.js']);
      expect(await readFile(join(f.project,'__pycache__/fixture.pyc'))).toEqual(Buffer.from([0,7]));
    } finally { await f.close(); }
  });

  it.runIf(process.env.RECAST_TEST_PYTHON)('handles real Python imports and explicit compilation in the same Translator turn', async () => {
    const f=await fixture(`import { execFileSync } from 'node:child_process';
      execFileSync(process.env.RECAST_TEST_PYTHON,['-c','import helper; from pathlib import Path; assert not Path("__pycache__").exists(); import py_compile; p=py_compile.compile("helper.py",doraise=True); assert Path(p).is_file()'],{cwd:'target'});
      writeFileSync('target/main.js','exports.answer = () => 42;'); finish();`);
    try {
      await writeFile(join(f.project,'helper.py'),'answer = 42\n');
      const done=await f.run(); expect(done.error).toBeUndefined(); expect(done.acceptance).toBe('behavior-verified');
      expect(await f.calls()).toHaveLength(1); expect(done.changes.map(c=>c.path)).toEqual(['main.js']);
      expect(done.events?.some(event=>event.message.includes('__pycache__/helper.'))).toBe(true);
    } finally { await f.close(); }
  });

  it.each([false, true])('discards target/debug.log without another model call (integration=%s)', async integration => {
    const f=await fixture("writeFileSync('target/main.js','exports.answer = () => 42;'); writeFileSync('target/debug.log','temporary diagnostic'); finish();",integration);
    try {
      const done=await f.run();
      expect(done.error).toBeUndefined(); expect(done.status).toBe('completed'); expect(done.acceptance).toBe('behavior-verified');
      expect(await f.calls()).toHaveLength(1);
      expect(await readFile(join(f.project,'debug.log'),'utf8').catch(()=>null)).toBeNull();
      expect(done.events?.some(event=>event.message.includes('已隔离'))).toBe(true);
    } finally { await f.close(); }
  });

  it.each(['edit', 'delete', 'new-source'])('filters %s and verifies the valid edits without another model call', async kind => {
    const mistake = kind==='edit' ? "writeFileSync('target/dependency.js','exports.contract = 99;');" : kind==='delete' ? "unlinkSync('target/dependency.js');" : "writeFileSync('target/unauthorized.cjs','exports.extra = true;');";
    const f=await fixture(`writeFileSync('target/main.js','exports.answer = () => 42;'); ${mistake} finish();`);
    try {
      const done=await f.run(), calls=await f.calls();
      expect(done.error).toBeUndefined(); expect(done.status).toBe('completed'); expect(done.acceptance).toBe('behavior-verified');
      expect(calls).toHaveLength(1);
      expect(await readFile(join(f.project,'dependency.js'),'utf8')).toBe('exports.contract = 7;\n');
      expect(await readFile(join(f.project,'unauthorized.cjs'),'utf8').catch(()=>null)).toBeNull();
      expect(done.modelTurns).toBe(1);
    } finally { await f.close(); }
  });

  it('recreates an accidentally deleted allowed file before asking the Agent to complete it', async () => {
    const f=await fixture("if(calls.length===1) unlinkSync('target/main.js'); else writeFileSync('target/main.js','exports.answer = () => 42;'); finish();");
    try {
      const done=await f.run();
      expect(done.status).toBe('completed'); expect((await f.calls())[1]?.source).toContain('0');
      expect(await readFile(join(f.project,'main.js'),'utf8')).toContain('42');
    } finally { await f.close(); }
  });

  it('checks the remaining implementation even when every attempt only edits a protected dependency', async () => {
    const f=await fixture("writeFileSync('target/dependency.js','exports.contract = 99;'); finish();");
    try {
      const done=await f.run();
      expect(done.status).toBe('failed'); expect(done.error).toMatch(/behavioral verification failed/i); expect(await f.calls()).toHaveLength(2);
      expect(done.compilations.at(-1)?.success).toBe(true);
      expect(await readFile(join(f.project,'main.js'),'utf8')).toContain('0');
      expect(await readFile(join(f.project,'dependency.js'),'utf8')).toContain('7');
    } finally { await f.close(); }
  });
  it.each([false, true])('publishes only target edits with Delta-style scratch directories (integration=%s)', async integration => {
    const f = await fixture(`import { mkdirSync } from 'node:fs';
      mkdirSync('tmp1wkj523y/target', {recursive:true});
      writeFileSync('tmp1wkj523y/target/main.js','exports.answer = () => -1;');
      writeFileSync('target/main.js','exports.answer = () => 42;');
      finish();`, integration);
    try {
      const done = await f.run();
      expect(done.acceptance).toBe('behavior-verified');
      expect(await f.calls()).toHaveLength(1);
      expect(done.events?.some(event => event.message.includes('tmp1wkj523y'))).toBe(true);
      expect(done.changes.map(change => change.path)).toEqual(['main.js']);
      await expect(readFile(join(f.project,'tmp1wkj523y/target/main.js'))).rejects.toMatchObject({code:'ENOENT'});
    } finally { await f.close(); }
  });
  it('removes a staging junction without reading or changing the linked directory', async () => {
    const f = await fixture(`import { symlinkSync } from 'node:fs'; import { dirname } from 'node:path';
      symlinkSync(dirname(state), 'target/scratch-link', process.platform === 'win32' ? 'junction' : 'dir');
      writeFileSync('target/main.js','exports.answer = () => 42;'); finish();`);
    try {
      const done = await f.run();
      expect(done.acceptance).toBe('behavior-verified');
      expect(await f.calls()).toHaveLength(1);
      expect(done.changes.map(change => change.path)).toEqual(['main.js']);
    } finally { await f.close(); }
  });
});
