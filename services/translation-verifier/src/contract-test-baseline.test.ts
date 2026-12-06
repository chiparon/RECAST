import { afterEach, expect, it } from "vitest";
import { AIMessage } from "@langchain/core/messages";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSingleFunctionFixture, TEST_PATH } from "../test-support/single-function-fixture.js";
import { ScriptedChatModel } from "../test-support/scripted-chat-model.js";
import { createFunctionGroupVerifier } from "./function-group-verify.js";
import { createLangChainFunctionGroupAgentHost } from "./host/agent/langchain-runtime.js";
import type { AgentTaskContext } from "./host/tools/common.js";
import type { ContractTestDraft, FunctionGroupVerificationInput, VerificationTestEvidence } from "./types.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const publicText = "Expired tickets are rejected. For example, accept(Ticket.expired()) returns false.";
const declaredApi = "accept(Ticket ticket)";
const publicInput = "accept(Ticket.expired())";
const failingSource = `class BehaviorTest { void expired() { assert !${publicInput}; /* FAILING */ } }`;
const draft: ContractTestDraft = {
  framework: "maven", files: [{ name: "BehaviorTest.java", content: failingSource }],
  scenarios: [{ input: publicInput, expected: "rejection", requirementQuote: publicText }],
};
const claimedGreen = () => new AIMessage(JSON.stringify({ verdict: "no-bug", summary: "Checked." }));

async function fixture(testContent?: string) {
  const f = await createSingleFunctionFixture(roots, testContent);
  const target = f.input.subject.targetFunction;
  const input: FunctionGroupVerificationInput = { schemaVersion: "3.1", sourceLanguage: "Java", targetLanguage: "Java",
    sourceProjectPath: f.root, targetProjectPath: f.root, requirement: publicText,
    functions: [{ source: f.input.subject.sourceFunction, target }] };
  const run = async (contractTestDraft: ContractTestDraft | undefined, model: ScriptedChatModel, testEvidence?: VerificationTestEvidence, maxFeedbackRounds = 0) => {
    const host = createLangChainFunctionGroupAgentHost({
      model, contractTestDraft, contractPublicDeclarations: [declaredApi], maxFeedbackRounds,
      resolveToolContext: async (context: AgentTaskContext) => ({ ...await f.resolveToolContext(), ...context }),
    });
    return createFunctionGroupVerifier(host)({ ...input, testEvidence }, "single-agent-function-group", "verify");
  };
  return { ...f, target, run };
}

it("replays the public draft before the first model turn, retains case identity and independently reviews its basis in source mode", async () => {
  const f = await fixture();
  const report = new AIMessage(JSON.stringify({ verdict: "bug-found", summary: "Expired ticket accepted.", affectedTargets: [f.target],
    issue: { kind: "translation", description: "Expired ticket accepted.", reproduction: {
      input: draft.scenarios[0]!.input, expected: draft.scenarios[0]!.expected, requirementQuote: publicText, testId: "BehaviorTest#requirement" } } }));
  const interrupted = await f.run(draft, new ScriptedChatModel([() => new AIMessage(JSON.stringify({
    verdict: "bug-found", summary: "Inferred only from this candidate test", affectedTargets: [f.target],
    issue: { kind: "translation", description: "No independent public basis supplied" },
  }))])).catch(error => error);
  expect(interrupted).toMatchObject({ reason: "budget", testEvidence: { contractTestPaths: [TEST_PATH] } });
  // The immutable provenance survives a restart even when the draft itself is absent.
  await expect(f.run(undefined, new ScriptedChatModel([() => new AIMessage(JSON.stringify({
    verdict: "bug-found", summary: "Unverified after restart", affectedTargets: [f.target],
    issue: { kind: "translation", description: "No public reproduction" },
  }))]), interrupted.testEvidence)).rejects.toMatchObject({ reason: "budget" });
  const evidence = await f.run(draft, new ScriptedChatModel([
    async messages => {
      expect(await readFile(join(f.root, TEST_PATH), "utf8")).toBe(draft.files[0]!.content);
      expect(String(messages.at(-1)!.content)).toContain("tests executed: 1, passed: 0, failed: 1");
      expect(String(messages.at(-1)!.content)).toContain("BehaviorTest#requirement");
      return report;
    },
    messages => {
      const evidence = JSON.parse(String(messages.at(-1)!.content));
      expect(evidence).toMatchObject({ publicPassage: publicText, publicDeclarations: [declaredApi],
        proposedDraftScenarios: draft.scenarios, draftFailure: { replayedTestSources: [{ path: TEST_PATH, content: draft.files[0]!.content }] } });
      return new AIMessage(JSON.stringify({
        input: { supported: true, quote: declaredApi, reason: "The declared operation takes a Ticket." },
        expected: { supported: true, quote: publicText, reason: "The requirement explicitly rejects an expired ticket." },
        reproduced: true, note: "The case reports acceptance of an expired ticket.",
      }));
    },
  ]), interrupted.testEvidence);
  expect(evidence.status).toBe("failure");
  expect(evidence.testEvidence?.failures).toMatchObject([{ testId: "BehaviorTest#requirement", status: "unresolved" }]);
  expect(evidence.testEvidence?.contractTestPaths).toEqual([TEST_PATH]);

  const runner = join(f.root, "fake-runner.cjs");
  await writeFile(runner, (await readFile(runner, "utf8")).replace("content.includes('FAILING')", "false"));
  const replay = await f.run(draft, new ScriptedChatModel([messages => {
    expect(String(messages.at(-1)!.content)).toContain("Preserved the existing version");
    return claimedGreen();
  }]), evidence.testEvidence);
  expect(replay.status).toBe("success");
  expect(replay.testEvidence?.failures[0]?.resolution?.kind).toBe("unchanged-test-replayed");
  expect(replay.testEvidence?.revisions.length).toBe(evidence.testEvidence?.revisions.length);
});

