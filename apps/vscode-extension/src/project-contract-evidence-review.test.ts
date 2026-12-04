import { expect, it, vi } from 'vitest';
import { numberedContractEvidence, planRepositoryBehavior, reviewRepositoryDraft, withMissingBehaviorRoles } from './project-contract-evidence-review';
import { VerifierOutputLimitError } from '../../../services/translation-verifier/src/host/agent/output-limit-error';
import type { ContractTestDraft } from '../../../services/translation-verifier/src/types';

it('numbers verbatim public passages, keeping example setup and assertions in the same paragraph', () => {
  const row = 'When enabled, normalize the value.\nvalue = "a"\nprint(normalize(value))';
  const long = 'x'.repeat(3900);
  const rows = numberedContractEvidence('  Heading\n\n' + row + '\r\n\r\n' + long);
  expect(rows.slice(0, 2)).toEqual(['Heading', row]);
  expect(rows.slice(2).join('')).toBe(long);
  expect(rows.every(s => s.length <= 1800)).toBe(true);
});

it('splits truncated planning requests without reissuing successful batches or renumbering citations', async () => {
  const passages = Array.from({ length: 10 }, (_, index) => `lookup(${index + 1}) returns the matching value.`);
  const batches: number[][] = [];
  const onOutputLimit = vi.fn();
  const publicInterfaces = ['lookup(index: int)'];
  const plan = await planRepositoryBehavior({
    requirement: passages.join('\n\n'), publicInterfaces, model: { model: 'local', apiKey: '', apiBase: '' },
    signal: new AbortController().signal, onOutputLimit,
    ask: async (_model, [prompt, message], _signal, budget) => {
      expect(budget).toBeUndefined();
      expect(String(prompt!.content)).not.toMatch(/at most 8/i);
      const args = JSON.parse(String(message!.content)) as { publicInterfaces: string[]; passages: { id: number; text: string }[] };
      expect(args.publicInterfaces).toEqual(publicInterfaces);
      const ids = args.passages.map(({ id }) => id);
      batches.push(ids);
      expect(args.passages).toEqual(ids.map(id => ({ id, text: passages[id - 1] })));
      if (ids.length === 10 || ids[0] === 6 && ids.length === 5) throw new VerifierOutputLimitError(0);
      const cards = args.passages.map(({ id, text }, index) => ({
        id: index + 1, current: 'Lookup can return the wrong value.', expected: text, expectedIds: [id],
        ...(id === 10 ? { preserve: passages[8], preserveIds: [9] } : { preserveIds: [] }),
      }));
      return JSON.stringify({ cards: ids.includes(10) ? [
        ...cards,
        { ...cards[0], id: 3, expectedIds: [1] },
        { ...cards[0], id: 4, preserve: passages[0], preserveIds: [1] },
      ] : cards });
    },
  });
  expect(batches).toEqual([[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [6, 7, 8], [9, 10]]);
  expect(onOutputLimit.mock.calls).toEqual([
    [{ stage: 'planning', itemCount: 10, willRetry: true }],
    [{ stage: 'planning', itemCount: 5, willRetry: true }],
  ]);
  expect(plan.passages).toEqual(passages);
  expect(plan.cards.map(card => card.expected)).toEqual(passages);
  expect(plan.cards.map(card => card.expectedIds)).toEqual(passages.map((_, index) => [index + 1]));
  expect(plan.cards.at(-1)?.preserveIds).toEqual([9]);
  expect(new Set(plan.cards.map(card => card.id)).size).toBe(passages.length);
});

it('retains an independently supported preservation check while marking only its missing target', () => {
  const draft: ContractTestDraft = { scenarios: [{ cardId: 1, role: 'preservation', input: 'read()', expected: 'unchanged',
    requirementQuote: 'Reads preserve the value.' }], files: [{ name: 'test_read.py', content: '...', scenarioIndex: 0 }] };
  const plan = { passages: ['Writes replace the value.', 'Reads preserve the value.'], cards: [{ id: 1, current: 'A write can be lost.',
    expected: 'A write replaces the value.', expectedIds: [1], preserve: 'Reading preserves the value.', preserveIds: [2] }] };
  const reviewed = withMissingBehaviorRoles(draft, plan);
  expect(reviewed.files).toEqual(draft.files);
  expect(reviewed.clarifications).toEqual([{ question: 'Missing executable expected behavior: A write replaces the value.',
    requirementQuotes: ['Writes replace the value.'] }]);
});

it('keeps only uniquely reviewed cases with valid public evidence, preserving their frozen source and roles', async () => {
  const requirement = 'Disabled mode preserves the value.\n\nEnabled mode doubles the value.';
  const input: ContractTestDraft = { scenarios: ['keep', 'defer', 'absent', 'duplicate', 'bad citation'].map(input => ({
    input, expected: 'unchanged', requirementQuote: 'Disabled mode preserves the value.', role: 'preservation',
  })), files: [0, 1, 2, 3, 4].map(i => ({ name: 'test_' + i + '.py',
    content: 'def test_disabled():\n    assert transform(False, 2) == 2  # REQ[1]', scenarioIndex: i })) };
  const decision = (id: number, verdict: string, citation = 1) => ({ id, verdict, reason: 'applies to disabled mode',
    assertions: [{ line: 2, reason: 'the input value survives', quotes: [{ id: citation, text: 'Disabled mode preserves the value.' }] }] });
  const ask = vi.fn(async () => JSON.stringify({ decisions: [decision(2, 'defer'), decision(5, 'keep', 5),
    decision(4, 'keep'), decision(4, 'defer'), decision(1, 'keep')] }));
  const result = await reviewRepositoryDraft({ draft: input, requirement, publicInterfaces: ['transform(enabled,value)'],
    model: { model: 'local', apiKey: '', apiBase: '' }, signal: new AbortController().signal, ask });
  expect(result.files).toEqual([input.files[0]]);
  expect(result.scenarios).toEqual([input.scenarios[0]]);
  expect(result.assertionEvidence).toEqual([{ file: 'test_0.py', line: 2, quotes: [{ id: 1, text: 'Disabled mode preserves the value.' }] }]);
  expect(result.clarifications).toHaveLength(4);
  expect(input.scenarios).toHaveLength(5);
});

it.each(['missing inline citation', 'unreviewed line', 'invented excerpt', 'unknown ID', 'case-level approval only'])(
  'excludes the entire case when it has a %s', async problem => {
    const requirement = 'Disabled mode preserves any value.';
    const second = problem === 'missing inline citation' ? '' : problem === 'unknown ID' ? '  # REQ[42]' : '  # REQ[1]';
    const draft: ContractTestDraft = { scenarios: [{ input: 'transform(False, 2)', expected: '2', requirementQuote: requirement }],
      files: [{ name: 'test_mode.py', scenarioIndex: 0, content: 'def test_mode():\n    assert transform(False, 1) == 1  # REQ[1]\n    assert transform(False, 2) == 2' + second }] };
    const lines = (problem === 'unreviewed line' ? [2] : [2, 3]).map(line => ({ line, reason: 'the value is preserved',
      quotes: [{ id: 1, text: problem === 'invented excerpt' ? 'Unwritten default.' : requirement }] }));
    const ask = vi.fn(async () => JSON.stringify({ decisions: [{ id: 1, reason: 'kept', verdict: 'keep',
      ...(problem === 'case-level approval only' ? {} : { assertions: lines }) }] }));
    const result = await reviewRepositoryDraft({ draft, requirement, publicInterfaces: ['transform(enabled, value)'],
      model: { model: 'local', apiKey: '', apiBase: '' }, signal: new AbortController().signal, ask });
    expect(result.files).toEqual([]);
    expect(result.clarifications).toHaveLength(1);
    expect(ask).toHaveBeenCalledTimes(['unknown ID', 'missing inline citation'].includes(problem) ? 0 : 1);
});

it.each([
  { passages: ['Returns a list of records.'], predicate: 'len(records()) == 2', kept: false },
  { passages: ['records() -> list[Record]', 'Return type: sequence of Record objects.'], predicate: 'records() == []', kept: false },
  { passages: ['**Return Value**: A tuple of `Record` instances'], predicate: "len(result) == 2, f'expected 2 records, got {len(result)}'", kept: false },
  { passages: ['**Return Value**: A list of strings'], predicate: "len(result) == 2, f'expected 2 names, got {len(result)}'", kept: false },
  { passages: ['**Return Value**: A list of strings'], predicate: "isinstance(result, list), f'length was {len(result)}'", kept: true },
  { passages: ['**Return Value**: A list of exactly two strings'], predicate: "len(result) == 2, f'expected 2 names, got {len(result)}'", kept: true },
  { passages: ['Returns a list of records.'], predicate: 'isinstance(records(), list)', kept: true },
  { passages: ['Returns a list of two records.'], predicate: 'len(records()) == 2', kept: true },
  { passages: ['Returns a list of records.', 'The default query yields exactly two records.'], predicate: 'len(records()) == 2', kept: true },
  { passages: ['records() -> tuple[Record, Record]'], predicate: 'len(records()) == 2', kept: true },
])('checks the evidence scope for $predicate against $passages', async ({ passages, predicate, kept }) => {
  const quotes = passages.map((text, index) => ({ id: index + 1, text }));
  const draft: ContractTestDraft = {
    scenarios: [{ input: 'records()', expected: 'documented result', requirementQuote: passages[0]! }],
    files: [{ name: 'test_records.py', scenarioIndex: 0,
      content: 'def test_records():\n    result = records()\n    assert ' + predicate + ' # REQ[' + quotes.map(quote => quote.id).join(',') + ']' }],
  };
  const ask = vi.fn(async () => JSON.stringify({ decisions: [{ id: 1, verdict: 'keep', reason: 'claimed guarantee',
    assertions: [{ line: 3, reason: 'the quoted guarantee applies', quotes }] }] }));
  const result = await reviewRepositoryDraft({ draft, requirement: passages.join('\n\n'), publicInterfaces: [],
    model: { model: 'local', apiKey: '', apiBase: '' }, signal: new AbortController().signal, ask });
  expect(result.files).toHaveLength(kept ? 1 : 0);
  expect(ask).toHaveBeenCalledTimes(kept ? 1 : 0);
  if (!kept) expect(result.clarifications?.[0]?.question).toContain('only declare a return container type');
});

const consumeRequirement = 'Passing an iterator to consume exhausts it.';
const consumeQuote = { id: 1, text: consumeRequirement };
const partialReview = (kept: number, deferred: number) => JSON.stringify({ decisions: [{
  id: 1, verdict: 'partial', reason: 'The exhaustion observation stands by itself.',
  assertions: [
    { line: kept, verdict: 'keep', reason: 'An exhausted iterator yields no items.', quotes: [consumeQuote] },
    { line: deferred, verdict: 'defer', reason: 'The contract leaves the return value open.' },
  ],
}] });

async function reviewConsume(source: string, ask: Parameters<typeof reviewRepositoryDraft>[0]['ask']) {
  return reviewRepositoryDraft({
    draft: {
      scenarios: [{ input: 'consume(iterator)', expected: 'Exhausts the iterator and returns None.', requirementQuote: consumeRequirement }],
      files: [{ name: 'test_consume.py', scenarioIndex: 0, content: source }],
    },
    requirement: consumeRequirement,
    publicInterfaces: ['consume(iterator)'],
    model: { model: 'local', apiKey: '', apiBase: '' },
    signal: new AbortController().signal,
    ask,
  });
}

const setup = 'def test_consume():\n    iterator = iter([1])\n    result = consume(iterator)\n';
const exhaustion = '    assert list(iterator) == []  # REQ[1]\n';

it.each(['', ' # REQ[2]', ' # REQ[0]'])('prunes a standalone assertion with citation %j before review', async citation => {
  const source = setup + '    assert result is None' + citation + '\n' + exhaustion;
  const ask = vi.fn<Parameters<typeof reviewRepositoryDraft>[0]['ask']>(async (_model, messages) => {
    const { cases } = JSON.parse(String(messages[1]!.content));
    expect(cases[0].assertions.map((site: { line: number }) => site.line)).toEqual([5]);
    expect(cases[0].tests[0].content).toEqual(setup + '\n' + exhaustion);
    return JSON.stringify({ decisions: [{ id: 1, verdict: 'keep', reason: 'Supported exhaustion check.',
      assertions: [{ line: 5, reason: 'Exhausted iterator yields no items.', quotes: [consumeQuote] }] }] });
  });
  const result = await reviewConsume(source, ask);
  expect(ask).toHaveBeenCalledOnce();
  expect(result.files[0]?.content).toEqual(setup + '\n' + exhaustion);
  expect(result.scenarios[0]?.expected).toEqual('assert list(iterator) == []');
  expect(result.assertionEvidence).toEqual([{ file: 'test_consume.py', line: 5, quotes: [consumeQuote] }]);
  expect(result.clarifications?.[0]?.question).toContain('test_consume.py:4:');
});

it('retains independent exhaustion evidence when a partly supported review defers the return-value assertion', async () => {
  const result = await reviewConsume(setup + exhaustion + '    assert result is None  # REQ[1]\n',
    async () => partialReview(4, 5));
  expect(result.files[0]?.content).toEqual(setup + exhaustion + '\n');
  expect(result.scenarios[0]?.expected).toEqual('assert list(iterator) == []');
  expect(result.assertionEvidence).toEqual([{ file: 'test_consume.py', line: 4, quotes: [consumeQuote] }]);
  expect(result.clarifications?.[0]?.question).toContain('The contract leaves the return value open.');
});

it.each([
  ['an assertion that invokes production', setup + '    assert consume(iterator) is None  # REQ[1]\n' + exhaustion],
  ['a shared guard', setup + '    assert iterator is not None  # REQ[1]\n' + exhaustion],
  ['a chained statement', setup + '    assert result is None; iterator = iter([])  # REQ[1]\n' + exhaustion],
  ['a nested exception check', setup + '    with pytest.raises(Exception):  # REQ[1]\n        consume(iterator)\n' + exhaustion],
])('rejects a partial review that removes %s', async (_kind, source) => {
  const keptLine = source.split('\n').findIndex(line => line === exhaustion.trimEnd()) + 1;
  const result = await reviewConsume(source, async () => partialReview(keptLine, 4));
  expect(result.files).toEqual([]);
});

it('rejects pruning a guard used by a later observation through a fixture alias', async () => {
  const source = setup + '    alias = iterator\n    assert iterator is not None  # REQ[1]\n' +
    '    assert list(alias) == []  # REQ[1]\n';
  const result = await reviewConsume(source, async () => partialReview(6, 5));
  expect(result.files).toEqual([]);
  expect(result.clarifications?.[0]?.question).toContain('cannot be safely omitted');
});
