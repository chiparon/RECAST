import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { prepareTranslatorBuild, publicCheckEnvironment } from "./codex-public-tests";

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
    const check = await prepareTranslatorBuild({ staging: directory, source: directory, visibleFiles: [], writeFiles: [],
      command, protectedFiles: [], signal: new AbortController().signal });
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
    const build = await prepareTranslatorBuild({
      source, staging, visibleFiles: ["edit.txt", "dep.txt"], writeFiles: ["edit.txt"],
      command: { executable: process.execPath, args: ["-e", command] }, protectedFiles: ["check.txt"], signal: new AbortController().signal,
    });
    expect(await build()).toMatchObject({ success: false, exitCode: 1 });
    await writeFile(join(target, "edit.txt"), "fixed");
    expect(await build()).toMatchObject({ success: true, output: "public smoke test passed\n" });
    expect(await readFile(join(target, "edit.txt"), "utf8")).toBe("fixed");
    expect(await readFile(join(source, "edit.txt"), "utf8")).toBe("skeleton");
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
    const build = await prepareTranslatorBuild({
      source, staging, visibleFiles: [], writeFiles: ["nested/secret.txt"], protectedFiles: [],
      command: { executable: process.execPath, args: ["-e", "process.exit(0)"] }, signal: new AbortController().signal,
    });
    await expect(build()).rejects.toThrow(/non-regular/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
