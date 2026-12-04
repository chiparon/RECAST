// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { emptyGlobalProtocol, type SearchCandidate, type WorkspaceHistoryView, type WorkspaceTranslationRun } from '@forexplore/contracts';
import { ProjectPipelineBackend, type CodexRuntime } from './project-pipeline-backend';
import type { ProjectPipelineModule, ProjectPipelineRun } from './project-pipeline-types';
import type { PipelineModuleVerification } from './project-module-verifier';
import { createHash } from 'node:crypto';
import { retainedTestDirectory, RETAINED_TEST_README, RETAINED_TEST_RUNNER } from '../../../services/translation-verifier/src/host/test-artifacts';
import type { RetainedTestSuite, VerificationTestEvidence } from '../../../services/translation-verifier/src/types';
import { execFileSync } from 'node:child_process';
import { parseJUnitTestCases } from '../../../services/translation-verifier/src/host/testing/test-case-reports';
import type { RepositoryModuleGuidanceInput, RepositoryModuleGuidanceResult } from '../../../services/adaptation-service/src/repository-guidance-analyzer';
import { planProjectWorkflow } from './project-repository-workflow';
import type { CodeIntelligenceHost } from './code-intelligence-host';

vi.mock('./local-fetch', () => ({ localFetch: vi.fn(async (_url, init) => {
  const request = JSON.parse(init.body);
  expect(request.selectReferences).toBe(true);
  return new Response(JSON.stringify({ order: ['c1', 'c0'], selection: { selected: [
    { id: 'c1', reason: 'core behavior', evidence: 'entry', incrementalValue: 'primary' },
    { id: 'c0', reason: 'boundary policy', evidence: 'limit', incrementalValue: 'complement' },
  ], missingResponsibilities: [] } }));
}) }));
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const verified = (): PipelineModuleVerification => ({ disposition: 'verified', mode: 'requirement', attempts: [], result: { status: 'success', functions: [] } });
async function fixture({ isolatedHome = false, pythonInterpreter = '' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'recast-backend-')); roots.push(root);
  const outputRoot = path.join(root, 'project'); await mkdir(outputRoot); await mkdir(path.join(outputRoot, 'src'));
  await writeFile(path.join(outputRoot, 'src/Main.java'), 'public class Main { public int value() { return 0; } }');
  await writeFile(path.join(outputRoot, 'src/MainTest.java'), 'class MainTest {}');
  const module: ProjectPipelineModule = { id: 'main', name: 'Main', dependsOn: [], status: 'running', candidates: [],
    target: { id: 'main', name: 'Main', kind: 'module', language: 'Java', path: 'src/Main.java', signature: 'value()',
      module: { sourceFiles: ['src/Main.java'], coreApis: ['Main.value'], dependsOn: [] } } };
  const run: ProjectPipelineRun = { id: '11111111-2222-3333-4444-555555555555', repositoryId: 'target', projectId: 'project',
    projectName: 'Example', analysisRevision: 'r1', requirement: 'value must return 42', stage: 'modeling', status: 'running',
    createdAt: '', updatedAt: '', modules: [module], events: [], outputRoot, acceptance: 'unverified', reportAvailable: false };
  let current: WorkspaceTranslationRun;
  const runtime: CodexRuntime = {
    start: vi.fn(request => (current = { id: 'module-run', request, workspaceRoot: outputRoot, status: 'completed', acceptance: 'compilation-only',
      createdAt: '', updatedAt: '', completedSteps: [], modelTurns: 1, changes: [{ path: 'src/Main.java', before: '', after: 'implemented', applied: true }],
      compilations: [{ command: { executable: 'test', args: [] }, startedAt: '', durationMs: 1, exitCode: 0, success: true, output: '', diagnostics: [] }] })),
    get: vi.fn(() => current), repairAfterVerification: vi.fn(() => current), cancel: vi.fn(async () => current), shutdown: vi.fn(async () => {}),
  };
  const drivers = { runtime: vi.fn((_options: { codexHome: string; environment: NodeJS.ProcessEnv }) => runtime), plan: vi.fn(async (_input: unknown) => ({ protocol: emptyGlobalProtocol() })), verify: vi.fn(async (_input: Parameters<typeof import('./project-module-verifier').verifyPipelineModule>[0]) => verified()) };
  const search = vi.fn(async (_request, _signal, _reranker) => [] as SearchCandidate[]);
  const history = vi.fn(async (_input: unknown): Promise<WorkspaceHistoryView> => { throw new Error('unexpected history'); });
  const backend = new ProjectPipelineBackend({ codeIntelligence: { searchHistoricalImplementations: search, createHistoryModulesView: history },
    pythonInterpreter: () => pythonInterpreter || path.join(root, 'chosen-python'),
    endpoint: () => 'http://localhost:8788', ensureStarted: async () => {}, model: async () => ({ apiKey: 'test-key', model: 'enterprise-model', apiBase: 'https://example.test/v1' }),
    compileCommand: () => ({ executable: process.execPath, args: ['--check'] }), protectedFiles: () => [], ...(isolatedHome ? {} : { codexHome: root }),
  }, drivers);
  const controller = new AbortController(), hooks = { signal: controller.signal, onPlan: vi.fn(async () => undefined), onRun: vi.fn(), onProgress: vi.fn() };
  return { root, run, module, runtime, drivers, search, history, backend, controller, hooks };
}

