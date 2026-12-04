import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executedFailures, revalidateFunctionGroupReport } from "./revalidation.js";
import type {
  FunctionGroupTestRun,
  FunctionGroupTestRunner,
  ToolContext,
  ToolRuntimeContext,
} from "../tools/common.js";
import type { FunctionGroupFunctionResult, FunctionGroupVerificationInput } from "../../types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const ORDER_PATH = "src/Order.java";

const input: FunctionGroupVerificationInput = {
  schemaVersion: "3.1",
  sourceLanguage: "C#",
  targetLanguage: "Java",
  sourceProjectPath: "/tmp/source",
  targetProjectPath: "/tmp/target",
  requirement: "Preserve order pricing behavior.",
  functions: [
    { source: { path: "src/Order.cs", name: "CalculatePrice" }, target: { path: ORDER_PATH, name: "calculatePrice" } },
    { source: { path: "src/Order.cs", name: "ApplyDiscount" }, target: { path: ORDER_PATH, name: "applyDiscount" } },
  ],
};

function groupFunction(
  name: string,
  entry: Pick<FunctionGroupFunctionResult, "executed" | "status">,
): FunctionGroupFunctionResult {
  return {
    target: { path: ORDER_PATH, name },
    executed: entry.executed,
    status: entry.status,
    lineCoverage: entry.executed ? 100 : null,
    branchCoverage: null,
    reason: entry.status === "passed" ? "verified" : "not-executed",
  };
}

/** A Host context whose function-group runner is injected, so inconsistent runner output can be exercised. */
async function contextWithRunner(
  observation: FunctionGroupTestRun,
  requested: FunctionGroupVerificationInput = input,
): Promise<ToolContext> {
  const root = await mkdtemp(join(tmpdir(), "verifier-group-revalidation-"));
  roots.push(root);
  await mkdir(join(root, "tests/agent"), { recursive: true });
  await writeFile(join(root, "tests/agent/GroupTest.java"), "class GroupTest {}");
  const runtime: ToolRuntimeContext = {
    sourceLanguage: input.sourceLanguage,
    targetLanguage: input.targetLanguage,
    sourceProjectPath: root,
    targetProjectPath: root,
    sourcePath: ORDER_PATH,
    targetPath: ORDER_PATH,
    targetFunction: { path: ORDER_PATH, name: "calculatePrice" },
    sourceDirectory: "src",
    targetDirectory: "src",
    testRoots: ["tests/agent"],
    testRunner: "maven",
    targetTest: { executable: "mvn", args: [] },
    functionGroup: requested,
  };
  const functionGroupRunner: FunctionGroupTestRunner = { run: async () => observation };
  return {
    runtime,
    runner: { run: async () => { throw new Error("unused target runner"); } },
    functionGroupRunner,
  };
}

function suite(overrides: Partial<FunctionGroupTestRun> = {}): FunctionGroupTestRun {
  return {
    status: "success",
    testPaths: ["tests/agent/GroupTest.java"],
    tests: { executed: 2, passed: 2, failed: 0, skipped: 0 },
    executionErrors: 0,
    functions: [groupFunction("calculatePrice", { executed: true, status: "passed" }), groupFunction("applyDiscount", { executed: true, status: "passed" })],
    failures: [],
    stdout: "",
    stderr: "",
    exitCode: 0,
    reason: "verified",
    reportPaths: ["target/site/jacoco/jacoco.xml"],
    ...overrides,
  };
}

const noBug = { verdict: "no-bug" as const, summary: "Everything was checked." };

