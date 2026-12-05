import { execFile } from "node:child_process";
import { resolveVerifierPython } from "./python-environment.js";

export const PYTHON_EXPORT_TEST_PREFIX = "test_recast_public_exports_";
export const PYTHON_EXPORT_TEST_FILE = new RegExp(`^${PYTHON_EXPORT_TEST_PREFIX}[a-f0-9]{24}\\.py$`, "i");

/** Import and binding checks have a different meaning from behavioral tests. */
export interface PublicEntryCheck {
  path: string;
  name: string;
  kind: "export" | "command";
  status: "passed" | "unverified";
  /** The callable declared by a package command, which can use a different public name. */
  target?: string;
  detail?: string;
  source?: "public-requirement";
  starImport?: true;
  module?: string;
  missingBinding?: true;
}

interface RequiredExport {
  module: string;
  name: string;
  starImport: boolean;
}

const identifier = String.raw`[\p{ID_Start}_][\p{ID_Continue}]*`;
const moduleName = String.raw`${identifier}(?:\.${identifier})*`;
const fromImport = new RegExp(String.raw`^from\s+(${moduleName})\s+import\s+(.+)$`, "u");
const importedName = new RegExp(String.raw`^(${identifier})(?:\s+as\s+${identifier})?$`, "u");
const quotedName = String.raw`(?:'${identifier}'|"${identifier}")`;
const namesList = new RegExp(String.raw`^(?:\[\s*(?:${quotedName}(?:\s*,\s*${quotedName})*\s*,?)?\s*\]|\(\s*(?:${quotedName}\s*,\s*(?:${quotedName}(?:\s*,\s*${quotedName})*\s*,?)?)?\s*\))$`, "u");
const modulePath = new RegExp(String.raw`^${moduleName}$`, "u");
const exportName = new RegExp(String.raw`^${identifier}$`, "u");
const listedNames = new RegExp(quotedName, "gu");
const importField = /^\s*(?:(?:\*\*Import (?:Path|Statement)\*\*|Import (?:Path|Statement)):|\*\*Import (?:Path|Statement):\*\*)\s*(?:`([^`]+)`|([^`]+?))\s*$/i;
const valueField = /^\s*(?:(?:\*\*Value\*\*|Value):|\*\*Value:\*\*)\s*(?:`([^`]+)`|([^`]+?))\s*$/i;

export function isPythonPublicImport(module: string, name: string): boolean {
  return modulePath.test(module) && exportName.test(name);
}

