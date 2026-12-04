import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexWorkspaceTranslationRuntime } from './codex-workspace-translation-runtime';
import { replayIntegrationChanges, reviewIntegrationChanges, type IntegrationReplayRecord } from './integration-repair-review';
import * as workspaceCompiler from './workspace-compiler';

it('keeps an independent formatter repair while declining a parser fix that breaks an existing case in a partly red suite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recast-routing-ab-')), root = join(dir,'project');
  await mkdir(root);
  await writeFile(join(root,'format.cjs'), 'exports.format = n => String(n);');
  await writeFile(join(root,'parse.cjs'), 'exports.parse = n => n === "1" ? 1 : 0;');
  const test = `const fs=require('node:fs'), p=require('./parse.cjs');
const passed=[]; if(p.parse("1")===1) passed.push("parses one"); if(p.parse("3")===3) passed.push("parses three");
fs.writeFileSync("report.json",JSON.stringify(passed)); process.exit(passed.length===2?0:1);`;
  await writeFile(join(root,'retained.cjs'), test);
  const cli = join(dir, 'agent.mjs');
  await writeFile(cli, `import { readFileSync,writeFileSync,mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
if(process.argv[2]==='sandbox'){
 if(process.env.RECAST_TEST_NATIVE_SANDBOX) process.exit(spawnSync('codex.exe',process.argv.slice(2),{stdio:'inherit'}).status??2);
 const args=process.argv.slice(process.argv.indexOf('--')+1);process.exit(spawnSync(args[0],args.slice(1),{stdio:'inherit'}).status??2);
}
readFileSync(0,'utf8');
const path='.agent-tmp/integration-checks/';mkdirSync(path,{recursive:true});
for(const [name,expectation] of [['format',"require(process.cwd()+'/format.cjs').format(2)==='02'"],['parse',"require(process.cwd()+'/parse.cjs').parse('2')===2"]]){
 writeFileSync(path+name+'.cjs',"if(!("+expectation+")){console.error('RECAST_ASSERTION_FAILED');process.exit(1)}");
}
writeFileSync('target/format.cjs',"exports.format = n => String(n).padStart(2,'0');");
writeFileSync('target/parse.cjs',"exports.parse = n => n === '2' ? 2 : 0;");
writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1],'Staged two repairs.'+'\\n\\n'+JSON.stringify({summary:'two repairs',
 findings:['format','parse'].map(name=>({requirement:name,check:name+'.cjs',files:[name+'.cjs']}))}));`);
  const runtime = new CodexWorkspaceTranslationRuntime({workspaceRoot:root,codexCommand:cli,
    compileCommand:{executable:process.execPath,args:['--check','format.cjs']},
    integrationGuards:[{id:'retained:parse',command:{executable:process.execPath,args:['retained.cjs']},files:['retained.cjs'],
      passedCases: async dir=>JSON.parse(await readFile(join(dir,'report.json'),'utf8'))}]});
  try {
    const start=runtime.start({taskKind:'project-integration',spec:'Format numbers with two digits and parse decimal input.',
      workspaceFiles:['format.cjs','parse.cjs'],writeFiles:['format.cjs','parse.cjs'],context:[],sourceLanguage:'JavaScript',targetLanguage:'JavaScript'});
    let run=runtime.get(start.id);
    while(!['completed','failed','cancelled'].includes(run.status)){
      await new Promise(resolve=>setTimeout(resolve,20));run=runtime.get(start.id);
    }
    expect(run.error).toBeUndefined();expect(run.status).toBe('completed');
    expect(run.changes.map(c=>c.path)).toEqual(['format.cjs']);
    expect(await readFile(join(root,'parse.cjs'),'utf8')).toContain('n === "1"');
    expect(run.events?.some(e=>e.message.includes('parses one'))).toBe(true);
  } finally {await runtime.shutdown();await rm(dir,{recursive:true,force:true});}
},15_000);

