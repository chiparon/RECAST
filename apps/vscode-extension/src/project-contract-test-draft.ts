import { HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { skillInstruction } from '../../../skills/compiled.mjs';
import { sampleContractDeclarations } from './project-contract-declarations';
import { REPOSITORY_CONTRACT_LIMIT } from './project-contract-requirements';
import { assertionCitationExamples, planRepositoryBehavior, reviewRepositoryDraft, withMissingBehaviorRoles, type RepositoryBehaviorPlan } from './project-contract-evidence-review';
import { availablePythonTestFilename, groupPythonContractTests } from './project-contract-test-files';
import type { ModuleTarget } from '@forexplore/contracts';
import { messageText } from '../../../services/translation-verifier/src/host/agent/messages';
import type { ContractTestDraft, RetainedTestSuite } from '../../../services/translation-verifier/src/types';
import type { PipelineModel } from './project-module-verifier';
import { contractCallEvidence, contractScenarioBinding } from '../../../services/translation-verifier/src/host/verification/contract-call';
import { recoverContractBatches, reportContractOutputLimit, type ReportOutputLimit } from './project-contract-output-recovery';
import { VerifierOutputLimitError } from '../../../services/translation-verifier/src/host/agent/output-limit-error';

type Framework = RetainedTestSuite['framework'];

export interface ContractTestDraftInput {
  requirement: string;
  target: Pick<ModuleTarget, 'name' | 'language' | 'signature' | 'module'>;
  publicDeclarations?: readonly string[];
  documentedCallBindings?: readonly string[];
  framework?: Framework;
  testRoot?: string;
  model: PipelineModel;
  signal: AbortSignal;
  separateScenarios?: boolean;
  repositorySuite?: boolean;
  onOutputLimit?: ReportOutputLimit;
}

type Complete = (model: PipelineModel, messages: BaseMessage[], signal: AbortSignal, maxOutputTokens?: number) => Promise<string>;

const complete: Complete = async (model, messages, signal, maxOutputTokens) => {
  const { createTranslationVerifierChatModel } = require('../../../services/translation-verifier/src/host/agent/chat-model') as {
    createTranslationVerifierChatModel(options: PipelineModel & { maxOutputTokens: number | null; maxOutputLimitRetries: number }):
      { invoke(messages: BaseMessage[], options: { signal: AbortSignal }): Promise<BaseMessage> };
  };
  const chat = createTranslationVerifierChatModel({ ...model, maxOutputTokens: maxOutputTokens ?? null, maxOutputLimitRetries: 0 });
  return messageText(await chat.invoke(messages, { signal }));
};

const names: Record<Framework, RegExp> = {
  pytest: /^(?:test_[\w-]+|[\w-]+_test)\.py$/,
  jest: /^[\w-]+(?:\.[\w-]+)*\.(?:test|spec)\.[cm]?[jt]sx?$/,
  vitest: /^[\w-]+(?:\.[\w-]+)*\.(?:test|spec)\.[cm]?[jt]sx?$/,
  maven: /^(?:Test[\w$]+|[\w$]+(?:Tests?|TestCase|IT))\.(?:java|kt)$/,
  gradle: /^(?:Test[\w$]+|[\w$]+(?:Tests?|TestCase|IT))\.(?:java|kt)$/,
  dotnet: /^[\w-]+\.cs$/,
  cmake: /^[\w-]+\.(?:c|cc|cpp|cxx)$/,
};

const testSuffix: Partial<Record<Framework, string>> = { pytest: '.py', dotnet: '.cs' };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function textField(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= maxLength && !value.includes('\0');
}

function readDraft(raw: string, maxLength?: number): unknown {
  if (maxLength !== undefined && raw.length > maxLength) throw new Error('Contract test draft exceeds its size limit.');
  const trimmed = raw.trim();
  const content = /^\x60\x60\x60(?:json)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i.exec(trimmed)?.[1] ?? trimmed;
  return JSON.parse(content);
}

function usableName(value: unknown, framework: Framework): value is string {
  return textField(value, 120) && names[framework].test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

function parseDraft(raw: string, requirement: string, framework: Framework | undefined, calls: ReturnType<typeof contractCallEvidence>, separateScenarios: boolean): ContractTestDraft {
  const value = readDraft(raw, separateScenarios ? 192_000 : 48_000);
  if (!record(value) || !Array.isArray(value.scenarios) || !Array.isArray(value.files) ||
      (!separateScenarios && (value.scenarios.length > 4 || value.files.length > 2))) throw new Error('Invalid contract test draft.');
  const clarifications = (Array.isArray(value.clarifications) ? value.clarifications : []).flatMap((item: unknown) => {
    if (!record(item) || !textField(item.question, 2000) || !Array.isArray(item.requirementQuotes) ||
        !item.requirementQuotes.length || !item.requirementQuotes.every(quote => textField(quote, 2000) && requirement.includes(quote))) return [];
    return [{ question: item.question, requirementQuotes: [...new Set<string>(item.requirementQuotes)] }];
  });
  const scenarioCount = value.scenarios.length;
  const scenarioIndices = new Map<number, number>();
  const scenarios = value.scenarios.flatMap((scenario: unknown, index: number) => {
    if (!record(scenario) || !textField(scenario.input, 2000) || !textField(scenario.expected, 2000) ||
        !textField(scenario.requirementQuote, 2000) || !requirement.includes(scenario.requirementQuote)) {
      if (separateScenarios) return [];
      throw new Error('Contract test scenario has no supporting public requirement.');
    }
    if (separateScenarios && calls.onlyNamesOtherCalls(scenario.input + '\n' + scenario.requirementQuote)) return [];
    scenarioIndices.set(index, scenarioIndices.size);
    return [contractScenarioBinding({
      input: scenario.input, expected: scenario.expected, requirementQuote: scenario.requirementQuote,
    }, calls)];
  });
  // The Host decides whether this framework and public interface can be bound.
  // Never allow a response to select its own runner or bind an undeclared interface.
  const draft = { bindingVersion: 1 as const, scenarios, ...(clarifications.length ? { clarifications } : {}) };
  if (!framework || !scenarios.length) return { ...draft, files: [] };
  const seen = new Set<string>();
  const files = value.files.flatMap((file: unknown) => {
    if (!record(file)) throw new Error('Invalid contract test file.');
    const index = typeof file.scenarioIndex === 'number' ? scenarioIndices.get(file.scenarioIndex) : undefined;
    if (separateScenarios && index === undefined && (scenarioCount > 1 || file.scenarioIndex !== undefined)) return [];
    if (!usableName(file.name, framework) || seen.has(file.name.toLowerCase()) || !textField(file.content, 16_000)) {
      throw new Error('Invalid contract test file.');
    }
    seen.add(file.name.toLowerCase());
    return [{ name: file.name, content: file.content, ...(separateScenarios && index !== undefined ? { scenarioIndex: index } : {}) }];
  }).filter(file => calls.supports(file.content));
  return { ...draft, framework, files };
}

type PythonTestNames = { used: Set<string>; requested: Map<string, string> };

function parseRepositoryDraft(raw: string, plan: RepositoryBehaviorPlan, framework: Framework | undefined,
  calls: ReturnType<typeof contractCallEvidence>, pythonNames?: PythonTestNames): ContractTestDraft {
  const decoded = readDraft(raw, 192_000);
  if (!record(decoded) || !Array.isArray(decoded.cases)) throw new Error('Invalid repository contract test draft.');
  const passage = (id: unknown) => typeof id === 'number' && Number.isInteger(id) && id >= 1 ? plan.passages[id - 1] : undefined;
  const clarifications = (Array.isArray(decoded.clarifications) ? decoded.clarifications : []).flatMap((item: unknown) => {
    if (!record(item) || !textField(item.question, 2000) || !Array.isArray(item.passageIds)) return [];
    const requirementQuotes = [...new Set(item.passageIds.flatMap(id => passage(id) ?? []))];
    return requirementQuotes.length ? [{ question: item.question, requirementQuotes }] : [];
  });
  const draft: ContractTestDraft = { bindingVersion: 1, scenarios: [], files: [], ...(clarifications.length ? { clarifications } : {}) };
  if (!framework) return draft;
  const seen = new Set<string>();
  const cards = new Map(plan.cards.map(card => [card.id, card]));
  for (const item of decoded.cases) {
    if (!record(item) || !textField(item.input, 2000) || !textField(item.expected, 2000) || !textField(item.content, 16_000)) continue;
    const suffix = testSuffix[framework];
    const name = suffix && typeof item.name === 'string' && /^[\w-]+$/.test(item.name) ? item.name + suffix : item.name;
    if (!usableName(name, framework) || !pythonNames && seen.has(name.toLowerCase())) continue;
    const card = typeof item.cardId === 'number' ? cards.get(item.cardId) : undefined;
    const role = item.role;
    if (!card || (role !== 'expected' && role !== 'preservation') || (role === 'preservation' && !card.preserve)) continue;
    const allowedIds = role === 'expected' ? card.expectedIds : card.preserveIds;
    const selected = typeof item.passageId === 'number' && allowedIds.includes(item.passageId) ? passage(item.passageId) : undefined;
    if (!selected) continue;
    const requirementQuote = textField(item.requirementQuote, 2000) && selected.includes(item.requirementQuote)
      ? item.requirementQuote : selected;
    if (calls.repositoryCaseBinding(item.input, item.content, requirementQuote) === 'mismatch') continue;
    const auditName = pythonNames ? availablePythonTestFilename(name, pythonNames.used) : name;
    if (pythonNames) {
      pythonNames.used.add(auditName.toLowerCase());
      if (auditName !== name) pythonNames.requested.set(auditName, name);
    } else seen.add(name.toLowerCase());
    draft.files.push({ name: auditName, content: item.content, scenarioIndex: draft.scenarios.length });
    draft.scenarios.push({ input: item.input, expected: item.expected, requirementQuote, role, cardId: card.id });
  }
  return { ...draft, framework };
}

const instruction = (separateScenarios: boolean, repositorySuite: boolean, groupPytest: boolean) => [
  repositorySuite ? 'Author one executable verification suite for this entire repository from the completed behavior plan, numbered public prose, and interface inventory.'
    : separateScenarios ? 'Plan verification for the public behavior of this source file while the implementation is being written.'
    : 'Draft a small first batch of behavioral tests while the implementation is being written.',
  'Use only the public requirements and interface metadata supplied as data below. Derive expected results from the requirements.',
  repositorySuite
    ? 'Return JSON {"cases":[{"cardId":1,"role":"expected","input":"concrete public calls, one per line","expected":"observable result or property","passageId":1,"name":"destination test basename","content":"complete test source for this case"}],"clarifications":[{"question":"missing or conflicting behavior","passageIds":[1,2]}]}. Use an existing card ID and set role to expected or preservation. Use a passageId from the card’s expectedIds or preserveIds for that role. You may add a short verbatim requirementQuote from the selected passage. Omit clarifications when none.'
    : 'Return JSON {"scenarios":[{"input":"specific public call or input","expected":"observable output/error","requirementQuote":"exact supporting excerpt"}],"files":[{"name":"test basename","content":"complete test source"}],"clarifications":[{"question":"missing or conflicting behavior","requirementQuotes":["exact relevant public excerpts"]}]}. Omit clarifications when none.',
  repositorySuite
    ? 'Prioritize distinct guarantees of core public APIs, including documented boundaries, failure modes, or workflows that can fail independently. Put one concrete public call per line in input, in execution order for multi-call cases.'
    : separateScenarios
    ? 'Use the public specification to decide how many distinct scenarios this file needs. Select the highest-value documented behavior, including boundaries, errors, and state changes or multi-call workflows when they establish materially different guarantees. Each retained scenario is an independent verification assignment. State the caller action or sequence, expected outcome, and exact supporting passage. When useful, attach one standalone draft file per scenario, with scenarioIndex set to its zero-based index.'
    : 'Choose at most four distinct scenarios and two files.',
  repositorySuite
    ? 'If the contract gives no checkable behavior, return an empty cases array.'
    : 'If the contract gives no checkable behavior for this module, return empty scenarios and files arrays.',
  repositorySuite
    ? 'Use the public interface inventory to bind each case. Include cross-file workflows when the contract guarantees an outcome for that workflow. Choose cases by guarantee across the repository.'
    : separateScenarios
    ? 'Every scenario must exercise this source file. Other components can participate in a documented sequence involving its API. Leave behaviors belonging solely to other files for their own assignments.'
    : 'When the public contract covers several independent components, spread scenarios across them.',
  ...(repositorySuite ? [
    groupPytest
      ? 'Group related pytest cases by module or public behavior using the same destination basename (for example test_fares.py). Return one independently runnable test function per case entry so each can be reviewed separately. Give the functions distinct names within a file. Keep setup and imports inside the function, except import pytest for @pytest.mark.parametrize. Use parametrization when several inputs exercise the same behavior.'
      : 'Use a discoverable standalone test file with a unique basename for each case.',
    'Read the supplied passages before selecting cases. For each candidate, check which public rules apply to the same calls, inputs and options. Keep distinct conditional cases whose preconditions do not overlap, and leave conflicting expectations unresolved if the prose gives no rule for resolving the conflict.',
    'Select Bugfix Spec cards for their documented guarantees. Current behavior supplies a precondition and a hypothetical violation. Expected behavior is the guarantee under that precondition. Preservation is an independently specified guarantee. For each selected card, use separate expected and preservation cases when both roles are documented and supported, with a fixture and passages for each role. Record evidence gaps for an unsupported documented role in clarifications.',
    'Choose representative inputs from the documented domain and assertions that distinguish plausible faulty implementations. Test the stated transformation or relationship when a constant result or unchanged input could satisfy a weaker check. A documented example establishes its exact result only for the same entry point, inputs and explicit options. A declared parameter type establishes the input representation only.',
    'Every executable assertion, including every exception assertion, must end with an inline citation on the same logical closing line. Use # REQ[17] in Python or // REQ[17,23] in JavaScript or TypeScript, immediately after the assertion (after the final closing delimiter for a multiline assertion). For a pytest.raises context manager, put the citation on its with header line immediately after the colon. Cite only actual numbered passages supplied in passages that are allowed by the selected card’s expectedIds or preserveIds for the case role and support that specific assertion. These numbers are passage IDs. Docstrings, standalone comments and separate evidence notes cannot serve as assertion citations.',
    'Cite support for every asserted detail, including exact counts, indices, formatting, order, exception type, and representation. When the evidence guarantees a weaker property, assert that property alone. Omit every speculative assertion and skip the test if no supported assertion remains. Record unresolved or contradictory expectations in clarifications.',
    assertionCitationExamples,
    'Before delivery, compare your cases with the independently breakable promises in the plan. For each missing supported behavior, exercise it through its documented public entry point. For example, if an option changes output and its default preserves input, test both modes when each is documented; checking the return type in both modes misses both effects. Vary a fixture when it exposes a different documented failure.',
    'Assert the documented outcomes that together establish the behavior. Use multiple assertions when they cover different observations of the same operation, such as its return value and the state it changes. A result type by itself supports a type check. Counts, ordering, literal values and serialization need evidence for those details.',
    'Prefer direct fixtures. When a test depends on finding an item in another API’s output, establishing that this producer exposes the item is a separate requirement. For an invalid-input test, cite what excludes the supplied value as well as what exception is promised. If either prerequisite lacks support, choose another fixture or omit that case.',
    'Every retained test must have a passing path when its documented expectation is satisfied. Include diagnostic values in failure messages when the framework supports them.',
    'The scenario input and the test source must exercise the same public calls with the same literal inputs and the same explicit options, including omitted options. Put only those public calls in input. Express observations such as type, length, and indexing in expected and in assertions. For a parameterized test, list its concrete public calls in input, one per line.',
  ] : [skillInstruction('verifier', 'completion/test-authoring')]),
  repositorySuite
    ? 'Record missing or conflicting expectations in clarifications by ID of the relevant passages, and omit the unresolved case. Include supported cases even when another case needs clarification.'
    : 'Record missing or conflicting expectations in clarifications, quoting the relevant public passages verbatim. Omit the unresolved expectation from scenarios and test files. Include supported scenarios and assertions even when other expectations need clarification.',
  'Check a supported observable returned value, state change, specified error, command output, or property of the outcome.',
  repositorySuite
    ? 'Retain cases only for a bound framework and a stable public call whose import, arguments, options and expected result are clear. Record a clarification for unbound behavior where there is a relevant public passage.'
    : 'Only write test source for a bound framework and a stable public call whose import, arguments and expected result are clear. Otherwise return the scenarios and an empty files array.',
  'Every concrete call needs independent support for its actual input representation: use a literal call shown in the public requirements, typed public parameters, or an explicit public parameter description. A parameter name or a description of the result does not establish what type it accepts.',
  'Prefer direct literal arguments in simple calls.',
  ...(repositorySuite ? [] : ['If the input representation is unclear, leave files empty and quote the behavior in the scenario without inventing a concrete argument. Bind that scenario after writeback.']),
  'Write directly discoverable tests, with actual assertions invoking the production API. Use normal public imports. The Host places each file in its dedicated test directory.',
  ...(repositorySuite ? ['When the framework permits, perform production imports inside the test case so a missing public entry point is visible as a failure of that named case.'] : []),
  repositorySuite
    ? 'Use a stable package import if the test directory is unknown. Omit cases with unclear import paths. Do not change search paths to force a binding.'
    : 'Do not guess relative import depth. When that directory is unknown, use a stable package import or leave the case as a scenario. Do not alter search paths to force a binding.',
  (groupPytest ? '' : 'Use standalone test files. ') + 'Exclude changes to configuration, dependencies, test measurement or production code. You have no tools. Return only the JSON.',
].join('\n');

type DraftScenario = ContractTestDraft['scenarios'][number];
const behaviorRole = ({ cardId, role }: Pick<DraftScenario, 'cardId' | 'role'>) => `${cardId}:${role}`;
const scenarioBehavior = ({ input, expected }: DraftScenario) => JSON.stringify([input.trim(), expected.trim()]);

function mergeRepositoryRevision(initial: ContractTestDraft, revision: ContractTestDraft, missing?: Set<string>): ContractTestDraft {
  const scenarios = [...initial.scenarios];
  const files = [...initial.files];
  const assertionEvidence = [...(initial.assertionEvidence ?? [])];
  const names = new Set(files.map(file => file.name.toLowerCase()));
  const contents = new Set(files.map(file => file.content.trim()));
  const behaviors = new Set(scenarios.map(scenarioBehavior));
  for (const file of revision.files) {
    const scenario = revision.scenarios[file.scenarioIndex!];
    const name = file.name.toLowerCase();
    if (!scenario || missing && (!missing.has(behaviorRole(scenario)) || contents.has(file.content.trim()) ||
        behaviors.has(scenarioBehavior(scenario))) || names.has(name)) continue;
    missing?.delete(behaviorRole(scenario));
    names.add(name);
    contents.add(file.content.trim());
    behaviors.add(scenarioBehavior(scenario));
    files.push({ ...file, scenarioIndex: scenarios.push(scenario) - 1 });
    assertionEvidence.push(...(revision.assertionEvidence ?? []).filter(evidence => evidence.file === file.name));
  }
  const clarifications = [...new Map([...(initial.clarifications ?? []), ...(revision.clarifications ?? [])]
    .map(item => [JSON.stringify(item), item])).values()];
  return { ...initial, scenarios, files, ...(assertionEvidence.length ? { assertionEvidence } : {}),
    ...(clarifications.length ? { clarifications } : {}) };
}

/** Stable input for both the initial author and the post-write review of a failing assertion. */
export function contractPublicDeclarations(target: ContractTestDraftInput['target'], indexed: readonly string[] = []): string[] {
  return [...new Set([...sampleContractDeclarations(indexed), ...(target.module?.coreApis ?? []), ...(target.signature?.split('\n') ?? [])])]
    .map(entry => entry.trim()).filter(entry => entry && entry !== target.name).slice(0, 128).map(entry => entry.slice(0, 480));
}

/** Reads only the supplied module interface and public contract, even on a resumed run. */
export async function draftContractTests(input: ContractTestDraftInput, completeRound: Complete = complete): Promise<ContractTestDraft> {
  input.signal.throwIfAborted();
  const repositorySuite = input.repositorySuite === true;
  const ask: Complete = repositorySuite ? async (model, messages, signal, budget) => {
    const raw = await completeRound(model, messages, signal, budget);
    try {
      readDraft(raw, budget === undefined ? undefined : 192_000);
      return raw;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      signal.throwIfAborted();
      const correction = new HumanMessage('Your previous reply was not valid JSON. Return a complete valid JSON object for the same request. Escape quotation marks inside string values and newlines inside test sources.');
      return completeRound(model, [...messages, correction], signal, budget);
    }
  } : completeRound;
  const requirement = input.requirement.slice(0, repositorySuite ? REPOSITORY_CONTRACT_LIMIT : 64_000);
  if (!requirement.trim()) return { bindingVersion: 1, scenarios: [], files: [] };
  const target = input.target;
  const api = contractPublicDeclarations(target, input.publicDeclarations);
  const calls = contractCallEvidence(api, requirement);
  const framework = calls.hasInterface ? input.framework : undefined;
  const modelInput = { requirement, publicInterfaces: api, model: input.model, signal: input.signal, ask, onOutputLimit: input.onOutputLimit };
  const plan = repositorySuite && framework ? await planRepositoryBehavior(modelInput) : undefined;
  input.signal.throwIfAborted();
  if (repositorySuite && !plan?.cards.length) return { bindingVersion: 1, scenarios: [], files: [] };
  const interfaceMetadata = { module: target.name, language: target.language, sourceFiles: target.module?.sourceFiles.slice(0, 128),
    publicInterfaces: api, framework: framework ?? null, testDirectory: input.testRoot ?? null };
  const metadata = { ...interfaceMetadata,
    ...(plan ? { cards: plan.cards, passages: plan.passages.map((text, index) => ({ id: index + 1, text })) } : { requirement }) };
  const separateScenarios = repositorySuite || input.separateScenarios === true;
  const pythonNames: PythonTestNames | undefined = repositorySuite && framework === 'pytest' ? { used: new Set(), requested: new Map() } : undefined;
  const prompt = instruction(separateScenarios, repositorySuite, !!pythonNames);
  const messages = [new SystemMessage(prompt), new HumanMessage(JSON.stringify(metadata))];
  if (!plan) {
    const response = separateScenarios
      ? await ask(input.model, messages, input.signal, 16_384)
      : await ask(input.model, messages, input.signal, 4096);
    input.signal.throwIfAborted();
    return parseDraft(response, requirement, framework, calls, separateScenarios);
  }
  const drafts = await recoverContractBatches<RepositoryBehaviorPlan['cards'][number], ContractTestDraft>(plan.cards,
    { stage: 'authoring', signal: input.signal, report: input.onOutputLimit },
    async (cards, compact) => {
      const childPlan = { ...plan, cards };
      const cited = new Set(cards.flatMap(card => [...card.expectedIds, ...card.preserveIds]));
      const childMetadata = { ...metadata, cards, passages: plan.passages.flatMap((text, index) =>
        cited.has(index + 1) ? [{ id: index + 1, text }] : []) };
      const response = await ask(input.model, compact
        ? [new SystemMessage(prompt + '\nKeep each case concise and use the original IDs of the supplied cards.'),
          new HumanMessage(JSON.stringify(childMetadata))]
        : messages, input.signal, 16_384);
      return parseRepositoryDraft(response, childPlan, framework, calls, pythonNames);
    }, cards => ({ bindingVersion: 1, framework, scenarios: [], files: [],
      clarifications: cards.map(card => ({ question: 'The test author reached its output token limit: ' + card.expected,
        requirementQuotes: card.expectedIds.map(id => plan.passages[id - 1]!) })) }),
  );
  const draft = drafts.reduce((merged, part) => mergeRepositoryRevision(merged, part));
  const review = (draft: ContractTestDraft) => reviewRepositoryDraft({ ...modelInput, draft, sourceFiles: target.module?.sourceFiles,
    documentedCallBindings: input.documentedCallBindings,
    evidenceRows: plan.passages, plan, reportMissing: false });
  const initial = await review(draft);
  const finish = (draft: ContractTestDraft) => withMissingBehaviorRoles(
    pythonNames ? groupPythonContractTests(draft, pythonNames.requested) : draft, plan);
  const covered = new Set(initial.scenarios.map(behaviorRole));
  const targets = plan.cards.flatMap(card => [
    { cardId: card.id, role: 'expected' as const, precondition: card.current, guarantee: card.expected, passageIds: card.expectedIds },
    ...(card.preserve ? [{ cardId: card.id, role: 'preservation' as const, guarantee: card.preserve, passageIds: card.preserveIds }] : []),
  ]);
  const missingTargets = targets.filter(target => !covered.has(behaviorRole(target)));
  // Retry only when most planned roles were left without an evidence-reviewed test.
  if (targets.length < 2 || missingTargets.length <= targets.length / 2 || !initial.clarifications?.length) {
    return finish(initial);
  }
  const cited = new Set(missingTargets.flatMap(target => target.passageIds));
  const passages = plan.passages.flatMap((text, index) => cited.has(index + 1) ? [{ id: index + 1, text }] : []);
  const feedback = initial.clarifications?.filter(item => item.requirementQuotes.some(quote => passages.some(passage => passage.text.includes(quote))));
  const revisionMessages = [new SystemMessage(prompt + '\n' +
    'This is the only revision pass. Author fresh, independently justified tests for the uncovered card roles in targets. ' +
    'For each target use only its passageIds as citations. The matching passages retain their original IDs. Use review feedback to avoid repeating unsupported claims. ' +
    'Read the rejection for each affected target. If one assertion was unsupported but another had direct evidence, keep the justified observation in the replacement. If a complete output comparison was too strict, narrow it to the documented change, using a fixture where a no-op would fail. When a result-type or return-value passage is missing for this role, omit that extra assertion. Give each remaining assertion its own inline REQ citation. ' +
    'Use the retained observations below to identify which documented failures already have a witness. Choose a different promised effect that could still break, or an uncovered preservation condition. Leave a target unresolved when the public text cannot support a useful assertion.'),
  new HumanMessage(JSON.stringify({ ...interfaceMetadata, targets: missingTargets, passages, feedback,
    retainedNames: [...new Set(initial.files.map(file => pythonNames?.requested.get(file.name) ?? file.name))],
    retainedObservations: initial.scenarios.map(({ input, expected }) => ({ input, expected })) }))];
  try {
    const revisedResponse = await ask(input.model, revisionMessages, input.signal, 16_384);
    input.signal.throwIfAborted();
    const missing = new Set(missingTargets.map(behaviorRole));
    const revised = parseRepositoryDraft(revisedResponse, plan, framework, calls, pythonNames);
    // Review only candidates for an uncovered role, preserving their existing scenario indices.
    revised.files = revised.files.filter(file => missing.has(behaviorRole(revised.scenarios[file.scenarioIndex!]!)));
    return finish(mergeRepositoryRevision(initial, await review(revised), missing));
  } catch (error) {
    input.signal.throwIfAborted();
    if (error instanceof VerifierOutputLimitError) {
      reportContractOutputLimit(input.onOutputLimit, { stage: 'revision', itemCount: missingTargets.length, willRetry: false });
    }
    return finish(initial);
  }
}
