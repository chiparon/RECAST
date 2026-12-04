import Parser from 'tree-sitter';
import { createDefaultLanguageRegistry } from '../../../services/code-indexer/src/language-registry';

type Node = Parser.SyntaxNode;
type Binding = { path: string; importedModule: string; node: Node; scope: number };
type Cli = { command: string; options: Set<string> };

const grammar = createDefaultLanguageRegistry().get('python')!.grammar;
const identifier = /^[A-Za-z_]\w*$/;
const qualified = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;
const option = /^--?[A-Za-z][\w-]*(?==|$)/;

function modulePath(path: string): string | undefined {
  if (!/\.py$/.test(path)) return;
  const parts = path.replace(/\\/g, '/').replace(/^\.\//, '').slice(0, -3).split('/');
  if (parts[0] === 'src' && parts.length > 1) parts.shift();
  if (parts.at(-1) === '__init__') parts.pop();
  if (parts.length && parts.every(part => identifier.test(part))) return parts.join('.');
}

function documentedOptions(requirement: string): Map<string, Cli> {
  const commands = new Map<string, Set<string>>();
  for (const block of requirement.matchAll(/^```(?:bash|sh|shell|console)[ \t]*\r?\n([\s\S]*?)^```/gm)) {
    for (const line of block[1]!.split(/\r?\n/)) {
      const [command, ...args] = line.trim().replace(/^\$\s+/, '').split(/\s+/);
      if (!command || !/^[\w-]+$/.test(command)) continue;
      const options = commands.get(command) ?? new Set<string>();
      for (const arg of args) {
        if (arg === '--' || /[|;&]/.test(arg)) break;
        const spelling = arg.match(option)?.[0];
        if (spelling) options.add(spelling);
      }
      if (options.size) commands.set(command, options);
    }
  }
  const result = new Map<string, Cli>();
  for (const section of requirement.split(/^#{1,6}\s+/m)) {
    const entry = section.match(/\bentry point for (?:the )?\x60?([\w-]+)\x60? (?:command[- ]line|CLI)\b/i)?.[1];
    const imported = section.match(/\bfrom ([\w.]+) import ([A-Za-z_]\w*)\x60?[^\S\r\n]*$/m);
    const options = entry && commands.get(entry);
    if (entry && options && imported) {
      const supported = new Set(options);
      const prose = section.replace(/^```[^\r\n]*\r?\n[\s\S]*?^```/gm, '');
      for (const match of prose.matchAll(/(?<![\w-])--?[A-Za-z][\w-]*(?![\w-])/g)) supported.add(match[0]);
      result.set(imported[1] + '.' + imported[2], { command: entry, options: supported });
    }
  }
  return result;
}

function importBindings(root: Node, rebound: Set<string>): Map<string, Binding[]> {
  const bindings = new Map<string, Binding[]>();
  for (const node of root.descendantsOfType(['import_statement', 'import_from_statement'])) {
    const parent = node.parent;
    const scope = parent?.type === 'module' ? parent : parent?.type === 'block' && parent.parent?.type === 'function_definition' ? parent.parent : null;
    const module = node.childForFieldName('module_name')?.text;
    for (const item of node.childrenForFieldName('name')) {
      const name = item.type === 'aliased_import' ? item.childForFieldName('name')?.text : item.text;
      if (!name || !qualified.test(name)) continue;
      const binding = item.childForFieldName('alias')?.text ?? (module ? name : name.split('.')[0]!);
      if (!scope || module && !qualified.test(module)) {
        rebound.add(binding);
        continue;
      }
      const path = module ? module + '.' + name : item.type === 'aliased_import' ? name : binding;
      const entries = bindings.get(binding) ?? [];
      entries.push({ node, path, importedModule: module ?? name, scope: scope.id });
      bindings.set(binding, entries);
    }
  }
  return bindings;
}

function possiblyRebound(root: Node): Set<string> {
  const names = new Set<string>();
  for (const node of root.descendantsOfType([
    'assignment', 'augmented_assignment', 'named_expression', 'for_statement', 'for_in_clause', 'as_pattern',
    'function_definition', 'class_definition', 'parameters', 'lambda_parameters',
  ])) {
    const target = node.type.endsWith('parameters') ? node : node.childForFieldName('left')
      ?? node.childForFieldName('alias') ?? node.childForFieldName('name');
    if (target?.type === 'identifier') names.add(target.text);
    for (const symbol of target?.descendantsOfType('identifier') ?? []) names.add(symbol.text);
  }
  return names;
}

function callBinding(call: Node, bindings: Map<string, Binding[]>, rebound: Set<string>): { path: string; importedModule: string } | undefined {
  const callee = call.childForFieldName('function')?.text.replace(/\s/g, '');
  if (!callee || !qualified.test(callee)) return;
  const [name, ...members] = callee.split('.');
  if (!name || rebound.has(name)) return;
  const imports = bindings.get(name);
  if (!imports) return;
  for (let parent = call.parent; parent; parent = parent.parent) {
    const entries = imports.filter(entry => entry.scope === parent!.id);
    const entry = entries[0];
    if (!entry) continue;
    if (entry.node.startIndex >= call.startIndex) return;
    if (entries.some(other => other.path !== entry.path)) return;
    const path = [entry.path, ...members].join('.');
    const parentPath = path.slice(0, path.lastIndexOf('.'));
    return { path, importedModule: entries.find(other => other.importedModule === parentPath)?.importedModule ?? entry.importedModule };
  }
}

function literalOptions(call: Node): string[] {
  const args = call.childForFieldName('arguments')?.namedChildren.filter(child => child.type !== 'comment') ?? [];
  const argv = args.find(arg => arg.type === 'keyword_argument' && /^(?:args|argv)$/.test(arg.childForFieldName('name')?.text ?? ''))
    ?.childForFieldName('value') ?? args[0];
  if (!argv || !['list', 'tuple'].includes(argv.type)) return [];
  const options: string[] = [];
  for (const item of argv.namedChildren) {
    const token = item.type === 'string' ? item.text.match(/^(['"])([^'"\\\r\n]*)\1$/)?.[2] : undefined;
    if (item.type === 'comment') continue;
    if (token === undefined || token === '--') break;
    const spelling = token.match(option)?.[0];
    if (spelling) options.push(spelling);
  }
  return options;
}

function expectsException(call: Node): boolean {
  for (let parent = call.parent; parent; parent = parent.parent) {
    if (parent.type !== 'with_statement') continue;
    const context = parent.namedChildren.find(child => child.type === 'with_clause');
    if (context?.descendantsOfType('call').some(item => /(?:^|\.)(?:raises|assertRaises(?:Regex)?)$/.test(
      item.childForFieldName('function')?.text ?? '',
    ))) return true;
  }
  return false;
}

/** Capture affirmative public call paths before repository prose is ranked or trimmed. */
export function documentedPythonCallBindings(documents: Iterable<string>, sourceFiles: readonly string[]): string[] {
  const roots = new Set(sourceFiles.flatMap(file => {
    const module = modulePath(file);
    return module ? [module.split('.')[0]!] : [];
  }));
  if (!roots.size) return [];
  const parser = new Parser();
  parser.setLanguage(grammar as never);
  const resolved = new Set<string>();
  const record = (path: string) => {
    if (roots.has(path.split('.')[0]!)) resolved.add(path);
  };
  for (const document of documents) {
    // Inline imports often spell out an API's defining module.
    for (const match of document.matchAll(/`from ([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*) import ([\w, ]+)`/g)) {
      for (const name of match[2]!.split(',')) {
        const imported = name.trim().match(/^([A-Za-z_]\w*)(?: as [A-Za-z_]\w*)?$/)?.[1];
        if (imported) record(match[1] + '.' + imported);
      }
    }
    // Plain mentions can describe an unsupported call. Qualified call paths
    // come from parsed examples, where the receiver has an import binding.
    // Resolve aliases within each example. A different example may bind the
    // same local name to a third-party module.
    for (const fence of document.matchAll(/^[ \t]*(`{3,}|~{3,})(?:python|py)[ \t]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gim)) {
      const root = parser.parse(fence[2]!).rootNode;
      if (root.hasError) continue;
      const rebound = possiblyRebound(root);
      const bindings = importBindings(root, rebound);
      for (const entries of bindings.values()) {
        for (const { path, importedModule } of entries) {
          if (path !== importedModule) record(path);
        }
      }
      for (const call of root.descendantsOfType('call')) {
        const binding = callBinding(call, bindings, rebound);
        if (binding) record(binding.path);
      }
    }
  }
  return [...resolved].sort();
}

/** Review positive evidence about repository Python call paths and documented CLI options. */
export function pythonRepositoryCallBinding(input: {
  publicInterfaces: readonly string[];
  sourceFiles?: readonly string[];
  requirement: string;
  documentedCallBindings?: readonly string[];
}): (path: string, source: string) => string[] {
  const roots = new Set<string>();
  const modules = new Set<string>();
  const paths = new Map<string, Set<string>>();
  function recordModule(module: string) {
    const parts = module.split('.');
    roots.add(parts[0]!);
    for (let length = 1; length <= parts.length; length++) modules.add(parts.slice(0, length).join('.'));
  }
  function record(path: string) {
    if (!qualified.test(path)) return;
    const name = path.split('.').at(-1)!;
    const locations = paths.get(name) ?? new Set<string>();
    locations.add(path);
    paths.set(name, locations);
  }
  for (const file of input.sourceFiles ?? []) {
    const module = modulePath(file);
    if (module) recordModule(module);
  }
  for (const row of input.publicInterfaces) {
    const [file = '', symbol] = row.split(' · ');
    const module = modulePath(file);
    if (!module || !symbol) continue;
    recordModule(module);
    record(module + '.' + symbol);
  }
  const knownSourceFiles = [...input.sourceFiles ?? [], ...input.publicInterfaces.map(row => row.split(' · ', 1)[0]!)];
  const documented = input.documentedCallBindings ?? documentedPythonCallBindings([input.requirement], knownSourceFiles);
  for (const path of documented) {
    if (roots.has(path.split('.')[0]!)) record(path);
  }
  const cli = documentedOptions(input.requirement);
  return (path, source) => {
    if (!/\.py$/i.test(path) || !roots.size) return [];
    const parser = new Parser();
    parser.setLanguage(grammar as never);
    const root = parser.parse(source).rootNode;
    if (root.hasError) return [];
    const rebound = possiblyRebound(root);
    const bindings = importBindings(root, rebound);
    const errors = new Set<string>();
    for (const call of root.descendantsOfType('call')) {
      const binding = callBinding(call, bindings, rebound);
      if (!binding || !roots.has(binding.path.split('.')[0]!)) continue;
      const resolved = binding.path;
      const prefix = path + ':' + (call.startPosition.row + 1) + ': ';
      const locations = paths.get(resolved.split('.').at(-1)!);
      // Only compare module-level declarations. A receiver may be a class, a
      // runtime object or a namespace omitted from the sampled declarations.
      const alternatives = [...(locations ?? [])].filter(location => modules.has(location.slice(0, location.lastIndexOf('.'))));
      const owner = resolved.slice(0, resolved.lastIndexOf('.'));
      if (locations && alternatives.length && !locations.has(resolved) && (modules.has(owner) || binding.importedModule === owner)) {
        errors.add(prefix + 'No public binding supports ' + resolved + '(). The supplied interface specifies ' + alternatives.join(', ') + '.');
      }
      const entry = cli.get(resolved);
      if (!entry || expectsException(call)) continue;
      for (const flag of literalOptions(call)) {
        if (entry.options.has(flag)) continue;
        errors.add(prefix + 'No public evidence supports the literal option ' + flag + ' for ' + resolved + '(). ' +
          'Documented ' + entry.command + ' options include ' + [...entry.options].join(', ') + '.');
      }
    }
    return [...errors];
  };
}
