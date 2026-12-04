import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { WorkspaceCompileCommand } from "@forexplore/contracts";
import { compileWorkspace, validateWorkspaceCompileCommand } from "./workspace-compiler";
import { validateWorkspacePath } from "./workspace-translation-files";

export interface TranslatorPublicTests {
  command: WorkspaceCompileCommand;
  protectedFiles: string[];
  publicScenarios?(): readonly { input: string; expected: string; requirementQuote: string }[] | undefined;
}

async function readRegularFile(root: string, file: string): Promise<Buffer | undefined> {
  validateWorkspacePath(file);
  let path = root;
  try {
    const directory = await lstat(root);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw Error("Public check workspace must be a real directory.");
    const parts = file.split("/");
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const info = await lstat(path);
      if (info.isSymbolicLink() || (index === parts.length - 1 ? !info.isFile() || info.nlink !== 1 || info.size > 2 * 1024 * 1024 : !info.isDirectory())) {
        throw Error("Public check cannot read a non-regular project file: " + file);
      }
    }
    const resolved = await realpath(path);
    const inside = relative(root, resolved);
    if (!inside || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) throw Error("Public check file escapes the project: " + file);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 2 * 1024 * 1024) throw Error("Public check cannot read a non-regular project file: " + file);
      const current = await lstat(resolved);
      if (await realpath(path) !== resolved || current.isSymbolicLink() || info.ino !== current.ino || info.dev !== current.dev) {
        throw Error("Public check file changed during capture: " + file);
      }
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** One read-only tool for the current Translator invocation. Test commands are
 * host settings. The request cannot specify paths, environments, or commands. */
interface PublicCheckInput {
  staging: string;
  source: string;
  visibleFiles: readonly string[];
  writeFiles: readonly string[];
  policy: TranslatorPublicTests;
  /** Repository Codex tools return the same compiler observation as the CLI's project bridge. */
  repositoryTool?: boolean;
  signal: AbortSignal;
  audit(result: { at: string; outcome: string; durationMs: number; snapshot?: string }): void;
}

export function publicCheckEnvironment(pythonInterpreter?: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|localappdata|appdata|userprofile|home|programfiles(?:\(x86\))?|programdata|lang|lc_all|java_home|dotnet_root|virtual_env|conda_prefix|pythonpath)$/i.test(name)));
  // The registered container interpreter needs these host launcher settings to replay in a verification copy.
  if (pythonInterpreter) {
    for (const name of ['RECAST_BENCH_DOCKER', 'RECAST_BENCH_PYTHON_IMAGE', 'RECAST_BENCH_SCRATCH']) {
      if (process.env[name]) environment[name] = process.env[name];
    }
  }
  return environment;
}