it('assigns the published specification and the whole production scope to one Translator and an independent behavior verifier', async () => {
  const f = await fixture();
  await writeFile(path.join(f.run.outputRoot!, 'src/Provider.java'), 'public class Provider {}');
  f.module.target.module!.sourceFiles.push('src/Provider.java');
  f.run.configuration = { workflow: 'repository', compileCommand: { executable: process.execPath, args: ['--version'] } };
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    expect(f.drivers.plan).not.toHaveBeenCalled();
    expect(f.runtime.start).toHaveBeenCalledTimes(1);
    expect(f.runtime.start).toHaveBeenCalledWith(expect.objectContaining({ taskKind: 'repository-implementation', spec: f.run.requirement,
      translationMode: 'direct-translator', writeFiles: ['src/Main.java', 'src/Provider.java'] }));
    expect(f.drivers.verify).toHaveBeenCalledWith(expect.objectContaining({ publicBehavior: true }));
  } finally { await f.backend.close(); }
});

it('prepares original-module guides concurrently, retries a failed guide, and hands ordered evidence to one Translator', async () => {
  const f = await fixture();
  const originalModule = (id: string, name: string): ProjectPipelineModule => ({
    id, name, dependsOn: [], status: 'pending', candidates: [],
    target: { id, name, kind: 'module', language: 'Java', path: `src/${name}.java`, signature: 'value()',
      module: { sourceFiles: [`src/${name}.java`], coreApis: [`${name}.value`], dependsOn: [] } },
  });
  const originals = [f.module, originalModule('provider', 'Provider'), originalModule('support', 'Support')];
  await Promise.all(originals.slice(1).map(module => writeFile(path.join(f.run.outputRoot!, module.target.path), `public class ${module.name} {}`)));
  const planned = planProjectWorkflow(originals, 'repository');
  expect(planned.workflow).toBe('repository');
  const owner = planned.modules[0]!;
  f.run.modules = planned.modules;
  f.run.configuration = { workflow: 'repository', compileCommand: { executable: process.execPath, args: ['--version'] } };

  f.search.mockImplementation(async (request, signal, reranker) => {
    const id = request.target.id;
    if (id === 'support') return [];
    const candidates = ['alternate', 'primary'].map((role): SearchCandidate => ({
      id: `${id}-${role}`, title: `${id}-${role}`, repository: `history-${id}`, license: 'MIT', language: 'Java', kind: 'module',
      path: `${role}.java`, preview: role, signature: 'value()', summary: role,
      score: { overall: 1, semantic: 1, symbol: 1, contract: 1 }, dependencies: [], compatibility: [], risks: [],
      sourceModule: { repositoryId: `history-${id}`, analysisRevision: `r-${role}`, moduleId: `${id}-${role}`, projectId: 'history-project',
        projectPath: '.', name: `${id}-${role}`, sourceFiles: [`${role}.java`] },
    }));
    const ranking: Array<{ index: number }> = await reranker.rank(f.run.requirement, candidates.map(candidate => candidate.title), signal);
    return ranking.map(({ index }) => candidates[index]!);
  });
  f.history.mockImplementation(async input => {
    const { candidates } = input as Parameters<CodeIntelligenceHost['createHistoryModulesView']>[0];
    expect(candidates.map(candidate => candidate.analysisRevision)).toEqual(['r-primary', 'r-alternate']);
    const [first] = candidates;
    const historyRoot = path.join(f.root, first!.repositoryId);
    await mkdir(historyRoot);
    await writeFile(path.join(historyRoot, 'original.java'), 'Historical source for Analyzer inspection');
    return { root: historyRoot, repositoryId: first!.repositoryId, projectId: first!.projectId,
      analysisRevision: first!.analysisRevision, moduleId: first!.moduleId, manifestHash: 'a'.repeat(64),
      files: ['candidate-1/primary.java', 'candidate-2/alternate.java'],
      candidates: candidates.map((candidate, index) => ({ prefix: `candidate-${index + 1}`,
        repositoryId: candidate.repositoryId, analysisRevision: candidate.analysisRevision,
        projectId: candidate.projectId, moduleId: candidate.moduleId, name: candidate.name })) };
  });
  const gates = new Map<string, (result: RepositoryModuleGuidanceResult) => void>();
  let firstBatch = true;
  const analyzeRepositoryModuleGuidance = vi.fn(async (input: RepositoryModuleGuidanceInput, signal: AbortSignal): Promise<RepositoryModuleGuidanceResult> => {
    signal.throwIfAborted();
    expect(input.historyView?.repositoryId).toBe(`history-${input.moduleId}`);
    expect(input.sourceFiles).toEqual(originals.find(module => module.id === input.moduleId)?.target.module?.sourceFiles);
    if (firstBatch) return new Promise(resolve => { gates.set(input.moduleId, resolve); });
    return { moduleId: input.moduleId, status: 'available', markdown: 'Provider adaptation after retry.' };
  });
  Object.assign(f.runtime, { analyzeRepositoryModuleGuidance });
  const start = { repositoryId: f.run.repositoryId, projectId: f.run.projectId, requirement: f.run.requirement, topK: 4 };
  const prepareGuides = () => f.backend.prepareRepositoryGuides(owner, start, f.run, f.controller.signal, () => {});
  let pending: Promise<unknown> | undefined;
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    pending = prepareGuides();
    await vi.waitFor(() => expect([...gates.keys()].sort()).toEqual(['main', 'provider']));
    expect(f.runtime.start).not.toHaveBeenCalled();
    gates.get('provider')!({ moduleId: 'provider', status: 'failed', markdown: 'History inspection failed.' });
    gates.get('main')!({ moduleId: 'main', status: 'available', markdown: 'Main adaptation from its selected history.' });
    await pending;
    await expect(readFile(path.join(f.root, 'history-main', 'original.java'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(owner.guidanceModules?.map(module => [module.id, module.guide?.status])).toEqual([
      ['main', 'available'], ['provider', 'failed'], ['support', 'no-reference'],
    ]);
    const mainGuide = owner.guidanceModules?.[0]?.guide;
    firstBatch = false;
    await prepareGuides();
    expect(analyzeRepositoryModuleGuidance.mock.calls.map(([input]) => input.moduleId).sort()).toEqual(['main', 'provider', 'provider']);
    expect(owner.guidanceModules?.[0]?.guide).toEqual(mainGuide);
    await f.backend.generate(owner, f.run, f.hooks);
    expect(f.runtime.start).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.runtime.start).mock.calls[0]?.[0].historyView).toBeUndefined();
    expect(f.runtime.start).toHaveBeenCalledWith(expect.objectContaining({
      taskKind: 'repository-implementation', writeFiles: ['src/Main.java', 'src/Provider.java', 'src/Support.java'],
      repositoryGuides: [
        expect.objectContaining({ moduleId: 'main', sourceFiles: ['src/Main.java'], status: 'available', markdown: mainGuide!.markdown,
          sources: expect.arrayContaining([expect.objectContaining({ repositoryId: 'history-main', analysisRevision: 'r-primary' })]) }),
        expect.objectContaining({ moduleId: 'provider', sourceFiles: ['src/Provider.java'], status: 'available', markdown: 'Provider adaptation after retry.' }),
        expect.objectContaining({ moduleId: 'support', sourceFiles: ['src/Support.java'], status: 'no-reference' }),
      ],
    }));
  } finally {
    firstBatch = false;
    for (const [moduleId, resolve] of gates) resolve({ moduleId, status: 'failed', markdown: 'Test cleanup.' });
    await pending?.catch(() => {});
    await f.backend.close();
  }
});

