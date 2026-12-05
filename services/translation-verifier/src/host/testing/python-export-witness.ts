import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import type { FunctionGroupVerificationResult, TestRetention, VerificationTestEvidence } from "../../types.js";
import { createAgentRunBudget } from "../agent/run-budget.js";
import { createTestArtifactRecorder } from "../test-artifact-recorder.js";
import { readProjectFile, resolveSafePath, type ToolContext, type ToolState } from "../tools/common.js";
import { runFunctionGroupTests } from "../tools/run-function-group-tests.js";
import { writeTargetTest } from "../tools/write-target-test.js";
import { createTestHistory } from "../verification/test-history.js";
import { isPythonPublicImport, PYTHON_EXPORT_TEST_PREFIX, type PublicEntryCheck } from "./python-entries.js";
import { bindFunctionGroupTestRunner, bindTestRunner } from "./test-runner.js";
import { defaultToolContextResolver } from "./tool-context.js";

/** Freeze observed namespace failures as ordinary pytest cases for repository repair replay. */
export async function capturePythonExportWitness(input: {
  root: string;
  entries: readonly PublicEntryCheck[];
  ownedPaths: readonly string[];
  retention?: TestRetention;
  interpreter?: string;
  signal: AbortSignal;
  previousEvidence?: VerificationTestEvidence;
}): Promise<FunctionGroupVerificationResult | undefined> {
  const { root, retention, signal } = input;
  if (!retention) return;
  const missing = input.entries.find(entry => entry.kind === "export" && entry.source === "public-requirement" &&
    entry.status === "unverified" && entry.missingBinding && entry.module &&
    input.ownedPaths.includes(entry.path) && isPythonPublicImport(entry.module, entry.name));
  if (!missing?.module) return;
  const path = missing.path;
  const packageName = missing.module;
  const exports = input.entries.filter(entry => entry.path === path && entry.kind === "export" &&
    entry.source === "public-requirement" && entry.module === packageName && isPythonPublicImport(packageName, entry.name));
  const direct = exports.filter(entry => !entry.starImport).map(entry => entry.name).sort();
  const star = exports.filter(entry => entry.starImport).map(entry => entry.name).sort();
  // These values were extracted by the import probe, then encoded as literals.
  // No user-authored example or implementation is copied into the witness.
  const content = [
    "import ast",
    "import importlib",
    "from pathlib import Path",
    "",
    "",
    "def import_names(package_name, name):",
    "    statement = ast.ImportFrom(module=package_name, names=[ast.alias(name=name)], level=0)",
    "    program = ast.fix_missing_locations(ast.Module(body=[statement], type_ignores=[]))",
    "    namespace = {}",
    "    exec(compile(program, '<public import>', 'exec'), {}, namespace)",
    "    return namespace",
    "",
    "",
    "def test_required_public_exports():",
    `    package_name = ${JSON.stringify(packageName)}`,
    "    package = importlib.import_module(package_name)",
    `    assert Path(package.__file__).resolve() == Path(${JSON.stringify(path)}).resolve()`,
    `    star_exports = ${JSON.stringify(star)}`,
    "    if star_exports:",
    "        try:",
    "            namespace = import_names(package_name, '*')",
    "        except (AttributeError, TypeError) as error:",
    "            raise AssertionError('Required public exports: star import failed') from error",
    "        missing = [name for name in star_exports if name not in namespace]",
    "        assert not missing, 'Required public exports missing from star import: ' + ', '.join(missing)",
    `    for name in ${JSON.stringify(direct)}:`,
    "        try:",
    "            import_names(package_name, name)",
    "        except ImportError as error:",
    "            if 'cannot import name' not in str(error):",
    "                raise",
    "            raise AssertionError('Required public exports: cannot import ' + name) from error",
    "",
  ].join("\n");
  const testName = PYTHON_EXPORT_TEST_PREFIX +
    createHash("sha256").update(retention.id + "\0" + path).digest("hex").slice(0, 24) + ".py";
  const budget = createAgentRunBudget({}, Date.now(), signal);
  const target = { path, name: missing.name };
  try {
    const runtime = await defaultToolContextResolver({
      sourceLanguage: "Python", targetLanguage: "Python", sourceProjectPath: root, targetProjectPath: root,
      sourcePath: path, targetPath: path, targetFunction: target,
      functionGroup: {
        schemaVersion: "3.1", mode: "requirement", sourceLanguage: "Python", targetLanguage: "Python",
        targetProjectPath: root, requirement: "Verify the explicit Python public exports.", functions: [{ target }],
      },
    }, retention, input.interpreter);
    budget.assertActive();
    const state: ToolState = {
      testEvidence: input.previousEvidence ? structuredClone(input.previousEvidence) : { runs: [], failures: [], revisions: [] },
    };
    const context: ToolContext = {
      runtime, budget, state, runner: bindTestRunner({ runtime, budget }),
      functionGroupRunner: bindFunctionGroupTestRunner({ runtime, budget }),
    };
    const testPath = runtime.testRoots[0]! + "/" + testName;
    const created = await writeTargetTest(context, { path: testPath, content }, true);
    if (!created && await readProjectFile(root, testPath) !== content) {
      throw new Error("The retained Python export assertion differs from the public contract.");
    }
    let retain = false;
    try {
      const observation = await runFunctionGroupTests(context, { paths: [testPath] });
      const failure = observation.testCases?.find(test => test.status === "failed" &&
        test.id.endsWith("#test_required_public_exports") && test.message?.includes("AssertionError: Required public exports"));
      if (observation.exitCode !== 1 || observation.timedOut || observation.executionErrors || !failure) return;
      const testHistory = createTestHistory(context, async () => ({ approved: false, note: "Public export assertions are fixed by the Host." }));
      await testHistory.observe(observation);
      retain = true;
      await createTestArtifactRecorder(runtime, state, retention)();
      return {
        status: "failure", reason: "test-failed", functions: [], testEvidence: state.testEvidence,
        issue: {
          kind: "translation", sourcePath: path,
          description: `Required Python exports from ${packageName}: ${exports.map(entry => `${entry.name} (${entry.detail ?? "available"})`).join(", ")}.`,
        },
      };
    } finally {
      if (created && !retain) await rm(resolveSafePath(root, testPath), { force: true });
    }
  } finally {
    budget.dispose();
  }
}