it("routes straight-line diagnostic failures back to the Verifier and preserves assertions in the same suite", async () => {
  const diagnostic = { id: "tests.agent.example#test_observed", status: "failed" as const,
    message: ["AssertionError: observed", "def test_observed():", "        observed = []", "        log = observed.append",
      "        log(current())", "        log(next_value())", "&gt;       raise AssertionError('\\n'.join(observed))",
      "E       AssertionError: observed", "", "tests/agent/example.py:28: AssertionError"].join("\n") };
  const comparison = { id: "module#test_price", status: "failed" as const,
    message: ["AssertionError: assert 4 == 6", "    def test_price():", ">       assert current() == 6", "E       AssertionError: assert 4 == 6"].join("\n") };
  const fallback = { ...diagnostic, message: diagnostic.message.replace(
    "        log(current())", "        log(current())\n        if current() == 6:\n            return") };
  const production = { ...diagnostic, message: diagnostic.message.replace("tests/agent/example.py", "src/production.py") };
  const helper = { ...diagnostic, message: diagnostic.message.replace("def test_observed():", "def assert_values():") };
  const rule = { ...diagnostic, message: diagnostic.message.replace(
    "        log(current())", "        assert current() == 6\n        log(current())") };
  const failCall = { ...diagnostic, message: diagnostic.message.replace(
    "raise AssertionError('\\n'.join(observed))", "pytest.fail('expected early exit')") };
  const red = suite({ status: "failure", exitCode: 1, tests: { executed: 1, passed: 0, failed: 1, skipped: 0 }, testCases: [diagnostic] });
  const context = await contextWithRunner(red);
  context.handoffReproducedFailures = true;
  expect((await revalidateFunctionGroupReport(context, undefined)).reproducedFailure?.verdict).toBe("bug-found");
  context.behaviorBatch = true;
  const report = await revalidateFunctionGroupReport(context, undefined);
  expect(report.reproducedFailure).toBeUndefined();
  expect(report.feedback).toContainEqual(expect.stringContaining("unconditional failure"));
  red.testCases = [diagnostic, comparison, fallback];
  red.tests = { executed: 3, passed: 0, failed: 3, skipped: 0 };
  expect(executedFailures(red, true)).toEqual([comparison, fallback]);
  expect((await revalidateFunctionGroupReport(context, undefined)).reproducedFailure?.summary).toContain("2 failing test(s)");
  red.testCases = [diagnostic, production, helper, rule, failCall];
  expect(executedFailures(red, true)).toEqual([production, helper, rule, failCall]);
});

it("distinguishes captured diagnostic output from ordinary assertion failures", () => {
  const id = "tests.agent.example#test_observed";
  const make = (capture: string) => ["capsys = <fixture>", "    def test_observed(capsys):", "        print(repr(load(1)))",
    "        print(repr(load(2)))", `        out = ${capture}`, ">       assert False, out", "E       AssertionError: output",
    "tests/agent/example.py:6: AssertionError"].join("\n");
  expect(isTestAuthoringFailure(id, make("capsys.readouterr().out"))).toBe(true);
  expect(isTestAuthoringFailure(id, make("load(0)"))).toBe(false);
  expect(isTestAuthoringFailure(id, make("capsys.readouterr().out").replace("        print(repr(load(2)))",
    "        assert load(2) == 2"))).toBe(false);
});

it("filters a diagnostic dump after a collection loop while preserving control-flow assertions", () => {
  const id = "tests.agent.example#test_format";
  const failure = "&gt;       raise AssertionError('\\n'.join(out))";
  function observed(lines: string[]) {
    const message = ["AssertionError: observed", "def test_format():", "        out = []", "        for case in cases:",
      "            out.append(case)", "            out.append(display(case))", ...lines,
      "E       AssertionError: observed", "", "tests/agent/example.py:28: AssertionError"].join("\n");
    return executedFailures(suite({ status: "failure", exitCode: 1, tests: { executed: 1, passed: 0, failed: 1, skipped: 0 },
      testCases: [{ id, status: "failed", message }] }), true);
  }
  expect(observed([failure])).toEqual([]);
  expect(observed([failure.replace("       ", "           ")])).toHaveLength(1);
  expect(observed(["            if matches(case): break", failure])).toHaveLength(1);
  expect(observed(["            if matches(case): return", failure])).toHaveLength(1);
  expect(observed(["        with pytest.raises(ValueError):", "            handle_error()", failure])).toHaveLength(1);
});