it('forwards the IDE model credential to Codex without persisting it in the generated configuration', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', '');
  const f = await fixture({ isolatedHome: true });
  let codexHome: string | undefined;
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    const options = f.drivers.runtime.mock.calls[0]![0];
    codexHome = options.codexHome;
    expect(options.environment).toMatchObject({ DEEPSEEK_API_KEY: 'test-key', ELECTRON_RUN_AS_NODE: '1' });
    const config = await readFile(path.join(codexHome, 'config.toml'), 'utf8');
    expect(config).toContain('env_key = "DEEPSEEK_API_KEY"');
    expect(config).toContain('model = "enterprise-model"');
    expect(config).not.toContain('test-key');
  } finally {
    await f.backend.close();
    vi.unstubAllEnvs();
  }
  await expect(readFile(path.join(codexHome!, 'config.toml'))).rejects.toThrow();
});

it('passes public requirements and protocol to Codex, repairs production defects with the same Translator, then proactively integrates', async () => {
  const f = await fixture();
  f.drivers.verify.mockResolvedValueOnce({ disposition: 'production-defect', mode: 'requirement', attempts: [],
    result: { status: 'failure', reason: 'test-failed', issue: { kind: 'translation', description: 'expected 42, got 0' }, functions: [] } });
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    expect(f.drivers.plan.mock.calls[0]![0]).toMatchObject({ requirement: f.run.requirement, taskIdentity: f.run.id });
    await f.backend.generate(f.module, f.run, f.hooks);
    expect(f.runtime.start).toHaveBeenCalledWith(expect.objectContaining({ translationMode: 'direct-translator', moduleProtocol: expect.any(Object), spec: expect.stringContaining(f.run.requirement) }));
    expect(f.runtime.repairAfterVerification).toHaveBeenCalledWith('module-run', expect.objectContaining({ attempt: 1, issue: expect.objectContaining({ kind: 'translation' }) }));
    expect(f.module.moduleVerification?.disposition).toBe('verified');
    const verificationRoot = f.drivers.verify.mock.calls[0]![0].root;
    const selectedPython = f.drivers.verify.mock.calls[0]![0].pythonInterpreter;
    expect(selectedPython).toEqual(expect.stringContaining('chosen-python'));
    expect(verificationRoot).not.toBe(f.run.outputRoot);
    await writeFile(path.join(verificationRoot, 'generated.test.js'), 'verifier-owned test');
    await expect(readFile(path.join(f.run.outputRoot!, 'generated.test.js'))).rejects.toThrow();
    await writeFile(path.join(f.run.outputRoot!, 'src/Main.java'), 'public class Main { public int value() { return 42; } }');
    await writeFile(path.join(f.run.outputRoot!, 'src/Provider.java'), 'class Provider {}');
    await writeFile(path.join(f.run.outputRoot!, 'src/Unpinned.java'), 'class Unpinned {}');
    await mkdir(path.join(f.run.outputRoot!, '.grading'));
    await writeFile(path.join(f.run.outputRoot!, '.grading/Oracle.java'), 'class Oracle {}');
    f.run.checkpoint = { sourceHash: 'before-integration', files: { 'src/Provider.java': 'pinned', '.grading/Oracle.java': 'pinned' } };
    const integration = { ...f.module, id: 'pipeline-integration', taskKind: 'project-integration' as const };
    await f.backend.generate(integration, f.run, f.hooks);
    expect(f.runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({ taskKind: 'project-integration', globalProtocol: expect.any(Object), spec: expect.stringContaining(f.run.requirement) }));
    const { workspaceFiles, writeFiles } = (f.runtime.start as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0];
    expect(workspaceFiles).toContain('src/Provider.java');
    expect(workspaceFiles).not.toContain('src/Unpinned.java');
    expect(workspaceFiles).not.toContain('.grading/Oracle.java');
    expect(writeFiles).toEqual(['src/Main.java']);
    const final = await f.backend.verifyFinal(f.run, 'final-bytes', f.controller.signal, () => {});
    expect(final[0]?.moduleVerification?.sourceHash).toBe('final-bytes');
    expect(f.drivers.verify.mock.calls.at(-1)![0].pythonInterpreter).toBe(selectedPython);
    expect(f.drivers.verify.mock.calls.at(-1)![0].root).toBe(verificationRoot);
    expect(await readFile(path.join(verificationRoot, 'src/Main.java'), 'utf8')).toContain('return 42');
    expect(await readFile(path.join(verificationRoot, 'generated.test.js'), 'utf8')).toContain('verifier-owned');
    expect(f.drivers.verify).toHaveBeenCalledTimes(3);
    expect(await readFile(path.join(f.root, 'global-protocol.json'), 'utf8')).not.toContain('test-key');
  } finally { await f.backend.close(); }
});

