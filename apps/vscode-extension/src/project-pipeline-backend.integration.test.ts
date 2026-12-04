// @vitest-environment node
import { describe, beforeAll, afterAll, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { emptyGlobalProtocol, type SearchCandidate, type WorkspaceTranslationRun } from '@forexplore/contracts';
import { ProjectPipeline } from './project-pipeline';
import { ProjectPipelineFiles } from './project-pipeline-files';
import { proposeProjectDefectRepair } from './project-defect-repair-backend';
import { planProjectWorkflow, planVerificationBatches } from './project-repository-workflow';
import type { CodexRuntime, ProjectPipelineBackend as Backend } from './project-pipeline-backend';
import type { ProjectDefectPhase, ProjectPipelineModule, ProjectPipelineRun } from './project-pipeline-types';
import { TranslationWorkspaceFiles } from '../../../services/adaptation-service/src/workspace-translation-files';
import { retainedGitAttributes, retainedTestDirectory, RETAINED_TEST_README, RETAINED_TEST_RUNNER } from '../../../services/translation-verifier/src/host/test-artifacts';
import type { ContractTestDraft, RetainedTestSuite } from '../../../services/translation-verifier/src/types';
import type { ContractTestDraftInput } from './project-contract-test-draft';
import type { PipelineModuleVerification } from './project-module-verifier';

async function bundlePipeline(root: string) {
  const require = createRequire(import.meta.url);
  const nativeRequire = createRequire(path.resolve(import.meta.dirname, '../../../services/code-indexer/package.json'));
  const backendPath = path.join(import.meta.dirname, 'project-pipeline-backend.ts');
  const runtimePath = path.resolve(import.meta.dirname, '../../../services/adaptation-service/src/codex-workspace-translation-runtime.ts');
  const compilerPath = path.resolve(import.meta.dirname, '../../../services/adaptation-service/src/workspace-compiler.ts');
  const bundle = path.join(root, 'pipeline.cjs');
  await build({ stdin: { contents: `export { ProjectPipelineBackend } from ${JSON.stringify(backendPath)}; export { CodexWorkspaceTranslationRuntime } from ${JSON.stringify(runtimePath)}; export { compileWorkspace } from ${JSON.stringify(compilerPath)};`, resolveDir: import.meta.dirname },
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', plugins: [{ name: 'native-grammars', setup(build) {
      build.onResolve({ filter: /^(tree-sitter|@tree-sitter-grammars)/ }, args => ({ path: nativeRequire.resolve(args.path), external: true }));
    } }] });
  return require(bundle) as { ProjectPipelineBackend: typeof Backend; CodexWorkspaceTranslationRuntime: new (options: unknown) => CodexRuntime;
    compileWorkspace: typeof import('../../../services/adaptation-service/src/workspace-compiler').compileWorkspace };
}

