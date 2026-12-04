import { describe, expect, it, vi } from 'vitest';
import { draftContractTests, type ContractTestDraftInput } from './project-contract-test-draft';
import { numberedContractEvidence } from './project-contract-evidence-review';
import { splitDraftedBehaviors } from './project-repository-workflow';
import { VerifierOutputLimitError } from '../../../services/translation-verifier/src/host/agent/output-limit-error';

const requirement = 'The fare for a child is zero.';
const example = { input: 'fare(age=5)', expected: '0', requirementQuote: requirement };
const file = { name: 'test_contract_fares.py', content: 'from fares import fare\ndef test_child_fare():\n    assert fare(age=5) == 0\n' };

function input(): ContractTestDraftInput {
  return {
    requirement, framework: 'pytest', signal: new AbortController().signal,
    model: { apiBase: 'https://example.invalid/v1', model: 'example', apiKey: 'never-in-prompt' },
    target: { name: 'Ticket prices', language: 'Python', signature: '', module: { sourceFiles: ['fares.py'], coreApis: ['fare'], dependsOn: [] } },
    publicDeclarations: ['fares.py: fare(age: int) -> int'],
  };
}

function passageId(specification: string, excerpt: string): number {
  return numberedContractEvidence(specification).findIndex(passage => passage.includes(excerpt)) + 1;
}

