import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { WorkspaceCompileCommand } from "@forexplore/contracts";
import { compileWorkspace, validateWorkspaceCompileCommand } from "./workspace-compiler";
import { validateWorkspacePath } from "./workspace-translation-files";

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

export async function prepareTranslatorBuild(input: {
  staging: string; source: string; visibleFiles: readonly string[]; writeFiles: readonly string[];
  command: WorkspaceCompileCommand; protectedFiles: readonly string[]; signal: AbortSignal;
}) {
  const { command, protectedFiles, signal } = input;
  validateWorkspaceCompileCommand(command);
  signal.throwIfAborted();
  const stageRoot = join(await realpath(input.staging), "target");
  const sourceRoot = await realpath(input.source);
  const protectedPaths = new Set(protectedFiles.map(file => file.toLowerCase()));
  const writable = new Set(input.writeFiles);
  if (input.writeFiles.some(file => protectedPaths.has(file.toLowerCase()))) throw Error("Build inputs must be read-only.");
  const files = new Map<string, Buffer>();
  for (const name of new Set([...input.visibleFiles, ...protectedFiles])) {
    signal.throwIfAborted();
    const bytes = await readRegularFile(sourceRoot, name);
    if (bytes) files.set(name, bytes);
    else if (protectedPaths.has(name.toLowerCase())) throw Error("Missing public check file: " + name);
  }
  const cleanEnv = publicCheckEnvironment();
  return async function build() {
    signal.throwIfAborted();
    const current = new Map(files);
    for (const file of writable) {
      const bytes = await readRegularFile(stageRoot, file);
      if (bytes) current.set(file, bytes);
      else current.delete(file);
    }
    const scratch = await mkdtemp(join(tmpdir(), "recast-public-check-"));
    try {
      for (const [file, bytes] of current) {
        signal.throwIfAborted();
        const destination = join(scratch, file);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes);
      }
      const observation = await compileWorkspace(scratch, command, signal, { environment: cleanEnv });
      const sanitize = (value: string) => value.replaceAll(scratch, "<public-check-workspace>");
      return { ...observation, output: sanitize(observation.output), diagnostics: observation.diagnostics.map(sanitize) };
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}
