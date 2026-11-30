import { HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { skillInstruction } from '../../../skills/compiled.mjs';
import { sampleContractDeclarations } from './project-contract-declarations';
import type { ModuleTarget } from '@forexplore/contracts';
import { messageText } from '../../../services/translation-verifier/src/host/agent/messages';
import type { ContractTestDraft, RetainedTestSuite } from '../../../services/translation-verifier/src/types';
import type { PipelineModel } from './project-module-verifier';
import { contractCallEvidence, contractScenarioBinding } from '../../../services/translation-verifier/src/host/verification/contract-call';

type Framework = RetainedTestSuite['framework'];

export interface ContractTestDraftInput {
  requirement: string;
  target: Pick<ModuleTarget, 'name' | 'language' | 'signature' | 'module'>;
  publicDeclarations?: readonly string[];
  framework?: Framework;
  testRoot?: string;
  model: PipelineModel;
  signal: AbortSignal;
  separateScenarios?: boolean;
}

type Complete = (model: PipelineModel, messages: BaseMessage[], signal: AbortSignal, maxOutputTokens?: number) => Promise<string>;

const complete: Complete = async (model, messages, signal, maxOutputTokens = 4096) => {
  const { createTranslationVerifierChatModel } = require('../../../services/translation-verifier/src/host/agent/chat-model') as {
    createTranslationVerifierChatModel(options: PipelineModel & { maxOutputTokens: number; maxOutputLimitRetries: number }):
      { invoke(messages: BaseMessage[], options: { signal: AbortSignal }): Promise<BaseMessage> };
  };
  const chat = createTranslationVerifierChatModel({ ...model, maxOutputTokens, maxOutputLimitRetries: 0 });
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

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function textField(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= maxLength && !value.includes('\0');
}

function parseDraft(raw: string, requirement: string, framework: Framework | undefined, calls: ReturnType<typeof contractCallEvidence>, separateScenarios = false): ContractTestDraft {
  if (raw.length > (separateScenarios ? 192_000 : 48_000)) throw new Error('Contract test draft exceeds its size limit.');
  const trimmed = raw.trim();
  const content = /^\x60\x60\x60(?:json)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i.exec(trimmed)?.[1] ?? trimmed;
  const value: unknown = JSON.parse(content);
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
    return [contractScenarioBinding({ input: scenario.input, expected: scenario.expected, requirementQuote: scenario.requirementQuote }, calls)];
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
    if (!textField(file.name, 120) || !names[framework].test(file.name) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(file.name) ||
        seen.has(file.name.toLowerCase()) || !textField(file.content, 16_000)) throw new Error('Invalid contract test file.');
    seen.add(file.name.toLowerCase());
    return [{ name: file.name, content: file.content, ...(separateScenarios && index !== undefined ? { scenarioIndex: index } : {}) }];
  }).filter(file => calls.supports(file.content));
  return { ...draft, framework, files };
}

const instruction = (separateScenarios: boolean) => [
  separateScenarios ? 'Plan verification for the public behavior of this source file while the implementation is being written.'
    : 'Draft a small first batch of behavioral tests while the implementation is being written.',
  'Use only the public requirements and interface metadata supplied as data below. Derive expected results from the requirements.',
  'Return JSON {"scenarios":[{"input":"specific public call or input","expected":"observable output/error","requirementQuote":"exact supporting excerpt"}],"files":[{"name":"test basename","content":"complete test source"}],"clarifications":[{"question":"missing or conflicting behavior","requirementQuotes":["exact relevant public excerpts"]}]}. Omit clarifications when none.',
  separateScenarios
    ? 'Use the public specification to decide how many distinct scenarios this file needs. Cover each materially different documented outcome, including ordinary use, boundaries, errors, and state changes or multi-call workflows where specified. Group inputs that exercise the same rule; split outcomes that would fail independently. Each scenario is an independent verification assignment. State the caller action or sequence, expected outcome, and exact supporting passage. List all scenarios before spending output on optional test source. When useful, attach one standalone draft file per scenario, with scenarioIndex set to its zero-based index.'
    : 'Choose at most four distinct scenarios and two files.',
  'If the contract gives no checkable behavior for this module, return empty scenarios and files arrays.',
  separateScenarios
    ? 'Every scenario must exercise this source file. Other components can participate in a documented sequence involving its API. Leave behaviors belonging solely to other files for their own assignments.'
    : 'When the public contract covers several independent components, spread scenarios across them.',
  skillInstruction('verifier', 'completion/test-authoring'),
  'Record missing or conflicting expectations in clarifications, quoting the relevant public passages verbatim. Omit the unresolved expectation from scenarios and test files. Include supported scenarios and assertions even when other expectations need clarification.',
  'Check a supported observable returned value, state change, specified error, command output, or property of the outcome.',
  'Only write test source for a bound framework and a stable public call whose import, arguments and expected result are clear. Otherwise return the scenarios and an empty files array.',
  'Every concrete call needs independent support for its actual input representation: use a literal call shown in the public requirements, typed public parameters, or an explicit public parameter description. A parameter name or a description of the result does not establish what type it accepts.',
  'Prefer direct literal arguments in simple calls. If the input representation is unclear, leave files empty and quote the behavior in the scenario without inventing a concrete argument. Bind that scenario after writeback.',
  'Write directly discoverable tests, with actual assertions invoking the production API. Use normal public imports. The Host places each file in its dedicated test directory.',
  'Do not guess relative import depth. When that directory is unknown, use a stable package import or leave the case as a scenario. Do not alter search paths to force a binding.',
  'Use standalone test files. Exclude changes to configuration, dependencies, test measurement or production code. You have no tools. Return only the JSON.',
].join('\n');

/** Stable input for both the initial author and the post-write review of a failing assertion. */
export function contractPublicDeclarations(target: ContractTestDraftInput['target'], indexed: readonly string[] = []): string[] {
  return [...new Set([...sampleContractDeclarations(indexed), ...(target.module?.coreApis ?? []), ...(target.signature?.split('\n') ?? [])])]
    .map(entry => entry.trim()).filter(entry => entry && entry !== target.name).slice(0, 128).map(entry => entry.slice(0, 480));
}

/** Reads only the supplied module interface and public contract, even on a resumed run. */
export async function draftContractTests(input: ContractTestDraftInput, ask: Complete = complete): Promise<ContractTestDraft> {
  input.signal.throwIfAborted();
  const requirement = input.requirement.slice(0, 64_000);
  if (!requirement.trim()) return { bindingVersion: 1, scenarios: [], files: [] };
  const target = input.target;
  const api = contractPublicDeclarations(target, input.publicDeclarations);
  const calls = contractCallEvidence(api, requirement);
  const framework = calls.hasInterface ? input.framework : undefined;
  const metadata = { module: target.name, language: target.language, sourceFiles: target.module?.sourceFiles.slice(0, 128),
    publicInterfaces: api, framework: framework ?? null, testDirectory: input.testRoot ?? null, requirement };
  const prompt = instruction(input.separateScenarios === true);
  const messages = [new SystemMessage(prompt), new HumanMessage(JSON.stringify(metadata))];
  const response = input.separateScenarios
    ? await ask(input.model, messages, input.signal, 16_384)
    : await ask(input.model, messages, input.signal);
  input.signal.throwIfAborted();
  return parseDraft(response, requirement, framework, calls, input.separateScenarios);
}
