import Parser from 'tree-sitter';
import { createDefaultLanguageRegistry } from '../../../services/code-indexer/src/language-registry';
import { inspectContractAssertions, type ContractAssertionSite } from './project-contract-assertions';

type Node = Parser.SyntaxNode;
const languages = createDefaultLanguageRegistry();
const imports = new Set(['import_statement', 'import_from_statement']);
const literals = new Set(['none', 'true', 'false', 'integer', 'float']);

function isIdentityOperand(node: Node): boolean {
  return node.type === 'identifier' || literals.has(node.type);
}

function isInertPredicate(node: Node): boolean {
  if (literals.has(node.type)) return true;
  if (node.type === 'parenthesized_expression' && node.namedChildCount === 1) {
    return isInertPredicate(node.firstNamedChild!);
  }
  return node.type === 'comparison_operator' && node.children.length === 3 &&
    ['is', 'is not'].includes(node.children[1]!.type) &&
    node.namedChildren.length === 2 && node.namedChildren.every(isIdentityOperand);
}

function identifiers(node: Node): string[] {
  return node.descendantsOfType('identifier').map(child => child.text);
}

/** Keep line numbers and restrict pruning to statements that cannot mutate the
 * fixture, invoke production code, or act as a guard for a later observation. */
export function omitIndependentPythonAssertions(
  path: string, source: string, sites: ContractAssertionSite[], omitted: ReadonlySet<number>,
): string | undefined {
  if (!omitted.size) return source;
  const language = languages.resolvePath(path);
  if (language?.languageId !== 'python' || omitted.size >= sites.length) return;
  const parser = new Parser();
  parser.setLanguage(language.grammar as never);
  const root = parser.parse(source).rootNode;
  const moduleStatements = root.namedChildren.filter(node => node.type !== 'comment');
  const fn = moduleStatements.at(-1);
  if (root.hasError || fn?.type !== 'function_definition' || fn.children[0]?.type !== 'def' ||
      !/^test_/.test(fn.childForFieldName('name')?.text ?? '') ||
      fn.childForFieldName('parameters')?.namedChildCount !== 0 ||
      moduleStatements.slice(0, -1).some(node => !imports.has(node.type))) return;
  const body = fn.childForFieldName('body');
  const statements = body?.namedChildren.filter(node => node.type !== 'comment');
  if (!statements?.length) return;
  const firstAssert = statements.findIndex(node => node.type === 'assert_statement');
  if (firstAssert < 0 || statements.slice(0, firstAssert).some(node =>
    !imports.has(node.type) && node.type !== 'expression_statement')) return;
  const assignments = statements.slice(0, firstAssert).flatMap(node => {
    const assignment = node.firstNamedChild;
    const destination = assignment?.childForFieldName('left');
    const value = assignment?.childForFieldName('right');
    return assignment?.type === 'assignment' && value && destination?.type === 'identifier'
      ? [{ name: destination.text, value }] : [];
  }).reverse();
  const localNames = new Set(assignments.map(assignment => assignment.name));
  const assertions = statements.slice(firstAssert);
  if (assertions.length !== sites.length || assertions.some((node, index) =>
    node.type !== 'assert_statement' || node.startPosition.row + 1 !== sites[index]!.line ||
    node.endPosition.row + 1 !== sites[index]!.endLine || node.text !== sites[index]!.source)) return;

  const lines = source.split(/(\r\n|\n)/);
  for (const [index, node] of assertions.entries()) {
    const site = sites[index]!;
    const first = lines[(site.line - 1) * 2]!;
    const last = lines[(site.endLine - 1) * 2]!;
    // Neither a one-line suite nor a semicolon-chained statement owns its lines.
    if (!/^[ \t]+$/.test(first.slice(0, node.startPosition.column)) ||
        !/^[ \t]*(?:#.*)?$/.test(last.slice(node.endPosition.column))) return;
    if (!omitted.has(site.endLine)) continue;
    const parts = node.namedChildren.filter(child => child.type !== 'comment');
    const predicate = parts[0];
    if (parts.length !== 1 || !predicate || !isInertPredicate(predicate)) return;
    const names = identifiers(predicate);
    const observed = new Set(assertions.slice(index + 1).flatMap((other, suffixIndex) =>
      omitted.has(sites[index + suffixIndex + 1]!.endLine) ? [] : identifiers(other)));
    for (const assignment of assignments) {
      if (observed.has(assignment.name)) {
        for (const name of identifiers(assignment.value)) observed.add(name);
      }
    }
    if (names.some(name => !localNames.has(name) || observed.has(name))) return;
    for (let row = site.line; row <= site.endLine; row++) lines[(row - 1) * 2] = '';
  }
  const content = lines.join('');
  const checked = inspectContractAssertions(path, content);
  const remaining = sites.filter(site => !omitted.has(site.endLine));
  if (checked.errors.length || JSON.stringify(checked.assertions) !== JSON.stringify(remaining)) return;
  return content;
}
