/** The draft has no implementation to inspect. Certify simple public calls and leave
 * expressions requiring type inference, fixtures or an undocumented binding to the Verifier. */
const identifier = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const tokenPattern = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\p{L}_$][\p{L}\p{N}_$]*|\d+(?:\.\d+)?|[^\s]/gu;
const isComment = (token: string) => token.startsWith('#') || token.startsWith('//') || token.startsWith('/*');
const lex = (source: string): string[] => (source.match(tokenPattern) ?? []).filter(token => !isComment(token));

type Call = { name: string; args: string[][]; start: number; end: number };

function splitArguments(tokens: string[]) {
  const args: string[][] = [];
  let start = 0, depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (['(', '[', '{', '<'].includes(token)) depth++;
    else if ([')', ']', '}', '>'].includes(token)) depth--;
    else if (depth === 0 && token === ',') { args.push(tokens.slice(start, index)); start = index + 1; }
  }
  if (start < tokens.length) args.push(tokens.slice(start));
  return args;
}

function calls(tokens: string[], names?: Set<string>): Call[] {
  const result: Call[] = [];
  for (const [index, name] of tokens.entries()) {
    if (!identifier.test(name) || names && !names.has(name)) continue;
    let open = index + 1;
    if (tokens[open] === '<') {
      let depth = 1;
      for (open++; open < Math.min(tokens.length, index + 80) && depth; open++) {
        if (tokens[open] === '<') depth++;
        else if (tokens[open] === '>') depth--;
      }
    }
    if (tokens[open] !== '(') continue;
    let depth = 1, end = open + 1;
    // Very long or incomplete calls require the ordinary post-write check.
    for (; end < Math.min(tokens.length, index + 512); end++) {
      if (tokens[end] === '(') depth++;
      if (tokens[end] === ')' && --depth === 0) break;
    }
    result.push({ name, start: index, end, args: depth === 0 ? splitArguments(tokens.slice(open + 1, end)) : [['?']] });
  }
  return result;
}

