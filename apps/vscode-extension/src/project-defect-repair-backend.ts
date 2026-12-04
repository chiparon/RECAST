import { cp, lstat, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkspaceTranslationRequest, WorkspaceTranslationRun, WorkspaceVerificationFeedback } from '@forexplore/contracts';
import { publicCheckEnvironment } from '../../../services/adaptation-service/src/codex-public-tests';
import type { FrozenRepairReplay } from '../../../services/adaptation-service/src/repository-project-tools';
import { compileWorkspace } from '../../../services/adaptation-service/src/workspace-compiler';
import { TranslationWorkspaceFiles } from '../../../services/adaptation-service/src/workspace-translation-files';
import { copyRetainedTestSuite, readRetainedTestSuite, retainedTestFiles, type RetainedTestSuite } from '../../../services/translation-verifier/src/host/test-artifacts';
import { assertIndependentTestSource, readProjectFile, resolveSafePath } from '../../../services/translation-verifier/src/host/tools/project-files';
import { runRetainedSuiteReplay } from './project-integration-guards';
import { affectedRepairModules, repairFileHash, repairWritableFiles, suiteFingerprint, type ProjectDefectPorts, type ProposedRepair } from './project-defect-repair';
import type { ProjectDefectRepair, ProjectPipelineCheckpoint, ProjectPipelineRun, RepairTestReview, TestReplay } from './project-pipeline-types';
import { verificationSubjects } from './project-repository-workflow';
import { readPublicContractDocuments } from './project-contract-requirements';
import { isRepairProbeContainer, observePublicPythonCall, repairProbeInterpreter, supportedRepairCall, type PublicCallObservation } from './project-repair-public-call';
import { correctedPytestExpectation, decideRepairTestReview, parseRepairTestReview } from './project-repair-test-review';
import type { PipelineModel } from './project-module-verifier';

const replayable = (replay: TestReplay) => !!replay.cases && (replay.success || replay.exitCode === 1 && replay.cases.failed.length > 0);
const excluded = new Set(['.git', '.forexplore', '.forexpore', '.agent-tmp', '.translation-verifier-tests', '.translation-verifier-coverage',
  '.recast-tests-delivery', '.recast-build', '__pycache__', '.pytest_cache', 'coverage']);
const replayExcluded = new Set(['.codex', '.aws', 'evaluation', '.evaluation', '.recast-evaluation', 'hidden-tests']);

async function verifySnapshot(root: string, files: Record<string, string>, signal: AbortSignal): Promise<void> {
  for (const [file, expected] of Object.entries(files)) {
    signal.throwIfAborted();
    if (repairFileHash(await readFile(path.join(root, file))) !== expected) throw new Error('返修快照文件发生变化：' + file);
  }
}