it('uses direct sandboxed Python and keeps an independent repair when another probe is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recast-probe-routing-'));
  try {
    const stage = join(dir, 'staging');
    const checks = join(stage, '.agent-tmp', 'integration-checks');
    await mkdir(checks, { recursive: true });
    const before = 'def render(n): return str(n)\n';
    const after = 'def render(n): return str(n).zfill(2)\n';
    const otherBefore = 'def broken(): return False\n';
    const retained = join(dir, 'retained.cjs');
    await writeFile(join(dir, 'facade.py'), before);
    await writeFile(join(dir, 'other.py'), otherBefore);
    await writeFile(retained, 'if (!require("node:fs").readFileSync("facade.py", "utf8").includes("def render")) process.exit(1);');
    await writeFile(join(checks, 'render.py'), 'from facade import render\n');
    await writeFile(join(checks, 'unavailable.py'), 'import nonexistent_package\n');
    // Stand in for the sandbox CLI and check the boundary rather than requiring Python on the unit-test host.
    const launcher = join(dir, 'sandbox.cjs');
    const python = join(dir, 'configured-python');
    await writeFile(launcher, `const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
assert.equal(process.argv[2], 'sandbox');
const [python, isolated, noCache, code, bootstrap, probe] = process.argv.slice(process.argv.indexOf('--')+1);
assert.equal(python, ${JSON.stringify(python)});
assert.deepEqual([isolated,noCache,code],['-I','-B','-c']);
assert.match(bootstrap,/runpy\.run_path/);
assert.equal(path.dirname(probe), path.join(process.cwd(),'.recast-integration-probe'));
if (path.basename(probe)==='unavailable.py') {console.error('missing dependency');process.exit(2);}
if (!fs.readFileSync('facade.py','utf8').includes('zfill')) {console.error('RECAST_ASSERTION_FAILED expected 02, got 2');process.exit(1);}`);
    const findings = [{ requirement: 'unavailable', files: ['other.py'], check: 'unavailable.py' },
      { requirement: 'render', files: ['facade.py'], check: 'render.py' }];
    const repair = { path: 'facade.py', before, after };
    let deferred: IntegrationReplayRecord | undefined;
    const result = await reviewIntegrationChanges({ source: dir, staging: stage, visible: new Map([['facade.py', before], ['other.py', otherBefore]]),
      changes: [{ path: 'other.py', before: otherBefore, after: 'def broken(): return True\n' }, repair], message: JSON.stringify({ findings }),
      compile: { executable: process.execPath, args: ['--version'] }, sandbox: { executable: process.execPath, args: [launcher] },
      guards: [{ id: 'retained', files: ['retained.cjs'], command: { executable: process.execPath, args: ['retained.cjs'] } }],
      pythonInterpreter: python, signal: new AbortController().signal, log: () => {}, saveDeferred: async record => { deferred = record; } });
    expect(result).toEqual([repair]);
    expect(deferred?.observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'baseline', check: 'probe:unavailable.py', available: false, assertionFailed: false }),
      expect.objectContaining({ phase: 'baseline', check: 'probe:render.py', assertionFailed: true }),
      expect.objectContaining({ phase: 'candidate', check: 'probe:render.py', passed: ['probe:render.py'] }),
      expect.objectContaining({ phase: 'candidate', check: 'retained', passed: ['retained'] }),
    ]));
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 15_000);

