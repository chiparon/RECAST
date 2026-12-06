import type {
  FunctionGroupFunctionResult,
  FunctionGroupVerificationFunction,
  ProtocolCheck,
  RequirementFunctionGroupVerificationFunction,
  VerificationFunction,
  VerificationIssue,
} from "../../types.js";
import type {
  FunctionGroupTestRun,
  TargetTestResult,
  ToolContext,
} from "../tools/common.js";
import type { FinalReportClaim } from "./report.js";
import { runFunctionGroupTests } from "../tools/run-function-group-tests.js";
import { runTargetTests } from "../tools/run-target-tests.js";
import { readProjectFile, relativePath } from "../tools/project-files.js";
import { isTestAuthoringFailure } from "../testing/test-authoring-failure.js";

/**
 * A completion check on the file system: the Host reruns the complete
 * dedicated test folder and reports the fresh observation together with every
 * unmet completion condition.
 */
export type Revalidation<Observation> = {
  /** Fresh Host observation from rerunning the complete dedicated test folder. */
  observation: Observation;
  /** Unmet completion conditions to return to the Agent; empty when accepted. */
  feedback: string[];
  reproducedFailure?: FinalReportClaim;
};

export type TargetRevalidation = Revalidation<TargetTestResult>;

export type FunctionGroupRevalidation = Revalidation<FunctionGroupTestRun>;

/** Named cases from an executed, failing suite. Setup and collection errors stay with the Verifier. */
export function executedFailures(run?: FunctionGroupTestRun, behaviorBatch = false) {
  if (!run || run.status !== "failure" || run.timedOut || run.exitCode === null || run.exitCode === 0 ||
      run.executionErrors || run.tests.executed < 1 || run.tests.failed < 1) return [];
  return run.testCases?.filter(test => test.status === "failed" && (!behaviorBatch || !isTestAuthoringFailure(test.id, test.message))) ?? [];
}

/**
 * Reruns the complete dedicated test folder after the Agent ended with a
 * plain final report. The fresh observation decides acceptance; the report is
 * only the Agent's candidate conclusion.
 */
