import Parser from 'tree-sitter';
import { createDefaultLanguageRegistry, type TreeSitterLanguageId } from '../../../services/code-indexer/src/language-registry';

export interface ContractAssertionSite {
  line: number;
  endLine: number;
  source: string;
  requirementIds: number[];
  exactPredicate?: true;
}

type Node = Parser.SyntaxNode;
type Assertion = { node: Node; colon?: boolean };

const languages = createDefaultLanguageRegistry();
const callKinds = ['call', 'call_expression', 'method_invocation', 'invocation_expression', 'macro_invocation'];
const supported = new Set<TreeSitterLanguageId>(['python', 'javascript', 'typescript', 'java', 'csharp', 'c', 'cpp', 'go', 'rust']);
const javascriptAssert = /^(?:assert|strictAssert|nodeAssert)(?:\.(?:strict|ok|equal|notEqual|strictEqual|notStrictEqual|deepEqual|notDeepEqual|deepStrictEqual|notDeepStrictEqual|partialDeepStrictEqual|throws|doesNotThrow|rejects|doesNotReject|ifError|match|doesNotMatch|fail))?$/;
const javaAssert = /^(?:assert[A-Z]\w*|fail)$/;
const nativeAssert = /^(?:assert|(?:ASSERT|EXPECT)_[A-Z][A-Z_0-9]*|(?:REQUIRE|CHECK)(?:_[A-Z][A-Z_0-9]*)?|ADD_FAILURE(?:_AT)?|FAIL)$/;

function field(node: Node, name: string): Node | null {
  return node.childForFieldName(name);
}

function enclosingStatement(node: Node): Node {
  let current = node;
  while (current.parent && ['expression_statement', 'await_expression', 'parenthesized_expression'].includes(current.parent.type)) {
    current = current.parent;
  }
  return current;
}

function pythonAssertion(node: Node, called: string): Assertion | undefined {
  if (/^self\s*\.\s*(?:assert[A-Z]\w*|fail)$/.test(called) || /^pytest\s*\.\s*fail$/.test(called)) {
    if (!/^self\s*\.\s*assert(?:Raises|Warns)(?:Regex)?$/.test(called)) return { node: enclosingStatement(node) };
  } else if (!/^pytest\s*\.\s*(?:raises|warns)$/.test(called)) {
    if (called === 'AssertionError' && node.parent?.type === 'raise_statement') return { node: node.parent };
    return;
  }
  let item = node.parent;
  while (item && ['as_pattern', 'parenthesized_expression'].includes(item.type)) item = item.parent;
  const clause = item?.parent;
  if (item?.type === 'with_item' && clause?.type === 'with_clause') {
    return clause.namedChildren.filter(child => child.type === 'with_item').length === 1
      ? { node: clause, colon: true }
      : { node: item, colon: clause.lastNamedChild?.id === item.id };
  }
  // Both pytest and unittest also support the callable-and-arguments form.
  const secondArgument = field(node, 'arguments')?.namedChildren.filter(child => child.type !== 'comment')[1];
  if (secondArgument && (secondArgument.type !== 'keyword_argument' || field(secondArgument, 'name')?.text === 'func')) {
    return { node: enclosingStatement(node) };
  }
}

function javascriptExpectation(fn: Node | null): boolean {
  if (fn?.type !== 'member_expression') return false;
  const matcher = field(fn, 'property')?.text ?? '';
  if (!/^to[A-Z]/.test(matcher) && matcher !== 'fail') return false;
  let object = field(fn, 'object');
  while (object?.type === 'member_expression' && ['not', 'resolves', 'rejects'].includes(field(object, 'property')?.text ?? '')) {
    object = field(object, 'object');
  }
  if (object?.type !== 'call_expression') return false;
  const factory = field(object, 'function')?.text.replace(/\s+/g, '');
  return factory === 'expect' || factory === 'expect.soft' || factory === 'expect.poll';
}