async function repairSnapshot(output: string, checkpoint: ProjectPipelineCheckpoint, signal: AbortSignal,
  include?: (file: string) => boolean, parent?: string): Promise<string> {
  const root = await mkdtemp(parent ? path.join(parent, 'project-') : path.join(tmpdir(), 'recast-verification-'));
  try {
    // Runtime dependencies/build artifacts can be needed by the real runner.
    // Only the pinned project files are considered for publication.
    await cp(output, root, { recursive: true, verbatimSymlinks: true, filter: async from => {
      signal.throwIfAborted();
      const parts = path.relative(output, from).split(path.sep);
      if (parts.some(part => excluded.has(part.toLowerCase())) || include && !include(parts.join('/'))) return false;
      if (!include || !(await lstat(from)).isSymbolicLink()) return true;
      const link = await readlink(from);
      const relative = path.relative(output, path.resolve(path.dirname(from), link));
      return !path.parse(link).root && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    } });
    const files = include ? Object.fromEntries(Object.entries(checkpoint.files).filter(([file]) => include(file))) : checkpoint.files;
    await verifySnapshot(root, files, signal);
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

async function repairCaseFiles(root: string, suite: RetainedTestSuite, id: string) {
  const owner = id.split('#')[0]!;
  const matching = suite.testPaths.filter(file => file === owner ||
    (suite.framework === 'pytest' && owner.startsWith(file.replace(/\.py$/, '').replaceAll('/', '.') + '.')) ||
    (suite.framework === 'pytest' && file.replace(/\.py$/, '').replaceAll('/', '.') === owner));
  const paths = matching.length ? matching : suite.testPaths.length === 1 ? suite.testPaths : [];
  return Promise.all(paths.slice(0, 2).map(async path => ({ path, content: await readProjectFile(root, path) })));
}

export async function reviewProjectRepairTests(task: ProjectDefectRepair, run: ProjectPipelineRun,
  { witness, changes }: Parameters<NonNullable<ProjectDefectPorts['reviewTests']>>[2], signal: AbortSignal, model: PipelineModel,
  pythonInterpreter?: string, decide = decideRepairTestReview): Promise<RepairTestReview> {
  const unresolved = (detail: string) => ({ verdict: 'unresolved' as const, detail });
  const root = run.outputRoot!, checkpoint = run.checkpoint!;
  const attempt = task.attempts.at(-1)!;
  const reporter = await readRetainedTestSuite(root, task.reporterId);
  const guard = reporter?.id === witness.suiteId ? reporter : await readRetainedTestSuite(root, witness.suiteId);
  if (!reporter || !guard || attempt.sourceHash !== checkpoint.sourceHash ||
      suiteFingerprint(reporter) !== task.suiteHash || suiteFingerprint(guard) !== witness.suiteHash) {
    return unresolved('测试或实现版本已改变，无法复核这对断言。');
  }
  const subjects = verificationSubjects(run);
  const tested = [subjects.find(subject => subject.id === reporter.id), subjects.find(subject => subject.id === guard.id)] as const;
  if (!tested[0] || !tested[1]) return unresolved('缺少两条断言对应的验证任务。');
  const protectedFiles = run.configuration?.verification?.protectedFiles ?? [];
  const publicDocs = await readPublicContractDocuments(root, run.requirement, tested[0].target, protectedFiles, signal, true);
  const otherDocs = tested[1] === tested[0] ? [] :
    await readPublicContractDocuments(root, run.requirement, tested[1].target, protectedFiles, signal, true);
  const publicSources = [{ path: 'project requirement', text: run.requirement },
    ...new Map([...publicDocs, ...otherDocs].map(({ path, text }) => [path, { path, text }])).values()];
  const target = await Promise.all((task.feedback.failingTests ?? []).map(async test =>
    ({ id: test.id, failure: test.message, files: await repairCaseFiles(root, reporter, test.id) })));
  const guardCase = { id: witness.lostCase, failure: witness.message ?? '', files: await repairCaseFiles(root, guard, witness.lostCase) };
  const words = new Set([tested[0].target.path, tested[1].target.path, ...target.flatMap(test => test.files.map(file => path.basename(file.path, '.py'))),
    ...guardCase.files.map(file => path.basename(file.path, '.py'))].flatMap(value => value.toLowerCase().split(/[^a-z0-9]+/)).filter(word => word.length > 3));
  const documents = publicSources.slice(1).flatMap(({ path, text }) => text.split(/\r?\n\s*\r?\n/).map(block => {
    const lower = block.toLowerCase();
    return { path, text: block.slice(0, 3000), rank: [...words].filter(word => lower.includes(word)).length };
  }));
  const passages = [publicSources[0]!, ...documents.filter(doc => doc.rank).sort((a, b) => b.rank - a.rank).slice(0, 16)];
  const evidence = { target, guard: guardCase, publicSources: passages };
  const decision = parseRepairTestReview(JSON.stringify(await decide(evidence, model, signal)), evidence);
  signal.throwIfAborted();
  if (decision.verdict !== 'revise') return decision;
  const disputed = decision.side === 'target' ? tested[0] : tested[1];
  if ('scope' in disputed && disputed.scope === 'repository') {
    return unresolved(decision.detail + '\n已冻结的项目断言待澄清，保留原版。公开依据：' + decision.quote);
  }
  if (!(decision.side === 'target' ? witness.fixedCases.includes(decision.id) : decision.id === witness.lostCase)) {
    return unresolved('复核建议未绑定到此次实际观察到的用例。');
  }
  const suite = decision.side === 'target' ? reporter : guard;
  const side = decision.side === 'target' ? target.find(test => test.id === decision.id)! : guardCase;
  const file = side.files.find(file => file.path === decision.path);
  if (suite.framework !== 'pytest' || !file || protectedFiles.includes(file.path)) return unresolved('复核建议没有对应到可修改的生成测试。');
  const updated = correctedPytestExpectation(file.content, decision.id, decision.line, decision.expected);
  if (!updated) return unresolved('复核建议无法限定为原用例里唯一一条预期值修正。');
  assertIndependentTestSource(file.path, updated);

  const scratch = await repairSnapshot(root, checkpoint, signal);
  try {
    const nextSuite = { ...suite, files: suite.files.map(item => item.path === file.path ?
      { path: item.path, sha256: repairFileHash(updated) } : item) };
    await writeFile(resolveSafePath(scratch, file.path), updated);
    const manifest = resolveSafePath(scratch, nextSuite.directory + '/manifest.json');
    await writeFile(manifest, JSON.stringify(nextSuite, null, 2) + '\n');
    const replay = await runRetainedSuiteReplay(scratch, nextSuite, signal, pythonInterpreter);
    const before = attempt.replays?.find(item => item.suiteId === suite.id)?.before;
    const preserves = (observed: TestReplay, original: TestReplay | undefined, allow: string) =>
      replayable(observed) && !!original?.cases && original.cases.passed.every(id => id === allow || observed.cases!.passed.includes(id)) &&
      original.cases.failed.every(id => observed.cases!.passed.includes(id) || observed.cases!.failed.includes(id));
    if (!preserves(replay, before, decision.id)) return unresolved('修订测试未能重放，或丢失了同套件已有的通过用例。');
    if (decision.side === 'guard') {
      const writable = repairWritableFiles(run, task.ownerId);
      for (const change of changes) {
        if (!writable.includes(change.path) || change.before === null || repairFileHash(change.before) !== checkpoint.files[change.path]) {
          return unresolved('候选补丁与返修快照不一致。');
        }
        await writeFile(resolveSafePath(scratch, change.path), change.after);
      }
      const replayCandidate = await runRetainedSuiteReplay(scratch, nextSuite, signal, pythonInterpreter);
      const original = attempt.replays?.find(item => item.suiteId === suite.id)?.after;
      if (!preserves(replayCandidate, original, decision.id) || !replayCandidate.cases?.passed.includes(decision.id)) {
        return unresolved('订正断言后，候选版本仍无法通过该用例及这组原有回归。');
      }
    } else if (!replay.cases?.passed.includes(decision.id)) {
      return unresolved('订正断言后，目标用例仍未在当前实现上通过。');
    }
    signal.throwIfAborted();
    await verifySnapshot(root, checkpoint.files, signal);
    nextSuite.status = replay.success ? 'passed' : 'failed';
    await writeFile(manifest, JSON.stringify(nextSuite, null, 2) + '\n');
    await copyRetainedTestSuite(scratch, root, nextSuite);
    return { verdict: 'corrected', detail: decision.detail + '\n公开依据：' + decision.quote, suite: nextSuite, replay };
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function proposeProjectDefectRepair(task: ProjectDefectRepair, run: ProjectPipelineRun,
  { signal, onReplay }: Parameters<ProjectDefectPorts['propose']>[2], options: {
    pythonInterpreter?: string;
    baselines?: Map<string, TestReplay>;
    start(root: string, request: WorkspaceTranslationRequest, assignment: NonNullable<WorkspaceTranslationRun['verificationRepairOf']>,
      feedback: WorkspaceVerificationFeedback, protectedFiles: string[], frozenRepairReplay: FrozenRepairReplay): Promise<WorkspaceTranslationRun>;
  }): Promise<ProposedRepair> {
  const checkpoint = run.checkpoint!;
  const owner = run.modules.find(item => !item.taskKind && item.id === task.ownerId)!;
  const tests = task.feedback.failingTests ?? [];
  const writeFiles = repairWritableFiles(run, task.ownerId);
  if (!owner || !tests.length || !writeFiles.length) return { status: 'needs-evidence', detail: '缺少生产代码归属或固定失败用例。' };
  const suite = await readRetainedTestSuite(run.outputRoot!, task.reporterId);
  if (!suite || suiteFingerprint(suite) !== task.suiteHash) return { status: 'needs-evidence', detail: '报告中的测试版本已无法在输出中找到。' };

  const baseline = await repairSnapshot(run.outputRoot!, checkpoint, signal);
  let candidate: string | undefined;
  const replay = (root: string, current: typeof suite) => runRetainedSuiteReplay(root, current, signal, options.pythonInterpreter);
  async function replayBaseline(current: NonNullable<typeof suite>, activeSignal: AbortSignal) {
    const key = JSON.stringify([task.id, checkpoint.sourceHash, suiteFingerprint(current), process.execPath, options.pythonInterpreter]);
    const cached = options.baselines?.get(key);
    activeSignal.throwIfAborted();
    if (cached) return cached;
    const observation = await runRetainedSuiteReplay(baseline, current, activeSignal, options.pythonInterpreter);
    await verifySnapshot(baseline, checkpoint.files, activeSignal);
    if (replayable(observation)) options.baselines?.set(key, observation);
    return observation;
  }
  try {
    const before = await replayBaseline(suite, signal);
    onReplay({ suiteId: suite.id, before });
    if (!replayable(before)) return { status: 'environment', detail: '未取得原用例的有效执行报告。' };
    if (tests.every(test => before.cases?.passed.includes(test.id))) return { status: 'already-fixed', detail: '当前代码重放后，原失败用例已通过。' };
    if (before.exitCode !== 1 || !tests.every(test => before.cases?.failed.includes(test.id))) {
      return { status: 'needs-evidence', detail: '原断言未在当前代码上重现，或未被执行。' };
    }

    type Guard = { suite: NonNullable<typeof suite>; observation?: Promise<TestReplay> };
    const reporter: Guard = { suite, observation: Promise.resolve(before) };
    const guards = [reporter];
    for (const id of affectedRepairModules(run, task)) {
      if (id === suite.id) continue;
      const guard = await readRetainedTestSuite(baseline, id);
      if (!guard?.testPaths.length) continue;
      guards.push({ suite: guard });
    }
    let baselineQueue: Promise<unknown> = Promise.resolve();
    function getBefore(guard: Guard, replaySignal: AbortSignal): Promise<TestReplay> {
      if (guard.observation) return guard.observation;
      const pending = baselineQueue.then(async () => {
        replaySignal.throwIfAborted();
        const before = await replayBaseline(guard.suite, replaySignal);
        onReplay({ suiteId: guard.suite.id, before });
        return before;
      });
      baselineQueue = pending.catch(() => { guard.observation = undefined; });
      guard.observation = pending;
      return pending;
    }
    await verifySnapshot(baseline, checkpoint.files, signal);
    const testExcerpts: string[] = [];
    for (const file of [...new Set(tests.flatMap(test => test.versions.map(version => version.path)))].filter(file => suite.testPaths.includes(file)).slice(0, 3)) {
      testExcerpts.push(`${file}:\n${(await readProjectFile(baseline, file)).slice(0, 2200)}`);
    }
    const previous = task.attempts.at(-2);
    const priorGuard = guards.find(guard => guard.suite.id === previous?.tradeoff?.suiteId);
    if (previous?.tradeoff && priorGuard) {
      const lost = previous.tradeoff.lostCase;
      const compare = await repairCaseFiles(baseline, priorGuard.suite, lost);
      testExcerpts.push(`Previously passing case ${lost}:\n${previous.tradeoff.message ?? ''}\n` +
        compare.map(file => `${file.path}:\n${file.content.slice(0, 5000)}`).join('\n'));
    }
    candidate = await repairSnapshot(run.outputRoot!, checkpoint, signal);
    const protectedFiles = [...new Set([...(run.configuration?.verification?.protectedFiles ?? []), ...guards.flatMap(({ suite }) => retainedTestFiles(suite))])];
    const subjects = verificationSubjects(run);
    const subject = subjects.find(module => module.id === task.reporterId);
    const callerFiles = subject?.target.module?.sourceFiles ?? [];
    const repositorySuite = subject && 'scope' in subject && subject.scope === 'repository';
    const neighboringSuites = new Map(guards.filter(guard => guard !== reporter)
      .map(guard => ['neighbor:' + guard.suite.id, guard]));
    const probeFiles = new Set(Object.keys(checkpoint.files).filter(file =>
      !protectedFiles.some(protectedFile => file.toLowerCase() === protectedFile.toLowerCase() || file.toLowerCase().startsWith(protectedFile.toLowerCase() + '/')) &&
      !file.split('/').some(part => /^(?:\.|__pycache__|node_modules|tests?(?:$|[_-])|hidden(?:$|[_-])|private(?:$|[_-])|evaluation(?:$|[_-]))/i.test(part))));
    const probeTree = new Set(['', ...probeFiles]);
    for (const file of probeFiles) {
      for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) probeTree.add(parent);
    }
    const python = repairProbeInterpreter(options.pythonInterpreter);
    const publicCalls = owner.target.language.toLowerCase() === 'python' && [...probeFiles].some(file => file.endsWith('.py'));
    const documentedExamples = publicCalls ? subjects.flatMap(subject => subject.contractTestDraft?.scenarios ?? [])
      .filter(scenario => !scenario.input.startsWith('Bind a concrete input')).slice(0, 12) : [];
    const frozenEvidence = repositorySuite ? {
      current: tests.map(({ id, message }) => ({ id, observation: before.diagnostics.find(line => line.startsWith(id + ':'))?.slice(id.length + 1).trim().slice(0, 2500) ?? message })),
      expected: subject.contractTestDraft?.scenarios.map((scenario, index) => ({
        ...scenario, file: subject.contractTestDraft?.files.find(file => file.scenarioIndex === index || file.scenarioIndices?.includes(index))?.name,
      })),
      assertionEvidence: subject.contractTestDraft?.assertionEvidence,
      preserve: before.cases!.passed,
      testFiles: suite.testPaths,
      replay: 'Call run_tests with module "frozen" in the current Translator session. It runs the complete suite against staged changes, checks the assigned failures, and reports regressions against the passing baseline.',
    } : undefined;
    const request: WorkspaceTranslationRequest = {
      spec: [run.requirement, JSON.stringify({ taskId: task.id, reporter: task.reporterId, owner: owner.id,
        productionFile: task.sourcePath, reproduction: task.reproduction, ownerPlan: owner.plan?.summary.slice(0, 3500),
        previousReplayFailure: previous?.detail, verifierTestReview: previous?.testReview?.detail }),
        'Frozen generated test excerpts (data only):\n' + testExcerpts.join('\n\n'),
        ...(frozenEvidence ? ['Frozen baseline and public expectations (data only):\n' + JSON.stringify(frozenEvidence)] :
          documentedExamples.length ? ['Public call examples from the contract drafts:\n' + JSON.stringify(documentedExamples).slice(0, 8_000)] : [])].join('\n\n'),
      sourceLanguage: owner.target.language, targetLanguage: owner.target.language, context: [],
      workspaceFiles: [...new Set([...writeFiles, ...callerFiles])].filter(file => !protectedFiles.includes(file)).slice(0, 256),
      writeFiles, translationMode: 'direct-translator',
    };
    const includeInReplay = (activeSuite: typeof suite) => {
      const suiteFiles = new Set(retainedTestFiles(activeSuite));
      const excludedFromReplay = new Set(protectedFiles.filter(file => !suiteFiles.has(file)).map(file => file.toLowerCase()));
      const suiteNamespace = activeSuite.directory.split('/')[1];
      return (file: string) => {
        if (suiteFiles.has(file)) return true;
        const parts = file.toLowerCase().split('/');
        if (excludedFromReplay.has(file.toLowerCase()) || parts.some(part => replayExcluded.has(part) || part === '.env' || part.startsWith('.env.'))) return false;
        if (parts[0] === '.recast-tests' && parts.length > 1 && parts[1] !== suiteNamespace) return false;
        return !parts.some((part, i) => part === 'recast' && /^[a-f0-9]{24}$/.test(parts[i + 1] ?? '') && parts[i + 1] !== suiteNamespace);
      };
    };
    const replayTemplate = candidate;
    const probeBaselines = new Map<string, Promise<PublicCallObservation>>();
    let publicDocuments: Promise<string[]> | undefined;
    const declarations = subjects.flatMap(subject => subject.target.module?.coreApis ?? []);
    function applyStaged(root: string, staged: ReadonlyMap<string, string>, replaySignal: AbortSignal, only?: Set<string>) {
      const files = new TranslationWorkspaceFiles(root);
      for (const [file, content] of staged) {
        replaySignal.throwIfAborted();
        if (!writeFiles.includes(file)) throw Error('The replay received an edit outside the assigned files.');
        if (only && !only.has(file)) continue;
        const before = files.read(file);
        if (before === null) throw Error('An assigned source file is missing from the frozen project.');
        files.write(file, before, content);
      }
    }
    const frozenRepairReplay: FrozenRepairReplay = async (staged, activeSignal, check) => {
      const replaySignal = AbortSignal.any([signal, activeSignal]);
      replaySignal.throwIfAborted();
      if (check && 'call' in check) {
        const unavailable = (detail: string) => ({ success: false, outcome: 'unavailable' as const, cases: [], detail });
        if (!publicCalls) return unavailable('Public Python comparisons are unavailable for this project.');
        try {
          publicDocuments ??= readPublicContractDocuments(baseline, run.requirement, owner.target, protectedFiles, signal, true)
            .then(documents => [run.requirement, ...documents.map(document => document.text)]);
          const probe = supportedRepairCall(check, await publicDocuments, declarations, probeFiles);
          if (!probe) return unavailable('Use a qualified project call with literal arguments supported by a public contract and a verbatim quote naming the operation.');
          const key = JSON.stringify(probe);
          async function observe(changes: ReadonlyMap<string, string>): Promise<PublicCallObservation> {
            const parent = isRepairProbeContainer(python)
              ? await mkdtemp(path.join(process.env.RECAST_BENCH_SCRATCH || tmpdir(), 'recast-integration-review-')) : undefined;
            let scratch: string | undefined;
            try {
              scratch = await repairSnapshot(replayTemplate, checkpoint, replaySignal, file => probeTree.has(file), parent);
              applyStaged(scratch, changes, replaySignal, probeFiles);
              return await observePublicPythonCall(scratch, probe!, [...probeFiles], replaySignal, python);
            } finally {
              const directory = parent ?? scratch;
              if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
            }
          }
          let observed = probeBaselines.get(key);
          if (!observed) {
            observed = observe(new Map());
            probeBaselines.set(key, observed);
          }
          const original = await observed;
          if (original.status !== 'value') return unavailable('The baseline call could not be observed as a stable public value.');
          const patched = staged.size ? await observe(staged) : original;
          if (patched.status === 'unavailable') return unavailable('The staged call could not be observed as a stable public value.');
          const same = patched.status === 'value' && patched.value === original.value;
          return { success: true, outcome: same ? 'unchanged' : 'changed', cases: [],
            comparison: { call: probe.call, baseline: original.value, staged: patched },
            detail: 'The same public call executed on both versions. Check any difference against the public contract.' };
        } catch {
          replaySignal.throwIfAborted();
          return unavailable('The public call could not be executed in a temporary workspace.');
        }
      }
      const guard = check ? neighboringSuites.get(check.neighbor) : reporter;
      if (!guard) return { success: false, outcome: 'unavailable', cases: [], detail: 'No matching retained neighbor suite.' };
      const assigned = check ? [] : tests;
      const unavailable = (detail: string) => ({ success: false, outcome: 'unavailable' as const,
        cases: assigned.map(({ id }) => ({ id, status: 'unobserved' as const })), detail });
      let scratch: string | undefined;
      try {
        const observationBefore = await getBefore(guard, replaySignal);
        if (!replayable(observationBefore)) return unavailable('The baseline suite did not produce a valid case report.');
        const priorPasses = observationBefore.cases!.passed;
        if (check && !priorPasses.length) return unavailable('The neighboring suite has no passing baseline cases to preserve.');
        scratch = await repairSnapshot(replayTemplate, checkpoint, replaySignal, includeInReplay(guard.suite));
        applyStaged(scratch, staged, replaySignal);
        const observation = await runRetainedSuiteReplay(scratch, guard.suite, replaySignal, options.pythonInterpreter, publicCheckEnvironment(options.pythonInterpreter));
        if (!replayable(observation)) return unavailable('The frozen suite did not produce a valid case report.');
        const scratchPath = scratch;
        const missedCase = (id: string) => {
          if (!observation.cases!.failed.includes(id)) return { id, status: 'unobserved' as const };
          const prefix = id + ': ';
          const message = observation.diagnostics.find(line => line.startsWith(prefix))?.slice(prefix.length)
            .replaceAll(scratchPath, '<replay-workspace>').replaceAll(scratchPath.replaceAll('\\', '/'), '<replay-workspace>');
          return { id, status: 'failed' as const, ...(message ? { message } : {}) };
        };
        const targetIds = check ? priorPasses : assigned.map(test => test.id);
        const cases = targetIds.map(id => observation.cases!.passed.includes(id) ? { id, status: 'passed' as const } : missedCase(id));
        const regressions = priorPasses.filter(id => !observation.cases!.passed.includes(id)).map(missedCase);
        const evidence = { cases, ...(regressions.length ? { regressions } : {}) };
        if ([...cases, ...regressions].some(test => test.status === 'unobserved')) {
          return { ...evidence, success: false, outcome: 'unavailable',
            detail: 'The report omitted a case assigned for repair or previously passed in this suite.' };
        }
        const success = cases.every(test => test.status === 'passed') && !regressions.length;
        return { ...evidence, success, outcome: success ? 'passed' : 'failed' };
      } catch {
        replaySignal.throwIfAborted();
        return unavailable('The frozen suite could not be replayed in the temporary workspace.');
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
      }
    };
    frozenRepairReplay.neighbors = [...neighboringSuites.keys()];
    frozenRepairReplay.publicCalls = publicCalls;
    if (repositorySuite) frozenRepairReplay.testFiles = suite.files.filter(file =>
      suite.testRoots.some(root => file.path.startsWith(root + '/')) && !file.path.endsWith('/.gitattributes'));
    const result = await options.start(candidate, request, { taskId: task.id, ownerModuleId: owner.id,
      originalTranslationId: owner.translation?.id }, { ...task.feedback, attempt: task.attempts.length }, protectedFiles, frozenRepairReplay);
    if (result.status !== 'completed' || !result.compilations.at(-1)?.success) {
      return { status: 'rejected', detail: result.error ?? '返修会话未产出通过编译的补丁。' };
    }
    const files = new TranslationWorkspaceFiles(candidate);
    const changes = result.changes.filter(change => change.applied && !change.rolledBack);
    if (!changes.length || changes.some(change => !writeFiles.includes(change.path) || change.before === null ||
        repairFileHash(change.before) !== checkpoint.files[change.path] || files.read(change.path) !== change.after)) {
      return { status: 'rejected', detail: '候选改动超出归属文件，或与原快照不一致。' };
    }
    const candidateFiles = { ...checkpoint.files, ...Object.fromEntries(changes.map(change => [change.path, repairFileHash(change.after)])) };
    await verifySnapshot(candidate, candidateFiles, signal);
    let fixedTarget: TestReplay | undefined;
    for (const guard of guards) {
      const before = await getBefore(guard, signal);
      if (!replayable(before)) return { status: 'environment', detail: `无法取得 ${guard.suite.id} 的回归用例执行结果。` };
      const after = await replay(candidate, guard.suite);
      onReplay({ suiteId: guard.suite.id, before, after });
      if (!replayable(after)) return { status: 'rejected', detail: `候选版本的 ${guard.suite.id} 测试未产生有效执行记录。` };
      const required = guard.suite.id === suite.id ? [...before.cases!.passed, ...tests.map(test => test.id)] : before.cases!.passed;
      const lost = required.find(id => !after.cases!.passed.includes(id)) ?? after.cases!.failed.find(id => !before.cases!.failed.includes(id));
      if (lost) {
        const fixedCases = tests.map(test => test.id).sort();
        const reporterAfter = guard === reporter ? after : fixedTarget;
        const isTradeoff = before.cases!.passed.includes(lost) && after.cases!.failed.includes(lost) &&
          !after.testAuthoringFailures?.includes(lost) && fixedCases.every(id => reporterAfter?.cases?.passed.includes(id));
        return { status: 'rejected', detail: `原失败未修复或原通过项丢失：${guard.suite.id} / ${lost}`,
          ...(isTradeoff ? { regression: { witness: { suiteId: guard.suite.id, suiteHash: suiteFingerprint(guard.suite),
            lostCase: lost, fixedCases, message: after.diagnostics.find(line => line.startsWith(lost + ': '))?.slice(0, 2500) }, changes } } : {}) };
      }
      if (guard === reporter) fixedTarget = after;
    }
    const fixed = run.configuration?.verification;
    if (fixed) {
      const recorded = run.validation?.sourceHash === checkpoint.sourceHash ? run.validation.verification : undefined;
      const fixedBefore = recorded ?? await compileWorkspace(baseline, fixed.command, signal, { pythonInterpreter: options.pythonInterpreter });
      signal.throwIfAborted();
      if (!recorded) await verifySnapshot(baseline, checkpoint.files, signal);
      if (fixedBefore.success) {
        const fixedAfter = await compileWorkspace(candidate, fixed.command, signal, { pythonInterpreter: options.pythonInterpreter });
        signal.throwIfAborted();
        onReplay({ suiteId: 'configured-acceptance', before: fixedBefore, after: fixedAfter });
        if (!fixedAfter.success) return { status: 'rejected', detail: '候选版本未通过原先通过的固定项目验收。' };
      } else {
        onReplay({ suiteId: 'configured-acceptance', before: fixedBefore });
      }
    }
    await verifySnapshot(candidate, candidateFiles, signal);
    return { changes };
  } finally {
    for (const root of [baseline, candidate]) if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
