// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyVerifierError,
  selectPublicBehaviorTargets,
  selectVerificationMode,
  verifyPipelineModule,
  verifierDisposition,
  verifierWorkLogMessage,
} from './project-module-verifier';
import type { FunctionGroupVerificationResult } from '../../../services/translation-verifier/src/types';
import * as pythonEntries from '../../../services/translation-verifier/src/host/testing/python-entries';

const target = { path: 'src/Order.java', name: 'calculatePrice' };
const functionResult = { target, status: 'passed' as const, executed: true, lineCoverage: 100, branchCoverage: null };

function result(overrides: Partial<FunctionGroupVerificationResult>): FunctionGroupVerificationResult {
  return { status: 'failure', functions: [functionResult], ...overrides };
}

describe('verifier result classification', () => {
  it('keeps a behavioral contract unverified when a package exposes an importable name but no executable functions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'recast-export-'));
    const file = 'pkg/__init__.py';
    const entry = { path: file, name: 'name', kind: 'export', status: 'passed' } as const;
    const exports = vi.spyOn(pythonEntries, 'checkPythonEntries').mockResolvedValue([entry]);
    try {
      await mkdir(join(root, 'pkg'));
      await writeFile(join(root, file), 'name = "seats"\n__all__ = ["name"]\n');
      const input: Parameters<typeof verifyPipelineModule>[0] = {
        root, requirement: 'The package name must be seats.', signal: new AbortController().signal,
        model: { apiBase: 'https://example.test/v1', apiKey: 'fixture', model: 'fixture' }, candidates: [], log: vi.fn(),
        module: { id: 'pkg', name: 'Package', status: 'completed', candidates: [], dependsOn: [],
          target: { id: 'pkg', name: 'Package', kind: 'module', language: 'Python', path: file, signature: 'pkg',
            module: { sourceFiles: [file], coreApis: [], dependsOn: [] } } },
      };
      expect(await verifyPipelineModule(input)).toMatchObject({ disposition: 'verified', publicEntries: [entry] });
      expect(await verifyPipelineModule({ ...input, publicBehavior: true })).toMatchObject({
        disposition: 'agent-uncertain', publicEntries: [entry], uncheckedFiles: [file], uncheckedBehaviors: [], attempts: [],
      });
      const scenario = { input: 'pkg.name', expected: '"seats"', requirementQuote: input.requirement };
      const test = { name: 'test_name.py', content: 'import pkg\ndef test_name():\n    assert pkg.name == "seats"' };
      for (const draft of [{ files: [], scenarios: [scenario] }, { files: [test], scenarios: [] }]) {
        const checked = await verifyPipelineModule({ ...input, contractTestDraft: { framework: 'pytest', ...draft } });
        expect(checked).toMatchObject({ disposition: 'agent-uncertain', publicEntries: [entry], attempts: [] });
        expect(checked.result).toBeUndefined();
      }
    } finally { exports.mockRestore(); await rm(root, { recursive: true, force: true }); }
  });

  it('keeps the public upstream buckets for accepted and failed results', () => {
    expect(verifierDisposition(result({ status: 'success' }))).toBe('verified');
    expect(verifierDisposition(result({
      status: 'failure', issue: { kind: 'translation', description: 'Discounts are not applied.' }, reason: 'test-failed',
    }))).toBe('production-defect');
    expect(verifierDisposition(result({
      status: 'failure', issue: { kind: 'unknown', description: 'The contract for zero quantities is missing.' },
    }))).toBe('agent-uncertain');
    expect(verifierDisposition(result({
      status: 'failure', issue: { kind: 'test', description: 'Surefire report is stale.' },
    }))).toBe('test-environment');
    expect(verifierDisposition(result({ status: 'failure', reason: 'coverage-unavailable' }))).toBe('test-environment');
    expect(verifierDisposition(result({ status: 'failure', reason: 'mapping-invalid' }))).toBe('agent-uncertain');
  });

  it('never reports an uncertain issue as verified or as a production defect', () => {
    const uncertain = result({ status: 'failure', issue: { kind: 'unknown', description: 'Missing semantic evidence.' } });
    expect(verifierDisposition(uncertain)).toBe('agent-uncertain');
    expect(verifierDisposition({ ...uncertain, status: 'success' })).toBe('verified');
    const legacy = result({ status: 'success', testEvidence: {
      failures: [{ id: 'f1', status: 'unresolved', message: 'ambiguous requirement' }],
    } as unknown as FunctionGroupVerificationResult['testEvidence'] });
    expect(verifierDisposition(legacy)).toBe('agent-uncertain');
  });
});