it("rechecks a persisted draft with the same Agent when its expected behavior is public but its argument binding is guessed", async () => {
  const f = await fixture();
  const reproduction = { testId: "BehaviorTest#requirement", input: 'accept("expired")', expected: "rejection", requirementQuote: publicText };
  const report = (input = reproduction.input) => new AIMessage(JSON.stringify({ verdict: "bug-found", summary: "Expired ticket acceptance is incorrect.",
    affectedTargets: [f.target], issue: { kind: "translation", description: "The expired input was accepted.", reproduction: { ...reproduction, input } } }));
  const first = await f.run(draft, new ScriptedChatModel([() => report()])).catch(error => error);
  expect(first).toMatchObject({ reason: "budget", testEvidence: { contractTestPaths: [TEST_PATH] } });
  // A legacy checkpoint with its original, guessed wire representation still on disk.
  await writeFile(join(f.root, TEST_PATH), failingSource.replace(publicInput, reproduction.input));
  const restarted = await f.run(undefined, new ScriptedChatModel([() => report(), messages => {
    expect(String(messages.at(-1)!.content)).toContain("could not bind the exact reproduction");
    expect(String(messages.at(-1)!.content)).toContain("write a separate post-write test");
    return new AIMessage({ content: "", tool_calls: [{ id: "correct-binding", name: "write_target_test",
      args: { path: TEST_PATH, content: failingSource }, type: "tool_call" }] });
  }, () => report(publicInput), messages => {
    const facts = JSON.parse(String(messages.at(-1)!.content));
    expect(facts).toMatchObject({ proposedDraftScenarios: [], reproduction: { input: publicInput },
      draftFailure: { replayedTestSources: [{ path: TEST_PATH, content: failingSource }] } });
    return new AIMessage(JSON.stringify({
      input: { supported: true, quote: publicInput, reason: "The public example uses this exact call." },
      expected: { supported: true, quote: publicText, reason: "The published result is false." },
      reproduced: true, note: "The corrected call still fails the assertion.",
    }));
  }]), first.testEvidence, 1);
  expect(restarted.issue?.reproduction?.input).toBe(publicInput);
  expect(restarted.testEvidence?.acceptedExpectations?.map(item => item.reproduction.input)).toEqual([publicInput]);
});

