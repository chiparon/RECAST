import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceCompilation, WorkspaceTranslationPlan, WorkspaceTranslationRun } from '@forexplore/contracts';
import { ProjectPipeline, projectPipelineMarkdown, type ProjectPipelinePorts } from './project-pipeline';
import type { ProjectPipelineModule, ProjectPipelineRun, ProjectPipelineStart } from './project-pipeline-types';
import { ProjectReferenceSelectionError } from './project-pipeline-types';
import { affectedRepairModules, passedFrozenWitness, recordProjectDefect } from './project-defect-repair';
import { incompleteRepositoryVerification, planProjectWorkflow, planVerificationBatches, splitDraftedBehaviors } from './project-repository-workflow';

const input: ProjectPipelineStart = { repositoryId: 'repo', projectId: 'project', requirement: '实现租户隔离与幂等上传', topK: 4 };
const module = (id: string): ProjectPipelineModule => ({ id, name: id, status: 'pending', candidates: [], dependsOn: [], target: {
  id, kind: 'module', name: id, path: `${id}.java`, language: 'Java', signature: '', module: { sourceFiles: [`${id}.java`], coreApis: [], dependsOn: [] },
} });
const plan: WorkspaceTranslationPlan = { summary: '实现边界校验', steps: [{ id: 'step', description: '实现上传', files: ['upload.java'], dependsOn: [] }], mappings: [{ source: 'upload', targetPath: 'upload.java', targetSymbol: 'upload' }], dependencies: [] };
const compilation: WorkspaceCompilation = { command: { executable: 'compiler', args: [] }, success: true, exitCode: 0, startedAt: '', durationMs: 1, output: 'PASS', diagnostics: [] };
const translated = (module: ProjectPipelineModule): WorkspaceTranslationRun => ({ id: randomUUID(), workspaceRoot: '/output', status: 'completed', acceptance: 'compilation-only',
  request: { spec: input.requirement, sourceLanguage: 'Java', targetLanguage: 'Java', context: [], workspaceFiles: [module.target.path], writeFiles: [module.target.path] },
  createdAt: '', updatedAt: '', completedSteps: [], changes: [{ path: module.target.path, before: '// TODO', after: '// implemented', applied: true }], compilations: [compilation], modelTurns: 4 });
function fixture(overrides: Partial<ProjectPipelinePorts> = {}) {
  const ports: ProjectPipelinePorts = {
    prepare: vi.fn(async () => ({ projectName: 'Gateway', analysisRevision: 'r1', analysisHash: 'index-hash', outputRoot: '/output', baselineCommit: 'baseline', modules: [module('upload'), module('orders')] })),
    search: vi.fn(async () => []), generate: vi.fn(async (item, _run, hooks) => { await hooks.onPlan(plan); return translated(item); }),
    validate: vi.fn(async () => ({ compilation, verification: compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null })),
    sourceHash: vi.fn(async () => 'source-hash'), publish: vi.fn(async () => 'output-commit'), save: vi.fn(async () => {}), changed: vi.fn(), ...overrides,
  };
  return { ports, pipeline: new ProjectPipeline(ports) };
}
async function until(check: () => boolean) { for (let index = 0; index < 200; index++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 1)); } throw new Error('State did not arrive'); }

it.each(['unresolved', 'compatible'] as const)('lets the controller request test review once and still verifies the next batch (%s)', async verdict => {
  const calls: string[] = [];
  const owner = planProjectWorkflow([module('invoice'), module('checkout')], 'repository').modules[0]!;
  const testPath = 'tests/test_invoice.py', sha256 = 'a'.repeat(64), targetId = 'tests.test_invoice#test_total';
  const { pipeline } = fixture({
    prepare: async () => ({ projectName: 'Shop', analysisRevision: 'r', analysisHash: 'h', outputRoot: '/output', baselineCommit: 'b',
      modules: [owner], configuration: { workflow: 'repository', compileCommand: compilation.command,
        verifierBudget: { maxDurationMs: 60_000, maxFeedbackRounds: 2, maxRepairAttempts: 4 } } }),
    checkpoint: async () => ({ sourceHash: 'same', files: {} }),
    verifyBatch: async batch => {
      calls.push(batch.originalModuleId);
      if (batch.originalModuleId !== 'invoice') return { mode: 'requirement', disposition: 'verified', attempts: [] };
      return { mode: 'requirement', disposition: 'production-defect', attempts: [],
        testSuite: { schemaVersion: 1, id: batch.id, framework: 'pytest', directory: 'tests', testRoots: ['tests'],
          testPaths: [testPath], files: [{ path: testPath, sha256 }], status: 'failed', command: 'pytest' },
        result: { status: 'failure', functions: [], testEvidence: { runs: [], revisions: [],
          failures: [{ id: 'f', runId: 'r', testId: targetId, message: 'Incorrect result',
            versions: [{ path: testPath, sha256, artifactPath: testPath }], status: 'unresolved' }] } } };
    },
    defects: {
      propose: async (task, _run, hooks) => {
        calls.push('proposal');
        if (task.attempts.length === 3) expect(task.attempts.at(-2)?.testReview).toMatchObject({ verdict: 'compatible' });
        hooks.onReplay({ suiteId: task.reporterId, before: { ...compilation, cases: { passed: [], failed: [targetId] } },
          after: { ...compilation, cases: { passed: [targetId], failed: [] } } });
        return { status: 'rejected', detail: 'Call B regressed',
          regression: { witness: { suiteId: 'guard', suiteHash: 'pinned', lostCase: 'B', fixedCases: [targetId] }, changes: [] } };
      },
      reviewTests: async () => { calls.push('review'); return { verdict, detail: 'Reviewed the public evidence.' }; },
      stage: vi.fn(), apply: vi.fn(),
    },
  });
  pipeline.start(input); await pipeline.idle();
  expect(calls).toEqual(['invoice', 'proposal', 'proposal', 'review', ...(verdict === 'compatible' ? ['proposal', 'proposal'] : []), 'checkout']);
  const task = pipeline.current!.defectRepairs![0]!;
  expect(task.status).toBe(verdict === 'compatible' ? 'rejected' : 'needs-evidence');
  expect(task.attempts.filter(attempt => attempt.testReview)).toHaveLength(1);
});