it('selects only real contract callables, prioritizes bound examples and tracks command aliases', () => {
  const api = 'src/tickets/api.py', cli = 'src/tickets/cli.py', facade = 'src/tickets/__init__.py';
  const module: Parameters<typeof selectPublicBehaviorTargets>[1] = {
    id: 'project', name: 'Tickets', status: 'completed', candidates: [], dependsOn: [],
    publicDeclarations: [api + ' · reserve · def reserve(count: int)', api + ' · refund · def refund(code: str)',
      api + ' · restore · def restore(code: str)', api + ' · missing · def missing()'],
    target: { id: 'project', name: 'Tickets', kind: 'module', language: 'Python', path: facade, signature: '',
      module: { sourceFiles: [api, cli, facade], coreApis: [], dependsOn: [] } },
  };
  const targets = [
    { path: api, name: 'refund', signature: 'refund' },
    { path: api, name: 'reserve', signature: 'reserve' },
    { path: api, name: 'restore', signature: 'restore' },
    { path: api, name: 'implementationHelper', signature: 'implementationHelper' },
    { path: cli, name: 'main', signature: 'main' },
  ];
  const requirement = 'Use reserve(2) to book two tickets. Use refund to reverse a charge. The book-ticket command books from the terminal. A missing or implementationHelper call is never a public contract here.';
  const draft = { bindingVersion: 1 as const, files: [], scenarios: [
    { input: 'reserve(2)', expected: 'Two tickets', requirementQuote: 'Use reserve(2) to book two tickets.' },
    { input: 'restore("old")', expected: 'Restored ticket', requirementQuote: 'Invented requirement' },
  ] };
  const selected = selectPublicBehaviorTargets(targets, module, requirement, [
    { path: facade, name: 'reserve', kind: 'export', status: 'passed' },
    { path: cli, name: 'book-ticket', target: 'main', kind: 'command', status: 'passed' },
  ], draft);
  expect(selected.map(item => item.name)).toEqual(['reserve', 'main', 'refund']);
});

it('bounds the repository sample and rotates across original modules and distinct files', () => {
  const sourceFiles = Array.from({ length: 30 }, (_, i) => `feature${i}/fee.py`);
  const target = {
    id: 'project', name: 'Fees', kind: 'module' as const, language: 'Python' as const,
    path: sourceFiles[0]!, signature: '', module: { sourceFiles, coreApis: [], dependsOn: [] },
  };
  const guideIds = Array.from({ length: 6 }, (_, i) => `feature-group-${i}`);
  const module: Parameters<typeof selectPublicBehaviorTargets>[1] = {
    id: 'project', name: 'Fees', status: 'completed', candidates: [], dependsOn: [], target,
    guidanceModules: guideIds.map((id, i) => ({ id, name: id, target: {
      ...target, module: { ...target.module, sourceFiles: sourceFiles.slice(i * 5, (i + 1) * 5) },
    } })),
  };
  const targets = sourceFiles.flatMap(path => [
    { path, name: 'calculate', signature: 'calculate' },
    { path, name: 'debugInfo', signature: 'debugInfo' },
  ]);
  const requirement = sourceFiles.map((_, i) => `from feature${i}.fee import calculate\ncalculate(1) returns 4.`).join('\n');
  const selected = selectPublicBehaviorTargets(targets, module, requirement, []);
  expect(selected).toHaveLength(12);
  expect(selected.every(item => item.name === 'calculate')).toBe(true);
  expect(new Set(selected.map(item => item.path)).size).toBe(12);
  expect(guideIds.map((_, i) => selected.filter(item => sourceFiles.slice(i * 5, (i + 1) * 5).includes(item.path)).length))
    .toEqual([2, 2, 2, 2, 2, 2]);
});