it('keeps request-scoped automatic multi-reference selections and refuses a silent ranking fallback', async () => {
  const f = await fixture();
  const candidates = [{ id: 'second' }, { id: 'first' }] as SearchCandidate[];
  f.search.mockImplementationOnce(async (_request, signal, reranker) => {
    await reranker.rank('requirement', ['first', 'second'], signal); return candidates;
  });
  const input = { repositoryId: 'target', projectId: 'project', requirement: 'public need', topK: 1 };
  expect(await f.backend.search(f.module, input, f.controller.signal)).toEqual(candidates);
  expect(f.module.selectedCandidateIds).toEqual(['second', 'first']);
  expect(f.module.referenceSelection?.selected).toHaveLength(2);
  f.search.mockResolvedValueOnce(candidates);
  await expect(f.backend.search(f.module, input, f.controller.signal)).rejects.toThrow('自动参考选择');
});

it('honors a reviewed empty selection when ranked candidates exist, even after a stale single-choice checkpoint', async () => {
  const f = await fixture();
  const { localFetch } = await import('./local-fetch');
  vi.mocked(localFetch).mockResolvedValueOnce(new Response(JSON.stringify({
    order: ['c0'], selection: { selected: [], missingResponsibilities: ['currency rounding'] },
  })));
  f.search.mockImplementationOnce(async (_request, signal, reranker) => {
    await reranker.rank('currency rounding', ['format a label'], signal);
    return [{ id: 'label-formatter' }] as SearchCandidate[];
  });
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    f.module.candidates = await f.backend.search(f.module, { repositoryId: 'target', projectId: 'project', requirement: f.run.requirement, topK: 1 }, f.controller.signal);
    f.module.selectedCandidateId = 'label-formatter';
    await f.backend.generate(f.module, f.run, f.hooks);
    expect(f.history).not.toHaveBeenCalled();
    expect(f.runtime.start).toHaveBeenCalledWith(expect.objectContaining({ translationMode: 'direct-translator', spec: expect.stringContaining('currency rounding') }));
  } finally { await f.backend.close(); }
});