it('preserves every original verification scope and splits distinct public behaviors in the same file', () => {
  const units = Array.from({ length: 14 }, (_, index) => module('unit' + index));
  const first = units[0]!;
  first.target.module!.sourceFiles.push('extra.java');
  first.publicDeclarations = ['unit0.java · Cache.evict · evict(key)', 'extra.java · Files.read · read(path)'];
  first.target.signature = 'evict(key)\nread(path)';
  units[1]!.target.module!.sourceFiles.push('extra.java');
  const owner = planProjectWorkflow(units, 'repository').modules[0]!;
  const batches = planVerificationBatches(owner);
  expect(batches.map(b => b.id)).toEqual(planVerificationBatches(owner).map(b => b.id));
  expect(batches).toHaveLength(15);
  expect(new Set(batches.map(b => b.originalModuleId)).size).toBe(14);
  const batch = batches[0]!;
  expect(batch.target.module!.coreApis).toEqual(['Cache.evict']);
  expect(batch.target.signature).not.toContain('read(path)');
  const scenarios = ['evict expired item', 'retain live item'].map(input => ({ input, expected: input, requirementQuote: input }));
  batch.contractTestDraft = { scenarios, files: scenarios.map((s, scenarioIndex) => ({ name: scenarioIndex + '.py', content: s.input, scenarioIndex })) };
  const split = splitDraftedBehaviors(batch);
  expect(split.map(b => b.contractTestDraft!.scenarios)).toEqual(scenarios.map(s => [s]));
  expect(split.map(b => b.contractTestDraft!.files.map(f => f.content))).toEqual(scenarios.map(s => [s.input]));
  expect(new Set(split.map(b => b.id)).size).toBe(2);
});

it('resumes the unfinished verification batch without regenerating or repeating the completed batch', async () => {
  const owner = planProjectWorkflow([module('cache'), module('files')], 'repository').modules[0]!;
  const calls: string[] = [];
  let interrupted = false;
  const overrides: Partial<ProjectPipelinePorts> = {
    prepare: async () => ({ projectName: 'shop', analysisRevision: 'r', analysisHash: 'h', outputRoot: '/output', baselineCommit: 'b',
      modules: [owner], configuration: { workflow: 'repository', compileCommand: compilation.command } }),
    verifyBatch: async batch => {
      calls.push(batch.originalModuleId);
      if (batch.originalModuleId === 'files' && !interrupted) { interrupted = true; throw new Error('simulated interruption'); }
      return { disposition: 'verified', attempts: [], mode: 'requirement' };
    },
    defects: { propose: vi.fn(), stage: vi.fn(), apply: vi.fn() },
  };
  const first = fixture(overrides);
  first.pipeline.start(input); await first.pipeline.idle();
  expect(first.pipeline.current!.error).toBe('simulated interruption');
  const second = fixture(overrides);
  second.pipeline.resume(first.pipeline.current!); await second.pipeline.idle();
  expect(second.pipeline.current!.status).toBe('completed');
  expect(second.pipeline.current!.modules[0]!.translation!.id).toBe(first.pipeline.current!.modules[0]!.translation!.id);
  expect(first.ports.generate).toHaveBeenCalledOnce();
  expect(second.ports.generate).not.toHaveBeenCalled();
  expect(calls).toEqual(['cache', 'files', 'files']);
});

it('combines witnessed public calls only for batches that replayed successfully at delivery', () => {
  const owner = module('cache');
  const [first] = planVerificationBatches(owner);
  const second = { ...first!, id: 'lookup' };
  owner.verificationBatches = [first!, second];
  first!.moduleVerification = { mode: 'requirement', disposition: 'production-defect', attempts: [], uncheckedBehaviors: ['cache.java#lookup'] };
  second.moduleVerification = { mode: 'requirement', disposition: 'verified', attempts: [], result: { status: 'success',
    functions: [{ target: { path: 'cache.java', name: 'lookup' }, status: 'passed', executed: true, lineCoverage: null, branchCoverage: null }] } };
  const replay = { ...compilation, cases: { passed: ['observed case'], failed: [] } };
  const run = { modules: [owner], validation: { compilation, coverage: null, protectedFilesUnchanged: true,
    sourceHash: 's', frozenSuites: owner.verificationBatches.map(b => ({ id: b.id, replay })) } } satisfies Pick<ProjectPipelineRun, 'modules' | 'validation'>;
  expect(incompleteRepositoryVerification(run)).toBe(false);
  first!.moduleVerification.uncheckedBehaviors!.push('cache.java#evict');
  expect(incompleteRepositoryVerification(run)).toBe(true);
  first!.moduleVerification.uncheckedBehaviors!.pop();
  run.validation!.frozenSuites!.pop();
  expect(incompleteRepositoryVerification(run)).toBe(true);
});