export async function revalidateTargetReport(
  context: ToolContext,
  report?: FinalReportClaim,
): Promise<TargetRevalidation> {
  const targetTest = await runTargetTests(context);
  const feedback: string[] = [];
  const executedFunction = targetTest.coverage?.status === "available"
    ? targetTest.coverage.targetFunction
    : undefined;
  const missingFailedAssertion = (targetTest.tests?.failed ?? 0) < 1;
  if (targetTest.timedOut || targetTest.exitCode === null || (targetTest.executionErrors ?? 0) > 0 || !targetTest.tests || targetTest.tests.executed < 1 || (targetTest.status === "failure" && missingFailedAssertion)) {
    feedback.push("The complete test folder must compile and execute before the final report. Repair compilation/setup errors and rerun; a failing environment or test-authoring error is not a production defect.");
  }
  if ((targetTest.tests?.skipped ?? 0) > 0) {
    feedback.push("The complete test folder must execute without skipped tests before the final report.");
  }
  if (executedFunction === undefined || !executedFunction.executed) {
    feedback.push("The complete test folder must execute the requested target function before the final report. Inspect the coverage result and reportPaths, then repair the tests or coverage setup.");
  }
  if (report === undefined) return { observation: targetTest, feedback };

  const suitePassed = targetTest.status === "success" && (targetTest.tests?.failed ?? 0) === 0;
  const requestedTarget = context.runtime.targetFunction;
  const affectedTargets = report.affectedTargets ?? [];
  const outOfScope = affectedTargets.filter(target =>
    target.path !== requestedTarget.path || target.name !== requestedTarget.name ||
    (target.signature ?? undefined) !== (requestedTarget.signature ?? undefined));

  if (report.verdict === "no-bug") {
    if (!suitePassed) {
      feedback.push("A no-bug report requires every test in the dedicated folder to pass. Diagnose the failure or report the evidenced production bug; preserve valid failing requirement assertions.");
    }
    const unresolved = (report.protocolChecks ?? []).filter(check => check.status === "failed" || check.status === "ambiguous");
    if (unresolved.length > 0) {
      feedback.push(`A no-bug report cannot be accepted while protocol checks are failed or ambiguous: ${unresolved.map(check => check.ruleId).join(", ")}. Retain the failing assertion, resolve the ambiguity, or report the appropriate verdict.`);
    }
  }
  if (report.verdict === "bug-found") {
    if (missingFailedAssertion) {
      feedback.push("A bug-found report requires at least one valid failing assertion that reproduces the reported defect. Add the reproduction or correct the verdict.");
    }
    if (affectedTargets.length === 0) {
      feedback.push("A bug-found report must list the affected target functions in affectedTargets using the requested path, name and signature.");
    }
    if (outOfScope.length > 0) {
      feedback.push(`affectedTargets must stay inside the requested verification scope: ${outOfScope.map(target => `${target.path}#${target.name}`).join(", ")}.`);
    }
  }
  if (report.verdict === "uncertain" && !suitePassed) {
    feedback.push("An uncertain report requires every test in the dedicated folder to pass with execution evidence for the target function. It cannot bypass compile, execution or assertion failures.");
  }
  return { observation: targetTest, feedback };
}

function targetKey(target: VerificationFunction): string {
  return JSON.stringify({ path: target.path, name: target.name, signature: target.signature });
}

function targetLabel(target: VerificationFunction): string {
  return `${target.path}#${target.name}${target.signature ? ` (${target.signature})` : ""}`;
}

async function publicExpectationEvidence(context: ToolContext, report: FinalReportClaim, observation: FunctionGroupTestRun): Promise<{ problem?: string; text?: string }> {
  const group = context.runtime.functionGroup;
  if (!group) return {};
  const r = report.issue?.reproduction;
  const facts = context.state?.testEvidence;
  const paths = new Set(facts?.contractTestPaths);
  const reported = observation.testCases ?? [];
  const currentFailures = facts?.failures.filter(failure => failure.status === "unresolved" &&
    (!reported.length || reported.some(test => test.status === "failed" && test.id === failure.testId))) ?? [];
  const draftFailures = currentFailures.filter(failure => failure.versions.some(version => paths.has(version.path)));
  const identified = currentFailures.find(failure => failure.testId === r?.testId);
  const draftFailure = draftFailures.find(failure => failure === identified);
  // A contract draft replay also needs public evidence in source-fidelity mode.
  if (!("mode" in group && group.mode === "requirement") && (!draftFailures.length || (identified && !draftFailure))) return {};
  if (!r) return {problem:"Provide issue.reproduction with a fresh failing test ID, fixed input/options, observable expected result, and an exact statement from the public contract."};
  const failed = observation.testCases?.find(test => test.id === r.testId && test.status === "failed");
  if (!failed) return {problem:"The reproduction must name a failing test ID from this Host replay."};
  const publicRequirement = draftFailure ? context.contractPublicRequirement ?? group.requirement : group.requirement;
  let requirement = publicRequirement;
  if (r.requirementFile) {
    try {
      const path = relativePath(r.requirementFile, "public requirement file");
      if (!/\.(?:md|rst|txt|adoc)$/i.test(path) || path.split("/").some(part => part.startsWith(".") || /^(?:tests?|build|dist|coverage|node_modules)$/i.test(part))
        || context.runtime.testRoots.some(root => path === root || path.startsWith(root + "/"))) return {problem:"Use a public requirement document outside the verifier's own tests."};
      requirement = await readProjectFile(context.runtime.targetProjectPath, path);
    } catch { return {problem:"The cited public requirement file could not be read."}; }
  }
  if (!requirement.includes(r.requirementQuote)) return {problem:"The required behavior must be supported by the quoted public text; the cited passage could not be found."};
  const targets = (report.affectedTargets ?? []).map(targetKey);
  const previous = context.state?.testEvidence?.acceptedExpectations ?? [];
  // A corrected draft may retain its test ID while binding a different input.
  // Its new expectation still has to pass the full public evidence review.
  const conflict = previous.find(item => item.targets.some(target => targets.includes(target)) &&
    (item.reproduction.input === r.input || (!draftFailure && item.reproduction.testId === r.testId)) && item.reproduction.expected !== r.expected);
  if (conflict) return {problem:`Conflicting expected results for this caller and fixed input. A prior accepted check expects ${JSON.stringify(conflict.reproduction.expected)}. Reconcile the public evidence before requesting another production edit.`};
  const offset = requirement.indexOf(r.requirementQuote);
  const publicPassage = requirement.slice(Math.max(0,offset - 600), offset + r.requirementQuote.length + 600);
  const evidence = { publicPassage, reproduction: r, failingCase: failed, affected: report.affectedTargets,
    explanation: report.issue?.description };
  if (!draftFailure) return { text: JSON.stringify(evidence) };
  if (!context.reviewExpectation) return { problem: "A failing draft assertion requires an independent review of the public input binding and expected result." };
  const testSources = [];
  for (const version of draftFailure.versions.filter(version => paths.has(version.path))) {
    const content = await readProjectFile(context.runtime.targetProjectPath, version.path).catch(() => undefined);
    if (content !== undefined) testSources.push({ path: version.path, content });
  }
  return { text: JSON.stringify({ ...evidence, requirement: publicRequirement,
    draftFailure: { firstObservedFailure: draftFailure.message, replayedTestSources: testSources } }) };
}

/**
 * Keep every requested target in input order. A target the Host could not
 * observe still gets an entry with an explicit reason, never an invented
 * percentage and never a value borrowed from an earlier round.
 */
function orderedGroupFunctions(
  context: ToolContext,
  observation: FunctionGroupTestRun,
): FunctionGroupFunctionResult[] {
  const requested: ReadonlyArray<
    FunctionGroupVerificationFunction | RequirementFunctionGroupVerificationFunction
  > = context.runtime.functionGroup?.functions ?? [];
  const observed = new Map(observation.functions.map(item => [targetKey(item.target), item]));
  return requested.map(mapping => {
    const source = "source" in mapping ? { ...mapping.source } : undefined;
    const found = observed.get(targetKey(mapping.target));
    if (found === undefined) {
      return {
        ...(source ? { source } : {}),
        target: { ...mapping.target },
        status: "unverified" as const,
        executed: false,
        lineCoverage: null,
        branchCoverage: null,
        reason: "coverage-unavailable" as const,
        coverageIssue: "The Host report contained no observation for this target function.",
      };
    }
    return {
      ...found,
      ...(source ? { source } : {}),
      target: { ...mapping.target },
    };
  });
}

/**
 * Reruns the complete dedicated test folder after a function-group Agent ended
 * naturally and applies the acceptance matrix to its candidate conclusion.
 * no-bug needs a successful suite plus passing execution evidence for every
 * target. A repository sample can report uncertainty with partial evidence.
 * bug-found needs a valid failing assertion plus
 * execution evidence for the targets it names, and may leave other requested
 * targets unverified.
 */
export async function revalidateFunctionGroupReport(
  context: ToolContext,
  report?: FinalReportClaim,
): Promise<FunctionGroupRevalidation> {
  return reviewFunctionGroupObservation(context, await runFunctionGroupTests(context), report);
}

export async function reviewFunctionGroupObservation(
  context: ToolContext,
  observation: FunctionGroupTestRun,
  report?: FinalReportClaim,
): Promise<FunctionGroupRevalidation> {
  const functions = orderedGroupFunctions(context, observation);
  const tests = observation.tests;
  const feedback: string[] = [];
  if (observation.timedOut === true || observation.exitCode === null || (observation.executionErrors ?? 0) > 0 || tests.executed < 1 ||
      (observation.status === "failure" && tests.failed < 1)) {
    feedback.push("The complete test folder must compile and execute before the final report. Repair compilation/setup errors and rerun; a failing environment or test-authoring error is not a production defect.");
  }
  if (tests.skipped > 0) {
    feedback.push("The complete test folder must execute without skipped tests before the final report.");
  }
  const result: FunctionGroupTestRun = { ...observation, functions };
  const failed = context.handoffReproducedFailures ? executedFailures(observation, context.behaviorBatch) : [];
  if (failed.length) {
    const reproduction = report?.issue?.reproduction;
    const description = `Host reproduced ${failed.length} failing test(s), including ${failed[0]!.id}.`;
    return { observation: { ...result, reason: "test-failed" }, feedback: [], reproducedFailure: {
      verdict: "bug-found", summary: description, issue: { kind: "translation", description,
        ...(reproduction && failed.some(test => test.id === reproduction.testId) ? { reproduction } : {}) },
    } };
  }
  if (context.handoffReproducedFailures && context.behaviorBatch && observation.testCases?.some(test => test.status === "failed" && isTestAuthoringFailure(test.id, test.message))) {
    feedback.push("A test ends in an unconditional failure. Emit its diagnostics without failing, or assert a public behavior with a fixed expected result. Keep the other behavior assertions and rerun the suite.");
  }
  if (report === undefined) return { observation: result, feedback };

  const suitePassed = observation.status === "success" && observation.timedOut !== true && observation.exitCode !== null &&
    (observation.executionErrors ?? 0) === 0 && tests.executed > 0 && tests.failed === 0 && tests.skipped === 0;
  const missing = functions.filter(item => !item.executed).map(item => targetLabel(item.target));
  // A target the runner reported as executed but not passed has no passing
  // evidence of its own; execution alone cannot establish a verified target.
  const notPassed = functions.filter(item => item.executed && item.status !== "passed").map(item => targetLabel(item.target));
  if (report.verdict === "no-bug" || report.verdict === "uncertain") {
    const partial = report.verdict === "uncertain" && context.allowPartialTargetEvidence;
    if (!suitePassed) {
      feedback.push(report.verdict === "no-bug"
        ? "A no-bug report requires every test in the dedicated folder to pass without skips or execution errors. Diagnose the failure or report the evidenced production bug; preserve valid failing requirement assertions."
        : "An uncertain report requires every test in the dedicated folder to pass without skips or execution errors. It cannot bypass compile, execution or assertion failures.");
    }
    if (!partial && (functions.length === 0 || missing.length > 0)) {
      feedback.push(`This report requires execution evidence for every requested target function. Missing execution evidence: ${missing.join(", ") || "(no requested target functions)"}. Extend the tests or repair coverage setup, then report again.`);
    }
    if (notPassed.length > 0) {
      feedback.push(`This report requires every requested target function to pass in this Host run. Not passed: ${notPassed.join(", ")}. Inspect the current failures and pass the target functions before reporting.`);
    }
  }
  if (report.verdict === "no-bug") {
    const unresolved = (report.protocolChecks ?? []).filter(check => check.status === "failed" || check.status === "ambiguous");
    if (unresolved.length > 0) {
      feedback.push(`A no-bug report cannot be accepted while protocol checks are failed or ambiguous: ${unresolved.map(check => check.ruleId).join(", ")}. Retain the failing assertion, resolve the ambiguity, or report the appropriate verdict.`);
    }
  }
  if (report.verdict === "bug-found") {
    if (tests.failed < 1) {
      feedback.push("A bug-found report requires at least one valid failing assertion that reproduces the reported defect. Add the reproduction or correct the verdict.");
    }
    const affectedTargets = report.affectedTargets ?? [];
    if (affectedTargets.length === 0) {
      feedback.push("A bug-found report must list the affected target functions in affectedTargets using the requested path, name and signature.");
    } else {
      const requested = new Set(functions.map(item => targetKey(item.target)));
      const outside = affectedTargets.filter(target => !requested.has(targetKey(target)));
      if (outside.length > 0) {
        feedback.push(`affectedTargets must stay inside the requested function-group scope: ${outside.map(targetLabel).join(", ")}.`);
      }
      const evidenced = new Set(functions.filter(item => item.executed).map(item => targetKey(item.target)));
      const unevidenced = affectedTargets.filter(target => !evidenced.has(targetKey(target)));
      if (unevidenced.length > 0) {
        feedback.push(`Each affectedTarget in a bug-found report needs execution evidence from this Host run: ${unevidenced.map(targetLabel).join(", ")}.`);
      }
    }
    const { problem, text } = await publicExpectationEvidence(context, report, observation);
    if (problem) feedback.push(problem);
    if (!feedback.length && text && context.reviewExpectation) {
      const decision = await context.reviewExpectation(text);
      if (!decision.approved) feedback.push(`Public evidence does not establish this production defect: ${decision.note}`);
    }
    if (!feedback.length && report.issue?.reproduction && context.state) {
      const evidence = context.state.testEvidence ??= { runs: [], failures: [], revisions: [] };
      const accepted = evidence.acceptedExpectations ??= [];
      const reproduction = report.issue.reproduction;
      const targets = affectedTargets.map(targetKey).sort();
      if (!accepted.some(item => JSON.stringify(item.targets) === JSON.stringify(targets) && item.reproduction.testId === reproduction.testId && item.reproduction.input === reproduction.input)) {
        accepted.push({ targets, reproduction: { ...reproduction } });
      }
    }
  }
  return { observation: result, feedback };
}