it("uses the fresh failing case even with a green verdict, but leaves runner errors with the Verifier", async () => {
  const red = { status: "failure" as const, exitCode: 1, tests: { executed: 1, passed: 0, failed: 1, skipped: 0 },
    testCases: [{ id: "Order#total", status: "failed" as const, message: "expected 6, got 4" }] };
  const context = await contextWithRunner(suite(red));
  context.handoffReproducedFailures = true;
  context.reviewExpectation = async () => { throw Error("Repository failure must go directly to its Translator"); };
  for (const report of [noBug, undefined]) {
    expect((await revalidateFunctionGroupReport(context, report)).reproducedFailure?.verdict).toBe("bug-found");
  }
  for (const overrides of [{ timedOut: true }, { executionErrors: 1 }, { testCases: [] }, { exitCode: null }]) {
    context.functionGroupRunner = { run: async () => suite({ ...red, ...overrides }) };
    expect((await revalidateFunctionGroupReport(context, noBug)).reproducedFailure).toBeUndefined();
  }
});

it("accepts scoped repository uncertainty without weakening the no-bug or legacy requirements", async () => {
  const context = await contextWithRunner(suite({ functions: [
    groupFunction("calculatePrice", { executed: true, status: "passed" }),
    groupFunction("applyDiscount", { executed: false, status: "unverified" }),
  ] }));
  const uncertainty = { verdict: "uncertain" as const, summary: "The discount policy has no specified rounding rule." };
  expect((await revalidateFunctionGroupReport(context, uncertainty)).feedback).toContainEqual(expect.stringContaining("applyDiscount"));
  context.allowPartialTargetEvidence = true;
  const partial = await revalidateFunctionGroupReport(context, uncertainty);
  expect(partial.feedback).toEqual([]);
  expect(partial.observation.functions[1]).toMatchObject({ executed: false, status: "unverified" });
  expect((await revalidateFunctionGroupReport(context, noBug)).feedback).toContainEqual(expect.stringContaining("applyDiscount"));
});

it("binds a requirement defect to its public basis and failing test and retains the expectation across retries", async () => {
  const context = await contextWithRunner(suite({ status: "failure", exitCode: 1,
    tests: { executed: 2, passed: 1, failed: 1, skipped: 0 },
    testCases: [{ id: "ticket#fee", status: "failed" }],
  }));
  context.state = {};
  context.runtime.functionGroup = { mode: "requirement", schemaVersion: "3.1", requirement: "Tickets for children have zero fee.",
    targetLanguage: "Java", sourceLanguage: "Java", targetProjectPath: context.runtime.targetProjectPath,
    functions: input.functions.map(({target}) => ({target})) };
  const target = input.functions[0]!.target;
  const r = { input: "ticket(child=true)", expected: "zero fee", requirementQuote: "Tickets for children have zero fee.", testId: "ticket#fee" };
  const check = (reproduction?: typeof r) => revalidateFunctionGroupReport(context, { verdict: "bug-found", summary: "wrong fee",
    issue: { kind: "translation", description: "unexpected charge", ...(reproduction ? { reproduction } : {}) }, affectedTargets: [target] });
  expect((await check()).feedback.join(" ")).toContain("public contract");
  expect((await check({...r, testId:"ticket#other"})).feedback.join(" ")).toContain("failing test ID");
  expect((await check({...r, requirementQuote:"Adult tickets have zero fee."})).feedback.join(" ")).toContain("could not be found");
  context.reviewExpectation = async evidence => ({ approved: JSON.parse(evidence).reproduction.expected === "zero fee",
    note:"The requirement applies to children only." });
  expect((await check({...r, input:"adult ticket", expected:"free for adults"})).feedback.join(" ")).toContain("does not establish");
  expect((await check(r)).feedback).toEqual([]);
  expect((await check({...r, expected:"full fee"})).feedback.join(" ")).toContain("Conflicting expected");
  expect(context.state.testEvidence?.acceptedExpectations).toHaveLength(1);
});
const uncertain = {
  verdict: "uncertain" as const,
  summary: "One requirement is unresolved.",
  issue: { kind: "unknown" as const, description: "The requirement never defines rounding for negative amounts." },
};