function assertionForCall(node: Node, language: TreeSitterLanguageId): Assertion | undefined {
  const fn = field(node, 'function');
  const called = (fn?.text ?? '').replace(/\s+/g, '');
  let matches: boolean;
  switch (language) {
    case 'python':
      return pythonAssertion(node, called);
    case 'javascript':
    case 'typescript':
      matches = javascriptAssert.test(called) || javascriptExpectation(fn) || called === 'fail';
      break;
    case 'java': {
      const name = field(node, 'name')?.text ?? '';
      const receiver = field(node, 'object')?.text.replace(/\s+/g, '');
      matches = javaAssert.test(name) && (!receiver || /(?:^|\.)(?:Assert|Assertions|TestCase|MatcherAssert|AssertJUnit|SoftAssertions|softly)$/.test(receiver));
      break;
    }
    case 'csharp': {
      const receiver = fn && field(fn, 'expression')?.text.replace(/\s+/g, '');
      const member = fn && field(fn, 'name');
      const method = member?.type === 'generic_name' ? member.firstNamedChild?.text : member?.text;
      matches = !!receiver && /(?:^|\.)(?:Assert|CollectionAssert|StringAssert)$/.test(receiver)
        && !!method && /^[A-Z]\w*$/.test(method) && !['Multiple', 'MultipleAsync', 'EnterMultipleScope'].includes(method);
      break;
    }
    case 'c':
    case 'cpp':
      matches = nativeAssert.test(called);
      break;
    case 'go':
      matches = /^(?:t|tb|b)\.(?:Errorf?|Fatalf?|Fail(?:Now)?)$/.test(called)
        || /^(?:assert|require)\.[A-Z]\w*$/.test(called) && !/\.(?:New|CollectT)$/.test(called);
      break;
    case 'rust':
      matches = /(?:^|::)(?:assert(?:_eq|_ne)?|debug_assert(?:_eq|_ne)?|panic|unreachable)$/.test(field(node, 'macro')?.text ?? '');
      break;
    default:
      return;
  }
  if (matches) return { node: enclosingStatement(node) };
}

function searchesWithoutDefault(call: Node): boolean {
  if (call.type !== 'call' || field(call, 'function')?.text !== 'next') return false;
  const args = field(call, 'arguments');
  if (!args) return false;
  const values = args.namedChildren.filter(child => child.type !== 'comment');
  let expression = args.type === 'generator_expression' ? args : values.length === 1 ? values[0] : undefined;
  while (expression?.type === 'parenthesized_expression') expression = expression.firstNamedChild ?? undefined;
  return !!expression && ['generator_expression', 'list_comprehension', 'set_comprehension'].includes(expression.type)
    && expression.namedChildren.some(child => child.type === 'if_clause');
}

function makesExactClaim(node: Node): boolean {
  const comparisons = [
    ...(node.type === 'comparison_operator' || node.type === 'binary_expression' ? [node] : []),
    ...node.descendantsOfType(['comparison_operator', 'binary_expression', 'infix_expression']),
  ];
  if (comparisons.some(comparison => comparison.children.some(child => ['==', '===', '!=', '!=='].includes(child.type)))) return true;
  const calls = [...(callKinds.includes(node.type) ? [node] : []), ...node.descendantsOfType(callKinds)];
  return calls.some(call => {
    const fn = field(call, 'function');
    const name = field(call, 'name') ?? field(call, 'macro') ?? (fn && (field(fn, 'property') ?? field(fn, 'name') ?? fn));
    return /^(?:len|assert(?:Equal|Equals|NotEqual|NotEquals|SequenceEqual|ListEqual|TupleEqual|DictEqual|SetEqual|CountEqual|ItemsEqual)|(?:strict|deep|deepStrict)?Equal|(?:strict|deep|deepStrict)?equal|Are(?:Not)?Equal|toBe|toEqual|toStrictEqual|toHaveLength|toHaveCount|(?:ASSERT|EXPECT)_[EN]Q|assert_(?:eq|ne))$/.test(name?.text ?? '');
  });
}

/**
 * Match source-level assertion sites and their trailing line comments. This is
 * a syntax check. Test execution and the evidence review establish whether a
 * recognized site actually tests the cited requirement.
 */
