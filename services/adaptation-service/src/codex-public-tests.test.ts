import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { prepareTranslatorPublicCheck, publicCheckEnvironment, serveTranslatorPublicTests } from "./codex-public-tests";

it("supplies the selected container interpreter with its launcher settings for frozen replay", () => {
  const launcher = { RECAST_BENCH_DOCKER: 'docker', RECAST_BENCH_PYTHON_IMAGE: 'fixture-image', RECAST_BENCH_SCRATCH: 'fixture-scratch' };
  try {
    for (const [name, value] of Object.entries(launcher)) vi.stubEnv(name, value);
    vi.stubEnv('RECAST_BENCH_MODEL_API_KEY', 'test-only');
    const environment = publicCheckEnvironment('ContainerPython.exe');
    expect(environment).toMatchObject(launcher);
    expect(environment).not.toHaveProperty('RECAST_BENCH_MODEL_API_KEY');
    expect(publicCheckEnvironment()).not.toHaveProperty('RECAST_BENCH_DOCKER');
  } finally { vi.unstubAllEnvs(); }
});

it("returns the full compiler observation to a repository turn after a long failing public check", async () => {
  const directory = await mkdtemp(join(tmpdir(), "recast-native-public-feedback-"));
  try {
    const command = { executable: process.execPath, args: ["-e",
      "for(let i=0;i<30;i++) console.log('error '+i+' '+'.'.repeat(650)); process.exitCode=1;"] };
    await mkdir(join(directory, "target"));
    const check = await prepareTranslatorPublicCheck({ staging: directory, source: directory, visibleFiles: [], writeFiles: [],
      repositoryTool: true, policy: { command, protectedFiles: [] }, signal: new AbortController().signal, audit() {} });
    const result = await check();
    expect(result).toMatchObject({ command, success: false, exitCode: 1, startedAt: expect.any(String), durationMs: expect.any(Number) });
    expect(result.diagnostics).toHaveLength(30);
    expect(result.output).toMatch(/^error 0 /);
    expect(result.output.length).toBeGreaterThan(12_000);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("runs the fixed suite on staged writes and trustworthy dependencies, with no provider credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "recast-public-check-test-"));
  const source = join(root, "source"), staging = join(root, "staging"), target = join(staging, "target");
  const command = `
    const f = require('node:fs');
    if (process.env.TEST_ONLY_MODEL_API_KEY || f.existsSync('hidden.txt')) process.exit(5);
    const assert = require('node:assert/strict');
    assert.equal(f.readFileSync('check.txt', 'utf8'), 'frozen');
    assert.equal(f.readFileSync('dep.txt', 'utf8'), 'trusted');
    assert.equal(f.readFileSync('edit.txt', 'utf8'), 'fixed');
    f.writeFileSync('edit.txt', 'tool disposable write');
    console.log('public smoke test passed');
  `;
  const prior = process.env.TEST_ONLY_MODEL_API_KEY;
  process.env.TEST_ONLY_MODEL_API_KEY = "test-only-secret";
  try {
    await mkdir(target, { recursive: true });
    await mkdir(source);
    await Promise.all([
      writeFile(join(source, "edit.txt"), "skeleton"),
      writeFile(join(source, "dep.txt"), "trusted"),
      writeFile(join(source, "check.txt"), "frozen"),
      writeFile(join(source, "hidden.txt"), "invisible"),
      writeFile(join(target, "edit.txt"), "broken"),
      writeFile(join(target, "dep.txt"), "out of scope"),
      writeFile(join(target, "check.txt"), "forged"),
    ]);
    const outcomes: string[] = [];
    const examples: Array<{ input: string; expected: string; requirementQuote: string }> = [];
    const bridge = await serveTranslatorPublicTests({
      source, staging, visibleFiles: ["edit.txt", "dep.txt"], writeFiles: ["edit.txt"],
      policy: { command: { executable: process.execPath, args: ["-e", command] }, protectedFiles: ["check.txt"], publicScenarios: () => examples },
      signal: new AbortController().signal, audit: record => outcomes.push(record.outcome),
    });
    try {
      const url = JSON.parse(bridge.config[0]!.split("=")[1]!);
      const request = (method: string, params: object = {}) => fetch(url, {
        method: "POST", headers: { Authorization: "Bearer " + bridge.environment.RECAST_TRANSLATOR_TEST_TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }).then(response => response.json());
      const call = () => request("tools/call", { name: "run_tests", arguments: {} });
      expect((await fetch(url, { method: "POST" })).status).toBe(401);
      expect((await request("tools/list")).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["run_tests"]);
      expect((await request("tools/call", { name: "run_tests", arguments: { cwd: source } })).error.code).toBe(-32602);
      expect(JSON.parse((await call()).result.content[0].text)).toMatchObject({ success: false, exitCode: 1 });
      await writeFile(join(target, "edit.txt"), "fixed");
      examples.push({ input: 'quote(2)', expected: '4', requirementQuote: 'Each item costs two.' });
      expect(JSON.parse((await call()).result.content[0].text)).toMatchObject({ success: true, output: "public smoke test passed\n", suggestedPublicExamples: examples });
      expect(await readFile(join(target, "edit.txt"), "utf8")).toBe("fixed");
      expect(await readFile(join(source, "edit.txt"), "utf8")).toBe("skeleton");
      expect(outcomes).toEqual(["failure", "pass"]);
    } finally {
      await bridge.close();
    }
  } finally {
    if (prior === undefined) delete process.env.TEST_ONLY_MODEL_API_KEY;
    else process.env.TEST_ONLY_MODEL_API_KEY = prior;
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses links that point outside the staging workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "recast-public-check-link-"));
  const source = join(root, "source"), staging = join(root, "staging"), target = join(staging, "target");
  try {
    await mkdir(target, { recursive: true });
    await mkdir(source);
    await writeFile(join(source, "secret.txt"), "outside");
    await symlink(source, join(target, "nested"), process.platform === "win32" ? "junction" : "dir");
    const bridge = await serveTranslatorPublicTests({
      source, staging, visibleFiles: [], writeFiles: ["nested/secret.txt"],
      policy: { command: { executable: process.execPath, args: ["-e", "process.exit(0)"] }, protectedFiles: [] },
      signal: new AbortController().signal, audit: () => {},
    });
    try {
      const url = JSON.parse(bridge.config[0]!.split("=")[1]!);
      const response = await fetch(url, { method: "POST", headers: { Authorization: "Bearer " + bridge.environment.RECAST_TRANSLATOR_TEST_TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_tests" } }) });
      expect(await response.json()).toMatchObject({ result: { isError: true, content: [{ text: expect.stringMatching(/non-regular/) }] } });
    } finally {
      await bridge.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