it("uses the original public requirement or the cited public document to review a draft; scheduler suggestions cannot authorize an argument", async () => {
  const testId = "GroupTest#mass";
  const path = "tests/agent/GroupTest.java";
  const publicRule = "A parcel costs twice its weight.";
  const schedulerHint = "Try price({kilograms: 3}) for a parcel.";
  const context = await contextWithRunner(suite({ status: "failure", exitCode: 1,
    tests: { executed: 2, passed: 1, failed: 1, skipped: 0 }, testCases: [{ id: testId, status: "failed" }] }));
  context.contractPublicRequirement = publicRule;
  context.runtime.functionGroup = { ...input, requirement: publicRule + "\n" + schedulerHint };
  context.state = { testEvidence: { contractTestPaths: [path], runs: [], revisions: [], failures: [{
    id: "failure", runId: "first", testId, message: "assertion failed", status: "unresolved",
    versions: [{ path, sha256: "snapshot", artifactPath: "" }],
  }] } };
  const check = (quote: string, file?: string, call = "price(3)", expected = "6") => revalidateFunctionGroupReport(context, {
    verdict: "bug-found", summary: "Freight charge was wrong", affectedTargets: [input.functions[0]!.target],
    issue: { kind: "translation", description: "Fee was wrong", reproduction: {
      input: call, expected, testId, requirementQuote: quote, requirementFile: file,
    } },
  });
  context.reviewExpectation = async raw => {
    const evidence = JSON.parse(raw);
    expect(evidence.requirement).toBe(publicRule);
    expect(evidence.publicPassage).toContain("price(3) costs 6.");
    expect(raw).not.toContain(schedulerHint);
    return { approved: true, note: "The published example binds this call." };
  };
  expect((await check(schedulerHint)).feedback.join("\n")).toContain("could not be found");
  await writeFile(join(context.runtime.targetProjectPath, "README.md"), "Examples: price(3) costs 6. price(0) costs 0.");
  expect((await check("price(3) costs 6.", "README.md")).feedback).toEqual([]);
  // A legacy case can keep its identity when the Agent corrects its input.
  expect((await check("price(0) costs 0.", "README.md", "price(0)", "0")).feedback).toEqual([]);
  expect((await check("price(0) costs 0.", "README.md", "price(0)", "99")).feedback.join(" ")).toContain("Conflicting expected");
});