it("preserves a corrected retained file and omits out-of-root and non-test names", async () => {
  const existing = "class BehaviorTest { /* corrected binding */ }";
  const f = await fixture(existing);
  const result = await f.run({ ...draft, files: [
    { name: "../outside.java", content: "private" }, draft.files[0]!,
  ] }, new ScriptedChatModel([messages => {
    expect(String(messages.at(-1)!.content)).toContain("tests executed: 1, passed: 1, failed: 0");
    return claimedGreen();
  }]));
  expect(result.status).toBe("success");
  expect(await readFile(join(f.root, TEST_PATH), "utf8")).toBe(existing);
  await expect(readFile(join(f.root, "tests/outside.java"))).rejects.toHaveProperty("code", "ENOENT");
  await f.run({ ...draft, files: [{ name: "pom.xml", content: "<settings/>" }] }, new ScriptedChatModel([claimedGreen]));
  await expect(readFile(join(f.root, "tests/agent/pom.xml"))).rejects.toHaveProperty("code", "ENOENT");
});

it.each([
  { passedCaseIds: undefined, expectedCalls: 1 },
  { passedCaseIds: ["BehaviorTest#requirement"], expectedCalls: 0 },
  { passedCaseIds: ["BehaviorTest#requirement", "BehaviorTest#dropped_case"], expectedCalls: 1 },
])("reruns prepared sources and avoids a second model pass only when the complete suite still passes ($passedCaseIds)", async ({ passedCaseIds, expectedCalls }) => {
  const f = await fixture();
  const content = failingSource.replace("/* FAILING */", "");
  let modelCalls = 0;
  const model = new ScriptedChatModel([async messages => {
    modelCalls++;
    expect(await readFile(join(f.root, TEST_PATH), "utf8")).toBe(content);
    expect(String(messages.at(-1)!.content)).toContain("tests executed: 1, passed: 1, failed: 0");
    return claimedGreen();
  }]);
  const host = createLangChainFunctionGroupAgentHost({
    model, maxFeedbackRounds: 0, contractTestDraft: draft, behaviorBatch: true,
    preparedTestSources: { framework: "maven", passedCaseIds, files: [{ path: TEST_PATH, content, contractDraft: true }] },
    resolveToolContext: async (context: AgentTaskContext) => ({ ...await f.resolveToolContext(), ...context }),
  });
  const result = await createFunctionGroupVerifier(host)({
    schemaVersion: "3.1", sourceLanguage: "Java", targetLanguage: "Java", sourceProjectPath: f.root, targetProjectPath: f.root,
    requirement: publicText, functions: [{ source: f.input.subject.sourceFunction, target: f.target }],
  }, "single-agent-function-group", "verify");
  expect(result.status).toBe("success");
  expect(result.testEvidence?.contractTestPaths).toEqual([TEST_PATH]);
  expect(modelCalls).toBe(expectedCalls);
});

it("uses the normal failure handoff when a previously passing prepared suite fails on the current implementation", async () => {
  const f = await fixture();
  const host = createLangChainFunctionGroupAgentHost({
    model: new ScriptedChatModel([claimedGreen]), maxFeedbackRounds: 0, behaviorBatch: true, handoffReproducedFailures: true,
    preparedTestSources: { framework: "maven", passedCaseIds: ["BehaviorTest#requirement"], files: [{ path: TEST_PATH, content: failingSource }] },
    resolveToolContext: async (context: AgentTaskContext) => ({ ...await f.resolveToolContext(), ...context }),
  });
  const result = await createFunctionGroupVerifier(host)({
    schemaVersion: "3.1", sourceLanguage: "Java", targetLanguage: "Java", sourceProjectPath: f.root, targetProjectPath: f.root,
    requirement: publicText, functions: [{ source: f.input.subject.sourceFunction, target: f.target }],
  }, "single-agent-function-group", "verify");
  expect(result.status).toBe("failure");
  expect(result.testEvidence?.failures).toMatchObject([{ testId: "BehaviorTest#requirement", status: "unresolved" }]);
});