it('restores protocol metadata without rerunning the Integration Plan agent and persists scope before starting Codex', async () => {
  const f = await fixture();
  await writeFile(path.join(f.root, 'global-protocol.json'), JSON.stringify({ ...emptyGlobalProtocol(), invariants: [
    { id: 'existing-rule', rule: 'value must be 42', source: 'requirement', status: 'fixed', scope: ['main'] },
  ] }));
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {}, true);
    expect(f.drivers.plan).not.toHaveBeenCalled();
    let scopeRecorded = false;
    const start = f.runtime.start;
    f.runtime.start = request => { expect(scopeRecorded).toBe(true); return start(request); };
    await f.backend.generate(f.module, f.run, { ...f.hooks, onCheckpoint: async () => {
      expect(f.module.authorizedFiles).toEqual(['src/Main.java']); scopeRecorded = true;
    } });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ moduleProtocol: expect.objectContaining({ invariants: [expect.objectContaining({ rule: 'value must be 42' })] }) }));
  } finally { await f.backend.close(); }
});

it('rebuilds a completed module history view at its pinned revision when final verification resumes after restart', async () => {
  const f = await fixture();
  const historyRoot = path.join(f.root, 'restored-history'); await mkdir(historyRoot);
  const view: WorkspaceHistoryView = { root: historyRoot, files: ['Legacy.java'], repositoryId: 'history', analysisRevision: 'pinned-r1', projectId: 'legacy', moduleId: 'legacy', manifestHash: 'hash' };
  f.history.mockResolvedValue(view);
  f.module.status = 'completed'; f.module.selectedCandidateIds = ['candidate'];
  f.module.candidates = [{ id: 'candidate', language: 'Java', path: 'Legacy.java', sourceModule: {
    repositoryId: view.repositoryId, analysisRevision: view.analysisRevision, projectId: view.projectId, moduleId: view.moduleId, name: 'Legacy', sourceFiles: view.files,
  } }] as SearchCandidate[];
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {}, true);
    await f.backend.verifyFinal(f.run, 'final-hash', f.controller.signal, () => {});
    expect(f.runtime.start).not.toHaveBeenCalled();
    expect(f.history).toHaveBeenCalledWith(expect.objectContaining({ candidates: [expect.objectContaining({ analysisRevision: 'pinned-r1', moduleId: 'legacy' })] }));
    expect(f.drivers.verify).toHaveBeenCalledWith(expect.objectContaining({ historyView: view }));
  } finally { await f.backend.close(); }
});