/** Read only labeled import declarations and package-scoped literal __all__ values. */
function requiredExports(requirement = ""): RequiredExport[] {
  const exports: RequiredExport[] = [];
  let fence: string | undefined;
  let starSection: { level: number; modules: Set<string>; names: string[] } | undefined;
  const addStarSection = () => {
    if (starSection?.modules.size === 1) {
      const [module] = starSection.modules;
      for (const name of starSection.names) exports.push({ module: module!, name, starImport: true });
    }
    starSection = undefined;
  };
  for (const line of requirement.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence[0] === marker[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      continue;
    }
    if (fence || /^ {4}|^\t/.test(line)) continue;
    const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (heading && starSection && heading[1]!.length <= starSection.level) addStarSection();
    if (heading?.[2] === "__all__" || heading?.[2]?.includes("`__all__`")) {
      addStarSection();
      starSection = { level: heading[1]!.length, modules: new Set(), names: [] };
    }
    const importPath = importField.exec(line);
    const importText = importPath?.[1] ?? importPath?.[2];
    if (importText) {
      const declaration = fromImport.exec(importText);
      if (declaration) {
        const [, module, names] = declaration;
        const publicNames = names!.split(",").map(name => importedName.exec(name.trim())?.[1]);
        if (publicNames.every(name => name !== undefined)) {
          for (const name of publicNames) exports.push({ module: module!, name: name!, starImport: false });
        }
      }
    }
    if (!starSection) continue;
    for (const code of line.matchAll(/`([^`]+)`/g)) {
      const declaration = fromImport.exec(code[1]!);
      if (declaration?.[2] === "*") starSection.modules.add(declaration[1]!);
    }
    if (importText) {
      const starModule = fromImport.exec(importText);
      if (starModule?.[2] === "*") starSection.modules.add(starModule[1]!);
      if (modulePath.test(importText)) starSection.modules.add(importText);
    }
    const field = valueField.exec(line);
    const value = field?.[1] ?? field?.[2];
    if (value && namesList.test(value)) {
      starSection.names.push(...Array.from(value.matchAll(listedNames), match => match[0].slice(1, -1)));
    }
  }
  addStarSection();
  return exports;
}

const probe = String.raw`import ast, contextlib, importlib, io, json, pathlib, sys
root = pathlib.Path.cwd()
paths, previous, required = json.load(sys.stdin)
known = {(entry["path"], entry["name"], entry["kind"]): None
         for entry in previous if entry["path"] in paths}
contracts = {(entry["path"], entry["name"]): bool(entry.get("starImport"))
             for entry in previous if entry["path"] in paths and entry.get("source") == "public-requirement"}
modules = {}
for path in paths:
    file = root / path
    parent = file.parent
    while (parent / "__init__.py").is_file() and parent != root:
        parent = parent.parent
    parts = list(file.relative_to(parent).with_suffix("").parts)
    if parts[-1] == "__init__":
        parts.pop()
    if not parts:
        continue
    mod = ".".join(parts)
    modules[mod] = (path, parent)
    if file.name != "__init__.py":
        continue
    body = ast.parse(file.read_bytes(), filename=path).body
    names = set()
    for node in body:
        if isinstance(node, ast.ImportFrom) and node.module != "__future__":
            names.update(a.asname or a.name for a in node.names if a.name != "*")
        if isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if any(isinstance(t, ast.Name) and t.id == "__all__" for t in targets):
                try:
                    exported = ast.literal_eval(node.value)
                except (ValueError, TypeError):
                    continue
                if isinstance(exported, (tuple, list)) and all(isinstance(n,str) for n in exported):
                    names = set(exported)
                    break
    known.update({(path, n, "export"): n for n in sorted(names) if not n.startswith("_")})
for entry in required:
    module = modules.get(entry["module"])
    if not module:
        continue
    path = module[0]
    name = entry["name"]
    known[(path, name, "export")] = name
    contracts[(path, name)] = contracts.get((path, name), False) or entry["starImport"]
manifest = root / "pyproject.toml"
if manifest.is_file():
    try:
        import tomllib
    except ImportError:
        import tomli as tomllib
    with manifest.open("rb") as stream:
        project = tomllib.load(stream).get("project", {})
    for script, value in {**project.get("scripts", {}), **project.get("gui-scripts", {})}.items():
        mod, sep, attr = value.partition(":")
        if sep and mod in modules:
            known[(modules[mod][0], script, "command")] = attr
results = []
def from_import(module, name):
    # Compile a single import from an owned module path and a validated name.
    # Requirement snippets never become executable code.
    statement = ast.ImportFrom(module=module, names=[ast.alias(name=name)], level=0)
    namespace = {}
    with contextlib.redirect_stdout(io.StringIO()):
        exec(compile(ast.fix_missing_locations(ast.Module(body=[statement], type_ignores=[])),
                     "<public import>", "exec"), {}, namespace)
    return namespace

# Probe the package facade before importing its children for separate checks.
for mod, (path, parent) in sorted(modules.items(), key=lambda item: item[0].count(".")):
    bindings = [(key, attr) for key, attr in known.items() if key[0] == path]
    if not bindings:
        continue
    sys.path.insert(0, str(parent))
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            loaded = importlib.import_module(mod)
        if pathlib.Path(loaded.__file__).resolve() != (root / path).resolve():
            raise ImportError("resolved to a different source file")
        error = None
    except Exception as e:
        error = type(e).__name__ + ": " + str(e)
    star_namespace = {}
    star_error = None
    star_binding_failure = False
    if not error and any(contracts.get((path, key[1])) for key, _ in bindings if key[2] == "export"):
        try:
            star_namespace = from_import(mod, "*")
        except Exception as e:
            star_error = type(e).__name__ + ": " + str(e)
            star_binding_failure = isinstance(e, (AttributeError, TypeError))
    for (_, name, kind), attr in bindings:
        issue = error
        structural_failure = False
        if not issue:
            try:
                if kind == "command" and not attr:
                    raise LookupError("previously declared command is missing")
                if kind == "export" and contracts.get((path, name)):
                    if star_error:
                        issue = "star import failed: " + star_error
                        structural_failure = star_binding_failure
                    elif name not in star_namespace:
                        issue = "missing from star import"
                        structural_failure = True
                elif kind == "export" and (path, name) in contracts:
                    from_import(mod, name)
                else:
                    obj = loaded
                    with contextlib.redirect_stdout(io.StringIO()):
                        for part in (attr or name).split("."):
                            obj = getattr(obj, part)
                if kind == "command" and not callable(obj):
                    raise TypeError("command entry point must be callable")
            except Exception as e:
                issue = type(e).__name__ + ": " + str(e)
                structural_failure = kind == "export" and isinstance(e, ImportError) and "cannot import name" in str(e)
        results.append(dict(path=path, name=name, kind=kind, status="unverified" if issue else "passed",
                            **({"target":attr} if kind == "command" and attr else {}),
                            **({"source":"public-requirement", "module":mod} if kind == "export" and (path, name) in contracts else {}),
                            **({"starImport":True} if kind == "export" and contracts.get((path, name)) else {}),
                            **({"missingBinding":True} if structural_failure and (path, name) in contracts else {}),
                            **({"detail":issue[:500]} if issue else {})))
    sys.path.pop(0)
print(json.dumps(results))
`;

export async function checkPythonEntries(root: string, paths: string[], previous: PublicEntryCheck[], interpreter?: string, signal?: AbortSignal, publicRequirement?: string): Promise<PublicEntryCheck[]> {
  const executable = interpreter || await resolveVerifierPython(root);
  // In particular on Windows a large package's public export list exceeds the
  // OS command-line limit. Send the inventory as data over stdin.
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(executable, ["-I", "-B", "-c", probe], {
      cwd: root, windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024, encoding: "utf8",
    }, (error, output) => error ? reject(error) : resolve(output));
    child.stdin?.on("error", reject);
    child.stdin?.end(JSON.stringify([paths, previous, requiredExports(publicRequirement)]));
  });
  return JSON.parse(stdout) as PublicEntryCheck[];
}
