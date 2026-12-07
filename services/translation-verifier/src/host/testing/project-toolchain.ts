import { access, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Inspect the same project configuration used by the runner without creating its test harness. */
export async function inspectVerifierTools(root: string, language: "Java" | "JS/TS" | "C#" | "C/C++" | "Go" | "Rust") {
  switch (language) {
    case "Java": {
      const { framework } = await javaBuildFile(root);
      const bin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin") : "";
      return { framework, tools: [join(bin, "java"), join(bin, "javac"), await wrapperOrCommand(root, framework === "maven" ? "mvnw" : "gradlew")] };
    }
    case "JS/TS": {
      const { framework } = await nodeFramework(root);
      return { framework, tools: ["node", "npm"], packages: framework === "vitest" ? ["vitest", "@vitest/coverage-v8"] : ["jest"] };
    }
    case "C#":
      await dotnetProject(root);
      return { framework: "dotnet", tools: ["dotnet"] };
    case "C/C++": {
      if (!await fileExists(join(root, "CMakeLists.txt"))) throw new Error("请选择含 CMakeLists.txt 的工程目录。");
      const cmake = process.env.CMAKE_COMMAND?.trim() || "cmake";
      return { framework: "CMake / CTest", tools: [cmake, join(dirname(cmake), "ctest"), process.env.CC?.trim() || "gcc",
        process.env.CXX?.trim() || "g++", process.env.GCOV_COMMAND?.trim() || "gcov"] };
    }
    case "Go": return { framework: "Go 工具链（尚无内置行为验证器）", tools: ["go"] };
    case "Rust": return { framework: "Rust 工具链（尚无内置行为验证器）", tools: ["cargo", "rustc"] };
  }
}

export async function javaBuildFile(root: string) {
  const pom = join(root, "pom.xml");
  const gradle = join(root, "build.gradle");
  const gradleKotlin = join(root, "build.gradle.kts");
  const candidates = [
    ...(await fileExists(pom) ? [{ framework: "maven" as const, config: pom }] : []),
    ...(await fileExists(gradle)
      ? [{ framework: "gradle" as const, config: gradle }]
      : []),
    ...(await fileExists(gradleKotlin)
      ? [{ framework: "gradle" as const, config: gradleKotlin }]
      : []),
  ];
  if (candidates.length === 0) {
    throw new Error("Could not find a Maven or Gradle configuration for the Java target project.");
  }
  if (candidates.length > 1 && candidates.some((candidate) => candidate.framework !== candidates[0]?.framework)) {
    throw new Error("Java target project has ambiguous Maven and Gradle configurations.");
  }

  return candidates[0]!;
}

export async function dotnetProject(root: string): Promise<{ path: string; testDirectory?: string }> {
  const entries = await readdir(root, { recursive: true });
  const projects: string[] = [];
  for (const name of entries) {
    const path = name.replaceAll("\\", "/");
    // Host harnesses are resolved explicitly below so resumed runs keep the
    // same project and test root without treating them as user test projects.
    if (!path.endsWith(".csproj") || path.split("/").some(part => ["obj", "bin", ".git", ".translation-verifier-tests", ".recast-tests"].includes(part))) continue;
    const text = await readText(join(root, path));
    if (/<IsTestProject>\s*true\s*<\/IsTestProject>/i.test(text) || /Include=["']Microsoft\.NET\.Test\.Sdk["']/i.test(text)) projects.push(path);
  }
  if (projects.length > 1) throw new Error("C# target project must contain exactly one standard dotnet test project.");
  if (projects.length === 1) {
    const project = projects[0]!;
    const directory = project.includes("/") ? project.slice(0, project.lastIndexOf("/")) : "";
    if (!directory) throw new Error("C# test project must be in a dedicated test directory.");
    return { path: project, testDirectory: directory };
  }

  // Keep a stable Host-owned xUnit harness when the production skeleton has
  // no standard test project, without adding test dependencies to production.
  const productionProjects = entries
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => name.endsWith(".csproj") && !name.split("/").some((part) => ["obj", "bin", ".git", ".translation-verifier-tests", ".recast-tests"].includes(part)));
  if (productionProjects.length !== 1) throw new Error("C# target project must contain one production project when no test project is present.");
  return { path: productionProjects[0]! };
}

export async function nodeFramework(root: string) {
  const packagePath = join(root, "package.json");
  if (!(await fileExists(packagePath))) {
    throw new Error("Could not find package.json for the JavaScript or TypeScript target project.");
  }
  const packageJson = parseJson(await readText(packagePath), "package.json") as Record<string, unknown>;
  const dependencies = {
    ...asStringRecord(packageJson.dependencies),
    ...asStringRecord(packageJson.devDependencies),
    ...asStringRecord(packageJson.peerDependencies),
  };
  const script = asStringRecord(packageJson.scripts).test ?? "";
  const hasJest = "jest" in dependencies || /\bjest\b/.test(script) || await anyFileExists(root, ["jest.config.js", "jest.config.cjs", "jest.config.mjs", "jest.config.json"]);
  const hasVitest = "vitest" in dependencies || /\bvitest\b/.test(script) || await anyFileExists(root, ["vitest.config.js", "vitest.config.ts", "vitest.config.mjs", "vitest.config.cjs"]);
  if (hasJest === hasVitest) {
    throw new Error("Could not uniquely identify Jest or Vitest for the Node target project.");
  }

  const framework = hasJest ? "jest" as const : "vitest" as const;
  return { framework, packageJson };
}

export async function wrapperOrCommand(root: string, wrapper: string): Promise<string> {
  const filename = process.platform === "win32" ? `${wrapper}.${wrapper === "mvnw" ? "cmd" : "bat"}` : wrapper;
  if (await fileExists(join(root, filename))) return `./${filename}`;
  return wrapper === "mvnw" ? "mvn" : "gradle";
}

export async function readText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function anyFileExists(root: string, names: readonly string[]): Promise<boolean> {
  for (const name of names) if (await fileExists(join(root, name))) return true;
  return false;
}

function parseJson(value: string, name: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`Invalid JSON in ${name}.`);
  }
}

function asStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}