it.runIf(process.platform === 'win32')('uses the configured container launcher when the resolver returns forward slashes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recast-windows-launcher-'));
  const launcher = join(dir, 'ContainerPython.exe');
  const before = 'def render(n): return str(n)\n';
  const repair = { path: 'facade.py', before, after: 'def render(n): return str(n).zfill(2)\n' };
  const compile = { executable: process.execPath, args: ['--version'] };
  const originalCompile = workspaceCompiler.compileWorkspace;
  vi.stubEnv('RECAST_INTEGRATION_CONTAINER_PYTHON', launcher);
  const run = vi.spyOn(workspaceCompiler, 'compileWorkspace').mockImplementation(async (target, command, signal, options) => {
    if (command.executable === process.execPath) return originalCompile(target, command, signal, options);
    expect(command).toEqual({ executable: launcher, args: ['--recast-integration-probe',
      join(target, '.recast-integration-probe', 'render.py')] });
    const success = await readFile(join(target, repair.path), 'utf8') === repair.after;
    const output = success ? '' : 'RECAST_ASSERTION_FAILED';
    return { command, startedAt: new Date().toISOString(), durationMs: 0, exitCode: success ? 0 : 1,
      success, output, diagnostics: output ? [output] : [] };
  });
  try {
    const staging = join(dir, 'stage');
    const checks = join(staging, '.agent-tmp', 'integration-checks');
    await mkdir(checks, { recursive: true });
    await writeFile(join(dir, repair.path), before);
    await writeFile(join(checks, 'render.py'), 'from facade import render\n');
    expect(await reviewIntegrationChanges({
      source: dir, staging, visible: new Map([[repair.path, before]]), changes: [repair],
      message: JSON.stringify({ findings: [{ requirement: 'render', files: [repair.path], check: 'render.py' }] }),
      compile, sandbox: { executable: 'unexpected-sandbox.exe', args: [] }, guards: [],
      pythonInterpreter: launcher.replaceAll('\\', '/'), signal: new AbortController().signal, log: () => {},
    })).toEqual([repair]);
  } finally {
    run.mockRestore();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it('separates two fixes to the same file and keeps source intact if the retained test baseline cannot be measured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recast-pricing-seam-'));
  try {
    const stage = join(dir, 'stage'), checks = join(stage, '.agent-tmp', 'integration-checks');
    const entry = 'rates.cjs', initial = 'exports.net=n=>n;exports.fee=n=>n;', first = 'exports.net=n=>n*2;exports.fee=n=>n;',
      second = 'exports.net=n=>n;exports.fee=n=>n+1;';
    await writeFile(join(dir,entry), initial);
    const launcher = join(dir, 'sandbox.cjs');
    await writeFile(launcher, "const a=process.argv.slice(process.argv.indexOf('--')+1);process.exit(require('node:child_process').spawnSync(a[0],a.slice(1),{stdio:'inherit'}).status??2)");
    const findings = [];
    for (const [name, expected, edit] of [['net',4,first], ['fee',3,second]] as const) {
      await mkdir(join(checks,name), {recursive:true});
      await writeFile(join(checks,name,entry),edit);
      await writeFile(join(checks,name + '.cjs'), `if(require(process.cwd()+'/rates.cjs').${name}(2)!==${expected}){ console.error('RECAST_ASSERTION_FAILED');process.exit(1); }`);
      findings.push({requirement:name,files:[entry],check:name+'.cjs'});
    }
    const change = {path:entry,before:initial,after:second};
    const options = {source:dir, staging:stage, visible:new Map([[entry,initial]]), changes:[change],message:JSON.stringify({findings}),
      compile:{executable:process.execPath,args:['--check',entry]}, sandbox:{executable:process.execPath,args:[launcher]},
      signal:new AbortController().signal, log:()=>{}};
    expect(await reviewIntegrationChanges({...options,guards:[]})).toEqual([{...change,after:first}]);
    let saved: IntegrationReplayRecord | undefined;
    let environmentReady = false;
    const retained = join(dir, 'retained.cjs');
    await writeFile(retained, "if (process.env.RECAST_INTEGRATION_PROJECT_ROOT !== process.cwd()) process.exit(2);require('node:fs').writeFileSync('retained.json', '[\"original behavior\"]');");
    const guards = [{ id: 'existing-tests', files: ['retained.cjs'],
      command: { executable: process.execPath, args: ['retained.cjs'] },
      passedCases: async (snapshot: string) => environmentReady
        ? JSON.parse(await readFile(join(snapshot, 'retained.json'), 'utf8')) as string[] : undefined }];
    expect(await reviewIntegrationChanges({...options, guards, saveDeferred: async record => {
      saved = JSON.parse(JSON.stringify(record));
    }})).toEqual([]);
    expect(saved?.observations.at(-1)).toMatchObject({ check: 'existing-tests', phase: 'baseline', available: false });
    expect(saved?.proposals.map(proposal => proposal.edits[0]?.after)).toEqual([first, second]);
    expect(await readFile(join(dir,entry),'utf8')).toBe(initial);
    expect(await reviewIntegrationChanges({...options,message:JSON.stringify({summary:'looks fine',findings:[]}),guards:[]})).toEqual([]);
    await rm(stage, { recursive: true });
    environmentReady = true;
    const onDeferred = async () => { throw new Error('Expected the registered guard to produce a report.'); };
    expect(await replayIntegrationChanges({...options, guards, saveDeferred: onDeferred}, saved!)).toEqual([{...change, after:first}]);
    await writeFile(retained, '// altered guard');
    await expect(replayIntegrationChanges({...options, guards}, saved!)).rejects.toThrow('Source changed');
  } finally {await rm(dir,{recursive:true,force:true});}
},15_000);