export async function prepareTranslatorPublicCheck(input: PublicCheckInput) {
  const { policy, signal } = input;
  validateWorkspaceCompileCommand(policy.command);
  signal.throwIfAborted();
  const stageRoot = join(await realpath(input.staging), "target");
  const sourceRoot = await realpath(input.source);
  const protectedPaths = new Set(policy.protectedFiles.map(file => file.toLowerCase()));
  const writable = new Set(input.writeFiles);
  if (input.writeFiles.some(file => protectedPaths.has(file.toLowerCase()))) throw Error("Public test files must be read-only.");
  const files = new Map<string, Buffer>();
  for (const name of new Set([...input.visibleFiles, ...policy.protectedFiles])) {
    signal.throwIfAborted();
    const bytes = await readRegularFile(sourceRoot, name);
    if (bytes) files.set(name, bytes);
    else if (protectedPaths.has(name.toLowerCase())) throw Error("Missing public check file: " + name);
  }
  const cleanEnv = publicCheckEnvironment();
  const testSignal = signal;
  return async function runTests() {
    testSignal.throwIfAborted();
    const started = Date.now();
    const current = new Map(files);
    for (const file of writable) {
      const bytes = await readRegularFile(stageRoot, file);
      if (bytes) current.set(file, bytes);
      else current.delete(file);
    }
    const digest = createHash("sha256");
    for (const [file, bytes] of [...current].sort(([a], [b]) => a.localeCompare(b))) {
      digest.update(JSON.stringify([file, createHash("sha256").update(bytes).digest("hex")]));
    }
    const fingerprint = digest.digest("hex");
    const scratch = await mkdtemp(join(tmpdir(), "recast-public-check-"));
    try {
      for (const [file, bytes] of current) {
        testSignal.throwIfAborted();
        const destination = join(scratch, file);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes);
      }
      const observation = await compileWorkspace(scratch, policy.command, testSignal, { environment: cleanEnv });
      const sanitize = (value: string) => value.replaceAll(scratch, "<public-check-workspace>");
      const executed = observation.exitCode === 0 || observation.exitCode === 1;
      input.audit({ at: new Date().toISOString(), outcome: observation.success ? "pass" : executed ? "failure" : "unavailable",
        durationMs: Date.now() - started, snapshot: fingerprint });
      if (input.repositoryTool) return { ...observation, output: sanitize(observation.output), diagnostics: observation.diagnostics.map(sanitize) };
      const result = { exitCode: observation.exitCode, success: observation.success,
        output: sanitize(observation.output).slice(-12_000), diagnostics: observation.diagnostics.slice(-12).map(sanitize) };
      const scenarios = policy.publicScenarios?.();
      return scenarios?.length ? { ...result, suggestedPublicExamples: scenarios } : result;
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}

export async function serveTranslatorPublicTests(input: PublicCheckInput) {
  const token = randomBytes(32).toString("hex");
  const secretName = "RECAST_TRANSLATOR_TEST_TOKEN";
  const description = "Run the benchmark's fixed public behavior checks against your current edits and the assembled project. " +
    "Takes no arguments. A check can fail if another module is still a skeleton. Report that dependency and continue within your write scope.";
  const lifetime = new AbortController();
  const runTests = await prepareTranslatorPublicCheck({ ...input, signal: AbortSignal.any([input.signal, lifetime.signal]) });
  let running: Promise<object> | undefined;
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== "Bearer " + token) { response.writeHead(401).end(); return; }
    if (request.url !== "/mcp" || request.headers.origin || request.headers.host !== "127.0.0.1:" + (server.address() as AddressInfo).port) {
      response.writeHead(404).end(); return;
    }
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    let id: string | number | null = null;
    function reply(body: object) { response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...body })); }
    try {
      let text = "";
      for await (const chunk of request) {
        text += chunk;
        if (text.length > 8_192) throw Error("Public test request is too large.");
      }
      const message = JSON.parse(text);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      id = message.id;
      switch (message.method) {
        case "initialize":
          reply({ result: { protocolVersion: message.params?.protocolVersion === "2024-11-05" ? "2024-11-05" : "2025-03-26", capabilities: { tools: {} },
            serverInfo: { name: "recast_public_tests", version: "1.0.0" } } }); return;
        case "ping":
          reply({ result: {} }); return;
        case "tools/list":
          reply({ result: { tools: [{ name: "run_tests", description, inputSchema: { type: "object", properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true } }] } }); return;
        case "tools/call": {
          const args = message.params?.arguments;
          if (message.params?.name !== "run_tests" || (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length))) {
            reply({ error: { code: -32602, message: "run_tests accepts no arguments." } }); return;
          }
          running ??= runTests().finally(() => { running = undefined; });
          const result = await running;
          reply({ result: { content: [{ type: "text", text: JSON.stringify(result) }] } }); return;
        }
        default:
          reply({ error: { code: -32601, message: "Method unavailable." } });
      }
    } catch (error) {
      if (response.destroyed) return;
      const message = error instanceof Error && !("code" in error) ? error.message : "Host public check could not run.";
      input.audit({ at: new Date().toISOString(), outcome: "unavailable", durationMs: 0 });
      reply({ result: { isError: true, content: [{ type: "text", text: message.slice(0, 2_000) }] } });
    }
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  return {
    config: [
      'mcp_servers.recast_public_tests.url="http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp"',
      'mcp_servers.recast_public_tests.bearer_token_env_var="' + secretName + '"',
      'mcp_servers.recast_public_tests.tool_timeout_sec=' + Math.ceil((input.policy.command.timeoutMs ?? 120_000) / 1000 + 15),
    ],
    environment: { [secretName]: token },
    async close() {
      lifetime.abort();
      server.closeAllConnections();
      await Promise.allSettled([running, new Promise<void>(done => server.close(() => done()))]);
    },
  };
}