it.each(["passing", "failing", "uncollected"] as const)("replays every independent file without opening a model session (%s)", async outcome => {
  const f = await fixture();
  const files = [
    { name: "BehaviorTest.java", content: outcome === "passing" ? failingSource.replace("/* FAILING */", "") : failingSource },
    { name: "SecondTest.java", content: "class SecondTest {}" },
    { name: "ThirdTest.java", content: "class ThirdTest {}" },
  ];
  const runner = join(f.root, "fake-runner.cjs");
  const source = (await readFile(runner, "utf8"))
    .replace("const content = ", 'for (const name of ["SecondTest", "ThirdTest"]) if (!fs.existsSync("tests/agent/" + name + ".java")) process.exit(2);\nconst content = ')
    .replace('tests="1" failures="1"', 'tests="3" failures="2"')
    .replace("<failure message=\"expected rejection\">trace</failure></testcase>", [
      '<failure message="expected rejection">trace</failure></testcase>',
      '<testcase classname="BehaviorTest" name="second_failure"><failure message="expected second result"/></testcase>',
      '<testcase classname="BehaviorTest" name="already_passes"/>',
    ].join("")) + `\nfor (const name of ${JSON.stringify(outcome === "uncollected" ? ["SecondTest"] : ["SecondTest", "ThirdTest"])}) {
      fs.writeFileSync('target/surefire-reports/TEST-' + name + '.xml',
        '<testsuite tests="1" failures="0" errors="0" skipped="0"><testcase classname="' + name + '" name="continued"/></testsuite>');
    }\n`;
  await writeFile(runner, source);
  const host = createLangChainFunctionGroupAgentHost({
    model: new ScriptedChatModel([]), behaviorBatch: true, handoffReproducedFailures: true, frozenContractTests: true,
    repositoryContractSuite: true,
    contractTestDraft: { ...draft, bindingVersion: 1, files },
    resolveToolContext: async (context: AgentTaskContext) => ({ ...await f.resolveToolContext(), ...context }),
  });
  const result = await createFunctionGroupVerifier(host)({
    schemaVersion: "3.1", sourceLanguage: "Java", targetLanguage: "Java", sourceProjectPath: f.root, targetProjectPath: f.root,
    requirement: publicText, functions: [
      { source: f.input.subject.sourceFunction, target: f.target },
      { source: f.input.subject.sourceFunction, target: { ...f.target, name: "unrelatedFn" } },
    ],
  }, "single-agent-function-group", "verify");
  expect(result.status).toBe(outcome === "passing" ? "success" : "failure");
  expect(result.functions.find(item => item.target.name === "unrelatedFn")?.executed).toBe(false);
  expect(result.testEvidence?.contractTestPaths).toEqual(files.map(file => "tests/agent/" + file.name));
  if (outcome === "uncollected") {
    expect(result.reason).toBe("test-environment-failure");
    expect(result.issue).toMatchObject({ description: expect.stringContaining("tests/agent/ThirdTest.java") });
  }
  if (outcome === "failing") {
    expect(result.issue?.kind).toBe("translation");
    expect(result.testEvidence?.runs.at(-1)?.testCases).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "BehaviorTest#requirement", status: "failed" }),
      expect.objectContaining({ id: "BehaviorTest#second_failure", status: "failed" }),
      expect.objectContaining({ id: "BehaviorTest#already_passes", status: "passed" }),
    ]));
    expect(result.testEvidence?.failures.map(failure => failure.testId)).toEqual([
      "BehaviorTest#requirement", "BehaviorTest#second_failure",
    ]);
  }
});

it("keeps scenarios available when the inferred framework differs and reports setup errors without creating a production failure", async () => {
  const f = await fixture("class BehaviorTest { /* healthy existing baseline */ }");
  const scenarioOnly = await f.run({ ...draft, framework: "pytest" }, new ScriptedChatModel([messages => {
    const prompt = String(messages.at(-1)!.content);
    expect(prompt).toContain(publicInput);
    expect(prompt).toContain("does not match");
    expect(prompt).not.toContain("already ran the entire dedicated test folder");
    return claimedGreen();
  }]));
  expect(scenarioOnly.status).toBe("success");
  const missingBinding = await fixture();
  const run = missingBinding.run({ ...draft, files: [{ name: "BehaviorTest.java", content: failingSource.replace("FAILING", "BROKEN") }] },
    new ScriptedChatModel([messages => {
      expect(String(messages.at(-1)!.content)).toContain("execution errors: 1");
      return claimedGreen();
    }]));
  await expect(run).rejects.toMatchObject({ reason: "budget", testEvidence: { failures: [] } });
});