it.each([false, true])('packages the adapter and runs real Codex staging, compiler, proactive Integration and isolated Git delivery (history: %s)', async withHistory => {
  const root = await mkdtemp(path.join(tmpdir(), 'recast-codex-pipeline-'));
  let backend: Backend | undefined;
  try {
    const packaged = await bundlePipeline(root);
    const source = path.join(root, 'source'); await mkdir(source); await mkdir(path.join(source, 'src'));
    const skeleton = 'export function answer() { return 0; }\n';
    await writeFile(path.join(source, 'src/main.mjs'), skeleton);
    await writeFile(path.join(source, 'package.json'), '{"name":"fixture","type":"module"}');
    const cli = path.join(root, 'codex-fixture.mjs');
    await writeFile(cli, `import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const prompt = readFileSync(0, 'utf8');
const integration = existsSync('CODEX_INTEGRATION_SCHEMA.json');
if (!prompt.includes('answer must return 42')) throw new Error('lost public requirement');
if (existsSync('history-view/source/Legacy.java')) {
  if (!readFileSync('history-view/source/Legacy.java', 'utf8').includes('return 42')) throw new Error('history source was not staged');
  if (!readFileSync('history-view/manifest.json', 'utf8').includes('legacy-module')) throw new Error('history manifest was not staged');
}
if (existsSync('history-view/source/Legacy.java') && !integration &&
    !existsSync('CODEX_IMPLEMENTATION_PLAN.md') && !existsSync('CODEX_IMPLEMENTATION_PLAN.json')) {
  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], 'Implement answer from Legacy.java.');
  process.exit(0);
}
writeFileSync('target/src/main.mjs', 'export function answer() { return 42; }\\n');
if (integration) {
  writeFileSync('target/src/extra.mjs', 'export const integrated = true;\\n');
  mkdirSync('.agent-tmp/integration-checks', { recursive: true });
  writeFileSync('.agent-tmp/integration-checks/execution.log', 'fixture check executed');
}
writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], 'Implementation finished.');
`);
    const command = { executable: process.execPath, args: ['--check', 'src/main.mjs'] };
    // VS Code's globalStorage URI uses a lowercase drive; async realpath used
    // by the history producer returns an uppercase drive on Windows.
    const storage = path.join(root, 'storage');
    const files = new ProjectPipelineFiles(process.platform === 'win32' ? storage.replace(/^[A-Z]:/, drive => drive.toLowerCase()) : storage);
    const candidate: SearchCandidate = { id: 'reference', kind: 'module', repository: 'History', language: 'Java', path: 'Legacy.java',
      preview: 'int answer() { return 42; }', dependencies: [], title: 'Legacy', license: 'MIT', signature: 'answer()', summary: 'Legacy answer',
      compatibility: [], risks: [], score: { overall: 1, semantic: 1, symbol: 1, contract: 1 }, sourceModule: {
        repositoryId: 'history', analysisRevision: 'r1', projectId: 'legacy', projectPath: '', moduleId: 'legacy-module', name: 'Legacy',
        sourceFiles: ['Legacy.java'], coreApis: ['answer()'] } };
    const unit: ProjectPipelineModule = { id: 'answer', name: 'Answer', dependsOn: [], status: 'pending', candidates: [],
      target: { id: 'answer', name: 'Answer', kind: 'module', language: 'TypeScript', path: 'src/main.mjs', signature: 'answer()',
        module: { sourceFiles: ['src/main.mjs'], coreApis: ['answer'], dependsOn: [] } } };
    backend = new packaged.ProjectPipelineBackend({ codeIntelligence: { searchHistoricalImplementations: async () => [], createHistoryModulesView: async input => {
      const runId = randomUUID(), history = path.join(await realpath(input.workspaceRoot!), '.forexpore', 'history-views', runId);
      await mkdir(path.join(history, 'source'), { recursive: true });
      const content = 'class Legacy { int answer() { return 42; } }';
      const sha256 = createHash('sha256').update(content).digest('hex');
      const manifestHash = createHash('sha256').update(JSON.stringify([['Legacy.java', sha256]])).digest('hex');
      const identity = { repositoryId: 'history', analysisRevision: 'r1', projectId: 'legacy', moduleId: 'legacy-module', runId };
      await writeFile(path.join(history, 'source', 'Legacy.java'), content);
      await writeFile(path.join(history, 'manifest.json'), JSON.stringify({ ...identity, files: [{ path: 'Legacy.java', sha256 }] }));
      return { ...identity, root: history, files: ['Legacy.java'], manifestHash };
    } },
      endpoint: () => 'http://localhost:8788', ensureStarted: async () => {}, model: async () => ({ apiKey: 'fixture', model: 'fixture', apiBase: 'https://example.test/v1' }),
      compileCommand: () => command, protectedFiles: () => [], codexCommand: cli, codexHome: root,
    }, { runtime: options => new packaged.CodexWorkspaceTranslationRuntime(options), plan: async () => ({ protocol: emptyGlobalProtocol() }),
      // Only model judgments are deterministic; process, staging, compilation and delivery are real.
      verify: async input => {
        expect(await readFile(path.join(input.root, 'src/main.mjs'), 'utf8')).toContain('return 42');
        return { disposition: 'verified', mode: 'requirement', attempts: [] };
      } });
    let pipeline!: ProjectPipeline;
    pipeline = new ProjectPipeline({ proactiveIntegration: true,
      prepare: async (_input, signal) => ({ projectName: 'Fixture', analysisRevision: 'r1', analysisHash: 'hash', modules: [unit], ...await files.snapshot(source, pipeline.current!.id, signal) }),
      initialize: (run, signal, log) => backend!.prepare(run, signal, log), search: (module, input, signal) => {
        if (withHistory) { module.selectedCandidateIds = [candidate.id]; return Promise.resolve([candidate]); }
        return backend!.search(module, input, signal);
      },
      generate: (module, run, hooks) => backend!.generate(module, run, hooks), finish: () => backend!.close(),
      validate: async (run, signal) => {
        await files.assertWriteScope(run); const compilation = await packaged.compileWorkspace(run.outputRoot!, command, signal);
        const sourceHash = await files.sourceHash(run);
        const modules = (await backend!.verifyFinal(run, sourceHash, signal, () => {})).map(module => ({ id: module.id, verification: module.moduleVerification! }));
        return { compilation, sourceHash, coverage: null, protectedFilesUnchanged: true, modules };
      },
      sourceHash: run => files.sourceHash(run), publish: (run, signal) => files.publish(run, signal), save: run => files.save(run), changed: () => {},
    });
    pipeline.start({ repositoryId: 'target', projectId: 'fixture', requirement: 'answer must return 42', topK: 4 });
    await pipeline.idle(); const result = pipeline.current!;
    expect(result.error).toBeUndefined(); expect(result.status).toBe('completed'); expect(result.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(result.modules.map(module => module.translation?.agent?.kind)).toEqual(['codex', 'codex']);
    if (withHistory) {
      expect(result.modules[0]?.translation?.agent?.stages?.map(stage => stage.stage)).toEqual(['analyzer', 'translator']);
      expect(result.modules[0]?.translation?.agent?.historyView?.files).toBe(1);
    }
    // The module already satisfies the only public requirement. An unrelated
    // source file and an agent-written execution log do not establish a fix.
    await expect(readFile(path.join(result.outputRoot!, 'src/extra.mjs'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(result.outputRoot!, 'src/main.mjs'), 'utf8')).toContain('return 42');
    expect(await readFile(path.join(source, 'src/main.mjs'), 'utf8')).toBe(skeleton);
    expect(await readFile(path.join(files.directory(result.id), 'acceptance-report.md'), 'utf8')).toContain('fixture check executed');
  } finally { await backend?.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

describe('parallel contract draft lifecycle through the packaged backend', () => {
  let directory: string, packaged: Awaited<ReturnType<typeof bundlePipeline>>;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'recast-draft-lifecycle-'));
    packaged = await bundlePipeline(directory);
  });
  afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

  const result: ContractTestDraft = { framework: 'pytest',
    files: [{ name: 'test_price.py', content: 'from price import total\ndef test_pair():\n    assert total(2) == 6' }],
    scenarios: [{ input: 'total(2)', expected: '6', requirementQuote: 'Each seat costs 3.' }] };

  async function fixture(draft: (input: ContractTestDraftInput) => Promise<ContractTestDraft>) {
    const storage = await mkdtemp(path.join(directory, 'run-'));
    const files = new ProjectPipelineFiles(storage), runId = randomUUID(), outputRoot = path.join(files.directory(runId), 'project');
    await mkdir(outputRoot, { recursive: true });
    await writeFile(path.join(outputRoot, 'price.py'), 'def total(n):\n    return 3 * n\n');
    const module: ProjectPipelineModule = { id: 'price', name: 'Seats', dependsOn: [], status: 'running', candidates: [],
      target: { id: 'price', name: 'Seats', kind: 'module', language: 'Python', path: 'price.py', signature: 'total(n)',
        module: { sourceFiles: ['price.py'], coreApis: ['total(n)'], dependsOn: [] } } };
    const run: ProjectPipelineRun = { id: runId, projectId: 'seats', projectName: 'Seat sales', repositoryId: 'skeleton',
      analysisRevision: 'r1', requirement: 'Each seat costs 3.', stage: 'generating', status: 'running', createdAt: '', updatedAt: '',
      acceptance: 'unverified', reportAvailable: false, modules: [module], events: [], outputRoot };
    const command = { executable: process.execPath, args: ['--version'] };
    const options: ConstructorParameters<typeof Backend>[0] = {
      codeIntelligence: { searchHistoricalImplementations: async () => [], createHistoryModulesView: async () => { throw new Error('Unexpected history'); } },
      model: async () => ({ apiKey: 'fixture', model: 'fixture', apiBase: 'https://example.test/v1' }),
      endpoint: () => 'http://localhost:8788', ensureStarted: async () => {}, protectedFiles: () => [], compileCommand: () => command, codexHome: storage,
    };
    const controller = new AbortController(), hooks = { signal: controller.signal, onRun: vi.fn(), onPlan: vi.fn(), onProgress: vi.fn(), onCheckpoint: () => files.save(run) };
    let current: WorkspaceTranslationRun, onStart: (() => void) | undefined;
    const runtime: CodexRuntime = {
      start: vi.fn(request => {
        current = { id: 'translation', workspaceRoot: outputRoot, request, status: 'translating', acceptance: 'compilation-only',
          completedSteps: [], changes: [], compilations: [], createdAt: '', updatedAt: '', modelTurns: 0 };
        onStart!();
        return current;
      }),
      get: () => current, repairAfterVerification: () => { throw new Error('Unexpected production repair'); },
      cancel: vi.fn(async () => { current.status = 'cancelled'; return current; }), shutdown: vi.fn(async () => {}),
    };
    const drivers = { draft: vi.fn(draft), plan: vi.fn(async () => ({ protocol: emptyGlobalProtocol() })),
      runtime: (opts: { onTranslatorStart?(): void }) => { onStart = opts.onTranslatorStart; return runtime; },
      verify: vi.fn(async (_input: Parameters<typeof import('./project-module-verifier').verifyPipelineModule>[0]): Promise<PipelineModuleVerification> =>
        ({ disposition: 'verified' as const, mode: 'requirement' as const, attempts: [] })) };
    const newBackend = () => new packaged.ProjectPipelineBackend(options, drivers);
    const backend = newBackend();
    await backend.prepare(run, controller.signal, () => {});
    function finishTranslation(status: 'failed' | 'completed') {
      current.status = status;
      current.compilations = [{ command, success: status === 'completed', startedAt: '', durationMs: 1,
        exitCode: status === 'completed' ? 0 : 1, output: '', diagnostics: [] }];
    }
    return { files, run, module, drivers, runtime, controller, hooks, backend, newBackend, finishTranslation };
  }

  it('continues with the regular verifier when the draft request fails', async () => {
    const f = await fixture(async () => { throw new Error('Draft provider unavailable'); });
    try {
      const run = f.backend.generate(f.module, f.run, f.hooks);
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledOnce());
      expect(f.drivers.verify).not.toHaveBeenCalled();
      f.finishTranslation('completed');
      expect((await run).status).toBe('completed');
      expect(f.drivers.verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ contractTestDraft: undefined }));
      expect(f.module.moduleVerification?.disposition).toBe('verified');
      expect(f.module.contractTestDraft).toBeUndefined();
    } finally { await f.backend.close(); }
  });

  it('authors from pinned public inputs during repository translation, then sends the same suite to frozen replay', async () => {
    const f = await fixture(async input => {
      expect(input.requirement).toContain('Publish the seat total at checkout.');
      expect(input.requirement).not.toContain('IMPLEMENTATION_ONLY');
      expect(input.repositorySuite).toBe(true);
      expect(input.target.module?.sourceFiles).toEqual(['price.py']);
      return result;
    });
    const output = f.run.outputRoot!;
    const requirement = path.join(output, 'requirements.md');
    const implementation = 'def total(n):\n    return n+n+n # IMPLEMENTATION_ONLY\n';
    f.run.configuration = { workflow: 'repository', compileCommand: { executable: process.execPath, args: ['--version'] } };
    f.module.verificationBatches = planVerificationBatches(f.module);
    await writeFile(requirement, 'Seats: Publish the seat total at checkout.');
    let backend = f.backend;
    try {
      const generated = f.backend.generate(f.module, f.run, f.hooks);
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledOnce());
      expect(f.drivers.verify).not.toHaveBeenCalled();
      await writeFile(path.join(output, 'price.py'), implementation);
      await writeFile(requirement, 'Seats: IMPLEMENTATION_ONLY');
      f.finishTranslation('completed');
      expect((await generated).status).toBe('completed');
      await f.files.save(f.run);
      await backend.close();
      backend = f.newBackend();
      const saved = await f.files.read(f.run.id);
      await backend.prepare(saved, f.controller.signal, () => {}, true);
      const [batch] = saved.modules[0]!.verificationBatches!;
      expect(batch?.contractTestDraft).toEqual(result);
      f.drivers.verify.mockImplementationOnce(async input => {
        expect(input.frozenContractTests).toBe(true);
        expect(input.contractTestDraft).toEqual(result);
        expect(input.contractPublicRequirement).toContain('Publish the seat total at checkout.');
        expect(input.contractPublicRequirement).not.toContain('IMPLEMENTATION_ONLY');
        expect(await readFile(path.join(input.root, 'price.py'), 'utf8')).toBe(implementation);
        return { disposition: 'verified', mode: 'requirement', attempts: [] };
      });
      await backend.verifyBatch(batch!, saved, f.controller.signal, () => {}, async () => {});
      expect(f.drivers.verify).toHaveBeenCalledOnce();
    } finally { await backend.close(); }
  });

  it('resumes an unfinished repository draft from the checkpointed public inputs', async () => {
    const f = await fixture(({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const output = f.run.outputRoot!;
    const docs = path.join(output, 'requirements.md'), config = path.join(output, 'pytest.ini');
    f.run.configuration = { workflow: 'repository', compileCommand: { executable: process.execPath, args: ['--version'] } };
    f.module.publicDeclarations = ['price.py · total · def total(n: int)'];
    f.module.verificationBatches = planVerificationBatches(f.module);
    await writeFile(docs, 'Preserve the original seat price.');
    await writeFile(config, '[pytest]\ntestpaths = original-tests\n');
    let backend = f.backend;
    try {
      const initial = backend.generate(f.module, f.run, f.hooks);
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledOnce());
      const saved = await f.files.read(f.run.id);
      const [batch] = saved.modules[0]!.verificationBatches!;
      expect(batch?.contractTestDraft).toBeUndefined();
      expect(batch?.publicDeclarations).toEqual(f.module.publicDeclarations);
      const before = f.drivers.draft.mock.calls[0]![0];
      expect(batch?.contractTestInput).toEqual({ requirement: before.requirement, framework: 'pytest', testRoot: before.testRoot,
        documentedCallBindings: before.documentedCallBindings });
      expect(before.requirement).toContain('Preserve the original seat price.');
      expect(before.testRoot).toContain('original-tests');
      await writeFile(docs, 'IMPLEMENTATION_ONLY');
      await writeFile(config, '[pytest]\ntestpaths = changed-tests\n');
      f.finishTranslation('failed');
      expect((await initial).status).toBe('failed');
      await backend.close();
      backend = f.newBackend();
      await backend.prepare(saved, f.controller.signal, () => {}, true);
      f.drivers.draft.mockImplementationOnce(async () => result);
      const resumed = backend.generate(saved.modules[0]!, saved, { ...f.hooks, onCheckpoint: () => f.files.save(saved) });
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledTimes(2));
      expect(f.drivers.draft.mock.calls[1]![0]).toMatchObject({
        ...batch?.contractTestInput, publicDeclarations: f.module.publicDeclarations, repositorySuite: true,
      });
      f.finishTranslation('completed');
      expect((await resumed).status).toBe('completed');
      expect(batch?.contractTestDraft).toEqual(result);
    } finally { await backend.close(); }
  });

  it('recovers a missing suite after the writer completes, using only the original contract and no second translation', async () => {
    const f = await fixture(async () => { throw new Error('draft interrupted'); });
    f.run.configuration = { workflow: 'repository', compileCommand: { executable: process.execPath, args: ['--version'] } };
    f.module.verificationBatches = planVerificationBatches(f.module);
    const docs = path.join(f.run.outputRoot!, 'requirements.md');
    await writeFile(docs, 'Publish the seat total at checkout.');
    try {
      const writing = f.backend.generate(f.module, f.run, f.hooks);
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledOnce());
      f.finishTranslation('completed');
      expect((await writing).status).toBe('completed');
      await writeFile(docs, 'IMPLEMENTATION_ONLY');
      const [batch] = f.module.verificationBatches!;
      expect(batch!.contractTestDraft).toBeUndefined();
      f.drivers.draft.mockImplementationOnce(async input => {
        expect(input.requirement).toContain('Publish the seat total at checkout.');
        expect(input.requirement).not.toContain('IMPLEMENTATION_ONLY');
        return result;
      });
      const checkpoint = vi.fn(async () => {
        expect(batch!.contractTestDraft).toEqual(result);
      });
      await f.backend.verifyBatch(batch!, f.run, f.controller.signal, () => {}, checkpoint);
      expect(checkpoint).toHaveBeenCalled();
      expect(f.drivers.verify).toHaveBeenCalledWith(expect.objectContaining({ contractTestDraft: result }));
      await f.backend.verifyBatch(batch!, f.run, f.controller.signal, () => {}, checkpoint);
      expect(f.drivers.draft).toHaveBeenCalledTimes(2);
      expect(f.runtime.start).toHaveBeenCalledTimes(1);
    } finally { await f.backend.close(); }
  });

  it.each(['failed', 'cancelled'] as const)('cancels a live drafting request on %s translation before any verification', async status => {
    const aborted = vi.fn();
    const f = await fixture(({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted(); reject(signal.reason); }, { once: true });
    }));
    try {
      const run = f.backend.generate(f.module, f.run, f.hooks);
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledOnce());
      if (status === 'failed') {
        f.finishTranslation('failed');
        expect((await run).status).toBe('failed');
      } else {
        const cancelled = expect(run).rejects.toThrow();
        f.controller.abort();
        await cancelled;
        expect(f.runtime.cancel).toHaveBeenCalledWith('translation');
      }
      expect(aborted).toHaveBeenCalledOnce();
      expect(f.drivers.verify).not.toHaveBeenCalled();
      expect(f.module.moduleVerification).toBeUndefined();
      expect(f.module.contractTestDraft).toBeUndefined();
    } finally { await f.backend.close(); }
  });

  it('defers the frozen draft until the real provider is available in the assembled project', async () => {
    const f = await fixture(async () => result);
    try {
      const provider: ProjectPipelineModule = { ...structuredClone(f.module), id: 'rate', name: 'Rates', status: 'pending',
        target: { ...f.module.target, id: 'rate', name: 'Rates', path: 'rate.py', signature: 'rate()',
          module: { sourceFiles: ['rate.py'], coreApis: ['rate()'], dependsOn: [] } } };
      f.run.modules.push(provider);
      f.module.generationPrerequisites = [provider.id];
      await writeFile(path.join(f.run.outputRoot!, 'price.py'), 'from rate import rate\ndef total(n):\n    return rate() * n\n');
      await writeFile(path.join(f.run.outputRoot!, 'rate.py'), 'def rate():\n    pass\n');
      const generating = f.backend.generate(f.module, f.run, f.hooks);
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledOnce());
      f.finishTranslation('completed');
      expect((await generating).status).toBe('completed');
      expect(f.module.contractTestDraft).toEqual(result);
      expect(f.drivers.verify.mock.calls.map(([input]) => input.contractTestDraft)).toEqual([undefined]);

      provider.status = 'completed';
      f.module.status = 'completed';
      const implementation = 'def rate():\n    return 3\n';
      await writeFile(path.join(f.run.outputRoot!, 'rate.py'), implementation);
      const checked = await f.backend.verifyFinal(f.run, 'assembled', f.controller.signal, () => {}, f.module.id);
      expect(checked.map(module => module.id)).toEqual([f.module.id]);
      expect(f.drivers.verify.mock.calls.map(([input]) => input.contractTestDraft)).toEqual([undefined, result]);
      const finalInput = f.drivers.verify.mock.calls[1]![0];
      expect(await readFile(path.join(finalInput.root, 'rate.py'), 'utf8')).toBe(implementation);
      expect(f.drivers.draft).toHaveBeenCalledOnce();
    } finally { await f.backend.close(); }
  });

  it('checkpoints the draft before a verifier interruption and reuses its exact content after restart', async () => {
    const f = await fixture(async () => result);
    let next: Backend | undefined;
    try {
      f.drivers.verify.mockRejectedValueOnce(new Error('Simulated verifier interruption'));
      const interrupted = expect(f.backend.generate(f.module, f.run, f.hooks)).rejects.toThrow('Simulated verifier interruption');
      await vi.waitFor(() => expect(f.drivers.draft).toHaveBeenCalledOnce());
      f.finishTranslation('completed');
      await interrupted;
      await f.backend.close();
      const saved = await f.files.read(f.run.id), module = saved.modules[0]!;
      expect(module.contractTestDraft).toEqual(result);
      next = f.newBackend();
      await next.prepare(saved, f.controller.signal, () => {}, true);
      const resumed = next.generate(module, saved, { ...f.hooks, onCheckpoint: () => f.files.save(saved) });
      await vi.waitFor(() => expect(f.runtime.start).toHaveBeenCalledTimes(2));
      f.finishTranslation('completed');
      await resumed;
      await next.verifyFinal(saved, 'final-bytes', f.controller.signal, () => {});
      expect(f.drivers.draft).toHaveBeenCalledOnce();
      expect(f.drivers.verify.mock.calls.map(([input]) => input.contractTestDraft)).toEqual([result, result, result]);
    } finally { await next?.close(); await f.backend.close(); }
  });
});

