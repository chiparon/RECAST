import { XMLParser, XMLValidator } from "fast-xml-parser";
import { stat } from "node:fs/promises";
import type { RetainedTestSuite, VerificationTestCase } from "../../types.js";

/** Node reporters qualify assertions with absolute paths inside a private verification copy. */
export function retainedCaseId(id: string, suite: Pick<RetainedTestSuite, "framework" | "testPaths">): string {
  if (suite.framework !== "jest" && suite.framework !== "vitest") return id;
  const normalized = id.replaceAll("\\", "/");
  let matched: { path: string; divider: number } | undefined;
  for (const path of suite.testPaths) {
    const marker = path + "#";
    const nested = normalized.indexOf("/" + marker);
    const start = normalized.startsWith(marker) ? 0 : nested === -1 ? -1 : nested + 1;
    if (start === -1) continue;
    const divider = start + path.length;
    if (!matched || divider < matched.divider || divider === matched.divider && path.length > matched.path.length) {
      matched = { path, divider };
    }
  }
  // A temporary Windows directory or a test name can itself contain '#'.
  return matched ? matched.path + id.slice(matched.divider) : id;
}

/** The independent author supplies discoverable test files, so each file
 * should contribute a named execution where the runner attributes its cases. */
export function uncollectedTestFiles(framework: RetainedTestSuite["framework"], paths: string[],
  cases: readonly VerificationTestCase[]): string[] {
  const observed = cases.filter(test => test.status !== "skipped");
  if (framework === "jest" || framework === "vitest") {
    const ids = observed.map(test => retainedCaseId(test.id, { framework, testPaths: paths }));
    return paths.filter(path => !ids.some(id => id.startsWith(path + "#")));
  }
  if (framework === "pytest" || framework === "maven" || framework === "gradle") {
    const names = new Set(observed.flatMap(test => test.id.split("#", 1)[0]!.split(/[.$]/)));
    return paths.filter(path => !names.has(path.split("/").at(-1)!.replace(/\.[^.]+$/, "")));
  }
  return [];
}

export async function reportIdentity(path: string): Promise<string | undefined> {
  try {
    const value = await stat(path, { bigint: true });
    return value.isFile() ? `${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}` : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function xmlReport(xml: string): any {
  if (Buffer.byteLength(xml) > 16_000_000 || XMLValidator.validate(xml) !== true) throw new Error("Invalid XML report.");
  return new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", parseTagValue: false, processEntities: false,
    isArray: name => ["testsuite", "testcase", "class", "method", "line", "condition", "source", "package", "counter"].includes(name),
  }).parse(xml);
}
export function jsonReport(json: string): any {
  if (Buffer.byteLength(json) > 16_000_000) throw new Error("Report exceeds the size limit.");
  return JSON.parse(json);
}
export function counter(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("Invalid report counter.");
  return n;
}
export function parseExecutionErrors(format: "junit" | "node" | "trx", content: string): number {
  if (format === "node") {
    const report = jsonReport(content);
    const files = report.testResults ?? [];
    const errors = files.filter((file: any) => file.testExecError ||
      (file.status === "failed" && !(file.assertionResults?.length))).length;
    return Math.max(counter(report.numRuntimeErrorTestSuites ?? 0), errors);
  }
  const report = xmlReport(content);
  if (format === "trx") {
    const counters = report.TestRun?.ResultSummary?.Counters;
    return ["error", "timeout", "aborted", "notRunnable"].reduce((total, key) => total + counter(counters?.[key] ?? 0), 0);
  }
  const visit = (suite: any): number => {
    const children: any[] = suite.testsuite ?? [];
    const cases = (suite.testcase ?? []).filter((test: any) => test.error !== undefined).length;
    return Math.max(counter(suite.errors ?? 0), cases + children.reduce((total, child) => total + visit(child), 0));
  };
  return (report.testsuite ?? report.testsuites?.testsuite ?? []).reduce((total: number, suite: any) => total + visit(suite), 0);
}

function reportMessage(value: any): string | undefined {
  if (value === undefined) return undefined;
  const items = Array.isArray(value) ? value : [value];
  return items.map(item => typeof item === "string" ? item : [item.message, item["#text"]].filter(Boolean).join("\n")).filter(Boolean).join("\n").slice(0, 8000) || undefined;
}

export function parseJUnitTestCases(xml: string): VerificationTestCase[] {
  const report = xmlReport(xml);
  const result: VerificationTestCase[] = [];
  const visit = (suite: any) => {
    for (const test of suite.testcase ?? []) {
      if (typeof test.name !== "string") continue;
      const failed = test.failure !== undefined || test.error !== undefined;
      const message = reportMessage(test.failure ?? test.error);
      result.push({ id: `${test.classname ?? suite.name ?? ""}#${test.name}`,
        status: failed ? "failed" : test.skipped !== undefined ? "skipped" : "passed", ...(message ? { message } : {}) });
    }
    for (const child of suite.testsuite ?? []) visit(child);
  };
  for (const suite of report.testsuite ?? report.testsuites?.testsuite ?? []) visit(suite);
  return result;
}

export function parseNodeTestCases(json: string): VerificationTestCase[] {
  return (jsonReport(json).testResults ?? []).flatMap((file: any) => (file.assertionResults ?? []).flatMap((test: any) => {
    const name = test.fullName ?? test.title;
    if (typeof name !== "string") return [];
    const status = test.status === "passed" ? "passed" : test.status === "failed" ? "failed" : "skipped";
    const message = reportMessage(test.failureMessages);
    return [{ id: `${file.name ?? ""}#${name}`, status, ...(message ? { message } : {}) }];
  }));
}

export function parseTrxTestCases(xml: string): VerificationTestCase[] {
  const report = xmlReport(xml).TestRun;
  const definitions = report?.TestDefinitions?.UnitTest;
  const units = Array.isArray(definitions) ? definitions : definitions ? [definitions] : [];
  const results = report?.Results?.UnitTestResult;
  return (Array.isArray(results) ? results : results ? [results] : []).flatMap((test: any) => {
    if (typeof test.testName !== "string") return [];
    const unit = units.find((item: any) => item.id === test.testId);
    const message = reportMessage(test.Output?.ErrorInfo?.Message);
    return [{ id: `${unit?.TestMethod?.className ?? ""}#${test.testName}`,
      status: test.outcome === "Passed" ? "passed" : test.outcome === "NotExecuted" ? "skipped" : "failed", ...(message ? { message } : {}) }];
  });
}

