import { describe, expect, it, vi } from 'vitest';
import { draftContractTests, type ContractTestDraftInput } from './project-contract-test-draft';
import { splitDraftedBehaviors } from './project-repository-workflow';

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

describe('preparing public contract cases before implementation', () => {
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
    ], request.signal);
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
