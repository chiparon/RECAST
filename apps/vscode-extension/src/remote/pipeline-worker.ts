import path from 'node:path';
import { copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline as transfer } from 'node:stream/promises';
import { DEFAULT_LLM_SETTINGS, parseLlmSettings, type LlmSettings } from '@forexplore/contracts';
import { resolveVerifierPython } from '@forexplore/translation-verifier-service/python-environment';
import { ProjectExecution } from '../project-execution';
import { BackendProcess } from '../backend-process';
import { CodeIntelligenceHost, codeIntelligenceRuntimeOptionsFromEnvironment } from '../code-intelligence-host';
import { ConfiguredModelReranker } from '../model-reranker';
import { HttpModuleHierarchyPlanner } from '../module-hierarchy-client';
import { requestSemanticModuleMigrationProposal } from '../module-plan-client';
import { setModelCredentialProvider } from '../local-fetch';
import { applyKylinRuntimeEnvironment } from '../kylin-runtime';
import { packProject } from './project-archive.mjs';

interface Input { directory: string; name: string; requirement: string; historyOnly?: boolean;
  config: { history: string[]; apiKey: string; apiBase: string; model: string; provider: LlmSettings['provider'] } }
const stop = new AbortController();
process.on('disconnect', () => stop.abort());
process.on('message', (msg: { type?: string }) => { if (msg.type === 'cancel') stop.abort(); });
function send(message: Record<string, unknown>) {
  if (process.connected) process.send?.(message, () => {});
}
process.once('message', async (input: Input) => {
  try {
    await run(input);
    send({ type: 'done' });
  } catch (error) {
    send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  } finally { if (process.connected) process.disconnect?.(); }
});

async function run({ directory, name, requirement, config, historyOnly }: Input) {
  applyKylinRuntimeEnvironment();
  const extensionPath = path.resolve(__dirname, '../..');
  const { signal } = stop;
  const source = historyOnly ? directory : path.join(directory, 'source');
  const model = { ...parseLlmSettings({ ...DEFAULT_LLM_SETTINGS, provider: config.provider, apiBase: config.apiBase, model: config.model }), apiKey: config.apiKey };
  function progress(stage: string, message: string) {
    send({ type: 'progress', stage, message: message.replaceAll(config.apiKey, '[redacted]') });
  }
  const endpoint = () => backend.url ?? 'http://127.0.0.1:8788';
  let index: CodeIntelligenceHost;
  const backend = new BackendProcess(async () => ({
    url: 'http://127.0.0.1:8788', extensionPath, workspaceRoot: source, workspaceTranslation: false,
    trusted: true, autoStart: true, dynamicPort: true,
    semanticPort: Number(new URL(await index.startSemanticQueryServer({ port: 0 })).port),
  }), message => progress('backend', message));
  setModelCredentialProvider(async url => url.origin === backend.url ? { apiKey: model.apiKey,
    settings: { provider: model.provider, model: model.model, apiBase: model.apiBase, maxOutputTokens: model.maxOutputTokens } } : undefined);
  const runtimeOptions = codeIntelligenceRuntimeOptionsFromEnvironment({ CODE_INTELLIGENCE_SEEKDB_DATABASE: 'recast', ...process.env }, { allowInMemory: false });
  runtimeOptions.moduleCandidateReranker = new ConfiguredModelReranker(endpoint, () => backend.ensure());
  index = new CodeIntelligenceHost({ runtimeOptions,
    hierarchyPlanner: new HttpModuleHierarchyPlanner(endpoint),
    planProject: async scope => { await backend.ensure(); return requestSemanticModuleMigrationProposal(endpoint(), scope, undefined, signal); },
    output: { appendLine: message => progress('indexing', message) },
  });
  try {
    // Start the semantic listener and its model backend before indexing schedules module analysis.
    await backend.ensure(); signal.throwIfAborted();
    const repos = config.history.map(localPath => ({ role: 'history' as const, localPath }));
    const result = await index.synchronize({ repositories: historyOnly ? repos : [...repos, { role: 'target', localPath: source, displayName: name }],
      scanRoles: historyOnly ? ['history'] : ['target'], signal });
    if (result.failedRepositoryIds.length || result.presentation.status === 'error') throw Error('工程索引失败，请查看索引进度。');
    const entries = await index.explorerData();
    if (historyOnly) {
      for (const entry of entries) await index.ensureProjectModel({ repositoryId: entry.repository.repositoryId,
        projectId: entry.projectId, analysisRevision: entry.index.analysisRevision }, signal);
      return;
    }
    const target = entries.find(entry => entry.repository.role === 'target');
    if (!target) throw Error('请选择一个可识别的项目根目录上传；多工程仓库可选择其中一个子工程。');
    const exec = new ProjectExecution({ storageRoot: directory, extensionPath, codeIntelligence: index,
      endpoint: () => ({ url: endpoint() }), ensureStarted: () => backend.ensure(), model: async () => model,
      selectRoot: () => {}, checkInput: () => {}, settings: () => ({
        compileCommand: process.env.ADAPTATION_WORKSPACE_COMPILE_COMMAND ? JSON.parse(process.env.ADAPTATION_WORKSPACE_COMPILE_COMMAND) : undefined,
        verification: process.env.ADAPTATION_WORKSPACE_VERIFICATION ? JSON.parse(process.env.ADAPTATION_WORKSPACE_VERIFICATION) : undefined,
      }),
      resolvePython: root => resolveVerifierPython(root, process.env),
      changed: run => progress(run.stage, run.error ?? run.events.at(-1)?.message ?? run.status) });
    signal.throwIfAborted();
    const job = exec.pipeline.start({ repositoryId: target.repository.repositoryId, projectId: target.projectId, requirement, topK: 4 });
    const cancel = () => exec.pipeline.cancel(job.id);
    signal.addEventListener('abort', cancel, { once: true });
    try { await exec.pipeline.idle(); await exec.pipeline.flush(); } finally { signal.removeEventListener('abort', cancel); }
    const resultRun = exec.pipeline.current!;
    if (resultRun.status !== 'completed') throw Error(resultRun.error ?? '流水线结束状态：' + resultRun.status);
    await copyFile(path.join(exec.files.directory(job.id), 'acceptance-report.md'), path.join(directory, 'report.md'));
    await transfer(packProject(exec.files.output(resultRun)), createWriteStream(path.join(directory, 'result.tar.gz')));
  } finally { backend.dispose(); index.dispose(); }
}