it('retains immutable failing-test artifacts across cleanup and restores them into a new verifier clone', async () => {
  const f = await fixture(); let oldRoot = '';
  f.drivers.verify.mockImplementationOnce(async input => {
    oldRoot = input.root;
    const evidence = path.join(input.root, '.forexplore', 'translation-verifier-evidence');
    await mkdir(evidence, { recursive: true }); await writeFile(path.join(evidence, 'original.txt'), 'immutable original assertion');
    return verified();
  });
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    await f.backend.close();
    await expect(readFile(path.join(oldRoot, '.forexplore/translation-verifier-evidence/original.txt'))).rejects.toThrow();
    await f.backend.prepare(f.run, f.controller.signal, () => {}, true);
    f.drivers.verify.mockImplementationOnce(async input => {
      expect(input.root).not.toBe(oldRoot);
      expect(await readFile(path.join(input.root, '.forexplore/translation-verifier-evidence/original.txt'), 'utf8')).toBe('immutable original assertion');
      return verified();
    });
    await f.backend.verifyFinal(f.run, 'new-source-hash', f.controller.signal, () => {});
  } finally { await f.backend.close(); }
});

it('does not send environment failures to the Translator and propagates cancellation through the verifier', async () => {
  const f = await fixture();
  f.drivers.verify.mockResolvedValueOnce({ disposition: 'test-environment', mode: 'requirement', attempts: [],
    result: { status: 'failure', reason: 'test-environment-failure', issue: { kind: 'environment', description: 'SDK unavailable' }, functions: [] } });
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    expect(f.runtime.repairAfterVerification).not.toHaveBeenCalled();
    f.drivers.verify.mockImplementationOnce(async (...args: unknown[]) => {
      const input = args[0] as { signal: AbortSignal };
      f.controller.abort(new Error('cancelled by user')); input.signal.throwIfAborted(); return verified();
    });
    await expect(f.backend.generate(f.module, f.run, f.hooks)).rejects.toThrow('cancelled by user');
    expect(f.runtime.cancel).toHaveBeenCalledWith('module-run');
    expect(f.runtime.shutdown).toHaveBeenCalledTimes(2);
  } finally { await f.backend.close(); }
});

it('defers exhausted verification until the source or test conditions change', async () => {
  const f = await fixture();
  f.drivers.verify.mockResolvedValue({ disposition: 'agent-uncertain', mode: 'requirement', attempts: [],
    result: { status: 'failure', reason: 'agent-timeout', functions: [] } });
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    expect(f.drivers.verify).toHaveBeenCalledTimes(1);
    expect(f.runtime.repairAfterVerification).not.toHaveBeenCalled();
  } finally { await f.backend.close(); }
});

