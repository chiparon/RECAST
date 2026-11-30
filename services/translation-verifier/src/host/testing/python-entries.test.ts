import { afterEach, expect, it } from "vitest";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPythonEntries } from "./python-entries.js";
import { capturePythonExportWitness } from "./python-export-witness.js";
import { readRetainedTestSuite } from "../test-artifacts.js";
import { discoverExecutableFunctions } from "../../../../../scripts/module-function-mapping.js";
import { bindFunctionGroupTestRunner, bindTestRunner } from "./test-runner.js";
import { defaultToolContextResolver } from "./tool-context.js";
import { revalidateFunctionGroupReport } from "../verification/revalidation.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

it("checks the local package facade and registered CLI target and detects removed bindings on replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "recast-entry-"));
  roots.push(root);
  await mkdir(join(root, "src", "tickets"), { recursive: true });
  const files = ["src/tickets/__init__.py", "src/tickets/cli.py"];
  await writeFile(join(root, files[0]!), "from .cli import reserve\n__all__=['reserve']\n");
  await writeFile(join(root, files[1]!), "def reserve():\n    return 3\n");
  await writeFile(join(root, "pyproject.toml"), '[project.scripts]\nbook = "tickets.cli:reserve"\n');
  const python = process.env.PYTHON_COMMAND || (process.platform === "win32" ? "python" : "python3");
  const before = await checkPythonEntries(root, files, [], python);
  expect(before.map(({ name, status }) => [name, status])).toEqual([["reserve", "passed"], ["book", "passed"]]);
  expect(before.find(entry => entry.kind === "command")).toMatchObject({ name: "book", target: "reserve" });
  await writeFile(join(root, files[0]!), "__all__=[]\n");
  await writeFile(join(root, files[1]!), "reserve = 3\n");
  const broken = await checkPythonEntries(root, files, before, python);
  expect(broken.map(({ name, status }) => [name, status])).toEqual([["reserve", "unverified"], ["book", "unverified"]]);
});

it("checks documented facade names independently of candidate exports and exercises Python star imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "recast-required-entries-"));
  roots.push(root);
  await mkdir(join(root, "stamps"));
  const facade = "stamps/__init__.py";
  await writeFile(join(root, "stamps", "catalog.py"), "class Stamp: pass\n");
  await writeFile(join(root, "stamps", "legacy.py"), "pass\n");
  const contract = [
    "### Public API",
    "**Import Path**: `from stamps import Stamp as LocalStamp`",
    "#### `__all__`",
    "**Description**: Public names for `from stamps import *`.",
    "**Value**: `['Stamp', 'catalog', 'legacy']`",
  ].join("\n");
  const python = process.env.PYTHON_COMMAND || (process.platform === "win32" ? "python" : "python3");
  const check = async (requirement = contract) => {
    const entries = await checkPythonEntries(root, [facade], [], python, undefined, requirement);
    return Object.fromEntries(entries.map(({ name, ...entry }) => [name, entry]));
  };
  await writeFile(join(root, facade), [
    "from . import catalog, legacy",
    "from .catalog import Stamp",
    "__all__ = ['Stamp', 'catalog', 'legacy']",
  ].join("\n"));
  expect(await check()).toEqual(Object.fromEntries(["Stamp", "catalog", "legacy"].map(name => [
    name, { path: facade, kind: "export", status: "passed", source: "public-requirement", starImport: true, module: "stamps" },
  ])));
  await writeFile(join(root, facade), [
    "from . import catalog",
    "from .catalog import Stamp as InternalStamp",
    "__all__ = ['catalog', 'legacy']",
  ].join("\n"));
  const broken = await check();
  expect(broken.Stamp).toMatchObject({ source: "public-requirement", status: "unverified", missingBinding: true, detail: "missing from star import" });
  expect(broken.catalog).toMatchObject({ source: "public-requirement", status: "passed" });
  expect(broken.legacy).toMatchObject({ source: "public-requirement", status: "passed" });
  expect(broken.LocalStamp).toBeUndefined();
  expect(broken.InternalStamp).toBeUndefined();
  expect((await check("Import Path: from stamps import Stamp as LocalStamp")).Stamp)
    .toMatchObject({ status: "unverified", missingBinding: true, detail: expect.stringContaining("cannot import name 'Stamp'") });
  expect((await check("**Import Path**: `from stamps import legacy`")).legacy)
    .toMatchObject({ status: "passed", source: "public-requirement" });
  await writeFile(join(root, facade), "from .catalog import Stamp\nfrom . import catalog, legacy\n__all__ = ['catalog', 'legacy']\n");
  expect((await check()).Stamp).toMatchObject({ status: "unverified", detail: "missing from star import" });
  expect((await check("**Import Path**: `from stamps import Stamp as LocalStamp`")).Stamp)
    .toMatchObject({ status: "passed", source: "public-requirement" });
  expect((await check("#### `__all__`\nImport Path: from stamps import *\nValue: ('catalog', 'legacy')")).legacy)
    .toMatchObject({ status: "passed", source: "public-requirement", starImport: true });
});

