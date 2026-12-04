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

it.runIf(process.env.RECAST_TEST_VERIFIER_PYTHON).each([
  { layout: 'flat', modulePath: 'recast_layout_subject.py', frozen: false },
  { layout: 'src', modulePath: 'src/recast_layout_subject.py', frozen: true },
  { layout: 'src with pytest pythonpath', modulePath: 'extras/recast_layout_subject.py', frozen: false },
])('loads candidate sources and produces branch coverage and retained pytest evidence for $layout',async({modulePath,frozen})=>{
  const root=await mkdtemp(join(tmpdir(),'recast-python-env-test-'));
  try {
    const subject='def absolute(x):\n    if x < 0:\n        return -x\n    return x\n';
    await mkdir(join(root,'src'));
    await mkdir(join(root,'extras'));
    await mkdir(join(root,'external'));
    await writeFile(join(root,'external','recast_layout_subject.py'),'raise AssertionError("loaded external package")\n');
    await writeFile(join(root,modulePath),subject);
    if (modulePath.startsWith('extras/')) {
      await writeFile(join(root,'src','recast_layout_subject.py'),'raise AssertionError("ignored pytest pythonpath")\n');
      await writeFile(join(root,'pytest.ini'),'[pytest]\npythonpath = extras\n');
    }
    vi.stubEnv('PYTHONPATH',join(root,'external'));
    await mkdir(join(root,'tests'));
    await writeFile(join(root,'pyproject.toml'),'[project]\nname="smoke"\nversion="0"\nrequires-python=">=3.10"\n');
    const target={path:modulePath,name:'absolute'};
    const selected=await resolveVerifierPython(root);
    const broken=join(root,'does-not-exist');
    vi.stubEnv('PYTHON_COMMAND',broken);
    const runtime=await defaultToolContextResolver({targetFunction:target,targetPath:target.path,sourcePath:target.path,sourceLanguage:'python',targetLanguage:'python',sourceProjectPath:root,targetProjectPath:root},{id:'smoke'},selected);
    expect(runtime.targetTest.executable).toBe(selected);
    const test=runtime.testRoots[0]+'/test_model.py';
    await writeFile(join(root,test),[
      'from pathlib import Path',
      'import recast_layout_subject as model',
      'def test_both_paths():',
      '    assert Path(model.__file__).resolve() == Path.cwd() / ' + JSON.stringify(modulePath),
      '    assert model.absolute(-3)==3 and model.absolute(4)==4',
    ].join('\n'));
    const result=await bindTestRunner({runtime,frozenContractTests:frozen}).run(test);
    expect(result).toMatchObject({status:'success',tests:{passed:1,executed:1},coverage:{status:'available',targetFunction:{lineCoverage:100,branchCoverage:100}}});
    await createTestArtifactRecorder(runtime,{functionGroupTests:[{status:'success',testPaths:[test],tests:result.tests!,functions:[],failures:[],stdout:'',stderr:'',exitCode:0}]},{id:'smoke'},frozen)();
    const replay=await compileWorkspace(root,{executable:process.execPath,args:['.recast-tests/run.cjs']},new AbortController().signal,{pythonInterpreter:selected});
    expect(replay.success,replay.output).toBe(true);
    expect(process.env.PYTHON_COMMAND).toBe(broken);
    await writeFile(join(root,'pyproject.toml'),'[project]\ndependencies=["recast-deliberately-missing>=2"]\n');
    await expect(resolveVerifierPython(root,{...process.env,PYTHON_COMMAND:runtime.targetTest.executable})).rejects.toMatchObject({reason:'test-environment-failure',message:expect.stringContaining('missing recast-deliberately-missing>=2')});
  } finally {vi.unstubAllEnvs(); await rm(root,{recursive:true,force:true});}
}, 30_000);
