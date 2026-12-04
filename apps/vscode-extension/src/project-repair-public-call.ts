import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { contractCallEvidence } from '../../../services/translation-verifier/src/host/verification/contract-call';
import type { PublicRepairCall } from '../../../services/adaptation-service/src/repository-project-tools';
import { publicCheckEnvironment } from '../../../services/adaptation-service/src/codex-public-tests';
import { compileWorkspace } from '../../../services/adaptation-service/src/workspace-compiler';

const runner = String.raw`import ast, base64, contextlib, importlib, itertools, json, os, pathlib, re, sys

def normalize(value):
    if value is None or type(value) in (bool, int, float, str):
        return value
    if type(value) in (list, tuple):
        return [normalize(item) for item in value]
    if type(value) is dict and all(type(key) is str for key in value):
        return {key: normalize(item) for key, item in value.items()}
    raise ValueError("No stable public value")

call, module, name, projection, project_files, direct_evidence, interfaces = json.loads(base64.b64decode(PUBLIC_CALL_PAYLOAD))
root = pathlib.Path.cwd()
sys.path[:0] = [str(root), str(root / "src")]
result = {"status": "unavailable"}

def bind_call(expression):
    allowed = (ast.Constant, ast.Tuple, ast.List, ast.Dict, ast.UnaryOp, ast.UAdd, ast.USub, ast.Load)
    def literal(node):
        if any(not isinstance(part, allowed) for part in ast.walk(node)):
            raise ValueError("Only literal arguments are supported")
        return ast.literal_eval(node)
    if not isinstance(expression, ast.Call):
        raise ValueError("Select a single call")
    args = [literal(arg) for arg in expression.args]
    kwargs = {arg.arg: literal(arg.value) for arg in expression.keywords}
    if None in kwargs or len(kwargs) != len(expression.keywords):
        raise ValueError("Only explicit keyword arguments are supported")
    return args, kwargs

def supported_types(args, kwargs, signature, documented):
    kinds = {"str": str, "bool": bool, "int": int, "float": float, "list": list, "tuple": tuple, "dict": dict}
    try:
        parameters = ast.parse(signature.rstrip(":") + ":\n    pass").body[0].args
    except (SyntaxError, AttributeError):
        return False
    positional = parameters.posonlyargs + parameters.args
    keyword = {p.arg: p for p in parameters.args + parameters.kwonlyargs}
    required = {p.arg for p in positional[:len(positional) - len(parameters.defaults)]}
    required.update(p.arg for p, default in zip(parameters.kwonlyargs, parameters.kw_defaults) if default is None)
    if len(args) > len(positional):
        return False
    def known_type(parameter, fallback=None):
        key = parameter.arg if parameter else fallback
        declared = documented.get(key)
        if not declared and parameter and isinstance(parameter.annotation, ast.Name):
            declared = parameter.annotation.id
        return kinds.get(declared)
    bound = set()
    for value, parameter in zip(args, positional):
        if type(value) is not known_type(parameter):
            return False
        bound.add(parameter.arg)
    for key, value in kwargs.items():
        if key in bound or any(p.arg == key for p in parameters.posonlyargs):
            return False
        if (key not in keyword and not parameters.kwarg) or type(value) is not known_type(keyword.get(key), key):
            return False
        bound.add(key)
    return required <= bound

try:
    expression = ast.parse(call, mode="eval").body
    args, kwargs = bind_call(expression)
    if not direct_evidence and not any(supported_types(args, kwargs, signature, types) for signature, types in interfaces):
        raise ValueError("Arguments do not match the documented public interface")
    with open(os.devnull, "w") as discard, contextlib.redirect_stdout(discard), contextlib.redirect_stderr(discard):
        source = importlib.import_module(module)
        file = pathlib.Path(source.__file__).resolve().relative_to(root).as_posix()
        if file not in project_files:
            raise ValueError("Import must resolve to pinned project source")
        try:
            value = getattr(source, name)(*args, **kwargs)
        except Exception as exc:
            result = {"status": "error", "error": type(exc).__name__}
        else:
            if projection == "strings":
                if isinstance(value, (str, bytes, dict, set)):
                    raise ValueError("Select a stable iterable of public values")
                values = list(itertools.islice(value, 33))
                if len(values) > 32:
                    raise ValueError("Iterable is too large to observe")
                value = [str(item) for item in values]
                if any(re.search(r" at 0x[0-9a-fA-F]+>", item) for item in value):
                    raise ValueError("Object has no stable string form")
            value = json.dumps(normalize(value), ensure_ascii=True, sort_keys=True, allow_nan=False)
            if len(value) <= 2048:
                result = {"status": "value", "value": value}
except Exception:
    pass
print("RECAST_PUBLIC_CALL " + json.dumps(result))
`;