it('credits a repaired singleton only when the same failed test and file version passed at delivery', () => {
  const owner = module('cache'), [batch] = planVerificationBatches(owner);
  const path = 'tests/test_evict.py', sha256 = '1'.repeat(64);
  owner.verificationBatches = [batch!];
  const suite = batch!.retainedTests = { schemaVersion: 1, id: batch!.id, framework: 'pytest', directory: 'tests', command: 'pytest',
    status: 'failed', testRoots: ['tests'], testPaths: [path], files: [{ path, sha256 }] };
  const report = batch!.moduleVerification = { mode: 'requirement', disposition: 'production-defect', attempts: [], uncheckedBehaviors: ['cache.java#evict'],
    result: { status: 'failure', functions: [{ target: { name: 'evict', path: 'cache.java' }, status: 'unverified', executed: true, lineCoverage: null, branchCoverage: null }],
      testEvidence: { runs: [], revisions: [], failures: [{ id: '1', runId: 'r', status: 'unresolved', message: 'wrong key', testId: 'oldest',
        versions: [{ path, sha256, artifactPath: path }] }] } } };
  const replay = { ...compilation, cases: { passed: ['oldest'], failed: [] } };
  const run = { modules: [owner], validation: { compilation, protectedFilesUnchanged: true, sourceHash: 's', coverage: null,
    frozenSuites: [{ id: batch!.id, replay }] } };
  expect(incompleteRepositoryVerification(run)).toBe(false);
  expect(passedFrozenWitness(report, suite, { ...replay, cases: { passed: ['other'], failed: [] } })).toBe(false);
  suite.files[0]!.sha256 = '2'.repeat(64);
  expect(incompleteRepositoryVerification(run)).toBe(true);
});

it('sends batch failures from generation and final Integration replay to the original writer, protecting earlier suites', async () => {
  const owner = planProjectWorkflow([module('cache'), module('files')], 'repository').modules[0]!;
  const actions: string[] = [];
  let startRepair!: () => void;
  const repairing = new Promise<void>(resolve => { startRepair = resolve; });
  let finishAuthoring!: () => void;
  const authored = new Promise<void>(resolve => { finishAuthoring = resolve; });
  let validationRound = 0;
  const test = 'tests/test_public.py', sha256 = 'a'.repeat(64);
  const { pipeline, ports } = fixture({
    proactiveIntegration: true,
    prepare: async () => ({ projectName: 'shop', analysisRevision: 'r', analysisHash: 'h', outputRoot: '/output', baselineCommit: 'b',
      modules: [owner], configuration: { workflow: 'repository', compileCommand: compilation.command } }),
    checkpoint: async () => ({ sourceHash: 's' + validationRound, files: {} }),
    prepareBatchTests: async batch => {
      expect(batch.originalModuleId).toBe('files');
      actions.push('start authoring files');
      void repairing.then(() => {
        actions.push('authored files during repair');
        finishAuthoring();
      });
    },
    verifyBatch: async batch => {
      actions.push('verify ' + batch.originalModuleId);
      const testSuite = batch.retainedTests = { schemaVersion: 1, id: batch.id, framework: 'pytest', directory: 'tests', testRoots: ['tests'],
        testPaths: [test], files: [{ path: test, sha256 }], status: 'passed', command: 'pytest' };
      if (batch.originalModuleId === 'files') return { mode: 'requirement', disposition: 'verified', attempts: [], testSuite };
      return { mode: 'requirement', disposition: 'production-defect', attempts: [], testSuite, result: { status: 'failure', functions: [],
        testEvidence: { revisions: [], runs: [], failures: [{ id: 'w', runId: 'r', testId: 'case', status: 'unresolved', message: 'wrong result',
          versions: [{ path: test, sha256, artifactPath: test }] }] } } };
    },
    defects: { propose: async (task, run) => {
      const writer = run.modules[0]!;
      expect(task.ownerId).toBe(writer.id);
      expect(task.attempts[0]!.originalTranslationId).toBe(writer.translation!.id);
      const batches = writer.verificationBatches!;
      const reporter = batches.find(b => b.id === task.reporterId)!.originalModuleId;
      actions.push('repair ' + reporter);
      if (reporter === 'cache') {
        expect(actions).toEqual(['verify cache', 'start authoring files', 'repair cache']);
        startRepair();
        await authored;
      }
      if (task.discoveries[0]!.phase === 'final') expect(affectedRepairModules(run, task).has(batches[0]!.id)).toBe(true);
      return { changes: [] };
    }, stage: async () => ({ sourceHash: 's', files: [] }), apply: async () => ({ sourceHash: 's', files: {} }) },
    validate: async run => {
      validationRound++;
      return { compilation, verification: compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null,
        frozenSuites: run.modules[0]!.verificationBatches!.map(b => {
          const failed = validationRound === 1 && b.originalModuleId === 'files';
          return { id: b.id, replay: { ...compilation, success: !failed, exitCode: failed ? 1 : 0,
            cases: failed ? { failed: ['case'], passed: [] } : { failed: [], passed: ['case'] } } };
        }) };
    },
  });
  pipeline.start(input); await pipeline.idle();
  expect(pipeline.current!.error).toBeUndefined();
  expect(actions).toEqual(['verify cache', 'start authoring files', 'repair cache', 'authored files during repair', 'verify files', 'repair files']);
  expect(vi.mocked(ports.generate).mock.calls.map(([m]) => m.id)).toEqual([owner.id, 'pipeline-integration']);
  expect(pipeline.current!.defectRepairs!.map(task => task.status)).toEqual(['applied', 'applied']);
});