function literalMatches(tokens: string[], type: string): boolean {
  const value = tokens.join('');
  const normalized = type.toLowerCase().replace(/^(?:(?:const|final|readonly|java\.lang\.|system\.|std::|typing\.)+)/, '').replace(/&$/, '');
  if (normalized.includes('|')) return normalized.split('|').some(member => literalMatches(tokens, member));
  if (normalized.endsWith('?') || /^optional\[.+\]$/.test(normalized)) {
    const inner = normalized.endsWith('?') ? normalized.slice(0, -1) : normalized.slice(9, -1);
    return /^(null|none)$/i.test(value) || literalMatches(tokens, inner);
  }
  if (/^(null|none)$/.test(normalized)) return /^(null|none)$/i.test(value);
  if (/^(int|integer|long|short|byte|uint|size_t|int(?:8|16|32|64)(?:_t)?)$/.test(normalized)) return /^[-+]?\d+$/.test(value);
  if (/^(number|float|double|decimal|numeric)$/.test(normalized)) return /^[-+]?\d+(?:\.\d+)?$/.test(value);
  if (/^(str|string|text)$/.test(normalized)) return tokens.length === 1 && /^["']/.test(value);
  if (/^(bool|boolean)$/.test(normalized)) return /^(?:true|false)$/i.test(value);
  const array = /^(?:(?:list|array|sequence|readonlyarray)(?:\[(.+)\]|<(.+)>|of(.+))|(.+)\[\])$/.exec(normalized);
  if (!array) return false;
  const literal = tokens[0] === '[' && tokens.at(-1) === ']' ? tokens.slice(1, -1)
    : tokens.slice(0, 4).join('') === 'List.of(' && tokens.at(-1) === ')' ? tokens.slice(4, -1) : undefined;
  if (!literal) return false;
  const element = (array[1] ?? array[2] ?? array[3] ?? array[4]!).replace(/^(integers|strings|numbers|booleans)$/, value => value.slice(0, -1));
  return splitArguments(literal).every(item => literalMatches(item, element));
}

type Parameter = { name: string; type: string; optional: boolean };
function parameter(arg: string[]): Parameter | undefined {
  const equal = arg.indexOf('='), tokens = equal === -1 ? arg : arg.slice(0, equal);
  const colon = tokens[1] === ':' && tokens[2] !== ':' ? 1 : tokens[1] === '?' && tokens[2] === ':' ? 2 : -1;
  const name = colon >= 0 ? tokens[0] : tokens.at(-1);
  if (!name || !identifier.test(name)) return undefined;
  return { name, optional: equal !== -1 || tokens.includes('?'), type: colon >= 0 ? tokens.slice(colon + 1).join('') : tokens.slice(0, -1).join('') };
}

/** Accept explicit parameter descriptions only when the same passage names the operation. */
function documentedType(requirement: string, operation: string, name: string, operations: Set<string>): string[] {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const operationName = new RegExp('\\b' + escape(operation) + '\\b');
  const binding = new RegExp('\\b' + escape(name) + '\\s*(?::|\\(|\\bis\\b|\\bmust be\\b|\\baccepts\\b)\\s*(?:an?\\s+)?' +
    '((?:list|array|sequence) of (?:integers|strings|numbers|booleans)|int|integer|float|number|numeric|string|str|text|boolean|bool)\\b', 'i');
  const conflictingOperations = [...operations].filter(other => other !== operation).map(other => new RegExp('\\b' + escape(other) + '\\b'));
  return requirement.replace(/\x60/g, '').split(/\n\s*\n|(?<=[.!?])\s+(?=[A-Z])/).filter(block =>
    operationName.test(block) && !conflictingOperations.some(other => other.test(block)))
    .flatMap(block => binding.exec(block)?.[1]?.replaceAll(' ', '') ?? []);
}

/** Resolve only straight-line local aliases for concrete scalar inputs. */
function concreteCalls(source: string, names: Set<string>): Call[] {
  const aliases = new Map<string, string[]>();
  const lexemes = [...source.matchAll(tokenPattern)].filter(([token]) => !isComment(token));
  const tokens = lexemes.map(([token]) => token);
  const lines = source.split('\n');
  let line = 0;
  let firstLexeme = 0;
  let nextLine = lines[0]!.length + 1;
  return calls(tokens, names).map(call => {
    const offset = lexemes[call.start]!.index;
    for (; nextLine <= offset; nextLine += lines[line]!.length + 1) {
      const prior = lines[line++]!;
      // A physical line inside a multi-line comment or string is not an assignment.
      while (firstLexeme < lexemes.length && lexemes[firstLexeme]!.index < nextLine - prior.length - 1) firstLexeme++;
      const at = lexemes[firstLexeme]?.index;
      if (at === undefined || at >= nextLine) continue;
      const assignment = /^(?:(?:const|let|var|val)\s+)?([\p{L}_$][\p{L}\p{N}_$]*)\s*=(?!=)\s*(.*)$/u.exec(prior.trim());
      if (!assignment) continue;
      const [, name, expression] = assignment;
      const value = lex(expression!);
      if (value.at(-1) === ';') value.pop();
      if (value.length === 1 && aliases.has(value[0]!)) aliases.set(name!, aliases.get(value[0]!)!);
      else if (value.length === 1 && /^(?:["']|\d|true$|false$|null$|none$)/i.test(value[0]!)) aliases.set(name!, value);
      else aliases.delete(name!);
    }
    return { ...call, args: call.args.map(arg => {
      const start = identifier.test(arg[0] ?? '') && ['=', ':'].includes(arg[1] ?? '') ? 2 : 0;
      const value = arg.length === start + 1 ? aliases.get(arg[start]!) : undefined;
      return value ? [...arg.slice(0, start), ...value] : arg;
    }) };
  });
}

function evidenceParagraph(requirement: string, quote: string): string {
  const start = requirement.indexOf(quote);
  if (start < 0) return '';
  const end = start + quote.length;
  const before = requirement.slice(Math.max(0, start - 2000), start);
  const after = requirement.slice(end, end + 2000);
  const boundary = /\r?\n[ \t]*\r?\n|\r?\n[ \t]*```[^\n]*/;
  return (before.split(boundary).at(-1) ?? '') + quote + (after.split(boundary)[0] ?? '');
}

function callKey(call: Call): string {
  // Normalize alternate quote delimiters while preserving the represented characters.
  const args = call.args.map(arg => arg.map(token => {
    const quote = token[0];
    return (quote === '"' || quote === "'") && token.at(-1) === quote && !token.startsWith(quote.repeat(3))
      ? ['string literal', token.slice(1, -1).replaceAll('\\' + quote, quote)]
      : token;
  }));
  return JSON.stringify([call.name, args]);
}

function concreteArguments(call: Call): boolean {
  return call.args.every(arg => {
    const value = identifier.test(arg[0] ?? '') && ['=', ':'].includes(arg[1] ?? '') ? arg.slice(2) : arg;
    return value.length && value.every((token, i) => !identifier.test(token) || /^(?:true|false|null|none|new)$/i.test(token)
      || value[i - 1] === '.' || ['.', '(', '='].includes(value[i + 1] ?? ''));
  });
}

export function contractCallEvidence(interfaces: readonly string[], requirement: string) {
  // Calls inside a parameter default are not public declarations.
  const signatures = interfaces.flatMap(entry => calls(lex(entry)).slice(0, 1));
  const names = new Set([...signatures.map(call => call.name), ...interfaces.filter(entry => identifier.test(entry))]);
  const examples = calls(lex(requirement.replace(/\x60/g, '').replace(/^\s*#+\s+/gm, '')), names);
  const docTypes = new Map<string, string[]>();
  const matches = (call: Call, publicExamples: readonly Call[] = examples) => {
    // Copy public examples exactly, including string contents and named arguments.
    // A bare parameter placeholder in a displayed signature is not a concrete example.
    if (concreteArguments(call) && publicExamples.some(example => callKey(call) === callKey(example))) return true;
    return signatures.some(signature => {
      if (signature.name !== call.name) return false;
      const params = signature.args.filter(arg => !['self', 'cls', '/', '*', 'void'].includes(arg.join(''))).map(parameter);
      if (params.some(p => !p) || params.length < call.args.length) return false;
      const bound = new Set<string>();
      for (const [index, arg] of call.args.entries()) {
        const named = identifier.test(arg[0] ?? '') && [':', '='].includes(arg[1] ?? '');
        const param = named ? params.find(p => p?.name === arg[0]) : params[index];
        if (!param || bound.has(param.name)) return false;
        bound.add(param.name);
        const value = named ? arg.slice(2) : arg;
        if (param.type) { if (!literalMatches(value, param.type)) return false; }
        else {
          const key = call.name + ':' + param.name;
          if (!docTypes.has(key)) docTypes.set(key, documentedType(requirement, call.name, param.name, names));
          if (!docTypes.get(key)!.some(type => literalMatches(value, type))) return false;
        }
      }
      return params.every(p => p && (p.optional || bound.has(p.name)));
    });
  };
  return {
    hasInterface: signatures.length > 0 || examples.length > 0,
    onlyNamesOtherCalls(text: string) {
      const tokens = lex(text);
      return names.size > 0 && calls(tokens).length > 0 && !tokens.some(token => names.has(token));
    },
    supports(source: string) {
      const found = calls(lex(source), names);
      return found.length > 0 && found.every(call => matches(call));
    },
    supportsInput(input: string) {
      const tokens = lex(input.trim().replace(/^\x60([^\x60]+)\x60$/, '$1'));
      const found = calls(tokens, names);
      const first = found[0];
      if (!first || first.end !== tokens.length - 1) return false;
      const prefix = tokens.slice(0, first.start).join('');
      return /^(?:[\p{L}_$][\p{L}\p{N}_$]*(?:\.|::))*$/u.test(prefix) && found.every(call => matches(call));
    },
    repositoryCaseBinding(input: string, source: string, quote: string): 'supported' | 'unresolved' | 'mismatch' {
      const evidence = evidenceParagraph(requirement, quote);
      const evidenceNames = new Set(lex(evidence.replace(/`/g, '')).filter(token => names.has(token)));
      const documented = [...concreteCalls(evidence, names), ...[...evidence.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)]
        .flatMap(([, example]) => concreteCalls(example!, names))];
      const proposed = concreteCalls(input, names);
      const executed = concreteCalls(source, names);
      if (!proposed.length || !executed.length) {
        return (proposed.length || executed.length) && lex(source).some(token => names.has(token)) ? 'unresolved' : 'mismatch';
      }
      if (!proposed.every(call => executed.some(execution => execution.name === call.name))) return 'mismatch';
      if (!proposed.every(concreteArguments) || !executed.every(concreteArguments)) return 'unresolved';
      const proposedCalls = [...new Set(proposed.map(callKey))];
      const executedCalls = [...new Set(executed.map(callKey))];
      if (proposedCalls.length !== executedCalls.length || !proposedCalls.every((call, index) => call === executedCalls[index])) return 'mismatch';
      return proposed.every(call => evidenceNames.has(call.name) && matches(call, documented)) ? 'supported' : 'unresolved';
    },
  };
}

export function contractScenarioBinding(scenario: { input: string; expected: string; requirementQuote: string },
  evidence: ReturnType<typeof contractCallEvidence>) {
  if (evidence.supportsInput(scenario.input)) return scenario;
  return { input: 'Bind a concrete input to the public interface after writeback.',
    expected: scenario.requirementQuote, requirementQuote: scenario.requirementQuote };
}