describe('preparing public contract cases before implementation', () => {
  it('recovers bounded plan, author and review batches while keeping an independently reviewed case', async () => {
    const passages = ['fare(age=5) returns 0.', 'fare(age=6) returns 0.', 'fare(age=7) returns 0.', 'fare(age=8) returns 0.'];
    const truncation = new VerifierOutputLimitError(0);
    const onOutputLimit = vi.fn();
    const result = await draftContractTests({ ...input(), requirement: passages.join('\n\n'), repositorySuite: true, onOutputLimit },
      async (_model, [prompt, message]) => {
        const metadata = JSON.parse(String(message!.content));
        if (String(prompt!.content).startsWith('Plan behavioral tests')) {
          if (metadata.passages.length === passages.length) throw truncation;
          return JSON.stringify({ cards: metadata.passages.map(({ id, text }: { id: number; text: string }, index: number) => ({
            id: index + 1, current: 'Fare could differ.', expected: text, expectedIds: [id], preserveIds: [],
          })) });
        }
        if (metadata.targets) return '{"cases":[]}';
        if (metadata.cards) {
          if (metadata.cards.length === 4 || metadata.cards[0].expectedIds[0] >= 3) throw truncation;
          expect(metadata.passages.map((entry: { id: number }) => entry.id)).toEqual([1, 2]);
          return JSON.stringify({ cases: metadata.cards.map(({ id, expectedIds: [passageId] }: { id: number; expectedIds: [number] }) => ({
            cardId: id, role: 'expected', input: `fare(age=${passageId + 4})`, expected: '0', passageId,
            name: `test_fare_${passageId}.py`,
            content: `from fares import fare\ndef test_child_fare():\n    assert fare(age=${passageId + 4}) == 0  # REQ[${passageId}]\n`,
          })) });
        }
        if (metadata.cases.length === 2 || metadata.cases[0].id === 2) throw truncation;
        return JSON.stringify({ decisions: [
          { id: 1, verdict: 'keep', reason: 'Specified fare.',
            assertions: [{ line: 3, reason: 'Exact fare.', quotes: [{ id: 1, text: passages[0] }] }] },
        ] });
      });
    expect(result.files.map(test => test.name)).toEqual(['test_fare_1.py']);
    expect(result.assertionEvidence).toEqual([{ file: 'test_fare_1.py', line: 3, quotes: [{ id: 1, text: passages[0] }] }]);
    expect(result.clarifications?.map(item => item.question).join('\n')).toMatch(/reviewer reached its output token limit/);
    expect(onOutputLimit).toHaveBeenCalledWith({ stage: 'planning', itemCount: 4, willRetry: true });
    expect(onOutputLimit).toHaveBeenCalledWith({ stage: 'authoring', itemCount: 4, willRetry: true });
    expect(onOutputLimit).toHaveBeenCalledWith({ stage: 'review', itemCount: 1, willRetry: false });
  });

  it('does not retry output truncation after cancellation', async () => {
    const controller = new AbortController();
    const onOutputLimit = vi.fn();
    const ask = vi.fn(async () => {
      controller.abort(new Error('stop'));
      throw new VerifierOutputLimitError(0);
    });
    await expect(draftContractTests({ ...input(), repositorySuite: true, signal: controller.signal, onOutputLimit }, ask))
      .rejects.toThrow('stop');
    expect(ask).toHaveBeenCalledOnce();
    expect(onOutputLimit).not.toHaveBeenCalled();
  });
  it('repeats an invalid repository JSON response once before proceeding', async () => {
    const replies = ['{"cards":[{"current":"uses "quotes""}]}', '{"cards":[]}'];
    const ask = vi.fn(async () => replies.shift()!);
    const draft = await draftContractTests({ ...input(), repositorySuite: true }, ask);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(draft.files).toEqual([]);
    const malformed = vi.fn(async () => '{"cards":');
    await expect(draftContractTests({ ...input(), repositorySuite: true }, malformed)).rejects.toThrow(SyntaxError);
    expect(malformed).toHaveBeenCalledTimes(2);
  });
  it('keeps grounded repository assignments and their files when another quotation is invented', async () => {
    const scenarios = [example, { ...example, requirementQuote: 'A made-up quote.' }, { ...example, input: 'fare(age=4)' }];
    const files = [{ ...file, scenarioIndex: 1 }, { ...file, scenarioIndex: 0 },
      { ...file, name: 'test_younger.py', content: 'assert fare(age=4) == 0', scenarioIndex: 2 }];
    const result = await draftContractTests({ ...input(), separateScenarios: true }, async () => JSON.stringify({ scenarios, files }));
    expect(result.scenarios).toEqual([scenarios[0], scenarios[2]]);
    expect(result.files).toEqual([files[1], { ...files[2], scenarioIndex: 1 }]);
  });

  it('schedules exact duplicate assignments once while retaining differing inputs and attached tests', async () => {
    const request = { ...input(), separateScenarios: true };
    const scenarios = [example, example, { ...example, input: 'fare(age=4)' }, example];
    const draft = await draftContractTests(request, async () => JSON.stringify({ scenarios, files: [{ ...file, scenarioIndex: 3 }] }));
    const batches = splitDraftedBehaviors({ id: 'fares', originalModuleId: 'fares', name: 'Ticket prices',
      target: { ...request.target, id: 'fares', path: 'fares.py', kind: 'module' }, contractTestDraft: draft });
    expect(batches.map(batch => batch.id)).toEqual(['fares-0', 'fares-2', 'fares-3']);
    expect(batches[2]?.contractTestDraft?.files).toEqual([file]);
  });

  it.each([false, true])('requires assertion evidence when separateScenarios is %s', async separateScenarios => {
    await draftContractTests({ ...input(), separateScenarios }, async (_model, [prompt]) => {
      expect(prompt!.content).toContain('Before writing or changing any assertion');
      expect(prompt!.content).toContain('public entry point, concrete inputs, explicitly supplied options (or none), expected observable outcome, and the exact supporting passage');
      expect(prompt!.content).toContain('whitespace, newlines, comments, order, exception type, and return structure');
      expect(prompt!.content).toContain('When the evidence guarantees only a property, assert that property');
      expect(prompt!.content).toContain('only for the same public entry point, inputs, and explicit options');
      expect(prompt!.content).toContain('record the missing or contradictory evidence for clarification');
      expect(prompt!.content).toContain('Omit the unresolved expectation from scenarios and test files');
      expect(prompt!.content).toContain('continue the supported tests');
      return JSON.stringify({ scenarios: [], files: [] });
    });
  });

  it('hands off grounded scenarios without creating an assignment for conflicting evidence', async () => {
    const child = { input: 'fare(age=5)', expected: '0', requirementQuote: 'fare(age=5) returns 0.' };
    const adult = { input: 'fare(age=30)', expected: '5', requirementQuote: 'fare(age=30) returns 5.' };
    const clarification = { question: 'What fare applies at age 12?', requirementQuotes: [
      'fare(age=12) returns 0.', 'fare(age=12) returns 5.',
    ] };
    const ungrounded = { question: 'What fare applies at age 11?', requirementQuotes: ['Invented passage.'] };
    const scenarios = [child, adult];
    const request = { ...input(), separateScenarios: true,
      requirement: [child.requirementQuote, ...clarification.requirementQuotes, adult.requirementQuote].join('\n') };
    const files = scenarios.map((scenario, scenarioIndex) => ({ name: `test_fare_${scenarioIndex}.py`, scenarioIndex,
      content: `from fares import fare\ndef test_fare():\n    assert ${scenario.input} == ${scenario.expected}\n` }));
    const draft = await draftContractTests(request, async () =>
      JSON.stringify({ scenarios, files, clarifications: [clarification, ungrounded] }));
    const batches = splitDraftedBehaviors({ id: 'fares', originalModuleId: 'fares', name: 'Ticket prices',
      target: { ...request.target, id: 'fares', path: 'fares.py', kind: 'module' },
      contractTestDraft: JSON.parse(JSON.stringify(draft)) });
    expect(batches.map(batch => batch.contractTestDraft!.scenarios)).toEqual([[child], [adult]]);
    expect(batches.map(batch => batch.contractTestDraft!.files.map(assigned => assigned.name))).toEqual(files.map(assigned => [assigned.name]));
    expect(batches.flatMap(batch => batch.contractTestDraft!.clarifications ?? [])).toEqual([clarification]);
  });

  it('authors one repository-wide suite and retains only cases with bound files', async () => {
    const missingFile = { input: 'fare(age=30)', expected: '5', requirementQuote: 'fare(age=30) returns 5.', role: 'expected', cardId: 2 };
    const workflow = { input: 'fare(age=5)\nreserve(2)', expected: 'quoted fare and confirmation', role: 'expected', cardId: 1,
      requirementQuote: 'After fare(age=5), reserve(2) returns "confirmed".' };
    const preserved = { ...example, role: 'preservation', cardId: 1 };
    const mismatch = { ...preserved, input: 'fare(age="child")' };
    const request = { ...input(), repositorySuite: true,
      requirement: [requirement, missingFile.requirementQuote, workflow.requirementQuote, '```python\nPRIVATE_EXAMPLE_SENTINEL = 1\n```'].join('\n\n'),
      publicDeclarations: ['fares.py: fare(age: int) -> int', 'seats.py: reserve(seat: int) -> str'] };
    const id = (text: string) => passageId(request.requirement, text);
    const childId = id(requirement);
    const workflowId = id(workflow.requirementQuote);
    const workflowFile = { name: 'test_reserve.py',
      content: `from fares import fare\nfrom seats import reserve\ndef test_reserve():\n    assert fare(age=5) == 0  # REQ[${childId}]\n    assert reserve(2) == "confirmed"  # REQ[${workflowId}]\n` };
    const preservedFile = { ...file, content: file.content.trimEnd() + `  # REQ[${childId}]\n` };
    const review = (line: number, id: number, text: string) => ({ line, reason: 'The passage specifies this result.', quotes: [{ id, text }] });
    let phase = 0;
    const result = await draftContractTests(request, async (_model, [prompt, metadata], _signal, maxOutputTokens) => {
      expect(prompt!.content).not.toMatch(/10k LOC|6–10|double-digit|small suite|suite size/i);
      if (phase > 0) {
        expect(prompt!.content).toContain('assert result is True  # REQ[12]');
        expect(prompt!.content).toContain('with pytest.raises(ModeError):  # REQ[21,22]');
      }
      if (phase++ === 0) return JSON.stringify({ cards: [
        { id: 1, current: 'Booking after a quote could fail to confirm.', expected: workflow.expected, expectedIds: [workflowId, childId],
          preserve: 'A child fare stays zero.', preserveIds: [childId] },
        { id: 2, current: 'An adult fare could be too low.', expected: missingFile.expected, expectedIds: [id(missingFile.requirementQuote)], preserveIds: [] },
      ] });
      if (phase === 3) return JSON.stringify({ decisions: [
        { id: 1, verdict: 'keep', reason: 'The public workflow is exercised.',
          assertions: [review(4, childId, requirement), review(5, workflowId, workflow.requirementQuote)] },
        { id: 2, verdict: 'keep', reason: 'The unchanged fare is exercised.', assertions: [review(3, childId, requirement)] },
      ] });
      expect(prompt!.content).toContain('one executable verification suite for this entire repository');
      expect(prompt!.content).toContain('Every executable assertion, including every exception assertion, must end with an inline citation on the same logical closing line');
      expect(prompt!.content).toContain('put the citation on its with header line immediately after the colon');
      expect(prompt!.content).toContain('skip the test if no supported assertion remains');
      expect(prompt!.content).not.toContain('Before writing or changing any assertion, write a short evidence note');
      expect(prompt!.content).toContain('Group related pytest cases by module or public behavior');
      expect(prompt!.content).toContain('Use multiple assertions when they cover different observations');
      expect(prompt!.content).toContain('Prioritize distinct guarantees of core public APIs');
      expect(prompt!.content).toContain('Current behavior supplies');
      expect(prompt!.content).toContain('Expected behavior is');
      expect(prompt!.content).toContain('Preservation is');
      expect(prompt!.content).toContain('use separate expected and preservation cases');
      expect(prompt!.content).not.toContain('Bind that scenario after writeback');
      expect(metadata!.content).toContain('seats.py: reserve');
      expect(metadata!.content).toContain('Booking after a quote could fail to confirm.');
      expect(metadata!.content).not.toContain('PRIVATE_EXAMPLE_SENTINEL');
      expect(maxOutputTokens).toBeGreaterThan(4096);
      return JSON.stringify({ cases: [
        { ...mismatch, ...file, name: 'test_mismatch.py' }, missingFile, { ...workflow, ...workflowFile },
        { ...preserved, ...preservedFile, name: file.name.replace(/\.py$/, '') }, { ...preserved, ...preservedFile, name: '../test_fares' },
        { ...preserved, ...preservedFile, name: 'test_orphan.py', cardId: 999 },
        { ...preserved, ...preservedFile, name: 'test_wrong_evidence.py', requirementQuote: workflow.requirementQuote },
      ].map(scenario => ({ ...scenario, passageId: id(scenario.requirementQuote) })) });
    });
    expect(result.scenarios).toEqual([workflow, preserved]);
    expect(result.files).toEqual([{ ...workflowFile, scenarioIndex: 0 }, { ...preservedFile, scenarioIndex: 1 }]);
    expect(result.assertionEvidence).toEqual([
      { file: workflowFile.name, line: 4, quotes: [{ id: childId, text: requirement }] },
      { file: workflowFile.name, line: 5, quotes: [{ id: workflowId, text: workflow.requirementQuote }] },
      { file: preservedFile.name, line: 3, quotes: [{ id: childId, text: requirement }] },
    ]);
  });

  it('reviews cases independently and freezes the accepted pytest functions together with their assertion evidence', async () => {
    const passages = ['fare(age=5) and fare(age=6) each return integer zero.', 'fare(age=30) returns 5.', 'fare(age=12) returns 2.'];
    const name = 'test_fares.py';
    const cases = [
      { input: 'fare(age=5)\nfare(age=6)', expected: 'integer zero', content: [
        'import pytest', '', '@pytest.mark.parametrize("age", [5, 6])', 'def test_child_fares(age):',
        '    from fares import fare', '    value = fare(age=age)', '    assert type(value) is int  # REQ[1]',
        '    assert value == 0  # REQ[1]', '',
      ].join('\n') },
      { input: 'fare(age=30)', expected: '5', content: 'def test_adult_fare():\n    from fares import fare\n    assert fare(age=30) == 5  # REQ[2]\n' },
      { input: 'fare(age=12)', expected: '4', content: 'def test_teen_fare():\n    from fares import fare\n    assert fare(age=12) == 4  # REQ[3]\n' },
    ].map((item, index) => ({ ...item, name, cardId: index + 1, passageId: index + 1, role: 'expected' }));
    const grounding = (line: number, id: number) => ({ line, reason: 'The call and result are specified.', quotes: [{ id, text: passages[id - 1] }] });
    const draft = await draftContractTests({ ...input(), requirement: passages.join('\n\n'), repositorySuite: true }, async (_model, [prompt, data]) => {
      if (String(prompt!.content).startsWith('Plan behavioral tests')) return JSON.stringify({ cards: cases.map((item, index) => ({
        id: item.cardId, current: 'Incorrect fare.', expected: passages[index], expectedIds: [item.passageId], preserveIds: [],
      })) });
      const metadata = JSON.parse(String(data!.content));
      if (metadata.cards) return JSON.stringify({ cases });
      expect(metadata.cases).toHaveLength(3);
      expect(metadata.cases.map((item: { assertions: unknown[] }) => item.assertions.length)).toEqual([2, 1, 1]);
      return JSON.stringify({ decisions: [
        { id: 1, verdict: 'keep', reason: 'Both observations are documented.', assertions: [grounding(7, 1), grounding(8, 1)] },
        { id: 2, verdict: 'keep', reason: 'The adult fare is documented.', assertions: [grounding(3, 2)] },
        { id: 3, verdict: 'defer', reason: 'The correct teen fare is two.' },
      ] });
    });
    expect(draft.files).toEqual([{ name, content: cases[0]!.content + '\n\n' + cases[1]!.content, scenarioIndices: [0, 1] }]);
    expect(draft.scenarios.map(({ cardId, testName }) => [cardId, testName])).toEqual([[1, 'test_child_fares'], [2, 'test_adult_fare']]);
    expect(draft.assertionEvidence?.map(({ file, line, quotes }) => [file, line, quotes[0]?.id])).toEqual([
      [name, 7, 1], [name, 8, 1], [name, 13, 2],
    ]);
    expect(draft.clarifications?.some(item => item.question.includes('The correct teen fare is two.'))).toBe(true);
  });

  it('binds concrete arguments and options across test-local aliases', async () => {
    const quote = 'The clean operation takes a string and converts it to uppercase when uppercase is true.';
    const request = { ...input(), repositorySuite: true,
      requirement: quote + "\n\n```python\noriginal = 'sample'\nout = clean(original, uppercase=True)\n```",
      publicDeclarations: ['cleaner.py · clean · def clean(text, **options):', 'cleaner.py · check · def check(text: str):'] };
    const scenario = { input: 'clean("sample", uppercase=True)', expected: 'SAMPLE', requirementQuote: quote, role: 'expected', cardId: 1 };
    const matching = { name: 'test_clean.py', scenarioIndex: 0,
      content: `from cleaner import clean\ndef test_clean():\n    raw = "sample"\n    assert clean(\n        raw, uppercase=True\n    ) == "SAMPLE"  # REQ[${passageId(request.requirement, quote)}]\n` };
    const candidates = [
      [scenario, matching],
      [{ ...scenario, input: 'clean("other", uppercase=True)' }, matching],
      [{ ...scenario, input: 'clean("sample", uppercase=False)' }, matching],
      [scenario, { ...matching, content: matching.content.replace('uppercase=True', 'uppercase=False') }],
      [scenario, { ...matching, content: '"""\nraw = "sample"\nclean(raw, uppercase=True)\n"""\ndef test_noop():\n    assert True\n' }],
      [scenario, { ...matching, content: matching.content.replace(/\bclean\b/g, 'check') }],
    ] as const;
    for (const [index, [candidate, source]] of candidates.entries()) {
      const id = passageId(request.requirement, candidate.requirementQuote);
      let phase = 0;
      const result = await draftContractTests(request, async () => {
        if (phase++ === 0) return JSON.stringify({ cards: [{
          id: 1, current: 'The cleaner could leave lowercase letters.', expected: 'Uppercase letters', expectedIds: [id], preserveIds: [],
        }] });
        if (phase === 3) return JSON.stringify({ decisions: [{
          id: 1, verdict: index === 0 ? 'keep' : 'defer', reason: 'Checked the concrete input and options against the contract.',
          assertions: [{ line: 6, reason: 'This string uppercases to the asserted result.', quotes: [{ id, text: quote }] }],
        }] });
        return JSON.stringify({ cases: [{ ...candidate, ...source, passageId: id }] });
      });
      expect(result.scenarios).toEqual(index === 0 ? [scenario] : []);
      expect(result.files).toEqual(index === 0 ? [matching] : []);
    }
  });

  it('retains independently approved cases and reports missing preservation', async () => {
    const adultQuote = 'The fare for an adult is five.';
    const youthQuote = 'The fare for a teenager is two.';
    const request = { ...input(), repositorySuite: true, requirement: [requirement, adultQuote, youthQuote].join('\n\n') };
    const youth = { input: 'fare(age=15)', expected: '2', requirementQuote: youthQuote, role: 'expected', cardId: 2,
      name: 'test_youth.py', content: 'from fares import fare\ndef test_youth():\n    assert fare(age=15) == 2  # REQ[3]\n' };
    let phase = 0;
    const result = await draftContractTests(request, async () => {
      switch (phase++) {
        case 0: return JSON.stringify({ cards: [
          { id: 1, current: 'A child might be charged.', expected: 'A child fare is zero.', expectedIds: [1],
            preserve: 'An adult fare is five.', preserveIds: [2] },
          { id: 2, current: 'A teenager might be charged an incorrect amount.', expected: 'A teen fare is two.', expectedIds: [3], preserveIds: [] },
        ] });
        case 1: return JSON.stringify({ cases: [
          { ...example, ...file, content: file.content.trimEnd() + '  # REQ[1]\n', role: 'expected', cardId: 1, passageId: 1 },
          { ...youth, passageId: 3 },
        ] });
        default: return JSON.stringify({ decisions: [
          { id: 1, verdict: 'keep', reason: 'Child fare is specified.',
            assertions: [{ line: 3, reason: 'The age is a child age.', quotes: [{ id: 1, text: requirement }] }] },
          { id: 2, verdict: 'keep', reason: 'Teen fare is specified.',
            assertions: [{ line: 3, reason: 'The age is a teen age.', quotes: [{ id: 3, text: youthQuote }] }] },
        ] });
      }
    });
    expect(result.scenarios).toEqual([{ ...example, role: 'expected', cardId: 1 },
      { input: youth.input, expected: youth.expected, requirementQuote: youthQuote, role: 'expected', cardId: 2 }]);
    expect(result.files).toEqual([{ ...file, content: file.content.trimEnd() + '  # REQ[1]\n', scenarioIndex: 0 },
      { name: youth.name, content: youth.content, scenarioIndex: 1 }]);
    expect(result.clarifications?.some(item => item.requirementQuotes.includes(adultQuote))).toBe(true);
  });

  it.each(['accepted', 'author failure', 'review failure'])('revises uncovered roles once in a thin suite (%s)', async mode => {
    const ages = [5, 12, 30, 65];
    const quotes = ages.map(age => `fare(age=${age}) returns ${age}.`);
    const request = { ...input(), repositorySuite: true, requirement: quotes.join('\n\n') };
    const cases = ages.map((age, index) => ({ cardId: index + 1, role: 'expected', input: `fare(age=${age})`, expected: String(age),
      passageId: index + 1, name: `test_fare_${age}.py`,
      content: `from fares import fare\ndef test_fare():\n    assert fare(age=${age}) == ${age}  # REQ[${index + 1}]\n` }));
    const [child, teen, adult, senior] = cases;
    const keep = (id: number, passageId: number) => ({ id, verdict: 'keep', reason: 'Exercises the documented fare.',
      assertions: [{ line: 3, reason: 'The passage fixes this result for the same call.', quotes: [{ id: passageId, text: quotes[passageId - 1] }] }] });
    let step = 0;
    let revisionPrompt: unknown;
    let revisionMetadata: string | undefined;
    const result = await draftContractTests(request, async (_model, [prompt, metadata]) => {
      switch (step++) {
        case 0: return JSON.stringify({ cards: cases.map(item => ({ id: item.cardId, current: `Wrong fare for ${item.input}.`,
          expected: item.expected, expectedIds: [item.passageId], preserveIds: [] })) });
        case 1: return JSON.stringify({ cases: [child, { ...teen, content: teen!.content.replace(' == 12', ' == 0') }] });
        case 2: return JSON.stringify({ decisions: [keep(1, 1), { id: 2, verdict: 'defer', reason: 'The fare is twelve.' }] });
        case 3: {
          revisionPrompt = prompt!.content;
          revisionMetadata = String(metadata!.content);
          if (mode === 'author failure') throw new Error('Author unavailable');
          return JSON.stringify({ cases: [{ ...child, name: 'test_duplicate.py' }, { ...teen, name: child!.name }, adult, senior] });
        }
        case 4: {
          if (mode === 'review failure') throw new Error('Review unavailable');
          return JSON.stringify({ decisions: [keep(2, 2), keep(3, 3), { id: 4, verdict: 'defer', reason: 'Unresolved.' }] });
        }
        default: throw new Error('Unexpected additional revision');
      }
    });
    expect(step).toBe(mode === 'author failure' ? 4 : 5);
    expect(revisionPrompt).toContain('This is the only revision pass');
    const payload = JSON.parse(revisionMetadata!);
    expect(payload.targets.map((target: { cardId: number }) => target.cardId)).toEqual([2, 3, 4]);
    expect(payload.passages.map((passage: { id: number }) => passage.id)).toEqual([2, 3, 4]);
    expect(payload.retainedNames).toEqual([child!.name]);
    expect(payload.retainedObservations).toEqual([{ input: child!.input, expected: child!.expected }]);
    expect(payload.feedback[0].question).toContain('The fare is twelve.');
    // Two independent functions with the same function name cannot share a pytest module.
    const expected = mode === 'accepted' ? [child, { ...teen!, name: 'test_fare_5_2.py' }, adult] : [child];
    expect(result.scenarios.map(item => item.input)).toEqual(expected.map(item => item!.input));
    expect(result.files.map(item => [item.name, item.scenarioIndex])).toEqual(expected.map((item, index) => [item!.name, index]));
    expect(result.assertionEvidence?.map(item => item.file)).toEqual(expected.map(item => item!.name));
  });

  it('retains and schedules more than four documented repository scenarios and their files', async () => {
    const ages = [0, 5, 12, 18, 64, 65];
    const scenarios = ages.map((age, index) => ({
      input: `fare(age=${age})`, expected: String(index), requirementQuote: `fare(age=${age}) returns ${index}.`,
    }));
    const files = scenarios.map((scenario, scenarioIndex) => ({ name: `test_fare_${scenarioIndex}.py`, scenarioIndex,
      content: `from fares import fare\ndef test_fare():\n    assert ${scenario.input} == ${scenario.expected}\n` }));
    const request = { ...input(), separateScenarios: true, requirement: scenarios.map(s => s.requirementQuote).join('\n') };
    const draft = await draftContractTests(request, async (_model, [prompt], _signal, maxOutputTokens) => {
      expect(prompt!.content).toContain('decide how many distinct scenarios');
      expect(prompt!.content).toContain('boundaries, errors, and state changes');
      expect(prompt!.content).not.toContain('four');
      expect(maxOutputTokens).toBeGreaterThan(4096);
      return JSON.stringify({ scenarios, files });
    });
    expect(draft.scenarios).toEqual(scenarios);
    const batches = splitDraftedBehaviors({ id: 'fares', originalModuleId: 'fares', name: 'Ticket prices',
      target: { ...request.target, id: 'fares', path: 'fares.py', kind: 'module' }, contractTestDraft: draft });
    expect(batches.map(batch => batch.contractTestDraft!.files.map(file => file.name))).toEqual(files.map(file => [file.name]));
    await expect(draftContractTests({ ...request, separateScenarios: false }, async () =>
      JSON.stringify({ scenarios, files }))).rejects.toThrow('Invalid contract test draft');
  });
  it('keeps distinct behaviors and binds a test file only to its assigned scenario', async () => {
    const other = 'The public sorter.sort_items() returns a sorted list.';
    const adult = 'The fare for an adult is five.';
    const request = { ...input(), separateScenarios: true, requirement: [requirement, other, adult].join(' ') };
    const result = await draftContractTests(request, async () => JSON.stringify({
      scenarios: [example, { input: 'sorter.sort_items()', expected: 'sorted list', requirementQuote: other },
        { input: 'fare(age=30)', expected: '5', requirementQuote: adult }],
      files: [{ ...file, scenarioIndex: 0 }, { ...file, name: 'test_unassigned.py' },
        { name: 'test_adult.py', content: 'assert fare(age=30) == 5', scenarioIndex: 2 }],
    }));
    expect(result.scenarios.map(scenario => scenario.requirementQuote)).toEqual([requirement, adult]);
    expect(result.files.map(({ name, scenarioIndex }) => [name, scenarioIndex])).toEqual([[file.name, 0], ['test_adult.py', 1]]);
  });
  it('sends only public material to the configured model and admits an executable pytest test', async () => {
    const request = input();
    Object.assign(request.target, { source: 'private implementation', documentation: 'unrelated workspace notes' });
    const ask = vi.fn<NonNullable<Parameters<typeof draftContractTests>[1]>>(async () => JSON.stringify({ scenarios: [example], files: [file] }));
    expect(await draftContractTests(request, ask)).toEqual({ bindingVersion: 1, framework: 'pytest', scenarios: [example], files: [file] });
    expect(ask).toHaveBeenCalledWith(request.model, [
      expect.anything(), expect.objectContaining({ content: expect.stringContaining('fare(age: int)') }),
    ], request.signal, 4096);
    const prompt = JSON.stringify(ask.mock.calls[0]![1]);
    expect(prompt).not.toContain('private implementation');
    expect(prompt).not.toContain('never-in-prompt');
    expect(prompt).not.toContain('unrelated workspace notes');
  });

  it('keeps contract scenarios when only an API name or no known framework is available', async () => {
    const ask = async () => JSON.stringify({ framework: 'pytest', scenarios: [example], files: [file] });
    const request = input();
    request.publicDeclarations = [];
    request.target.signature = request.target.name;
    const unbound = await draftContractTests(request, ask);
    expect(unbound.files).toEqual([]);
    expect(unbound.scenarios).toMatchObject([{ expected: requirement, requirementQuote: requirement }]);
    expect(JSON.stringify(unbound)).not.toContain('age=5');
    request.target.language = 'TypeScript';
    request.target.signature = 'export function fare(age: number): number';
    delete request.framework;
    expect(await draftContractTests(request, ask)).toEqual({ bindingVersion: 1, scenarios: [example], files: [] });
    request.framework = 'vitest';
    request.testRoot = 'tests/recast/123';
    const nodeFile = { name: 'fare.test.ts', content: "import {expect, test} from 'vitest'; import {fare} from '../../../src/fares'; test('child', () => expect(fare(5)).toBe(0));" };
    expect(await draftContractTests(request, async (_model, messages) => {
      expect(messages[1]!.content).toContain('tests/recast/123');
      return JSON.stringify({ scenarios: [example], files: [nodeFile] });
    })).toMatchObject({ framework: 'vitest', files: [nodeFile] });
  });

  it.each([
    ['labels(values, width)', 'Return the number of complete label groups.', 'labels(["a", "b"], 2)', false],
    ['labels(values, width)', 'Return the number of complete label groups.', 'labels(2, 2)', false],
    ['labels(values: int, width: int)', 'Return the number of complete label groups.', 'labels(["a", "b"], 2)', false],
    ['labels(values, width)', 'Example: labels(4, 2) returns 2.', 'labels(4, 2)', true],
    ['labels', 'Example: labels(4, 2) returns 2.', 'labels(4, 2)', true],
    ['labels(values, width)', 'Example: labels(4, 2) returns 2.', 'labels([4], 2)', false],
    ['labels(values)', 'The public signature is labels(values). It returns a count.', 'labels(values)', false],
    ['labels(values)', 'Example: labels(Token.raw("hi")) returns 2.', 'labels(Token.raw("hi"))', true],
    ['labels(values, width)', 'For labels, values is an integer and width must be an integer. Empty input yields zero groups.', 'labels(0, 2)', true],
    ['labels(values, width)', 'For labels, values is an integer and width must be an integer. Empty input yields zero groups.', 'labels([], 2)', false],
    ['labels(values: list[str])', 'Empty labels have no printed text.', 'labels([""] )', true],
    ['labels(values: list[int])', 'Empty labels have no printed text.', 'labels([""] )', false],
  ] as const)('checks concrete input against %s and %s for %s', async (signature, publicText, call, admitted) => {
    const request = input();
    request.requirement = publicText; request.publicDeclarations = [signature];
    const scenario = { input: call, expected: 'the proposed output', requirementQuote: publicText };
    const source = { name: 'test_contract.py', content: 'from labels import labels\ndef test_labels():\n    assert ' + call + ' == 0' };
    const result = await draftContractTests(request, async () => JSON.stringify({ scenarios: [scenario], files: [source] }));
    if (admitted) expect(result).toMatchObject({ scenarios: [scenario], files: [source] });
    else {
      expect(result).toMatchObject({ scenarios: [{ expected: publicText, requirementQuote: publicText }], files: [] });
      expect(result.scenarios[0]!.input).not.toContain(call);
    }
  });

  it('rejects a guessed input in a second operation even when the first is well typed', async () => {
    const request = input();
    request.publicDeclarations = ['fare(age: int)', 'reserve(seat)'];
    const result = await draftContractTests(request, async () => JSON.stringify({ scenarios: [example],
      files: [{ ...file, content: file.content + '\n    assert reserve(["window"])\n' }] }));
    expect(result.scenarios).toEqual([example]);
    expect(result.files).toEqual([]);
  });

  it('does not repeat unsupported prose appended to an otherwise supported concrete call', async () => {
    const request = input();
    const scenario = { ...example, input: 'fare(5), from a guessed array of children' };
    const result = await draftContractTests(request, async () => JSON.stringify({ bindingVersion: 1, scenarios: [scenario], files: [file] }));
    expect(result.scenarios[0]!.input).not.toContain('array');
    expect(result.files).toEqual([file]);
  });

  it.each([
    ['TypeScript', 'vitest', 'export function cleaned(text: string)', 'cleaned("ab")', 'sample.test.ts'],
    ['JavaScript', 'jest', 'function cleaned(text)', 'cleaned("ab")', 'sample.test.js'],
    ['Java', 'maven', 'public int cleaned(List<Integer> input)', 'cleaned(List.of(2, 3))', 'CleanTest.java'],
    ['Kotlin', 'gradle', 'fun cleaned(text: String)', 'cleaned("ab")', 'CleanTest.kt'],
    ['C#', 'dotnet', 'public int cleaned(int? item)', 'cleaned(null)', 'CleanTests.cs'],
    ['C++', 'cmake', 'int cleaned(const std::string& text)', 'cleaned("ab")', 'clean_test.cpp'],
  ] as const)('retains a publicly bound %s call', async (language, framework, declaration, call, name) => {
    const request = input();
    request.target.language = language === 'JavaScript' ? 'TypeScript' : language === 'Kotlin' ? 'Java' : language;
    request.framework = framework; request.publicDeclarations = [declaration];
    request.requirement = language === 'JavaScript' ? 'Example: cleaned("ab") returns 2.' : 'Cleaning returns the number of entries.';
    const result = await draftContractTests(request, async () => JSON.stringify({
      scenarios: [{ input: call, expected: '2', requirementQuote: request.requirement }], files: [{ name, content: 'assert(' + call + ' == 2)' }] }));
    expect(result.files).toHaveLength(1);
    expect(result.scenarios[0]!.input).toBe(call);
  });

  it.each([
    { scenarios: [{ ...example, requirementQuote: 'All fares are free.' }], files: [file] },
    { scenarios: [example], files: [{ ...file, name: '../fares.py' }] },
    { scenarios: [example], files: [{ ...file, name: 'pytest.ini' }] },
    { scenarios: [example], files: [file, file] },
    { scenarios: [example], files: [{ ...file, content: 'x'.repeat(16_001) }] },
  ])('declines unsupported expectations and unusable test bundles', async draft => {
    await expect(draftContractTests(input(), async () => JSON.stringify(draft))).rejects.toThrow();
  });

  it('cancels before model invocation or before using a late reply', async () => {
    const controller = new AbortController(), request = { ...input(), signal: controller.signal };
    const ask = vi.fn(async () => { controller.abort(new Error('task cancelled')); return 'late'; });
    await expect(draftContractTests(request, ask)).rejects.toThrow('task cancelled');
    await expect(draftContractTests(request, ask)).rejects.toThrow('task cancelled');
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