it.each(['passed', 'cross-module failure', 'unavailable'] as const)('shares one writer and dispatches only actionable frozen acceptance failures: %s', async outcome => {
  const prepared = planProjectWorkflow([module('entry'), module('store')], 'repository');
  expect(prepared.modules[0]!.target.module!.sourceFiles).toEqual(['entry.java', 'store.java']);
  const id = prepared.modules[0]!.id;
  let rounds = 0;
  const jobs: string[] = [];
  const { pipeline, ports } = fixture({
    proactiveIntegration: true,
    prepare: async () => ({ projectName: 'shop', analysisRevision: 'r', analysisHash: 'hash', outputRoot: '/output', baselineCommit: 'base',
      modules: prepared.modules, configuration: { workflow: prepared.workflow, compileCommand: compilation.command } }),
    prepareRepositoryGuides: vi.fn(async owner => {
      for (const unit of owner.guidanceModules!) unit.guide = { moduleId: unit.id, moduleName: unit.name,
        sourceFiles: unit.target.module!.sourceFiles, status: 'available', markdown: 'Reuse the historical roundtrip algorithm.' };
    }),
    generate: async (unit, run) => {
      jobs.push(unit.id);
      if (unit.id.startsWith('pipeline-integration-repair')) expect(run.requirement).toContain('roundtrip returned a different value');
      return translated(unit);
    },
    validate: async () => {
      const failed = ++rounds === 1 && outcome !== 'passed';
      const replay = { ...compilation, success: !failed, exitCode: failed ? 1 : 0, output: failed ? 'roundtrip returned a different value' : 'PASS',
        cases: outcome === 'unavailable' ? undefined : { passed: failed ? ['old'] : ['old','roundtrip'], failed: failed ? ['roundtrip'] : [] } };
      return { compilation, verification: compilation, retainedTests: replay, frozenSuites: [{ id, replay }],
        protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null };
    },
  });
  pipeline.start(input); await pipeline.idle();
  expect(jobs).toEqual(outcome === 'cross-module failure' ? [id, 'pipeline-integration', 'pipeline-integration-repair-1'] : [id, 'pipeline-integration']);
  expect(ports.prepareRepositoryGuides).toHaveBeenCalledTimes(1);
  expect(ports.search).not.toHaveBeenCalled();
  expect(projectPipelineMarkdown(pipeline.current!)).toContain('Reuse the historical roundtrip algorithm.');
  expect(pipeline.current!.status).toBe(outcome === 'unavailable' ? 'failed' : 'completed');
  expect(ports.publish).toHaveBeenCalledTimes(outcome === 'unavailable' ? 0 : 1);
});

it('keeps legacy, mixed-language, and wider write inventories in the modular workflow', () => {
  const a = module('entry'), b = module('provider');
  expect(planProjectWorkflow([a,b], 'modules').modules).toEqual([a,b]);
  b.target.language = 'Python';
  expect(planProjectWorkflow([a,b], 'repository').workflow).toBe('modules');
  a.target.module!.sourceFiles = Array.from({ length: 129 }, (_, index) => index + '.java');
  expect(planProjectWorkflow([a], 'repository').workflow).toBe('modules');
});

it.each(['integration', 'verifier'])('preserves the candidate and reports incomplete repository evidence from %s', async failure => {
  const planned = planProjectWorkflow([module('shop')], 'repository');
  const { pipeline, ports } = fixture({
    proactiveIntegration: true,
    prepare: async () => ({ projectName: 'shop', analysisRevision: 'r', analysisHash: 'h', outputRoot: '/output', baselineCommit: 'b',
      modules: planned.modules, configuration: { workflow: planned.workflow, compileCommand: compilation.command } }),
    generate: async unit => {
      const result = translated(unit);
      if (unit.taskKind && failure === 'integration') result.deferredIntegrationReview = { record: 'review.json', checks: ['refund.py'] };
      if (!unit.taskKind && failure === 'verifier') unit.moduleVerification = { disposition: 'agent-uncertain', attempts: [], mode: 'requirement' };
      return result;
    },
    validate: async () => ({ compilation, verification: compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null }),
  });
  pipeline.start(input); await pipeline.idle();
  expect(ports.publish).toHaveBeenCalledOnce();
  expect(pipeline.current).toMatchObject({ status: 'completed', acceptance: 'unverified' });
  if (failure === 'integration') expect(projectPipelineMarkdown(pipeline.current!)).toContain('refund.py');
});

it('routes all current repository failures to its writer despite a stale location or a single suggested reproduction', () => {
  const owner = module('repository-implementation'), path = 'tests/test_fee.py', sha256 = 'a'.repeat(64);
  const versions = [{ path, sha256, artifactPath: path }];
  const run = { modules: [owner], configuration: { workflow: 'repository', compileCommand: compilation.command } } as ProjectPipelineRun;
  recordProjectDefect(run, owner, { disposition: 'production-defect', mode: 'requirement', attempts: [],
    testSuite: { schemaVersion: 1, id: owner.id, framework: 'pytest', directory: 'tests', testRoots: ['tests'], testPaths: [path],
      files: [{ path, sha256 }], status: 'failed', command: 'pytest' },
    result: { status: 'failure', functions: [], issue: { kind: 'translation', description: 'wrong fee', sourcePath: 'wrong/location.py',
      reproduction: { testId: 'fee#remote', input: 'remote', expected: '19', requirementQuote: 'remote fee is 19' } },
      testEvidence: { revisions: [], failures: [{ id: 'stale', runId: 'old', testId: 'old#irrelevant', message: 'stale', versions, status: 'unresolved' }],
        runs: [{ id: 'fresh', status: 'failure', tests: { executed: 3, passed: 1, failed: 2, skipped: 0 }, versions,
          testCases: [{ id: 'fee#remote', status: 'failed' }, { id: 'fee#rural', status: 'failed' }, { id: 'fee#local', status: 'passed' }] }] } } }, 'module');
  expect(run.defectRepairs?.[0]).toMatchObject({ ownerId: owner.id, status: 'pending' });
  expect(run.defectRepairs?.[0]?.feedback.failingTests?.map(test => test.id)).toEqual(['fee#remote', 'fee#rural']);
});