describe('project defects reach a writable Translator session', () => {
  let directory: string, packaged: Awaited<ReturnType<typeof bundlePipeline>>;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'rd-'));
    packaged = await bundlePipeline(directory);
  });
  afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

  const wrong = 'export const factor = n => n === 2 ? 2 : 3;\n';
  const rates = "import { factor } from './factor.mjs';\nexport const quote = n => n * factor(n);\n";
  const sessionId = 'abcde123-abcd-abcd-abcd-123456789abc';
  const verifierBudget = { maxDurationMs: 60 * 60_000, maxFeedbackRounds: 12 };
  const requirement = 'Invoice totals are three times the quantity. The rate is 3 for every quantity.';
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const verified = { disposition: 'verified' as const, mode: 'requirement' as const, attempts: [] };

  async function fixture(phase: ProjectDefectPhase, mode: 'fix' | 'regress' | 'fixed-regression' | 'environment' | 'recovery' | 'clean' = 'fix') {
    const root = await mkdtemp(path.join(directory, 't-'));
    const source = path.join(root, 'src'), storage = path.join(root, 's');
    await mkdir(source);
    await writeFile(path.join(source, 'factor.mjs'), mode === 'clean' ? 'export const factor = () => 3;\n' : wrong);
    await writeFile(path.join(source, 'rates.mjs'), rates);
    await writeFile(path.join(source, 'invoice.mjs'), "export { quote as total } from './rates.mjs';\n");
    await writeFile(path.join(source, 'private.cjs'), `import('./invoice.mjs').then(({ total }) => require('node:assert/strict').equal(total(4), 12));\n`);
    const representation = mode === 'regress' ? 'n => n === 1 ? 9 : 3' : mode === 'fixed-regression' ? 'n => n === 4 ? 9 : 3' : '() => 3';
    const cli = path.join(root, 'fake.mjs');
    await writeFile(cli, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const prompt = readFileSync(0, 'utf8');
if (prompt.includes('Repair the assigned behavior in target/')) {
  if (!prompt.includes('Allowed write files: rates.mjs, factor.mjs.') || !prompt.includes('two units') ||
      existsSync('target/private.cjs') || existsSync('target/.recast-tests')) throw new Error('Incorrect defect handoff');
  console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(sessionId)}}));
  writeFileSync('target/factor.mjs', ${JSON.stringify('export const factor = ' + representation + ';\n')});
  writeFileSync('target/rates.mjs', ${JSON.stringify(rates.replace('n * factor(n)', 'factor(n) * n'))});
}
writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], 'Completed fixture.');
`);
    const files = new ProjectPipelineFiles(storage);
    const command = { executable: process.execPath, args: ['--check', 'rates.mjs'] };
    const fixed = { executable: process.execPath, args: ['private.cjs'] };
    const module = (id: string, sourceFiles: string[], dependsOn: string[]): ProjectPipelineModule => ({
      id, name: id, dependsOn, status: 'pending', candidates: [], target: { id, name: id, kind: 'module',
        language: 'TypeScript', path: sourceFiles[0]!, signature: '', module: { sourceFiles, coreApis: [], dependsOn } },
    });
    const provider = module('rates', ['rates.mjs', 'factor.mjs'], phase === 'provider-replay' ? ['invoice'] : []);
    const consumer = module('invoice', ['invoice.mjs'], ['rates']);
    const units = phase === 'provider-replay' ? [consumer, provider] : [provider, consumer];
    let inPhase: ProjectDefectPhase = 'module';
    let crash = mode === 'recovery';
    const generated: string[] = [];
    const backend = new packaged.ProjectPipelineBackend({
      codeIntelligence: { searchHistoricalImplementations: async () => [], createHistoryModulesView: async () => { throw new Error('No history selected'); } },
      endpoint: () => 'http://localhost:8788', ensureStarted: async () => {}, compileCommand: () => command, protectedFiles: () => ['private.cjs'],
      model: async () => ({ apiKey: 'fixture', model: 'fixture', apiBase: 'https://example.test/v1' }), codexCommand: cli, codexHome: root,
    }, {
      runtime: options => new packaged.CodexWorkspaceTranslationRuntime(options),
      plan: async () => ({ protocol: emptyGlobalProtocol() }),
      verify: async input => {
        expect(input.budget).toEqual(verifierBudget);
        const root = input.root, id = input.module.id, directory = retainedTestDirectory(id), testRoot = `${directory}/tests`, test = `${testRoot}/cases.cjs`;
        const reporter = id === consumer.id;
        const testSource = reporter ? "module.exports = [['three on invoice',3,9],['two units',2,6]];\n" :
          "module.exports = [['one on provider',1,3]];\n";
        const runner = `
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
async function main() {
  ${reporter && mode === 'environment' ? "throw new Error('Fixture test runtime missing');" : ''}
  const entry = await import('../../${reporter ? 'invoice.mjs' : 'rates.mjs'}');
  const fn = entry.${reporter ? 'total' : 'quote'};
  const assertions = require('./tests/cases.cjs').map(([fullName,n,expected]) => {
    try { assert.equal(fn(n), expected); return {fullName,status:'passed'}; }
    catch (error) { return {fullName,status:'failed',failureMessages:[error.message]}; }
  });
  fs.mkdirSync(path.join(__dirname,'results'),{recursive:true});
  fs.writeFileSync(path.join(__dirname,'results/tests.json'),JSON.stringify({testResults:[{name:path.join(__dirname,'tests/cases.cjs'),assertionResults:assertions}]}));
  process.exitCode=assertions.some(test=>test.status==='failed') ? 1 : 0;
}
main().catch(error=>{console.error(error.message);process.exitCode=2;});`;
        const artifacts = { [test]: testSource, [`${directory}/run.cjs`]: runner, [`${directory}/.gitignore`]: 'results/\n',
          [retainedGitAttributes.path]: retainedGitAttributes.content };
        const suite: RetainedTestSuite = { schemaVersion: 1, id, directory, framework: 'vitest', testRoots: [testRoot],
          testPaths: [test], files: Object.entries(artifacts).map(([path, text]) => ({ path, sha256: hash(text) })),
          status: 'failed', command: `node ${directory}/run.cjs` };
        await mkdir(path.join(root, testRoot), { recursive: true });
        for (const [file, content] of Object.entries(artifacts)) await writeFile(path.join(root, file), content);
        await writeFile(path.join(root, directory, 'manifest.json'), JSON.stringify(suite));
        await writeFile(path.join(root, '.recast-tests/run.cjs'), RETAINED_TEST_RUNNER);
        await writeFile(path.join(root, '.recast-tests/README.md'), RETAINED_TEST_README);
        await input.retainTests!.onUpdate!(root, suite);
        if (!reporter || (inPhase !== phase && inPhase !== 'final') || await readFile(path.join(root, 'factor.mjs'), 'utf8') !== wrong) return { ...verified };
        const testId = `${test}#two units`;
        return { ...verified, disposition: 'production-defect', result: { status: 'failure', functions: [],
          issue: { kind: 'translation', description: 'The rate drops to 2 for quantity 2.', sourcePath: 'factor.mjs',
            reproduction: { testId, input: 'total(2)', expected: '6', requirementQuote: 'Invoice totals are three times the quantity.' } },
          testEvidence: { runs: [], revisions: [], failures: [{ id: 'failure', runId: 'verify', testId, message: '4 !== 6',
            status: 'unresolved', versions: [{ path: test, sha256: hash(testSource), artifactPath: test }] }] } } };
      },
    });
    function buildPipeline() {
      const pipeline: ProjectPipeline = new ProjectPipeline({
        prepare: async (_input, signal) => ({ projectName: 'Billing', analysisRevision: 'r1', analysisHash: 'hash', modules: structuredClone(units),
          configuration: { compileCommand: command, verification: { command: fixed, protectedFiles: ['private.cjs'] }, verifierBudget },
          ...await files.snapshot(source, pipeline.current!.id, signal) }),
        initialize: (run, signal, log) => backend.prepare(run, signal, log),
        restore: async (run, signal, log) => { await files.assertResumable(run); await backend.prepare(run, signal, log, true); },
        checkpoint: run => files.checkpoint(run),
        search: async () => [],
        generate: async (unit, run, hooks) => { inPhase = 'module'; generated.push(unit.id); return backend.generate(unit, run, hooks); },
        replayProviders: async (unit, run, signal, log) => {
          inPhase = 'provider-replay';
          const [result] = await backend.verifyFinal(run, await files.productionHash(run), signal, log, unit.id);
          unit.moduleVerification = result?.moduleVerification;
        },
        defects: {
          propose: (task, run, hooks) => backend.proposeDefectRepair(task, run, hooks),
          stage: (run, task, changes) => files.stageRepair(run, task, changes),
          apply: (run, task) => {
            if (crash) {
              crash = false;
              const workspace = new TranslationWorkspaceFiles(run.outputRoot!);
              const [edit] = workspace.load(task.id) as WorkspaceTranslationRun['changes'];
              workspace.write(edit!.path, edit!.before, edit!.after);
              throw new Error('interrupted after one of two approved writes');
            }
            return files.applyRepair(run, task);
          },
        },
        validate: async (run, signal, log) => {
          inPhase = 'final';
          const compilation = await packaged.compileWorkspace(run.outputRoot!, command, signal);
          const modules = (await backend.verifyFinal(run, await files.productionHash(run), signal, log ?? (() => {})))
            .map(unit => ({ id: unit.id, verification: unit.moduleVerification! }));
          const retainedTests = await packaged.compileWorkspace(run.outputRoot!, { executable: process.execPath, args: ['.recast-tests/run.cjs'] }, signal);
          const sourceHash = await files.sourceHash(run);
          for (const report of modules) report.verification.sourceHash = sourceHash;
          return { compilation, retainedTests, sourceHash, coverage: null, protectedFilesUnchanged: true, modules };
        },
        sourceHash: run => files.sourceHash(run), publish: (run, signal) => files.publish(run, signal),
        save: run => files.save(run), changed: () => {}, finish: () => backend.close(),
      });
      return pipeline;
    }
    const pipeline = buildPipeline();
    pipeline.start({ repositoryId: 'fixture', projectId: 'billing', topK: 1, requirement });
    await pipeline.idle();
    return { outcome: pipeline.current!, files, source, buildPipeline, generated };
  }

  it.each(['module', 'provider-replay', 'final'] as const)('dispatches the same owner repair from %s', async phase => {
    const { outcome, source, generated } = await fixture(phase);
    expect(outcome.error).toBeUndefined();
    expect(outcome.status).toBe('completed');
    expect([...generated].sort()).toEqual(['invoice', 'rates']);
    const tasks = outcome.defectRepairs!;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ status: 'applied', reporterId: 'invoice', ownerId: 'rates', sourcePath: 'factor.mjs',
      discoveries: [expect.objectContaining({ phase })], attempts: [expect.objectContaining({ status: 'applied', sessionIds: [sessionId],
        originalTranslationId: outcome.modules.find(module => module.id === 'rates')!.translation!.id })] });
    expect(await readFile(path.join(outcome.outputRoot!, 'factor.mjs'), 'utf8')).toContain('() => 3');
    expect(await readFile(path.join(source, 'factor.mjs'), 'utf8')).toBe(wrong);
  }, 25_000);

  it.each(['regress', 'environment'] as const)('keeps the original output on %s', async mode => {
    const { outcome } = await fixture('final', mode);
    const task = outcome.defectRepairs![0]!;
    expect(outcome.status).toBe('failed');
    expect(outcome.commit).toBeUndefined();
    expect(task.status).toBe(mode === 'environment' ? 'environment' : 'rejected');
    expect(task.attempts[0]!.runId !== undefined).toBe(mode === 'regress');
    if (mode === 'regress') {
      expect(task.attempts[0]!.replays!.find(replay => replay.suiteId === 'invoice')?.after?.cases?.passed).toEqual(expect.arrayContaining([expect.stringContaining('two units')]));
      expect(task.detail).toContain('one on provider');
    }
    expect(await readFile(path.join(outcome.outputRoot!, 'factor.mjs'), 'utf8')).toBe(wrong);
  }, 25_000);

  it('adds no repair runs when the project already satisfies the tests', async () => {
    const { outcome } = await fixture('final', 'clean');
    expect(outcome.status).toBe('completed');
    expect(outcome.defectRepairs).toEqual([]);
    expect(outcome.validationHistory).toHaveLength(1);
  }, 25_000);

  it('rejects a single-writer patch that fixes one batch but breaks a previously passing batch', async () => {
    const { outcome, files } = await fixture('final', 'regress');
    const suites = await files.testSuites(outcome);
    const owner = planProjectWorkflow(outcome.modules, 'repository').modules[0]!;
    owner.status = 'completed';
    owner.translation = outcome.modules.find(m => m.id === 'rates')!.translation;
    owner.verificationBatches = outcome.modules.map(m => ({ id: m.id, target: m.target, name: m.name, originalModuleId: m.id,
      retainedTests: suites.find(suite => suite.id === m.id) }));
    const task = { ...outcome.defectRepairs![0]!, ownerId: owner.id };
    const reportingBatch = owner.verificationBatches.find(batch => batch.id === task.reporterId)!;
    reportingBatch.scope = 'repository';
    reportingBatch.contractTestDraft = { files: [], assertionEvidence: [
      { file: 'invoice.test.js', line: 6, quotes: [{ id: 17, text: 'Each additional invoice unit costs three.' }] },
    ], scenarios: [
      { role: 'expected', input: 'invoice(2)', expected: '6', requirementQuote: 'Two units cost six.' },
      { role: 'preservation', input: 'invoice(3)', expected: '9', requirementQuote: 'Three units still cost nine.' },
    ] };
    const run = { ...outcome, modules: [owner] };
    const replays: string[] = [];
    const result = await proposeProjectDefectRepair(task, run, { signal: new AbortController().signal, onRun: async () => {},
      onReplay: ({ suiteId, after }) => { if (after) replays.push(suiteId); } }, {
      start: async (root, request, assignment, _feedback, protectedFiles, replay) => {
        expect(assignment.originalTranslationId).toBe(owner.translation!.id);
        expect(request.spec).toContain('4 !== 6');
        expect(request.spec).toContain('three on invoice');
        expect(request.spec).toContain('"role":"preservation"');
        expect(request.spec).toContain(JSON.stringify(reportingBatch.contractTestDraft!.assertionEvidence));
        expect(request.spec).toContain('the complete suite against staged changes');
        expect(replay.testFiles?.map(file => file.path)).toEqual(reportingBatch.retainedTests?.testPaths);
        expect(protectedFiles).toEqual(expect.arrayContaining(replay.testFiles!.map(file => file.path)));
        const file = 'factor.mjs', after = 'export const factor = n => n === 1 ? 9 : 3;\n';
        const cases = task.feedback.failingTests!.map(({ id }) => ({ id, status: 'failed', message: expect.stringContaining('4 !== 6') }));
        const signal = new AbortController().signal;
        expect(await replay(new Map(), signal)).toMatchObject({ success: false, outcome: 'failed', cases });
        const privateInputs = ['private.cjs', retainedTestDirectory('rates'), 'evaluation/score.cjs', '.env.local',
          '.codex/config.toml', '.aws/credentials', `external/recast/${retainedTestDirectory('rates').split('/')[1]}/cases.cjs`];
        for (const file of privateInputs.slice(2)) {
          await mkdir(path.dirname(path.join(root, file)), { recursive: true });
          await writeFile(path.join(root, file), 'test fixture only');
        }
        const isolated = `import { existsSync } from 'node:fs';
if (${JSON.stringify(privateInputs)}.some(file => existsSync(file))) throw Error('Unrelated protected files leaked');
if (!existsSync(${JSON.stringify(retainedGitAttributes.path)})) throw Error('Retained suite support file missing');
${after}`;
        expect(await replay(new Map([[file, isolated]]), signal)).toEqual({ success: true, outcome: 'passed',
          cases: cases.map(({ id }) => ({ id, status: 'passed' })) });
        expect(await replay(new Map([[file, 'export const factor = n => n === 3 ? 9 : 3;']]), signal)).toMatchObject({
          success: false, outcome: 'failed',
          cases: cases.map(({ id }) => ({ id, status: 'passed' })),
          regressions: [{ id: expect.stringContaining('#three on invoice'), status: 'failed', message: expect.stringContaining('27 !== 9') }],
        });
        const reporter = suites.find(suite => suite.id === task.reporterId)!;
        const stale = path.join(root, reporter.directory, 'results');
        await mkdir(stale, { recursive: true });
        await writeFile(path.join(stale, 'tests.json'), JSON.stringify({ testResults: [{
          name: path.join(root, reporter.testPaths[0]!), assertionResults: [{ fullName: 'two units', status: 'passed' }],
        }] }));
        expect(await replay(new Map([[file, "throw Error('Runtime failure with private details');"]]), signal)).toEqual({
          success: false, outcome: 'unavailable', cases: cases.map(({ id }) => ({ id, status: 'unobserved' })),
          detail: 'The frozen suite did not produce a valid case report.',
        });
        expect(await readFile(path.join(root, file), 'utf8')).toBe(wrong);
        await writeFile(path.join(root, file), after);
        return { ...owner.translation, status: 'completed', changes: [{ path: file, before: wrong, after, applied: true }] } as WorkspaceTranslationRun;
      },
    });
    expect(result).toMatchObject({ status: 'rejected', detail: expect.stringContaining('one on provider') });
    expect(replays).toEqual(['invoice', 'rates']);
    expect(await readFile(path.join(run.outputRoot!, 'factor.mjs'), 'utf8')).toBe(wrong);
  }, 30_000);

  it('compares a neighboring Python call when the staged edit passes the frozen target', async () => {
    const { outcome, files } = await fixture('final', 'regress');
    const suites = await files.testSuites(outcome);
    const owner = planProjectWorkflow(outcome.modules, 'repository').modules[0]!;
    owner.target.language = 'Python';
    owner.status = 'completed';
    owner.translation = outcome.modules.find(m => m.id === 'rates')!.translation;
    owner.verificationBatches = outcome.modules.map(m => ({ id: m.id, target: m.target, name: m.name, originalModuleId: m.id,
      retainedTests: suites.find(suite => suite.id === m.id) }));
    const task = { ...outcome.defectRepairs![0]!, ownerId: owner.id };
    const entry = 'billing/__init__.py';
    const before = `from pathlib import Path
if Path('private.cjs').exists() or Path('.recast-tests').exists():
    raise RuntimeError('Private artifacts are present')
def _rate(n):
    return 2 if n == 2 else 3
def total(n):
    return n * _rate(n)
def quote(n, **options):
    return _rate(n)
`;
    await mkdir(path.join(outcome.outputRoot!, 'billing'));
    await writeFile(path.join(outcome.outputRoot!, entry), before);
    owner.target.module!.sourceFiles.push(entry);
    const publicQuote = 'from billing import quote';
    const publicInterface = `
## quote
\`\`\`python
${publicQuote}
def quote(n, **options) -> int
\`\`\`

 - \`n (int): unit quantity\`
 - \`discount (bool): whether to apply a discount\`
`;
    const run = { ...outcome, modules: [owner], requirement: outcome.requirement + publicInterface,
      checkpoint: { ...outcome.checkpoint!, files: { ...outcome.checkpoint!.files, [entry]: hash(before) } } };
    const replays: string[] = [];
    const result = await proposeProjectDefectRepair(task, run, { signal: new AbortController().signal,
      onRun: async () => {}, onReplay: ({ suiteId }) => { replays.push(suiteId); } }, {
      start: async (_root, _request, _assignment, _feedback, _protectedFiles, replay) => {
        expect(replays).toEqual(['invoice']);
        expect(replay.publicCalls).toBe(true);
        expect(replay.neighbors).toEqual(['neighbor:rates']);
        const signal = new AbortController().signal;
        const edits = new Map([
          ['factor.mjs', 'export const factor = n => n === 1 ? 9 : 3;\n'],
          [entry, before.replace('2 if n == 2 else 3', '9 if n == 1 else 3')],
        ]);
        expect(await replay(edits, signal)).toMatchObject({ outcome: 'passed' });
        expect(await replay(edits, signal, { call: 'billing.quote(1, discount=False)', requirementQuote: publicQuote })).toMatchObject({
          success: true, outcome: 'changed', comparison: { baseline: '3', staged: { status: 'value', value: '9' } },
        });
        expect(await replay(edits, signal, { call: 'billing.quote(1)', requirementQuote: 'Invented example.' })).toMatchObject({
          outcome: 'unavailable', cases: [],
        });
        expect(await replay(edits, signal, { call: 'billing.quote(1, undocumented=True)', requirementQuote: publicQuote })).toMatchObject({
          outcome: 'unavailable', cases: [],
        });
        expect(await replay(edits, signal, { call: 'billing.quote(1 + 0)', requirementQuote: publicQuote })).toMatchObject({
          outcome: 'unavailable', cases: [],
        });
        expect(await replay(edits, signal, { neighbor: 'neighbor:rates' })).toMatchObject({
          outcome: 'failed', regressions: [{ id: expect.stringContaining('one on provider'), status: 'failed' }],
        });
        expect(replays).toEqual(['invoice', 'rates']);
        return { ...owner.translation, status: 'failed' } as WorkspaceTranslationRun;
      },
    });
    expect(result).toMatchObject({ status: 'rejected' });
    expect(await readFile(path.join(run.outputRoot!, entry), 'utf8')).toBe(before);
  }, 30_000);

  it('rejects an initial repair that passes retained tests but regresses the fixed project check', async () => {
    const { outcome } = await fixture('module', 'fixed-regression');
    const task = outcome.defectRepairs![0]!;
    expect(task.status).toBe('rejected');
    expect(task.attempts[0]!.replays).toEqual(expect.arrayContaining([
      expect.objectContaining({ suiteId: 'invoice', after: expect.objectContaining({ success: true }) }),
      expect.objectContaining({ suiteId: 'configured-acceptance', before: expect.objectContaining({ success: true }),
        after: expect.objectContaining({ success: false }) }),
    ]));
    expect(await readFile(path.join(outcome.outputRoot!, 'factor.mjs'), 'utf8')).toBe(wrong);
  }, 25_000);

  it('continues an approved repair after one of two production writes and rejects unrelated changes', async () => {
    const { outcome, files, buildPipeline, generated } = await fixture('final', 'recovery');
    expect(outcome.error).toContain('interrupted after one of two');
    const saved = await files.read(outcome.id);
    const repair = saved.defectRepairs![0]!;
    expect(repair.status).toBe('prepared');
    expect(repair.proposal?.files).toHaveLength(2);
    const caller = path.join(outcome.outputRoot!, 'invoice.mjs'), original = await readFile(caller, 'utf8');
    await writeFile(caller, original + '// External edit\n');
    await expect(files.assertResumable(saved)).rejects.toThrow('invoice.mjs');
    await writeFile(caller, original);
    const resumed = buildPipeline();
    resumed.resume(saved);
    await resumed.idle();
    expect(resumed.current!.error).toBeUndefined();
    expect(resumed.current!.status).toBe('completed');
    expect(resumed.current!.defectRepairs![0]).toMatchObject({ id: repair.id, status: 'applied', attempts: [
      { status: 'applied', runId: repair.attempts[0]!.runId, sessionIds: [sessionId] },
    ] });
    expect([...generated].sort()).toEqual(['invoice', 'rates']);
  }, 25_000);
});