it("does not invent export names from an unscoped or nonliteral specification, or execute snippets", async () => {
  const root = await mkdtemp(join(tmpdir(), "recast-unspecified-entries-"));
  roots.push(root);
  await mkdir(join(root, "stamps"));
  const facade = "stamps/__init__.py";
  await writeFile(join(root, facade), "known = 1\n__all__ = ['known']\n");
  const contract = [
    "#### `__all__`",
    "Packages advertise their public names in `__all__`.",
    "**Value**: `['unscoped']`",
    "#### Scoped `__all__`",
    "**Import Path**: `stamps`",
    "**Value**: `['computed'] + other_names()`",
    "#### Example",
    "```python",
    "**Import Path**: `from stamps import fictional`",
    "from pathlib import Path",
    "Path('executed').touch()",
    "```",
  ].join("\n");
  const python = process.env.PYTHON_COMMAND || (process.platform === "win32" ? "python" : "python3");
  expect(await checkPythonEntries(root, [facade], [], python, undefined, contract))
    .toEqual([{ path: facade, name: "known", kind: "export", status: "passed" }]);
  await expect(access(join(root, "executed"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.runIf(process.env.RECAST_TEST_VERIFIER_PYTHON)("retains a failed export assertion and replays it after the package exports the name", async () => {
  const root = await mkdtemp(join(tmpdir(), "recast-verification-"));
  roots.push(root);
  await mkdir(join(root, "badge_book"));
  const facade = "badge_book/__init__.py";
  await writeFile(join(root, facade), "__all__ = []\n");
  await writeFile(join(root, "badge_book", "catalog.py"), "pass\n");
  const requirement = "### __all__\nImport Path: from badge_book import *\nValue: ['catalog']";
  const interpreter = process.env.PYTHON_COMMAND;
  const entries = await checkPythonEntries(root, [facade], [], interpreter, undefined, requirement);
  const retention = { id: "badges" };
  const signal = new AbortController().signal;
  expect(await capturePythonExportWitness({ root, entries, ownedPaths: [], retention, interpreter, signal })).toBeUndefined();
  const result = await capturePythonExportWitness({ root, entries, ownedPaths: [facade], retention, interpreter, signal });
  expect(result?.issue).toMatchObject({ kind: "translation", sourcePath: facade });
  const [failure] = result?.testEvidence?.failures ?? [];
  expect(failure?.status).toBe("unresolved");
  const suite = (await readRetainedTestSuite(root, retention.id))!;
  expect(suite.status).toBe("failed");
  expect(suite.files).toContainEqual({ path: failure!.versions[0]!.path, sha256: failure!.versions[0]!.sha256 });
  await writeFile(join(root, facade), "__all__ = ['catalog']\n");
  const runtime = await defaultToolContextResolver({
    sourceLanguage: "Python", targetLanguage: "Python", sourceProjectPath: root, targetProjectPath: root,
    sourcePath: facade, targetPath: facade, targetFunction: { path: facade, name: "catalog" },
  }, retention, interpreter);
  const replay = await bindTestRunner({ runtime }).run(suite.testPaths[0]!);
  expect(replay.testCases).toEqual([{ id: failure!.testId, status: "passed" }]);
  expect(await readRetainedTestSuite(root, retention.id)).toEqual(suite);
}, 30_000);

it.runIf(process.env.RECAST_TEST_VERIFIER_PYTHON)("executes public Python expressions and rejects a broken constructor despite a healthy ordinary function", async () => {
  const root = await mkdtemp(join(tmpdir(), "recast-public-mutation-"));
  roots.push(root);
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "pyproject.toml"), '[project]\nname="seats"\nversion="1.0"\n');
  const source = "def tax(x):\n    return x + 1\nclass Seats:\n    def __init__(self, n):\n        self.n = n\n    def __len__(self):\n        return self.n\n";
  await writeFile(join(root, "seats.py"),source);
  const targets = discoverExecutableFunctions({"seats.py":source});
  const group = { schemaVersion:"3.1" as const, mode:"requirement" as const, sourceLanguage:"Python", targetLanguage:"Python",
    targetProjectPath:root, requirement:"Each row contains its specified number of seats.", functions:targets.map(target => ({target})) };
  const runtime = await defaultToolContextResolver({sourceLanguage:"Python",targetLanguage:"Python", sourceProjectPath:root,targetProjectPath:root,
    sourcePath:"seats.py",targetPath:"seats.py",targetFunction:targets[0]!,functionGroup:group});
  try {
    const ctx = {runtime, runner:bindTestRunner({runtime}), functionGroupRunner:bindFunctionGroupTestRunner({runtime})};
    const test = join(root,runtime.testRoots[0]!,"test_public.py");
    const helper = "from seats import Seats, tax\ndef test_tax():\n    assert tax(4) == 5\n";
    await writeFile(test,helper);
    const report = {verdict:"no-bug" as const, summary:"Public calls work"};
    const incomplete = await revalidateFunctionGroupReport(ctx,report);
    expect(incomplete.observation.tests.passed).toBe(1);
    expect(incomplete.feedback.join(" ")).toContain("Seats.__init__");
    await writeFile(test,helper + "def test_seats():\n    assert len(Seats(3)) == 3\n");
    const healthy = await revalidateFunctionGroupReport(ctx,report);
    expect(healthy.observation.tests.passed).toBe(2);
    expect(healthy.feedback).toEqual([]);
    await writeFile(join(root,"seats.py"),source.replace("self.n = n", "raise ValueError('cannot construct')"));
    const broken = await revalidateFunctionGroupReport(ctx,report);
    expect(broken.observation.tests).toMatchObject({passed:1,failed:1});
    expect(broken.feedback.length).toBeGreaterThan(0);
  } finally {await runtime.cleanup?.();}
});