it.each(['fixed', 'load-error', 'wrong-failure', 'stale', 'still-failing', 'lost-pass', 'retry'] as const)('checks fixed assertion IDs and earlier passes on repair replay (%s)', async scenario => {
  const f = await fixture(), file = 'src/Main.java', id = f.module.id;
  const directory = retainedTestDirectory(id), runner = directory+'/run.cjs', testRoot = directory+'/tests', test = testRoot+'/rounding.cjs';
  const bytes = new Map([[runner, "require('./tests/rounding.cjs');"], [test, `
    const fs = require('node:fs'), path = require('node:path');
    const scenario = ${JSON.stringify(scenario)}, fixed = fs.readFileSync('src/Main.java','utf8').includes('return 42');
    const report = path.resolve(__dirname, '../results/tests.json');
    fs.mkdirSync(path.dirname(report), {recursive: true});
    if (scenario === 'stale') process.exit(1);
    const assertionResults = [{fullName: scenario === 'wrong-failure' ? 'unrelated' : 'rounds correctly',
      status: !fixed || scenario === 'still-failing' ? 'failed' : 'passed'}];
    if (!(scenario === 'lost-pass' && fixed)) assertionResults.push({fullName:'keeps sign',status:'passed'});
    fs.writeFileSync(report,JSON.stringify({numRuntimeErrorTestSuites: scenario==='load-error'?1:0, testResults:[{name:__filename,assertionResults}]}));
    process.exitCode = fixed && scenario !== 'retry' ? 0 : Number(assertionResults.some(test => test.status === 'failed'));
  `]]);
  const suite: RetainedTestSuite = { schemaVersion: 1, id, directory, framework: 'vitest', testRoots: [testRoot], testPaths: [test],
    files: [...bytes].map(([path, body]) => ({path, sha256:createHash('sha256').update(body).digest('hex')})), status: 'failed', command: 'node '+runner };
  const facts: VerificationTestEvidence = { runs: [], revisions: [], failures: [{ id: 'round', runId: 'first-run', testId: 'C:/prior-verifier/'+test+'#rounds correctly',
    message: 'expected 42', versions: [], status: 'unresolved' }] };
  f.drivers.verify.mockImplementationOnce(async input => {
    await mkdir(path.join(input.root, testRoot), {recursive: true});
    for (const [name, body] of bytes) await writeFile(path.join(input.root, name), body);
    if (scenario === 'stale') {
      await mkdir(path.join(input.root, directory, 'results'), {recursive:true});
      await writeFile(path.join(input.root, directory, 'results/tests.json'), JSON.stringify({testResults:[{name:path.join(input.root,test),assertionResults:[{fullName:'rounds correctly',status:'failed'}]}]}));
    }
    await writeFile(path.join(input.root, directory, 'manifest.json'), JSON.stringify(suite));
    await writeFile(path.join(input.root, '.recast-tests/run.cjs'), RETAINED_TEST_RUNNER);
    await writeFile(path.join(input.root, '.recast-tests/README.md'), RETAINED_TEST_README);
    await input.retainTests!.onUpdate!(input.root, suite, facts);
    return { disposition: 'production-defect', mode: 'requirement', attempts: [], result: { status: 'failure', reason: 'test-failed',
      issue: { kind: 'translation', description: 'expected 42', sourcePath: file }, functions: [], testEvidence: facts } };
  });
  const repair = f.runtime.repairAfterVerification;
  let repairs = 0;
  f.runtime.repairAfterVerification = (runId, feedback) => {
    repairs++;
    if (scenario !== 'retry' || repairs > 1) require('node:fs').writeFileSync(path.join(f.run.outputRoot!, file), 'public class Main { public int value() { return 42; } }');
    return repair(runId, feedback);
  };
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    if (scenario === 'fixed' || scenario === 'retry') {
      expect(repairs).toBe(scenario === 'fixed' ? 1 : 2);
      expect(f.module.repairReplays?.at(-1)).toMatchObject({before:{success:false, cases:{failed:[test+'#rounds correctly']}},
        after:{success:true, cases:{passed:[test+'#rounds correctly',test+'#keeps sign']}}, tests:[test+'#rounds correctly']});
      expect(f.module.moduleVerification?.disposition).toBe('verified');
    } else {
      expect(repairs).toBe(['lost-pass','still-failing'].includes(scenario) ? 1 : 0);
      expect(f.module.moduleVerification?.disposition).toBe('agent-uncertain');
      expect(f.module.repairReplays?.at(-1)?.after?.success).not.toBe(true);
    }
  } finally { await f.backend.close(); }
});

