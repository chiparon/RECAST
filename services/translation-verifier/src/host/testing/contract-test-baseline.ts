import type { ContractTestDraft, PreparedTestSources } from "../../types.js";
import type { ToolContext } from "../tools/common.js";
import { assertIndependentTestSource, readProjectFile } from "../tools/project-files.js";
import { writeTargetTest } from "../tools/write-target-test.js";
import { runFunctionGroupTests } from "../tools/run-function-group-tests.js";
import { isTestFile } from "./test-runner.js";
import { initialFunctionGroupObservation } from "../verification/feedback.js";
import { retainedTestDirectory } from "../test-artifacts.js";
import { contractCallEvidence, contractScenarioBinding } from "../verification/contract-call.js";

function rememberProvenance(context: ToolContext, path: string) {
  if (!context.state) return;
  const evidence = context.state.testEvidence ??= { runs: [], revisions: [], failures: [] };
  if (!evidence.contractTestPaths?.includes(path)) (evidence.contractTestPaths ??= []).push(path);
}

/** Apply test source in the current harness and obtain a fresh observation. */
export async function replayPreparedTests(context: ToolContext, sources: PreparedTestSources) {
  const { testRunner, testRoots } = context.runtime;
  if (sources.framework !== testRunner || sources.files.some(file => !testRoots.some(root => file.path.startsWith(root + "/")))) return;
  const recordArtifacts = context.recordArtifacts;
  let restored = 0;
  try {
    // The first delivery of these files follows their run on the current implementation.
    context.recordArtifacts = undefined;
    for (const file of sources.files) {
      if (!await writeTargetTest(context, file, true)) continue;
      restored++;
      if (file.contractDraft) rememberProvenance(context, file.path);
    }
  } finally {
    context.recordArtifacts = recordArtifacts;
  }
  if (restored) return { observation: await runFunctionGroupTests(context), complete: restored === sources.files.length };
}

/** Stage only discoverable test files in the actual runner's owned test root.
 * A retry must never put the old draft back over a corrected assertion. */
export async function prepareContractTestBaseline(context: ToolContext, draft: ContractTestDraft, moduleId?: string,
  publicDeclarations: readonly string[] = [], publicRequirement?: string, frozen = false) {
  const { runtime } = context;
  const notes: string[] = [];
  const requirement = publicRequirement ?? runtime.functionGroup?.requirement ?? runtime.requirement ?? "";
  const legacy = draft.bindingVersion === 1 ? undefined : contractCallEvidence(publicDeclarations, requirement);
  const scenarios = (Array.isArray(draft.scenarios) ? (frozen ? draft.scenarios : draft.scenarios.slice(0, 4)) : []).filter(scenario =>
    [scenario?.input, scenario?.expected, scenario?.requirementQuote].every(value => typeof value === "string" && value.trim() && value.length <= 2000)
    && (!legacy || requirement.includes(scenario.requirementQuote)))
    .map(scenario => legacy ? contractScenarioBinding(scenario, legacy) : scenario);
  if (scenarios.length) notes.push("Proposed public scenarios (check their stated expectations against the public contract):\n" + JSON.stringify(scenarios));
  if (!Array.isArray(draft.files) || !draft.files.length) return { notes, scenarios };
  if (draft.framework !== runtime.testRunner || !runtime.testRoots.length) {
    notes.push("The draft framework does not match the resolved test environment. Bind the scenarios to the actual runner.");
    return { notes, scenarios };
  }
  const paths: string[] = [];
  for (const file of frozen ? draft.files : draft.files.slice(0, 2)) {
    context.budget?.assertActive();
    // The model supplies a basename, never an executable, destination root, or config file.
    if (typeof file?.name !== "string" || !/^[a-z0-9_][a-z0-9_.-]{0,119}$/i.test(file.name) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(file.name) ||
        typeof file.content !== "string" || !file.content.trim() || file.content.includes("\0") || file.content.length > 16_000) continue;
    // A shared pytest suite imports same-name files as the same Python module.
    // Keep names unique while preserving each framework's existing root and discovery.
    const name = moduleId !== undefined && runtime.testRunner === 'pytest'
      ? 'test_' + retainedTestDirectory(moduleId).split('/')[1] + '_' + file.name : file.name;
    const path = runtime.testRoots[0] + "/" + name;
    if (!await isTestFile(runtime.testRunner, path, async () => file.content)) continue;
    if (!scenarios.length || legacy && !legacy.supports(file.content)) {
      // A previous Host may already have delivered this exact file. Keep its
      // origin for independent failure review; never reinstall a guessed input.
      if (await readProjectFile(runtime.targetProjectPath, path).catch(() => undefined) === file.content) rememberProvenance(context, path);
      notes.push("Concrete inputs in the saved draft are unbound. Bind the quoted behavior after writeback: " + file.name);
      continue;
    }
    try { assertIndependentTestSource(path, file.content); }
    catch { notes.push("Draft omitted because it attempts to alter test instrumentation: " + file.name); continue; }
    const created = await writeTargetTest(context, { path, content: file.content }, true);
    const matchesDraft = created || await readProjectFile(runtime.targetProjectPath, path) === file.content;
    if (!created) {
      notes.push("Preserved the existing version at " + path + ". Bind the proposed scenario to the current suite.");
      if ((frozen || moduleId !== undefined) && !matchesDraft) continue;
    }
    if (matchesDraft) rememberProvenance(context, path);
    paths.push(path);
  }
  if (!paths.length || frozen && new Set(paths).size !== draft.files.length) return { notes, scenarios };
  const observation = await runFunctionGroupTests(context, frozen ? { paths } : undefined);
  notes.push("Candidate test paths: " + JSON.stringify(paths),
    "If a proposed contract test fails, substantiate any production defect using issue.reproduction with the failing testId, input, expected, and verbatim requirementQuote. Specify requirementFile for public documentation outside the original requirement. The draft itself is not a source.",
    initialFunctionGroupObservation(observation));
  return { notes, scenarios, observation };
}