export type PublicCallObservation = { status: 'value'; value: string } | { status: 'error'; error: string } | { status: 'unavailable' };

export function supportedRepairCall(input: PublicRepairCall, documents: readonly string[],
  declarations: readonly string[], files: ReadonlySet<string>) {
  const binding = /^((?:[a-zA-Z][\w]*\.)+)([a-zA-Z][\w]*)\s*\(/.exec(input.call.trim());
  if (!binding) return;
  const module = binding[1]!.slice(0, -1);
  const name = binding[2]!;
  const modulePath = module.replaceAll('.', '/');
  const possibleFiles = [modulePath + '.py', modulePath + '/__init__.py'].flatMap(file => [file, 'src/' + file]);
  if (!possibleFiles.some(file => files.has(file))) return;
  const source = documents.find(text => text.includes(input.requirementQuote));
  if (!source || !new RegExp('\\b' + name + '\\b').test(input.requirementQuote)) return;
  // A documented import, its owned signature and explicitly typed parameters
  // establish valid inputs without hard-coding an expected result.
  const fromImport = new RegExp('\\bfrom\\s+' + module.replaceAll('.', '\\.') + '\\s+import\\s+(?:[\\w, ]*?\\b)?' + name + '\\b');
  const directEvidence = (fromImport.test(source) || source.includes(module + '.' + name + '(')) &&
    contractCallEvidence([name, ...declarations], source).supportsInput(input.call);
  const interfaces = documents.flatMap(document => document.split(/\n(?=#{1,6}\s+)/).flatMap(section => {
    if (!fromImport.test(section)) return [];
    const signature = section.split(/\r?\n/).map(line => line.trim().replace(/^`|`$/g, ''))
      .find(line => line.startsWith('def ' + name + '('));
    if (!signature || signature.length > 1_000) return [];
    const types = Object.fromEntries([...section.matchAll(/^[ \t]*[-*][ \t]+`?([a-zA-Z]\w*)[ \t]+\((str|bool|int|float|list|tuple|dict)\):/gm)]
      .map(match => [match[1], match[2]]));
    return [[signature, types] as const];
  })).slice(0, 8);
  if (!directEvidence && !interfaces.length) return;
  return { call: input.call.trim(), module, name, projection: input.projection, directEvidence, interfaces };
}

export const repairProbeInterpreter = (configured?: string) =>
  configured || process.env.PYTHON_COMMAND || (process.platform === 'win32' ? 'python' : 'python3');

export const isRepairProbeContainer = (python: string) =>
  path.isAbsolute(python) && python === process.env.RECAST_INTEGRATION_CONTAINER_PYTHON;

export async function observePublicPythonCall(root: string, probe: NonNullable<ReturnType<typeof supportedRepairCall>>,
  files: string[], signal: AbortSignal, python: string): Promise<PublicCallObservation> {
  const container = isRepairProbeContainer(python);
  const payload = Buffer.from(JSON.stringify([probe.call, probe.module, probe.name, probe.projection, files,
    probe.directEvidence, probe.interfaces])).toString('base64');
  const directory = path.join(root, '.recast-integration-probe');
  await mkdir(directory);
  const script = path.join(directory, 'public-call.py');
  // The model supplies data only. The runner owns the call form and never evaluates an expression.
  await writeFile(script, runner.replace('PUBLIC_CALL_PAYLOAD', JSON.stringify(payload)), { flag: 'wx' });
  const args = container ? ['--recast-integration-probe', script] : ['-I', '-B', script];
  const environment = publicCheckEnvironment(python);
  if (container) environment.RECAST_INTEGRATION_PROJECT_ROOT = root;
  const result = await compileWorkspace(root, { executable: python, args, timeoutMs: container ? 100_000 : 6_000 },
    signal, { environment });
  signal.throwIfAborted();
  const line = result.success && result.output.match(/^RECAST_PUBLIC_CALL (.+)$/m)?.[1];
  if (!line) return { status: 'unavailable' };
  try {
    const observation = JSON.parse(line) as PublicCallObservation;
    if (observation.status === 'value' && typeof observation.value === 'string' && observation.value.length <= 2048) return observation;
    if (observation.status === 'error' && typeof observation.error === 'string' && /^[\w]{1,100}$/.test(observation.error)) return observation;
  } catch { /* Invalid output does not establish an observation. */ }
  return { status: 'unavailable' };
}
