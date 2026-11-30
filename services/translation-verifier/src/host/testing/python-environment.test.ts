import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { resolveVerifierPython } from './python-environment.js';
import { defaultToolContextResolver } from './tool-context.js';
import { bindTestRunner } from './test-runner.js';
import { compileWorkspace } from '../../../../adaptation-service/src/workspace-compiler';
import { createTestArtifactRecorder } from '../test-artifact-recorder.js';

it('reports an explicitly selected broken interpreter without silently switching projects', async () => {
  const missing=join(tmpdir(),'nonexistent-recast-verifier-python.exe');
  await expect(resolveVerifierPython(tmpdir(),{...process.env,PYTHON_COMMAND:missing})).rejects.toMatchObject({
    reason:'test-environment-failure',message:expect.stringContaining(missing),
  });
});

it.runIf(process.env.RECAST_TEST_VERIFIER_PYTHON)('produces real pytest and branch coverage evidence, and identifies an unsatisfied project dependency',async()=>{
  const root=await mkdtemp(join(tmpdir(),'recast-python-env-test-'));
  try {
    await writeFile(join(root,'model.py'),'def absolute(x):\n    if x < 0:\n        return -x\n    return x\n');
    await mkdir(join(root,'tests'));
    await writeFile(join(root,'pyproject.toml'),'[project]\nname="smoke"\nversion="0"\nrequires-python=">=3.10"\n');
    const target={path:'model.py',name:'absolute'};
    const selected=await resolveVerifierPython(root);
    const broken=join(root,'does-not-exist');
    vi.stubEnv('PYTHON_COMMAND',broken);
    const runtime=await defaultToolContextResolver({targetFunction:target,targetPath:target.path,sourcePath:target.path,sourceLanguage:'python',targetLanguage:'python',sourceProjectPath:root,targetProjectPath:root},{id:'smoke'},selected);
    expect(runtime.targetTest.executable).toBe(selected);
    const test=runtime.testRoots[0]+'/test_model.py';
    await writeFile(join(root,test),'from model import absolute\ndef test_both_paths():\n    assert absolute(-3)==3 and absolute(4)==4\n');
    const result=await bindTestRunner({runtime}).run(test);
    expect(result).toMatchObject({status:'success',tests:{passed:1,executed:1},coverage:{status:'available',targetFunction:{lineCoverage:100,branchCoverage:100}}});
    await createTestArtifactRecorder(runtime,{functionGroupTests:[{status:'success',testPaths:[test],tests:result.tests!,functions:[],failures:[],stdout:'',stderr:'',exitCode:0}]},{id:'smoke'})();
    const replay=await compileWorkspace(root,{executable:process.execPath,args:['.recast-tests/run.cjs']},new AbortController().signal,{pythonInterpreter:selected});
    expect(replay.success,replay.output).toBe(true);
    expect(process.env.PYTHON_COMMAND).toBe(broken);
    await writeFile(join(root,'pyproject.toml'),'[project]\ndependencies=["recast-deliberately-missing>=2"]\n');
    await expect(resolveVerifierPython(root,{...process.env,PYTHON_COMMAND:runtime.targetTest.executable})).rejects.toMatchObject({reason:'test-environment-failure',message:expect.stringContaining('missing recast-deliberately-missing>=2')});
  } finally {vi.unstubAllEnvs(); await rm(root,{recursive:true,force:true});}
});
