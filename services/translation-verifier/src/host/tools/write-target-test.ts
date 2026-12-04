import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { tool } from "langchain";
import { z } from "zod";
import { assertIndependentTestSource } from "./project-files.js";
import { PYTHON_EXPORT_TEST_FILE } from "../testing/python-entries.js";
import {
  assertTestPath,
  relativePath,
  resolveSafePath,
  type HostToolFactory,
  type ToolContext,
  MAX_TEXT_FILE_CHARS,
} from "./common.js";

const writeTargetTestSchema = z.strictObject({
  path: z.string(),
  content: z.string(),
});

export type WriteTargetTestInput = z.infer<typeof writeTargetTestSchema>;

/** Receipt identifies the file handle used for a successful Host write. */
export type TestWriteReceipt = WriteTargetTestInput & {
  testRoot: string;
  dev: bigint;
  ino: bigint;
  exclusiveDraft: boolean;
};

export type WriteTargetTestOutput = {
  path: string;
};

function rootsDescription(testRoots: readonly string[]): string {
  return testRoots.length > 0 ? testRoots.join(", ") : "(none)";
}

/** Both the normal Verifier and contract drafts use the same write boundary and evidence journal. */
export async function writeTargetTest(context: ToolContext, input: WriteTargetTestInput, createOnly = false): Promise<boolean> {
  context.budget?.assertActive();
  const { content } = input;
  const path = relativePath(input.path, "test path");
  assertTestPath(path, context.runtime.testRoots);
  if (!createOnly && PYTHON_EXPORT_TEST_FILE.test(path.split("/").at(-1)!)) {
    throw new Error("The Host owns public-export assertions from the published specification.");
  }
  if (content.includes("\0") || content.length > MAX_TEXT_FILE_CHARS) {
    throw new Error("Test content is invalid or exceeds the text-file size limit.");
  }
  const target = resolveSafePath(context.runtime.targetProjectPath, path);
  assertIndependentTestSource(path, content);
  await mkdir(dirname(target), { recursive: true });
  if (!createOnly) await context.testHistory?.changed(path, content);
  let handle;
  try { handle = await open(target, createOnly ? "wx" : "w"); }
  catch (error) { if (createOnly && (error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
  try {
    await handle.writeFile(content, "utf8");
    if (context.onTestWritten) {
      const { dev, ino } = await handle.stat({ bigint: true });
      context.onTestWritten({ path, content, testRoot: context.runtime.testRoots.find(root => path.startsWith(root + "/"))!,
        dev, ino, exclusiveDraft: createOnly });
    }
  } finally { await handle.close(); }
  if (createOnly) await context.testHistory?.changed(path, content, true);
  await context.recordArtifacts?.();
  return true;
}

export function createWriteTargetTestTool(): HostToolFactory {
  return (context: ToolContext) => {
    const testRoots = context.runtime.testRoots.map((root) =>
      relativePath(root, "test root"),
    );
    if (testRoots.length === 0) {
      throw new Error("write_target_test requires at least one test root.");
    }

    return tool(async (input: WriteTargetTestInput): Promise<WriteTargetTestOutput> => {
      await writeTargetTest(context, input);
      return { path: input.path };
    }, {
      name: "write_target_test",
      description: `Create or update any ${context.runtime.targetLanguage} test or fixture inside this dedicated project-relative test folder: ${rootsDescription(testRoots)}. Existing files in this folder may be edited; files elsewhere in the test framework's directories are not writable.`,
      schema: writeTargetTestSchema,
    });
  };
}