describe('verification mode routing', () => {
  const history = { root: '/history', files: ['src/Order.cs'], candidates: [] };
  const candidate = { language: 'C#' } as never;
  it('uses translation fidelity only for a complete single-language mapping', () => {
    expect(selectVerificationMode({ historyView: history as never, candidates: [candidate, candidate], mapping: { functions: [{}], unmatchedFunctions: [] } }))
      .toBe('translation-fidelity');
    expect(selectVerificationMode({ historyView: history as never, candidates: [candidate], mapping: { functions: [], unmatchedFunctions: [{}] } }))
      .toBe('requirement');
    expect(selectVerificationMode({ historyView: history as never, candidates: [candidate], mapping: { functions: [{}], unmatchedFunctions: [{}] } }))
      .toBe('requirement');
    expect(selectVerificationMode({ candidates: [candidate], mapping: { functions: [{}], unmatchedFunctions: [] } }))
      .toBe('requirement');
    expect(selectVerificationMode({ historyView: history as never, candidates: [{ language: 'C#' } as never, { language: 'Java' } as never], mapping: { functions: [{}], unmatchedFunctions: [] } }))
      .toBe('requirement');
  });
});

describe('verifier failure classification', () => {
  it('maps framework reasons and messages onto the existing buckets', () => {
    expect(classifyVerifierError({ reason: 'budget', message: 'budget exhausted' })).toEqual({ reason: 'agent-timeout', issueKind: 'unknown' });
    expect(classifyVerifierError({ reason: 'context', message: 'context budget exhausted' })).toEqual({ reason: 'agent-timeout', issueKind: 'unknown' });
    expect(classifyVerifierError({ reason: 'model', message: 'model failure' })).toEqual({ reason: 'model-failure', issueKind: 'unknown' });
    expect(classifyVerifierError(new Error('Agent exhausted its 12-turn budget.'))).toMatchObject({ reason: 'agent-timeout' });
    expect(classifyVerifierError(new Error('Model call limits exceeded: thread level call limit reached')))
      .toEqual({ reason: 'agent-timeout', issueKind: 'unknown' });
    expect(classifyVerifierError(new Error('Agent run budget exhausted: no accepted final report within 4 feedback rounds.')))
      .toEqual({ reason: 'agent-timeout', issueKind: 'unknown' });
    expect(classifyVerifierError(new Error('401 Incorrect API key provided'))).toMatchObject({ reason: 'model-failure', issueKind: 'unknown' });
    expect(classifyVerifierError(new Error('Command failed: python.exe -c import ast /tmp/deepdiff/model.py'))).toMatchObject({ reason:'test-environment-failure' });
    expect(classifyVerifierError({reason:'test-environment-failure',message:'missing model dependency'})).toMatchObject({ reason:'test-environment-failure' });
    expect(classifyVerifierError(new Error('Could not find a Maven or Gradle configuration'))).toEqual({ reason: 'test-environment-failure', issueKind: 'environment' });
  });
});

describe('verifier work log', () => {
  it('distinguishes an invocation ending, Host revalidation, feedback and the overall outcome', () => {
    expect(verifierWorkLogMessage({ event: 'agent.invocation.completed', turn: 1, status: 'no-bug' }))
      .toBe('Verifier：Agent 调用完成（第 1 轮），候选结论 no-bug，等待 Host 复验');
    expect(verifierWorkLogMessage({ event: 'host.revalidation.completed', turn: 1, status: 'success', outcome: 'accepted', toolCallCount: 2, exitCode: 0 }))
      .toBe('Verifier：Host 复验（第 1 轮）（success，执行 2 个测试，退出码 0）：接受候选结论');
    expect(verifierWorkLogMessage({ event: 'agent.feedback.appended', turn: 1, messageCount: 2 }))
      .toBe('Verifier：向同一 Agent 追加反馈（第 1 轮）（2 项）');
    expect(verifierWorkLogMessage({ event: 'run.completed', outcome: 'bug-found' })).toBe('Verifier：验证运行完成，结论 bug-found');
    expect(verifierWorkLogMessage({ event: 'run.failed' })).toBe('Verifier：验证运行失败');
    expect(verifierWorkLogMessage({ event: 'tool.started' })).toBeUndefined();
  });
});
