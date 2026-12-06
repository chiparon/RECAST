import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, isAbsolute, delimiter } from "node:path";
import { promisify } from "node:util";

// Probe outside the target tree and in isolated mode: never import the candidate
// implementation or run its build/install hooks to discover dependencies.
export const pythonEnvironmentProbe = `import sys,json,importlib,importlib.metadata as md,pathlib
issues=[]
for distribution,module in [('pytest','pytest'),('pytest-cov','pytest_cov.plugin'),('coverage','coverage')]:
 try: importlib.import_module(module)
 except Exception as e: issues.append(distribution+': '+str(e))
manifest=pathlib.Path(sys.argv[1])
if manifest.is_file():
 try:
  try: import tomllib
  except ImportError: import tomli as tomllib
  from packaging.requirements import Requirement
  from packaging.specifiers import SpecifierSet
  with manifest.open('rb') as f: project=tomllib.load(f).get('project',{})
  version='.'.join(map(str,sys.version_info[:3]))
  constraint=project.get('requires-python','')
  if constraint and not SpecifierSet(constraint).contains(version, prereleases=True): issues.append('Python '+version+'; project requires '+constraint)
  for spec in project.get('dependencies',[]):
   req=Requirement(spec)
   if req.marker and not req.marker.evaluate(): continue
   try: ver=md.version(req.name)
   except md.PackageNotFoundError: issues.append('missing '+req.name+str(req.specifier)); continue
   if req.specifier and not req.specifier.contains(ver,prereleases=True): issues.append(req.name+' '+ver+'; requires '+str(req.specifier))
 except Exception as e: issues.append('pyproject.toml: '+str(e))
print(json.dumps({'executable':sys.executable,'issues':issues}))`;

export async function resolveVerifierPython(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const windows = process.platform === "win32";
  const venv = (base: string) => join(base, windows ? "Scripts/python.exe" : "bin/python");
  const local = venv(join(root, ".venv"));
  const cache = windows ? env.LOCALAPPDATA || join(homedir(), "AppData", "Local") : env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const configured = env.PYTHON_COMMAND?.trim();
  // An explicitly selected interpreter (or project venv) must not silently
  // fall back to another project environment when its dependencies are broken.
  const paths = configured ? [configured] : existsSync(local) ? [local] : [
    ...(env.VIRTUAL_ENV ? [venv(env.VIRTUAL_ENV)] : []),
    venv(join(cache, "recast", "verifier-tools", "python")),
    ...(env.CONDA_PREFIX ? [join(env.CONDA_PREFIX, windows ? "python.exe" : "bin/python")] : []),
    ...(env.PATH ?? env.Path ?? "").split(delimiter).map(dir=>dir.replace(/^"|"$/g, '')).filter(isAbsolute)
      .flatMap(dir => (windows ? ['python.exe'] : ['python3','python']).map(name=>join(dir,name))),
  ].filter(existsSync);
  const details: string[] = [];
  for (const path of new Set(paths)) {
    if (windows && /[\\/]Microsoft[\\/]WindowsApps[\\/]python(?:3)?\.exe$/i.test(path)) {
      details.push(path + ": Windows app alias"); continue;
    }
    try {
      const {stdout} = await promisify(execFile)(path, ['-I','-B','-c',pythonEnvironmentProbe,join(root,'pyproject.toml')],
        {cwd:tmpdir(),windowsHide:true,timeout:8000,env});
      const info = JSON.parse(stdout) as {executable:string;issues:string[]};
      if (isAbsolute(info.executable) && info.issues.length===0) return info.executable;
      details.push(path + ": " + info.issues.join("; "));
    } catch (error) {
      const e=error as {code?:string|number;stderr?:string};
      details.push(path + ": " + (e.stderr?.trim().split(/\r?\n/).at(-1)?.slice(0,300) || String(e.code ?? "invalid probe output")));
    }
  }
  throw Object.assign(new Error('Python Verifier environment unavailable. Set PYTHON_COMMAND to an interpreter with pytest, pytest-cov, coverage and project dependencies. '+(details.join(' | ') || 'No Python interpreter found.')), {reason:'test-environment-failure'});
}
