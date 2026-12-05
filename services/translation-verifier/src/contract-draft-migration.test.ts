import { afterEach, expect, it } from "vitest";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createSingleFunctionFixture, TEST_PATH } from "../test-support/single-function-fixture.js";
import { prepareContractTestBaseline } from "./host/testing/contract-test-baseline.js";
import { bindFunctionGroupTestRunner, bindTestRunner } from "./host/testing/test-runner.js";
import type { ToolContext } from "./host/tools/common.js";
import type { ContractTestDraft } from "./types.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const behavior = "The total equals the sum of the entry values.";
const source = 'class BehaviorTest { void check() { assert totals("ab") == 2; } }';
const draft: ContractTestDraft = { framework: "maven", scenarios: [{ input: 'totals("ab")', expected: "2", requirementQuote: behavior }],
  files: [{ name: "BehaviorTest.java", content: source }] };

async function fixture(existing?: string) {
  const f = await createSingleFunctionFixture(roots, existing);
  const runtime = await f.resolveToolContext();
  runtime.functionGroup = { schemaVersion: "3.1", mode: "requirement", targetLanguage: "Java", sourceLanguage: "Java",
    targetProjectPath: f.root, requirement: behavior, functions: [{ target: runtime.targetFunction }] };
  const context: ToolContext = { runtime, state: {}, runner: bindTestRunner({ runtime }), functionGroupRunner: bindFunctionGroupTestRunner({ runtime }) };
  return { context, path: join(f.root, TEST_PATH) };
}

it.each([undefined, source, "class BehaviorTest { /* independent edit */ }"])(
  "rebinds an ambiguous old draft without creating or editing files and remembers proven on-disk origins", async existing => {
    const { context, path } = await fixture(existing);
    const result = await prepareContractTestBaseline(context, draft, undefined, ["totals(entries)"]);
    expect(result.observation).toBeUndefined();
    expect(JSON.stringify(result.scenarios)).not.toContain("ab");
    expect(result.scenarios[0]?.expected).toBe(behavior);
    expect(context.state!.testEvidence?.contractTestPaths ?? []).toEqual(existing === source ? [TEST_PATH] : []);
    if (existing === undefined) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(path, "utf8")).toBe(existing);
  });

it("replays a versionless draft when an original public document supplies its concrete example", async () => {
  const { context, path } = await fixture();
  const result = await prepareContractTestBaseline(context, draft, undefined, ["totals(entries)"],
    behavior + '\nPublic example: totals("ab") returns 2.');
  expect(result.scenarios).toEqual(draft.scenarios);
  expect(result.observation?.tests).toMatchObject({ passed: 1, failed: 0 });
  expect(await readFile(path, "utf8")).toBe(source);
});