it.each(['environment', 'needs-evidence'] as const)('requeues a previously observed %s verdict only after a new source snapshot', status => {
  const reporter = module('upload'), owner = module('orders');
  const run = { modules: [reporter, owner], checkpoint: { sourceHash: 'initial', files: {} } } as ProjectPipelineRun;
  const path = 'tests/test_order.py', sha256 = 'a'.repeat(64);
  const report = {
    disposition: 'production-defect' as const, mode: 'requirement' as const, attempts: [],
    testSuite: { schemaVersion: 1 as const, id: reporter.id, framework: 'pytest' as const, directory: 'tests',
      testRoots: ['tests'], testPaths: [path], files: [{ path, sha256 }], status: 'failed' as const, command: 'pytest' },
    result: { status: 'failure' as const, functions: [],
      issue: { kind: 'translation' as const, description: 'Stored order total is wrong.', sourcePath: 'orders.java' },
      testEvidence: { runs: [], revisions: [], failures: [{ id: 'failure', runId: 'test', testId: 'test_order#test_total',
        message: 'expected 3', versions: [{ path, sha256, artifactPath: path }], status: 'unresolved' as const }] } },
  };
  recordProjectDefect(run, reporter, report, 'module');
  const task = run.defectRepairs![0]!;
  task.status = status;
  task.attempts.push({ sourceHash: 'initial', status });
  recordProjectDefect(run, reporter, report, 'provider-replay');
  expect(task.status).toBe(status);
  run.checkpoint!.sourceHash = 'assembled';
  recordProjectDefect(run, reporter, report, 'final');
  expect(run.defectRepairs).toEqual([expect.objectContaining({ status: 'pending', ownerId: owner.id })]);
});

it.each([false, true])('continues with behavior tests after repairing the package entry (retry a rejected patch: %s)', async retry => {
  const unit = module('wallet'), path = 'tests/test_access.py', sha256 = 'a'.repeat(64);
  const actions: string[] = [];
  const { pipeline } = fixture({
    prepare: async () => ({ projectName: 'wallet', analysisRevision: 'r', analysisHash: 'h', outputRoot: '/output', baselineCommit: 'b',
      modules: [unit], configuration: { workflow: 'repository', compileCommand: compilation.command,
        verifierBudget: { maxDurationMs: 60_000, maxFeedbackRounds: 2, maxRepairAttempts: 2 } } }),
    checkpoint: async () => ({ sourceHash: 's', files: {} }),
    generate: async owner => {
      owner.moduleVerification = { disposition: 'production-defect', mode: 'requirement', awaitingBehaviorAfterEntryRepair: true, attempts: [],
        testSuite: { schemaVersion: 1, id: owner.id, framework: 'pytest', directory: 'tests', testRoots: ['tests'], testPaths: [path],
          files: [{ path, sha256 }], status: 'failed', command: 'pytest' },
        result: { status: 'failure', functions: [], issue: { kind: 'translation', sourcePath: owner.target.path, description: 'Required entry is absent.' },
          testEvidence: { runs: [], revisions: [], failures: [{ id: 'f', runId: 'r', testId: 'test_access#test_load', message: 'Missing entry',
            versions: [{ path, sha256, artifactPath: path }], status: 'unresolved' }] } } };
      return translated(owner);
    },
    defects: { propose: async (task, _run, hooks) => {
      actions.push('repair entry');
      if (retry && task.attempts.length === 1) {
        const failed = { ...compilation, success: false, exitCode: 1, cases: { passed: [], failed: ['test_order'] } };
        hooks.onReplay({suiteId: unit.id, before: failed, after: failed});
        return { status: 'rejected', detail: 'test_order still failed' };
      }
      if (retry) expect(task.attempts.at(-2)?.detail).toBe('test_order still failed');
      return { changes: [] };
    },
      stage: async () => ({ sourceHash: 's', files: [{ path: unit.target.path, before: 'one', after: 'two' }] }),
      apply: async () => ({ sourceHash: 's2', files: {} }) },
    replayProviders: async owner => {
      actions.push('exercise API'); owner.moduleVerification = { mode: 'requirement', disposition: 'verified', attempts: [] };
    },
    validate: async () => { actions.push('final'); return { compilation, verification: compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null }; },
  });
  pipeline.start(input); await pipeline.idle();
  expect(actions).toEqual([...(retry ? ['repair entry'] : []), 'repair entry', 'exercise API', 'final']);
  expect(pipeline.current).toMatchObject({ status: 'completed', acceptance: 'behavior-verified' });
});

it.each([false, true])('schedules an Analyzer-discovered provider and checks a late cycle against completed providers (cycle=%s)', async cycle => {
  const generated: string[] = [], replayed: string[] = [];
  const { pipeline } = fixture({
    prepare: async () => ({ projectName: 'shop', analysisRevision: 'r', analysisHash: 'hash', outputRoot: '/output', baselineCommit: 'base', modules: [module('invoice'), module('rates')] }),
    generate: async (unit, _run, hooks) => {
      const provider = unit.id === 'invoice' ? 'rates' : 'invoice';
      if (cycle || unit.id === 'invoice') {
        const call = { providerPath: provider+'.java', entryPoint: 'quote', scenario: 'A quantity of three at rate seven costs 21.' };
        if (await hooks.deferForProviders!({ ...plan, providerChecks: [call] })) {
          return { ...translated(unit), status: 'interrupted', deferredForProviders: true, changes: [] };
        }
      }
      generated.push(unit.id);
      return translated(unit);
    },
    replayProviders: async (unit, run) => {
      expect(run.modules.filter(other => unit.generationPrerequisites!.includes(other.id)).every(other => other.status === 'completed')).toBe(true);
      replayed.push(unit.id);
    },
  });
  pipeline.start(input); await pipeline.idle();
  expect(pipeline.current!.status).toBe('completed');
  expect(generated).toEqual(cycle ? ['invoice', 'rates'] : ['rates','invoice']);
  expect(replayed).toEqual(cycle ? ['invoice'] : []);
  expect(pipeline.current!.modules.every(m => !m.pendingProviderReplay && !m.dependsOn.length)).toBe(true);
});