it.runIf(process.env.RECAST_TEST_VERIFIER_PYTHON)('replays actual pytest failure and passing neighbor on both sides of a repair', async () => {
  const f = await fixture({ pythonInterpreter: process.env.PYTHON_COMMAND });
  const file = 'rounding.py', source = path.join(f.run.outputRoot!, file);
  await writeFile(source, 'def rounded(value):\n    return 0\n');
  f.module.target = {...f.module.target, path:file, language:'Python', module:{sourceFiles:[file], coreApis:['rounded'], dependsOn:[]}};
  f.drivers.verify.mockImplementationOnce(async input => {
    const directory = retainedTestDirectory(f.module.id), tests = directory + '/tests', name = tests + '/test_rounding.py';
    const report = directory + '/results/tests.xml', runner = directory + '/run.cjs';
    const bytes = new Map([[runner, `const r=require('node:child_process').spawnSync(process.env.PYTHON_COMMAND,['-m','pytest',${JSON.stringify(name)},'--junitxml='+${JSON.stringify(report)}],{stdio:'inherit'});process.exitCode=r.status??1;`],
      [name, 'from rounding import rounded\ndef test_positive():\n    assert rounded(10)==10\ndef test_zero():\n    assert rounded(0)==0\n']]);
    await mkdir(path.join(input.root,tests),{recursive:true});
    for (const [name, body] of bytes) await writeFile(path.join(input.root,name),body);
    expect(() => execFileSync(process.execPath,[runner],{cwd:input.root,stdio:'pipe'})).toThrow();
    const observed = parseJUnitTestCases(await readFile(path.join(input.root,report),'utf8'));
    expect(observed.map(item => item.status)).toEqual(['failed','passed']);
    const facts: VerificationTestEvidence = {runs:[],revisions:[],failures:[{id:'positive',runId:'observation',
      testId:observed[0]!.id, message:'expected 10',versions:[],status:'unresolved'}]};
    const suite: RetainedTestSuite = {schemaVersion:1,id:f.module.id,directory,framework:'pytest',testRoots:[tests],testPaths:[name],
      files:[...bytes].map(([path,body]) => ({path,sha256:createHash('sha256').update(body).digest('hex')})),status:'failed',command:'node '+runner};
    await writeFile(path.join(input.root, directory, 'manifest.json'), JSON.stringify(suite));
    await writeFile(path.join(input.root, '.recast-tests/run.cjs'), RETAINED_TEST_RUNNER);
    await writeFile(path.join(input.root, '.recast-tests/README.md'), RETAINED_TEST_README);
    await input.retainTests!.onUpdate!(input.root, suite, facts);
    return {disposition:'production-defect',mode:'requirement',attempts:[],result:{status:'failure',reason:'test-failed',
      issue:{kind:'translation',description:'expected 10',sourcePath:file},functions:[],testEvidence:facts}};
  });
  const repair = f.runtime.repairAfterVerification;
  f.runtime.repairAfterVerification = (runId, feedback) => {
    require('node:fs').writeFileSync(source, 'def rounded(value):\n    return value\n');
    return repair(runId, feedback);
  };
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    expect(f.module.repairReplays).toMatchObject([{before:{cases:{failed:[expect.stringMatching(/#test_positive$/)],passed:[expect.stringMatching(/#test_zero$/)]}},
      after:{success:true,cases:{failed:[],passed:[expect.stringMatching(/#test_positive$/),expect.stringMatching(/#test_zero$/)]}}}]);
  } finally { await f.backend.close(); }
}, 30_000);

it('assigns a reproduced cross-module issue to the owner of the source path', async () => {
  const f = await fixture();
  const owner = { ...structuredClone(f.module), id: 'money', name: 'Money', status: 'pending' as const };
  owner.target.path = 'src/Money.java'; owner.target.module!.sourceFiles = [owner.target.path];
  f.run.modules.push(owner);
  await writeFile(path.join(f.run.outputRoot!, owner.target.path), 'public class Money {}');
  f.drivers.verify.mockResolvedValueOnce({ disposition: 'production-defect', mode: 'requirement', attempts: [],
    result: { status: 'failure', reason: 'test-failed', issue: { kind: 'translation', description: 'Currency rounding rejected', sourcePath: owner.target.path }, functions: [] } });
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await f.backend.generate(f.module, f.run, f.hooks);
    expect(f.runtime.repairAfterVerification).not.toHaveBeenCalled();
    await f.backend.generate(owner, f.run, f.hooks);
    expect(f.runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({ spec: expect.stringContaining('Currency rounding rejected') }));
  } finally { await f.backend.close(); }
});

it('restores unresolved failure facts after an interrupted verifier never returned a module result', async () => {
  const f = await fixture();
  const facts: VerificationTestEvidence = { runs: [], revisions: [], failures: [{ id: 'executed-failure', runId: 'original-run', testId: 'must-double', message: 'expected 42', versions: [], status: 'unresolved' }] };
  f.drivers.verify.mockImplementationOnce(async input => {
    const directory = retainedTestDirectory(input.module.id), runner = `${directory}/run.cjs`, content = 'process.exitCode=1;';
    await mkdir(path.join(input.root, directory, 'tests'), { recursive: true });
    await writeFile(path.join(input.root, runner), content);
    const suite: RetainedTestSuite = { schemaVersion: 1, id: input.module.id, directory, framework: 'maven', testRoots: [`${directory}/tests`], testPaths: [],
      files: [{ path: runner, sha256: createHash('sha256').update(content).digest('hex') }], status: 'failed', command: `node ${runner}` };
    await writeFile(path.join(input.root, directory, 'manifest.json'), JSON.stringify(suite));
    await writeFile(path.join(input.root, '.recast-tests/run.cjs'), RETAINED_TEST_RUNNER); await writeFile(path.join(input.root, '.recast-tests/README.md'), RETAINED_TEST_README);
    await input.retainTests!.onUpdate!(input.root, suite, facts);
    throw new Error('interrupted before terminal result');
  });
  try {
    await f.backend.prepare(f.run, f.controller.signal, () => {});
    await expect(f.backend.generate(f.module, f.run, f.hooks)).rejects.toThrow('interrupted before terminal result');
    expect(f.module.moduleVerification).toBeUndefined();
    await f.backend.close(); await f.backend.prepare(f.run, f.controller.signal, () => {}, true);
    f.drivers.verify.mockImplementationOnce(async input => { expect(input.testEvidence).toEqual(facts); return verified(); });
    await f.backend.verifyFinal(f.run, 'final-source', f.controller.signal, () => {});
  } finally { await f.backend.close(); }
});
