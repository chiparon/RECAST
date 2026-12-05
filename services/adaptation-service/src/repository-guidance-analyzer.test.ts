import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CodexWorkspaceTranslationRuntime } from "./codex-workspace-translation-runtime";
import type { RepositoryModuleGuidanceInput } from "./repository-guidance-analyzer";

const moduleInput: RepositoryModuleGuidanceInput = {
  moduleId: "scanner", moduleName: "Token scanner", sourceFiles: ["scanner.py"], targetFiles: ["Scanner.java", "Protected.java", "missing.java"],
  requirements: "Preserve the original token boundaries.",
};
const selectedPath = "candidate-1/Tokenizer.ts";

async function fixture(treatment: "available" | "no-reference" | "plain-prose" | "empty" | "modify" | "wait") {
  const root = await mkdtemp(join(tmpdir(), "repository-guidance-test-"));
  const project = join(root, "project");
  const history = join(project, ".forexpore", "history-views", "selected");
  await mkdir(join(history, "source", "candidate-1"), { recursive: true });
  await writeFile(join(project, "Scanner.java"), "class Scanner {}");
  await writeFile(join(project, "Protected.java"), "protected source");
  await writeFile(join(project, "Other.java"), "unrelated source");
  const historySource = "export function nextToken() {}";
  await writeFile(join(history, "source", selectedPath), historySource);
  const digest = (content: string) => createHash("sha256").update(content).digest("hex");
  const candidate = { prefix: "candidate-1", repositoryId: "reference-repo", analysisRevision: "r7", moduleId: "tokenizer" };
  const manifestIdentity = { repositoryId: "reference-repo", analysisRevision: "r7", moduleId: "tokenizer", candidates: [candidate] };
  await writeFile(join(history, "manifest.json"), JSON.stringify({
    ...manifestIdentity, files: [{ path: selectedPath, sha256: digest(historySource) }],
  }));
  const input = { ...moduleInput, historyView: {
    ...manifestIdentity, root: history, files: [selectedPath], manifestHash: digest(JSON.stringify([[selectedPath, digest(historySource)]])),
  } };
  const cli = join(root, "codex.mjs");
  await writeFile(cli, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const input = readFileSync(0, "utf8");
const arg = name => process.argv[process.argv.indexOf(name) + 1];
if (arg("--sandbox") !== "read-only" || !process.argv.includes("--ephemeral") || process.argv.includes("--output-schema") ||
    !input.includes("scanner.py") || !input.includes("Scanner.java") || !input.includes("Preserve the original token boundaries.")) process.exit(3);
if (process.env.CODEX_HOME !== process.env.TEST_GUIDANCE_HOME || process.env.TEST_RUN_CREDENTIAL !== "private") process.exit(4);
if (!readFileSync("target/Scanner.java", "utf8").includes("class Scanner") ||
    !readFileSync("history-view/source/${selectedPath}", "utf8").includes("nextToken")) process.exit(5);
if (existsSync("target/Protected.java") || existsSync("target/Other.java") ||
    input.includes("Protected.java") || input.includes("missing.java")) process.exit(6);
const treatment = ${JSON.stringify(treatment)};
if (treatment === "wait" && !input.includes("scanner-peer")) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  writeFileSync(process.env.TEST_GUIDANCE_MARKER, JSON.stringify({ pid: process.pid, childPid: child.pid, cwd: process.cwd() }));
  await new Promise(resolve => setTimeout(resolve, 15_000));
}
if (treatment === "modify") writeFileSync("target/Scanner.java", "modified");
const response = treatment === "no-reference"
  ? "No reusable reference. The candidate lacks equivalent token boundaries."
  : treatment === "empty" ? "" : treatment === "plain-prose" ? "Use a cursor without copying the input."
  : "In ${selectedPath}, nextToken advances a cursor. Track token boundaries with a cursor. Map offsets to the target string representation.";
writeFileSync(arg("--output-last-message"), response);
`);
  let preparations = 0;
  let cleanups = 0;
  const marker = join(root, "active.json");
  const runtime = new CodexWorkspaceTranslationRuntime({
    workspaceRoot: project, codexCommand: cli, compileCommand: { executable: process.execPath, args: ["--version"] },
    stagingProtectedFiles: ["Protected.java"],
    environment: { TEST_GUIDANCE_HOME: root, TEST_GUIDANCE_MARKER: marker },
    prepareCodexHome: async () => {
      preparations++;
      return { path: root, generated: false, environment: { TEST_RUN_CREDENTIAL: "private" }, cleanup: async () => { cleanups++; } };
    },
  });
  return { root, project, input, runtime, marker, counts: () => ({ preparations, cleanups }) };
}

describe("repository module guidance", () => {
  it("returns no-reference without launching Codex when history was not selected", async () => {
    const test = await fixture("available");
    try {
      const result = await test.runtime.analyzeRepositoryModuleGuidance(moduleInput, new AbortController().signal);
      expect(result).toMatchObject({ moduleId: "scanner", status: "no-reference" });
      expect(test.counts()).toEqual({ preparations: 0, cleanups: 0 });
    } finally { await rm(test.root, { recursive: true, force: true }); }
  });

  it.each([
    ["available", "available", "candidate-1/Tokenizer.ts, nextToken"],
    ["no-reference", "no-reference", "The candidate lacks equivalent token boundaries."],
    ["plain-prose", "available", "Use a cursor without copying the input."],
    ["empty", "failed", "did not return a note"],
    ["modify", "failed", "The read-only staging files changed during analysis."],
  ] as const)("handles the %s Analyzer outcome", async (treatment, status, expected) => {
    const test = await fixture(treatment);
    try {
      const result = await test.runtime.analyzeRepositoryModuleGuidance(test.input, new AbortController().signal);
      expect(result).toMatchObject({ moduleId: "scanner", status });
      expect(result.markdown).toContain(expected);
      if (treatment === "available") {
        expect(result.markdown).toContain("Track token boundaries with a cursor.");
        expect(result.markdown).toContain("Map offsets to the target string representation.");
      }
      expect(await readFile(join(test.project, "Scanner.java"), "utf8")).toBe("class Scanner {}");
      expect(test.counts()).toEqual({ preparations: 1, cleanups: 1 });
    } finally { await rm(test.root, { recursive: true, force: true }); }
  });

  it.each(["caller cancellation", "runtime shutdown"])("cleans up isolated guidance tasks after %s", async mode => {
    const test = await fixture("wait");
    const controller = new AbortController();
    let childPid: number | undefined;
    try {
      const running = test.runtime.analyzeRepositoryModuleGuidance(test.input, controller.signal);
      const settled = running.catch(error => error as Error);
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await access(test.marker).then(() => true, () => false)) break;
        await delay(20);
      }
      const { pid, childPid: descendant, cwd } = JSON.parse(await readFile(test.marker, "utf8")) as { pid: number; childPid: number; cwd: string };
      childPid = descendant;
      expect(await test.runtime.shutdownIfIdle()).toBe(false);
      const peer = await test.runtime.analyzeRepositoryModuleGuidance({ ...test.input, moduleId: "scanner-peer" }, new AbortController().signal);
      expect(peer).toMatchObject({ moduleId: "scanner-peer", status: "available" });
      if (mode === "runtime shutdown") await test.runtime.shutdown();
      else controller.abort(new Error("Cancelled by caller."));
      expect(await settled).toEqual(new Error(mode === "runtime shutdown"
        ? "Repository guidance interrupted by service shutdown." : "Cancelled by caller."));
      expect(() => process.kill(pid, 0)).toThrow();
      await expect.poll(() => {
        try { process.kill(descendant, 0); return true; } catch { return false; }
      }).toBe(false);
      await expect(access(cwd)).rejects.toThrow();
      expect(test.counts()).toEqual({ preparations: 2, cleanups: 2 });
    } finally {
      await test.runtime.shutdown();
      if (childPid) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* Child already stopped. */ }
      }
      await rm(test.root, { recursive: true, force: true });
    }
  }, 8000);
});
