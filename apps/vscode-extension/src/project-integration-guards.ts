import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { compileWorkspace } from '../../../services/adaptation-service/src/workspace-compiler';
import type { IntegrationGuard } from '../../../services/adaptation-service/src/integration-repair-review';
import { readRetainedTestSuite } from '../../../services/translation-verifier/src/host/test-artifacts';
import type { RetainedTestSuite } from '../../../services/translation-verifier/src/types';
import * as parsers from '../../../services/translation-verifier/src/host/testing/test-case-reports';
import { retainedCaseId } from '../../../services/translation-verifier/src/host/testing/test-case-reports';
import { isTestAuthoringFailure } from '../../../services/translation-verifier/src/host/testing/test-authoring-failure';

export { retainedCaseId };

async function reportPaths(root: string, suite: RetainedTestSuite): Promise<string[]> {
  const paths: string[] = [];
  const prefix = suite.directory + '/';
  switch (suite.framework) {
    case 'jest': case 'vitest': paths.push(prefix + 'results/tests.json'); break;
    case 'pytest': paths.push(prefix + 'results/tests.xml'); break;
    case 'dotnet': paths.push(prefix + 'results/tests.trx'); break;
    case 'cmake': paths.push(prefix + 'tests.xml'); break;
    case 'gradle': case 'maven': {
      const folders = suite.framework === 'gradle' ? ['build/test-results/test'] :
        ['target/surefire-reports', prefix + 'target/surefire-reports'];
      for (const folder of folders) {
        for (const file of await readdir(join(root, folder)).catch(error => {
          if (error.code === 'ENOENT') return []; throw error;
        })) if (/^TEST-.+\.xml$/.test(file)) paths.push(folder + '/' + file);
      }
      break;
    }
  }
  return paths;
}

export async function replayReportVersions(root: string, suite: RetainedTestSuite): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  for (const path of await reportPaths(root, suite)) {
    const version = await parsers.reportIdentity(join(root, path));
    if (version !== undefined) versions.set(path, version);
  }
  return versions;
}

export async function replayCases(root: string, suite: RetainedTestSuite, previous?: Map<string, string>, failureMessages?: Map<string, string>, testAuthoringFailures?: Set<string>) {
  const passed = new Set<string>(), failed = new Set<string>();
  for (const [path, version] of await replayReportVersions(root, suite)) {
    if (previous?.get(path) === version) continue;
    const raw = await readFile(join(root, path), 'utf8');
    const format = path.endsWith('.json') ? 'node' : path.endsWith('.trx') ? 'trx' : 'junit';
    if (parsers.parseExecutionErrors(format, raw)) throw new Error('测试报告记录了加载或运行错误：' + path);
    const cases = format === 'node' ? parsers.parseNodeTestCases(raw) :
      format === 'trx' ? parsers.parseTrxTestCases(raw) : parsers.parseJUnitTestCases(raw);
    if (suite.framework === 'pytest' && cases.some(test => test.status === 'skipped')) {
      throw new Error('测试报告包含未执行的 pytest 用例：' + path);
    }
    for (const test of cases) {
      const id = retainedCaseId(test.id, suite);
      if (test.status === 'passed') passed.add(id);
      if (test.status === 'failed') {
        failed.add(id);
        if (suite.framework === 'pytest' && testAuthoringFailures && isTestAuthoringFailure(test.id, test.message)) testAuthoringFailures.add(id);
        if (test.message && failureMessages && failureMessages.size < 40 && !failureMessages.has(id)) {
          failureMessages.set(id, test.message.slice(0, 2_500));
        }
      }
    }
  }
  for (const id of failed) passed.delete(id);
  if (passed.size || failed.size) return { passed: [...passed], failed: [...failed] };
}

export async function runRetainedSuiteReplay(root: string, suite: RetainedTestSuite, signal: AbortSignal, pythonInterpreter?: string,
  environment?: NodeJS.ProcessEnv) {
  const assertFrozen = async () => {
    if (JSON.stringify(await readRetainedTestSuite(root, suite.id)) !== JSON.stringify(suite)) {
      throw new Error('验证重放文件与修前记录不一致：' + suite.id);
    }
  };
  await assertFrozen();
  const previous = await replayReportVersions(root, suite);
  const result = await compileWorkspace(root, { executable: process.execPath, args: [`${suite.directory}/run.cjs`], timeoutMs: 7_200_000 },
    signal, { pythonInterpreter, environment });
  signal.throwIfAborted();
  await assertFrozen();
  let cases: Awaited<ReturnType<typeof replayCases>>;
  const testAuthoringFailures = new Set<string>();
  try {
    const failureMessages = new Map<string, string>();
    cases = await replayCases(root, suite, previous, failureMessages, testAuthoringFailures);
    for (const [id, message] of failureMessages) result.diagnostics.push(`${id}: ${message}`);
    if (!cases) result.diagnostics.push('缺少本次实际执行的用例报告。');
  } catch (error) {
    result.diagnostics.push('无法使用本次测试报告：' + (error instanceof Error ? error.message : String(error)));
  }
  return { ...result, success: result.success && !!cases && !cases.failed.length, cases,
    ...(testAuthoringFailures.size ? { testAuthoringFailures: [...testAuthoringFailures] } : {}) };
}

export async function integrationGuards(root: string, moduleIds: readonly string[]): Promise<IntegrationGuard[]> {
  const guards: IntegrationGuard[] = [];
  for (const id of moduleIds) {
    const suite = await readRetainedTestSuite(root, id);
    if (!suite?.testPaths.length) continue;
    guards.push({ id: 'retained:' + id, command: { executable: process.execPath, args: [suite.directory + '/run.cjs'] },
      files: suite.files.map(file => file.path), passedCases: async snapshot => (await replayCases(snapshot, suite))?.passed });
  }
  return guards;
}
