import { createHash } from 'node:crypto';
import { cp, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import type { WorkspaceCompileCommand } from '@forexplore/contracts';
import { compileWorkspace } from './workspace-compiler';
import { maxWorkspaceFileChars, validateWorkspacePath } from './workspace-translation-files';

type Change = { path: string; before: string | null; after: string };
export interface IntegrationGuard {
  id: string;
  /** Optional classification for the configured opaque command on legacy runs. */
  legacyAcceptance?: boolean;
  command: WorkspaceCompileCommand;
  files: string[];
  /** Per-case identities preserve passing cases even in a partially failing suite. */
  passedCases?(root: string): Promise<string[] | undefined>;
}
interface Finding { requirement: string; files: string[]; check: string }
type Check = { id: string; script?: string; guard?: IntegrationGuard };
interface Observation { passed: Set<string>; assertionFailed: boolean; available: boolean; diagnostic: string }
interface Proposal { checkId: string; edits: Change[]; requirement: string }
type GuardRecord = Omit<IntegrationGuard, 'passedCases'> & { reportsCases: boolean };
const probeName = /^[a-zA-Z0-9_-]+\.(?:cjs|mjs|py)$/;
const pythonProbeBootstrap = 'import os, runpy, sys; root = os.getcwd(); src = os.path.join(root, \'src\'); sys.path[:0] = [root] + ([src] if os.path.isdir(src) else []); runpy.run_path(sys.argv[1], run_name="__main__")';
type ReviewEnvironment = {
  source: string; guards: IntegrationGuard[]; sandbox: { executable: string; args: string[] };
  pythonInterpreter?: string; signal: AbortSignal; log(message: string): void;
  saveDeferred?(record: IntegrationReplayRecord): Promise<void>;
};
export interface IntegrationReplayRecord {
  version: 1;
  compile: WorkspaceCompileCommand;
  guards: GuardRecord[];
  visible: string[];
  baseline: Array<[string, string]>;
  probes: Array<{ id: string; script: string }>;
  proposals: Proposal[];
  legacyChanges?: Change[];
  observations: Array<{ phase: 'baseline' | 'candidate'; check: string; requirement?: string;
    passed: string[]; assertionFailed: boolean; available: boolean; diagnostic: string }>;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function recordGuard(guard: IntegrationGuard): GuardRecord {
  return { id: guard.id, command: guard.command, files: guard.files, reportsCases: !!guard.passedCases,
    ...(guard.legacyAcceptance ? { legacyAcceptance: true } : {}) };
}

async function sourceBytes(root: string, path: string): Promise<Buffer> {
  validateWorkspacePath(path);
  const expected = join(root, path);
  for (let current = expected; current !== root; current = dirname(current)) {
    const stat = await lstat(current);
    if (current === expected ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Unsupported integration replay source: ' + path);
    }
  }
  return readFile(expected);
}

function parseFindings(message: string): Finding[] | undefined {
  let value;
  // Some providers prepend prose to the schema response. Accept a complete
  // trailing JSON object, still requiring the same findings and replay proofs.
  const start = message.search(/^\s*\{/m);
  if (start < 0) return;
  try { value = JSON.parse(message.slice(start)); } catch { return; }
  if (!Array.isArray(value?.findings)) return;
  return value.findings.filter((f: Finding) => typeof f?.requirement === 'string' && f.requirement.trim() &&
    Array.isArray(f.files) && f.files.length && f.files.every(p => typeof p === 'string') &&
    typeof f.check === 'string' && probeName.test(f.check));
}

/** The CLI proposal is data. The host freezes separate before/after trees and
 * runs its probes under the CLI sandbox or a configured Python container. */
export async function reviewIntegrationChanges(input: ReviewEnvironment & {
  staging: string; visible: ReadonlyMap<string,string>; changes: Change[];
  message: string; compile: WorkspaceCompileCommand;
}): Promise<Change[]> {
  const { changes, guards, log } = input;
  if (!changes.length) return [];
  const probes: IntegrationReplayRecord['probes'] = [];
  const proposals: Proposal[] = [];
  const parsed = parseFindings(input.message);
  if (!parsed) log('集成报告无法解析，未收到有效的问题清单。');
  const findings = parsed ?? [];
  const staging = await realpath(input.staging);
  const evidence = join(staging, '.agent-tmp', 'integration-checks');
  const source = await realpath(input.source);
  for (const finding of findings) {
    const paths = [...new Set(finding.files)];
    if (!paths.every(p => changes.some(c => c.path === p))) { log('跳过包含未修改文件的问题分组。'); continue; }
    const path = join(evidence, finding.check);
    const resolved = await realpath(path).catch(() => '');
    if (!resolved || relative(staging, resolved).split(sep).join('/') !== '.agent-tmp/integration-checks/' + finding.check ||
        !(await lstat(path)).isFile() || (await lstat(path)).size > 128 * 1024) {
      log('跳过缺少独立复现脚本的问题分组。'); continue;
    }
    const check = { id: 'probe:' + finding.check, script: await readFile(path, 'utf8') };
    if (guards.some(g => g.id === check.id) || probes.some(p => p.id === check.id)) { log('跳过重复的复现脚本。'); continue; }
    const edits: Change[] = [];
    for (const p of paths) {
      validateWorkspacePath(p);
      const change = changes.find(c => c.path === p)!;
      if (findings.filter(f => f.files.includes(p)).length === 1) { edits.push(change); continue; }
      const snapshot = join(evidence, finding.check.replace(/\.[^.]+$/, ''), p);
      const actual = await realpath(snapshot).catch(() => '');
      if (!actual || relative(staging, actual) !== relative(staging, snapshot) ||
          !(await lstat(snapshot)).isFile() || (await lstat(snapshot)).size > 2 * 1024 * 1024) break;
      const bytes = await readFile(snapshot), after = bytes.toString('utf8');
      if (after.length > maxWorkspaceFileChars || after.includes('\0') || !Buffer.from(after).equals(bytes)) break;
      edits.push({ ...change, after });
    }
    if (edits.length !== paths.length) { log('同一文件的多个修复缺少可独立重放的中间版本：' + finding.requirement); continue; }
    probes.push(check); proposals.push({ checkId: check.id, edits, requirement: finding.requirement });
  }
  if (!proposals.length && !guards.some(g => g.legacyAcceptance)) {
    if (parsed) log('缺少可重放的公开行为故障，本轮保留原实现。');
    return [];
  }
  const baseline: IntegrationReplayRecord['baseline'] = [];
  for (const path of new Set([...input.visible.keys(), ...guards.flatMap(g => g.files)])) {
    const bytes = await sourceBytes(source, path);
    const hash = sha256(bytes);
    const frozen = input.visible.get(path);
    if (frozen !== undefined && (frozen.startsWith('\0binary:') ? '\0binary:' + hash : bytes.toString('utf8')) !== frozen) {
      throw new Error('Source changed before independent integration replay: ' + path);
    }
    baseline.push([path, hash]);
  }
  return replayIntegrationChanges({ ...input, source }, { version: 1, compile: input.compile,
    guards: guards.map(recordGuard), visible: [...input.visible.keys()], baseline, probes, proposals, observations: [],
    ...(!proposals.length && !findings.length && guards.length === 1 && guards[0]!.legacyAcceptance ? { legacyChanges: changes } : {}) });
}

/** Replays a host-written record after its testing environment has recovered.
 * The workspace and guard definitions must still match the frozen originals. */
export async function replayIntegrationChanges(input: ReviewEnvironment, record: IntegrationReplayRecord): Promise<Change[]> {
  const { guards, signal, log } = input;
  const source = await realpath(input.source);
  if (record.version !== 1 || JSON.stringify(guards.map(recordGuard)) !== JSON.stringify(record.guards))
    throw new Error('Integration replay guard definitions changed.');
  const hashes = new Map(record.baseline);
  const guardFiles = new Set(guards.flatMap(g => g.files));
  const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const protectedPaths = new Set([...guardFiles].map(pathKey));
  const paths = new Set([...record.visible, ...guardFiles]);
  if (hashes.size !== paths.size || [...paths].some(path => !hashes.has(path)))
    throw new Error('Integration replay baseline is incomplete.');
  const probes = record.probes.map(probe => {
    if (typeof probe.id !== 'string' || !probe.id.startsWith('probe:') || !probeName.test(probe.id.slice(6)) || typeof probe.script !== 'string' ||
        Buffer.byteLength(probe.script) > 128 * 1024) throw new Error('Invalid integration replay probe.');
    return probe;
  });
  const checks: Check[] = [{ id: 'build' }, ...guards.map(guard => ({ id: guard.id, guard })), ...probes];
  const proposals = [...record.proposals];
  if (new Set(checks.map(check => check.id)).size !== checks.length ||
      proposals.some(proposal => !probes.some(probe => probe.id === proposal.checkId)))
    throw new Error('Invalid integration replay check IDs.');
  for (const change of [...proposals.flatMap(proposal => proposal.edits), ...(record.legacyChanges ?? [])]) {
    validateWorkspacePath(change.path);
    if (protectedPaths.has(pathKey(change.path))) throw new Error('Integration replay cannot edit a protected guard file: ' + change.path);
    if (typeof change.after !== 'string' || change.after.length > maxWorkspaceFileChars || change.after.includes('\0') ||
        (change.before !== null && (typeof change.before !== 'string' || hashes.get(change.path) !== sha256(Buffer.from(change.before)))) ||
        (change.before === null && (hashes.has(change.path) || await lstat(join(source, change.path)).then(() => true, error => {
          if (error.code === 'ENOENT') return false;
          throw error;
        })))) throw new Error('Integration replay change has a different baseline: ' + change.path);
  }
  const observations: IntegrationReplayRecord['observations'] = [];
  let hasDeferredChecks = false;
  function defer(check: Check, result: Observation, requirement?: string): void {
    hasDeferredChecks = true;
    log('集成复验环境不可用，保留原实现：' + check.id + (requirement ? ' ' + requirement : '') +
      (result.diagnostic ? '。' + result.diagnostic : ''));
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), 'recast-integration-review-'));
  try {
    const accepted = new Map<string, Change>();
    const pristine = join(root, 'baseline'); await mkdir(pristine);
    const modules = join(source, 'node_modules');
    const hasDependencies = await lstat(modules).then(stat => stat.isDirectory(), error => {
      if (error.code === 'ENOENT') return false; throw error;
    });
    for (const [path, hash] of hashes) {
      const bytes = await sourceBytes(source, path);
      if (sha256(bytes) !== hash) {
        throw new Error('Source changed before independent integration replay: ' + path);
      }
      await mkdir(dirname(join(pristine, path)), { recursive: true });
      await writeFile(join(pristine, path), bytes);
    }
    // Each command runs against a fresh copy. Replays cannot contaminate the
    // deliverable, the original test files, or the next observation.
    async function observe(current: ReadonlyMap<string,Change>, check: Check): Promise<Observation> {
      signal.throwIfAborted();
      const target = await mkdtemp(join(root, 'project-'));
      try {
        if (hasDependencies) await cp(modules, join(target, 'node_modules'), { recursive: true, dereference: true,
          filter: async dependency => {
            const resolved = relative(source, await realpath(dependency));
            if (isAbsolute(resolved) || resolved === '..' || resolved.startsWith('..' + sep)) {
              throw new Error('Integration dependency resolves outside the project: ' + relative(source, dependency));
            }
            return true;
          } });
        for (const path of new Set([...record.visible, ...current.keys(), ...(check.guard?.files ?? [])])) {
          const output = join(target, path);
          await mkdir(dirname(output), { recursive: true });
          const change = current.get(path);
          if (change) await writeFile(output, change.after);
          else await copyFile(join(pristine, path), output);
        }
        let command = check.guard?.command ?? record.compile;
        const environment: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1',
          RECAST_INTEGRATION_PROJECT_ROOT: target };
        if (check.script !== undefined) {
          const script = join(target, '.recast-integration-probe', basename(check.id.slice(6)));
          await mkdir(dirname(script), { recursive: true }); await writeFile(script, check.script);
          const python = input.pythonInterpreter || environment.PYTHON_COMMAND || (process.platform === 'win32' ? 'python' : 'python3');
          const pythonProbe = script.endsWith('.py');
          // Only the benchmark host may explicitly designate its container launcher.
          const launcher = process.env.RECAST_INTEGRATION_CONTAINER_PYTHON;
          const container = pythonProbe && launcher && isAbsolute(launcher) && isAbsolute(python) &&
            (process.platform === 'win32' ? normalize(python) === normalize(launcher) : python === launcher);
          const child = pythonProbe ? [python, '-I', '-B', '-c', pythonProbeBootstrap, script] : [process.execPath, script];
          command = container ? { executable: launcher, args: ['--recast-integration-probe', script] } : {
            executable: input.sandbox.executable,
            args: [...input.sandbox.args, 'sandbox', '-P', ':workspace', '-C', target,
              ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []), '--', ...child],
          };
          // The standalone CLI cannot launch as the desktop's registered Core.
          for (const name of Object.keys(environment)) {
            if (/^(?:CODEX_WINDOWS_REGISTERED_CORE|CODEX_HOME|RECAST_INTEGRATION_CONTAINER_PYTHON)$|(?:API_KEY|TOKEN|PASSWORD|SECRET)$/i.test(name)) delete environment[name];
          }
        }
        const result = await compileWorkspace(target, command, signal, { pythonInterpreter: input.pythonInterpreter, environment });
        signal.throwIfAborted();
        const passed = new Set<string>();
        if (result.success) passed.add(check.id);
        let caseDiagnostic = '';
        const cases = await check.guard?.passedCases?.(target).catch(error => {
          caseDiagnostic = error instanceof Error ? error.message : String(error);
          return undefined;
        });
        for (const id of cases ?? []) passed.add(check.id + '/' + id);
        // Probes explicitly distinguish a caller-visible assertion failure
        // from a missing runtime, broken launch or setup/import failure.
        const assertionFailed = !result.success && result.exitCode === 1 && (check.script === undefined ?
          !!check.guard?.legacyAcceptance && /\bAssertionError\b|\bassertion failed\b|\bfailed assertion\b/i.test(result.output) :
          result.output.split(/\r?\n/).some(line => /^RECAST_ASSERTION_FAILED(?:[ \t]|$)/.test(line.trim())));
        const launcherError = result.output.match(/^RECAST_PYTHON_ENVIRONMENT_ERROR:.*$/m)?.[0];
        const environmentFailure = result.exitCode === null || result.output.includes('Compilation timed out.') || !!launcherError ||
          check.script !== undefined && !result.success && !assertionFailed;
        const missingCases = !!check.guard?.passedCases && cases === undefined;
        return { passed, assertionFailed,
          available: !environmentFailure && !missingCases,
          diagnostic: (launcherError || caseDiagnostic || result.diagnostics[0] ||
            (missingCases ? '缺少本次实际执行的用例报告。' : '')).slice(0, 240) };
      } finally { await rm(target, { recursive: true, force: true, maxRetries: 3 }); }
    }
    async function runCheck(current: ReadonlyMap<string, Change>, check: Check, requirement?: string): Promise<Observation> {
      const result = await observe(current, check);
      observations.push({ phase: requirement === undefined ? 'baseline' : 'candidate', check: check.id, requirement,
        ...result, passed: [...result.passed] });
      return result;
    }
    const observed = new Map<string,Observation>();
    for (const check of checks) {
      const result = await runCheck(accepted, check);
      if (!result.available) {
        defer(check, result);
        if (check.script === undefined) return [];
        continue;
      }
      observed.set(check.id, result);
    }
    // Preconfigured failing project checks can themselves supply a witness
    // for legacy callers. A successful build alone never authorizes an edit.
    if (!proposals.length && record.legacyChanges && guards.length === 1 &&
        guards[0]!.legacyAcceptance && observed.get(guards[0]!.id)?.assertionFailed) {
      proposals.push({ checkId: guards[0]!.id, edits: record.legacyChanges, requirement: 'Configured project acceptance' });
    }
    for (const proposal of proposals) {
      const before = observed.get(proposal.checkId);
      if (!before) continue;
      if (!before.assertionFailed) { log('未复现，保留当前实现：' + proposal.requirement + (before.diagnostic ? '。' + before.diagnostic : '')); continue; }
      const candidate = new Map(accepted);
      for (const change of proposal.edits) candidate.set(change.path, change);
      const tested = new Map<string,Observation>();
      let regression: string | undefined;
      for (const check of checks) {
        const previous = observed.get(check.id);
        if (!previous) continue;
        const result = await runCheck(candidate, check, proposal.requirement);
        if (!result.available) {
          defer(check, result, proposal.requirement);
          regression = check.id;
          break;
        }
        tested.set(check.id, result);
        regression = [...previous.passed].find(id => !result.passed.has(id));
        if (regression || check.id === proposal.checkId && !result.passed.has(check.id) || check.id === 'build' && !result.passed.has('build')) {
          regression ??= check.id; break;
        }
      }
      if (regression) { log('保留原实现，候选未通过 ' + regression + '：' + proposal.requirement); continue; }
      for (const [id, result] of tested) observed.set(id, result);
      for (const change of proposal.edits) accepted.set(change.path, change);
      log('复现用例由失败变为通过，原通过项已重放：' + proposal.requirement);
    }
    if (!accepted.size) log('本轮没有通过独立复验的修复，生产文件保持集成前版本。');
    return [...accepted.values()].sort((a, b) => a.path.localeCompare(b.path));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    if (hasDeferredChecks && input.saveDeferred) await input.saveDeferred({ ...record, observations });
  }
}