export function inspectContractAssertions(path: string, source: string): { assertions: ContractAssertionSite[]; errors: string[] } {
  const assertions: ContractAssertionSite[] = [];
  const errors: string[] = [];
  const language = languages.resolvePath(path);
  if (!language || !supported.has(language.languageId)) return { assertions, errors: [`${path}: unsupported assertion syntax.`] };

  const parser = new Parser();
  parser.setLanguage(language.grammar as never);
  const root = parser.parse(source).rootNode;
  if (root.hasError) return { assertions, errors: [`${path}: cannot parse generated test source.`] };
  const prefix = language.languageId === 'python' ? '#' : '//';
  const byLine = new Map(root.descendantsOfType(['comment', 'line_comment'])
    .filter(comment => comment.text.startsWith(prefix))
    .map(comment => [comment.startPosition.row, comment]));
  const sites: Assertion[] = root.descendantsOfType('assert_statement').map(node => ({ node }));
  if (language.languageId === 'python') {
    for (const node of root.descendantsOfType('raise_statement')) {
      if (node.firstNamedChild?.type === 'identifier' && node.firstNamedChild.text === 'AssertionError') sites.push({ node });
    }
  }
  for (const call of root.descendantsOfType(callKinds)) {
    if (language.languageId === 'python' && searchesWithoutDefault(call)) {
      errors.push(`${path}:${call.startPosition.row + 1}: next() can exhaust this filtered search before a cited assertion runs. Construct the fixture directly, or materialize matches, assert their existence with a requirement citation, and then select an item.`);
    }
    const assertion = assertionForCall(call, language.languageId);
    if (assertion) sites.push(assertion);
  }
  const ordered = sites.sort((left, right) => left.node.startIndex - right.node.startIndex);
  const countByEnd = new Map<number, number>();
  for (const { node } of ordered) {
    const endRow = node.endPosition.row;
    countByEnd.set(endRow, (countByEnd.get(endRow) ?? 0) + 1);
  }
  const usedComments = new Set<number>();
  for (const { node, colon } of ordered) {
    const endRow = node.endPosition.row;
    const comment = byLine.get(endRow);
    const site: ContractAssertionSite = { line: node.startPosition.row + 1, endLine: endRow + 1, source: node.text, requirementIds: [] };
    const predicate = language.languageId === 'python' && node.type === 'assert_statement'
      ? node.namedChildren.find(child => child.type !== 'comment') : node;
    if (predicate && makesExactClaim(predicate)) site.exactPredicate = true;
    assertions.push(site);
    const spacing = comment && comment.startIndex >= node.endIndex ? source.slice(node.endIndex, comment.startIndex) : undefined;
    if ((countByEnd.get(endRow) ?? 0) > 1) {
      errors.push(`${path}:${site.endLine}: multiple assertions end on the same line.`);
      continue;
    }
    if (!comment || spacing === undefined || !(colon ? /^[ \t]*:[ \t]*$/ : /^[ \t]*;?[ \t]*$/).test(spacing)) {
      errors.push(`${path}:${site.endLine}: assertion requires a trailing ${prefix} REQ[17] citation.`);
      continue;
    }
    usedComments.add(comment.id);
    const match = /^\s*REQ\[([1-9]\d*(?:[ \t]*,[ \t]*[1-9]\d*)*)\][ \t\r]*$/.exec(comment.text.slice(prefix.length));
    const ids = match?.[1]?.split(',').map(Number);
    if (!ids || ids.some(id => !Number.isSafeInteger(id)) || new Set(ids).size !== ids.length) {
      errors.push(`${path}:${site.endLine}: invalid assertion citation; use distinct positive requirement IDs.`);
      continue;
    }
    site.requirementIds = ids;
  }
  for (const comment of byLine.values()) {
    if (/^\s*REQ\s*\[/.test(comment.text.slice(prefix.length)) && !usedComments.has(comment.id)) {
      errors.push(`${path}:${comment.startPosition.row + 1}: requirement citation does not immediately follow a recognized assertion.`);
    }
  }
  return { assertions, errors };
}