describe("function-group report revalidation", () => {
  it("accepts no-bug only when the suite succeeded and every target is passed", async () => {
    const context = await contextWithRunner(suite());
    const result = await revalidateFunctionGroupReport(context, noBug);
    expect(result.feedback).toEqual([]);
    expect(result.observation.functions.every(item => item.status === "passed")).toBe(true);
  });

  it.each([noBug, uncertain])("rejects $verdict when a target was executed without passing", async (report) => {
    const context = await contextWithRunner(suite({
      functions: [
        groupFunction("calculatePrice", { executed: true, status: "passed" }),
        // Executed with coverage, but the runner did not mark it passed.
        groupFunction("applyDiscount", { executed: true, status: "unverified" }),
      ],
    }));

    const result = await revalidateFunctionGroupReport(context, report);

    expect(result.feedback.join("\n")).toContain("pass");
    expect(result.feedback.join("\n")).toContain("applyDiscount");
  });

  it("rejects no-bug and uncertain when the suite status is not success even if every target is passed", async () => {
    const context = await contextWithRunner(suite({ status: "failure", reason: "test-failed" }));

    for (const report of [noBug, uncertain]) {
      const result = await revalidateFunctionGroupReport(context, report);
      expect(result.feedback.join("\n")).toContain("complete test folder");
    }
  });

  it("records a target the runner omitted as unverified instead of borrowing coverage", async () => {
    const context = await contextWithRunner(suite({
      functions: [groupFunction("calculatePrice", { executed: true, status: "passed" })],
    }));

    const result = await revalidateFunctionGroupReport(context, noBug);

    expect(result.observation.functions).toHaveLength(2);
    expect(result.observation.functions[1]).toMatchObject({
      target: { path: ORDER_PATH, name: "applyDiscount" },
      executed: false,
      status: "unverified",
      lineCoverage: null,
      branchCoverage: null,
    });
    expect(result.observation.functions[1]?.coverageIssue).toContain("no observation");
    expect(result.feedback.join("\n")).toContain("applyDiscount");
  });

  it("keeps a missing requested signature distinct from an empty affected signature", async () => {
    const context = await contextWithRunner(suite({
      status: "failure",
      reason: "test-failed",
      tests: { executed: 2, passed: 1, failed: 1, skipped: 0 },
    }));

    const result = await revalidateFunctionGroupReport(context, {
      verdict: "bug-found",
      summary: "Discounts are wrong.",
      issue: { kind: "translation", description: "applyDiscount violates the monotonic rule." },
      // The requested target has no signature at all; an empty signature is a
      // different identity, so this must not be accepted as in scope.
      affectedTargets: [{ path: ORDER_PATH, name: "applyDiscount", signature: "" }],
    });

    expect(result.feedback.join("\n")).toContain("must stay inside the requested function-group scope");
    expect(result.feedback.join("\n")).toContain("needs execution evidence from this Host run");
  });

  it("does not match an observation whose signature is empty when the requested signature is missing", async () => {
    const observed = groupFunction("applyDiscount", { executed: true, status: "passed" });
    observed.target = { path: ORDER_PATH, name: "applyDiscount", signature: "" };
    const context = await contextWithRunner(suite({
      functions: [groupFunction("calculatePrice", { executed: true, status: "passed" }), observed],
    }));

    const result = await revalidateFunctionGroupReport(context, noBug);

    expect(result.observation.functions[1]).toMatchObject({
      target: { path: ORDER_PATH, name: "applyDiscount" },
      executed: false,
      status: "unverified",
      lineCoverage: null,
      branchCoverage: null,
    });
    expect(result.observation.functions[1]?.target.signature).toBeUndefined();
    expect(result.feedback.join("\n")).toContain("applyDiscount");
  });

  it("matches an observation and affected target with the same declared signature", async () => {
    const signature = "Order.applyDiscount(int)";
    const requested: FunctionGroupVerificationInput = {
      ...input,
      functions: input.functions.map(mapping =>
        mapping.target.name === "applyDiscount"
          ? { ...mapping, target: { ...mapping.target, signature } }
          : mapping,
      ),
    };
    const observed = groupFunction("applyDiscount", { executed: true, status: "passed" });
    observed.target = { path: ORDER_PATH, name: "applyDiscount", signature };
    const context = await contextWithRunner(
      suite({
        status: "failure",
        reason: "test-failed",
        tests: { executed: 2, passed: 1, failed: 1, skipped: 0 },
        functions: [groupFunction("calculatePrice", { executed: true, status: "passed" }), observed],
      }),
      requested,
    );

    const result = await revalidateFunctionGroupReport(context, {
      verdict: "bug-found",
      summary: "Discounts are wrong.",
      issue: { kind: "translation", description: "applyDiscount violates the monotonic rule." },
      affectedTargets: [{ path: ORDER_PATH, name: "applyDiscount", signature }],
    });

    expect(result.feedback).toEqual([]);
    expect(result.observation.functions[1]).toMatchObject({ executed: true, status: "passed" });
  });
});
import { isTestAuthoringFailure } from "../testing/test-authoring-failure.js";