it('preserves a newly discovered dependency across interruption and schedules its unfinished provider first on resume', async () => {
  const generated: string[] = [];
  let interrupted = false;
  const ports: Partial<ProjectPipelinePorts> = {
    generate: async (unit, _run, hooks) => {
      if (unit.id === 'upload' && await hooks.deferForProviders!({ ...plan, providerChecks: [
        { providerPath: 'orders.java', entryPoint: 'upload', scenario: 'Use the stored order during upload.' },
      ] })) return { ...translated(unit), changes: [], status: 'interrupted', deferredForProviders: true };
      if (!interrupted) { interrupted = true; throw new Error('interrupted provider'); }
      generated.push(unit.id);
      return translated(unit);
    },
  };
  const first = fixture(ports).pipeline;
  first.start(input); await first.idle();
  expect(first.current!.status).toBe('failed');
  const second = fixture(ports).pipeline;
  second.resume(first.current!); await second.idle();
  expect(second.current!.status).toBe('completed');
  expect(generated).toEqual(['orders', 'upload']);
});

describe('host-owned project pipeline', () => {
  it('recovers transient retrieval failures inside the current module before continuing the project', async () => {
    const search = vi.fn().mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      .mockResolvedValue([]);
    const { pipeline, ports } = fixture({ search });
    pipeline.start(input); await pipeline.idle();
    expect(pipeline.current).toMatchObject({ status: 'completed', acceptance: 'behavior-verified' });
    expect(search).toHaveBeenCalledTimes(3);
    expect(search.mock.calls.slice(0, 2).map(call => call[0].id)).toEqual(['upload', 'upload']);
    expect(pipeline.current!.events.some(event => event.message.includes('自动重试（1/2）'))).toBe(true);
    expect(ports.generate).toHaveBeenCalledTimes(2);
  });
  it('bounds repeated retrieval timeouts and does not retry non-transient failures', async () => {
    for (const [message, attempts] of [['request timeout', 3], ['invalid target revision', 1]] as const) {
      const search = vi.fn().mockRejectedValue(new Error(message));
      const { pipeline, ports } = fixture({ search });
      pipeline.start(input); await pipeline.idle();
      expect(pipeline.current).toMatchObject({ status: 'failed', error: message });
      expect(search).toHaveBeenCalledTimes(attempts);
      expect(ports.generate).not.toHaveBeenCalled(); expect(ports.publish).not.toHaveBeenCalled();
    }
  });
  it.each([false, true])('preserves a completed consumer after reference selection fails in a dependency cycle (legacy=%s)', async legacy => {
    const consumer = { ...module('upload'), dependsOn: ['orders'] };
    const provider = { ...module('orders'), dependsOn: ['upload'] };
    const search = vi.fn(async (item: ProjectPipelineModule) => {
      if (item.id === 'orders') throw new ProjectReferenceSelectionError();
      return [];
    });
    const first = fixture({ search, prepare: async () => ({ projectName: 'Shop', analysisRevision: 'r1', analysisHash: 'hash',
      outputRoot: '/output', baselineCommit: 'base', modules: [consumer, provider] }) });
    first.pipeline.start(input);
    await first.pipeline.idle();
    const failed = first.pipeline.current!;
    expect(failed).toMatchObject({ status: 'failed', stage: 'retrieving', failureKind: 'module-retrieval', currentModuleId: 'orders' });
    expect(search.mock.calls.map(([item]) => item.id)).toEqual(['upload', 'orders', 'orders', 'orders']);
    expect(failed.modules[0]).toMatchObject({ status: 'completed', pendingProviderReplay: true });
    if (legacy) delete failed.failureKind;
    const replayProviders = vi.fn(async () => {});
    const second = fixture({ replayProviders });
    second.pipeline.resume(failed);
    await second.pipeline.idle();
    expect(second.pipeline.current).toMatchObject({ status: 'completed', modules: [
      { id: 'upload', status: 'completed', translation: { id: failed.modules[0]!.translation!.id } },
      { id: 'orders', status: 'completed' },
    ] });
    expect(vi.mocked(second.ports.search).mock.calls.map(([item]) => item.id)).toEqual(['orders']);
    expect(vi.mocked(second.ports.generate).mock.calls.map(([item]) => item.id)).toEqual(['orders']);
    expect(replayProviders).toHaveBeenCalledWith(expect.objectContaining({ id: 'upload' }), expect.anything(), expect.anything(), expect.anything());
  });
  it('honors cancellation during retrieval recovery without restarting the project', async () => {
    const search = vi.fn().mockRejectedValue(new Error('request timeout'));
    const { pipeline, ports } = fixture({ search });
    pipeline.start(input);
    await until(() => Boolean(pipeline.current?.events.some(event => event.message.includes('自动重试'))));
    pipeline.cancel(pipeline.current!.id); await pipeline.idle();
    expect(pipeline.current!.status).toBe('cancelled');
    expect(search).toHaveBeenCalledOnce(); expect(ports.generate).not.toHaveBeenCalled();
  });
  it('resumes a persisted failure with a new runner, skipping completed modules and keeping original input and attempt evidence', async () => {
    const first = fixture({ generate: async item => item.id === 'orders' ? { ...translated(item), status: 'failed', error: 'interrupted transport' } : translated(item) });
    first.pipeline.start(input); await first.pipeline.idle();
    const failed = first.pipeline.current!;
    expect(failed.modules.map(item => item.status)).toEqual(['completed', 'failed']);
    const restore = vi.fn(async () => {}), second = fixture({ restore });
    second.pipeline.resume(failed, 'orders'); await second.pipeline.idle();
    expect(second.ports.prepare).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledWith(failed, expect.any(AbortSignal), expect.any(Function));
    expect((second.ports.generate as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0].id)).toEqual(['orders']);
    expect(second.ports.search).toHaveBeenCalledWith(expect.any(Object), input, expect.any(AbortSignal));
    expect(second.pipeline.current).toMatchObject({ id: failed.id, outputRoot: failed.outputRoot, status: 'completed', resumeCount: 1 });
    expect(second.pipeline.current!.modules[1]!.attemptHistory?.[0]?.translation?.error).toBe('interrupted transport');
    expect(second.ports.validate).toHaveBeenCalledOnce(); expect(second.ports.publish).toHaveBeenCalledOnce();
  });
  it('invalidates completed dependents of a retried defect without regenerating unrelated branches', async () => {
    const units = ['base', 'dependent', 'independent'].map(module); units[1]!.dependsOn = ['base'];
    const first = fixture({ prepare: async () => ({ projectName: 'Gateway', analysisRevision: 'r1', analysisHash: 'hash', outputRoot: '/output', baselineCommit: 'baseline', modules: units }),
      validate: async () => ({ compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null,
        modules: units.map(item => ({ id: item.id, verification: { disposition: item.id === 'base' ? 'production-defect' : 'verified', mode: 'requirement', attempts: [] } })) }),
    });
    first.pipeline.start(input); await first.pipeline.idle();
    const second = fixture(); second.pipeline.resume(first.pipeline.current!, 'base'); await second.pipeline.idle();
    expect((second.ports.generate as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0].id)).toEqual(['base', 'dependent']);
    expect(second.pipeline.current!.modules.find(item => item.id === 'independent')!.attemptHistory).toBeUndefined();
  });
  it('keeps historical verification failures available to the verifier when restarting a failed module', async () => {
    const first = fixture({ generate: async item => {
      item.moduleVerification = { disposition: 'agent-uncertain', mode: 'requirement', attempts: [], result: { status: 'failure', reason: 'unresolved-test-failure', functions: [] } };
      return { ...translated(item), status: 'failed' };
    } });
    first.pipeline.start(input); await first.pipeline.idle();
    const second = fixture(); second.pipeline.resume(first.pipeline.current!); await second.pipeline.idle();
    expect((second.ports.generate as ReturnType<typeof vi.fn>).mock.calls[0]![0].moduleVerification?.result?.reason).toBe('unresolved-test-failure');
  });
  it('carries a final-only caller failure into the responsible module when resuming', async () => {
    const first = fixture({ validate: async () => ({
      compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null,
      modules: [{ id: 'upload', verification: { disposition: 'production-defect', mode: 'requirement', attempts: [],
        result: { status: 'failure', functions: [], issue: { kind: 'translation', sourcePath: 'orders.java', description: 'negative totals accepted' } } } }],
    }) });
    first.pipeline.start(input); await first.pipeline.idle();
    const second = fixture();
    second.pipeline.resume(first.pipeline.current!, 'orders'); await second.pipeline.idle();
    const [owner] = vi.mocked(second.ports.generate).mock.calls[0]!;
    expect(owner.id).toBe('orders');
    expect(owner.repairDiagnostics).toContain('negative totals accepted');
    expect(owner.repairDiagnostics).toContain('upload');
  });
  it('resumes a failed Integration without rerunning completed production modules or creating a duplicate Integration', async () => {
    const first = fixture({ proactiveIntegration: true, generate: async item => item.taskKind ? { ...translated(item), status: 'failed', error: 'integration timed out' } : translated(item) });
    first.pipeline.start(input); await first.pipeline.idle();
    const second = fixture({ proactiveIntegration: true }); second.pipeline.resume(first.pipeline.current!); await second.pipeline.idle();
    expect((second.ports.generate as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0].id)).toEqual(['pipeline-integration']);
    expect(second.pipeline.current!.modules.filter(item => item.id === 'pipeline-integration')).toHaveLength(1);
  });
  it('retries final validation directly and never reuses old green results after a failed publish', async () => {
    const first = fixture({ proactiveIntegration: true, publish: async () => { throw new Error('git temporarily locked'); } });
    first.pipeline.start(input); await first.pipeline.idle();
    const second = fixture({ proactiveIntegration: true }); second.pipeline.resume(first.pipeline.current!); await second.pipeline.idle();
    expect(second.ports.generate).not.toHaveBeenCalled(); expect(second.ports.validate).toHaveBeenCalledOnce();
    expect(second.pipeline.current!.status).toBe('completed');
  });
  it('refuses invalid module targets and concurrent resumes, and does not refresh a rejected checkpoint', async () => {
    const first = fixture({ generate: async item => ({ ...translated(item), status: 'failed' }) }); first.pipeline.start(input); await first.pipeline.idle();
    const second = fixture({ restore: async () => { throw new Error('snapshot modified'); }, checkpoint: vi.fn() });
    expect(() => second.pipeline.resume(first.pipeline.current!, 'unknown')).toThrow('只能重试');
    second.pipeline.resume(first.pipeline.current!);
    expect(() => second.pipeline.resume(first.pipeline.current!)).toThrow('已有项目流水线');
    await second.pipeline.idle();
    expect(second.ports.generate).not.toHaveBeenCalled(); expect(second.ports.checkpoint).not.toHaveBeenCalled();
    expect(second.pipeline.current).toMatchObject({ status: 'failed', error: 'snapshot modified' });
  });
  it('runs the backend initialization and proactive Integration before validating the final bytes', async () => {
    const order: string[] = [];
    const { pipeline, ports } = fixture({ proactiveIntegration: true,
      initialize: async () => { order.push('protocol'); },
      generate: async item => { order.push(item.taskKind ?? item.id); return translated(item); },
      validate: async () => { order.push('final-verifier'); return { compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null,
        modules: ['upload', 'orders'].map(id => ({ id, verification: { disposition: 'verified', mode: 'requirement', attempts: [], sourceHash: 'source-hash' } })) }; },
      finish: async () => { order.push('cleanup'); },
    });
    pipeline.start(input); await pipeline.idle();
    expect(order).toEqual(['protocol', 'upload', 'orders', 'project-integration', 'final-verifier', 'cleanup']);
    expect(pipeline.current).toMatchObject({ status: 'completed', acceptance: 'behavior-verified' });
    expect(ports.publish).toHaveBeenCalledOnce();
  });
  it.each([false, true])('requires behavioral evidence beyond import bindings for project acceptance (public acceptance=%s)', async hasAcceptance => {
    const { pipeline } = fixture({ validate: async () => ({
      compilation, ...(hasAcceptance ? { verification: compilation } : {}),
      protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null,
      modules: ['upload', 'orders'].map(id => ({ id, verification: {
        disposition: 'verified', mode: 'requirement', attempts: [], sourceHash: 'source-hash',
        publicEntries: [{ path: id + '/__init__.py', name: 'open', kind: 'export', status: 'passed' }],
      } })),
    }) });
    pipeline.start(input); await pipeline.idle();
    expect(pipeline.current?.acceptance).toBe(hasAcceptance ? 'behavior-verified' : 'compilation-only');
  });
  it.each(['agent-uncertain', 'test-environment', 'production-defect'] as const)('does not conceal %s behind passing compilation or fixed tests', async disposition => {
    const { pipeline, ports } = fixture({ validate: async () => ({ compilation, verification: compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null,
      modules: [{ id: 'upload', verification: { disposition, mode: 'requirement', attempts: [] } }] }) });
    pipeline.start(input); await pipeline.idle();
    expect(pipeline.current!.acceptance).not.toBe('behavior-verified');
    if (disposition === 'production-defect') { expect(pipeline.current!.status).toBe('failed'); expect(ports.publish).not.toHaveBeenCalled(); }
    else expect(pipeline.current).toMatchObject({ status: 'completed', acceptance: 'compilation-only' });
  });
  it('keeps the host busy until cancellation cleanup completes and retains a report', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const finish = vi.fn(() => cleanup);
    const { pipeline, ports } = fixture({ initialize: async (_run, signal) => new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))), finish });
    pipeline.start(input); await until(() => Boolean(pipeline.current?.outputRoot));
    pipeline.cancel(pipeline.current!.id); await until(() => finish.mock.calls.length > 0);
    expect(pipeline.busy).toBe(true); expect(() => pipeline.start(input)).toThrow('已有项目流水线');
    release(); await pipeline.idle(); expect(pipeline.busy).toBe(false);
    expect(pipeline.current).toMatchObject({ status: 'cancelled', reportAvailable: true }); expect(ports.publish).not.toHaveBeenCalled();
  });
  it('automatically executes every module then verifies and publishes one project with honest trace evidence', async () => {
    const { pipeline, ports } = fixture(); pipeline.start(input); await pipeline.idle();
    expect(pipeline.current).toMatchObject({ status: 'completed', acceptance: 'behavior-verified', reportAvailable: true, commit: 'output-commit' });
    expect(pipeline.current!.modules.map(item => item.status)).toEqual(['completed', 'completed']);
    expect(ports.generate).toHaveBeenCalledTimes(2); expect(ports.publish).toHaveBeenCalledTimes(1);
    expect(projectPipelineMarkdown(pipeline.current!)).toContain('覆盖率：未采集');
  });
  it('repairs a failed full-project test and reruns acceptance before publishing', async () => {
    const validate = vi.fn().mockResolvedValueOnce({ compilation, verification: { ...compilation, success: false, output: 'tenant isolation failed' }, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null })
      .mockResolvedValue({ compilation, verification: compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null });
    const { pipeline, ports } = fixture({ validate }); pipeline.start(input); await pipeline.idle();
    expect(pipeline.current!.status).toBe('completed'); expect(validate).toHaveBeenCalledTimes(2); expect(ports.generate).toHaveBeenCalledTimes(3);
    expect(pipeline.current!.modules.at(-1)?.id).toBe('pipeline-integration-repair-1');
    expect(pipeline.current!.validationHistory?.map(item => item.verification?.success)).toEqual([false, true]);
    expect((ports.generate as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1].requirement).toContain('tenant isolation failed');
  });
  it('never publishes changed acceptance files or fabricates business verification without tests', async () => {
    const first = fixture({ sourceHash: async () => 'changed-after-validation' }); first.pipeline.start(input); await first.pipeline.idle();
    expect(first.pipeline.current!.status).toBe('failed'); expect(first.ports.publish).not.toHaveBeenCalled();
    const second = fixture({ validate: async () => ({ compilation, protectedFilesUnchanged: true, sourceHash: 'source-hash', coverage: null }) });
    second.pipeline.start(input); await second.pipeline.idle(); expect(second.pipeline.current).toMatchObject({ status: 'completed', acceptance: 'compilation-only' });
  });
  it('fails closed when run evidence cannot be saved', async () => {
    const { pipeline, ports } = fixture({ save: async () => { throw new Error('disk full'); } }); pipeline.start(input); await pipeline.idle();
    expect(pipeline.current).toMatchObject({ status: 'failed', reportAvailable: false }); expect(ports.publish).not.toHaveBeenCalled();
  });
});
