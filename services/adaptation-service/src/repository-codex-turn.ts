import { resolveCodexCommand } from './codex-command';
import { nativeProjectFeatures, runNativeProjectTurn, type NativeProjectTool } from './native-project-turn';
import { openRepositoryProvider, type RepositoryProvider } from './repository-provider';
import { repairReplayTool } from './repository-project-tools';

interface Options {
  command: string;
  model?: string;
  cwd: string;
  home?: string;
  environment: NodeJS.ProcessEnv;
  provider?: RepositoryProvider;
  tools: readonly NativeProjectTool[];
  execute(name: string, args: Record<string, unknown>): Promise<unknown>;
  prompt: string;
  sessionId?: string;
  retainSession?: boolean;
  signal: AbortSignal;
}

/** Project tools operate on staging while native Codex owns the turn in an empty directory. */
export async function runRepositoryTurn(options: Options) {
  const { signal, cwd, tools } = options;
  signal.throwIfAborted();
  const started = Date.now();
  const sourceEnv = { ...process.env, ...options.environment };
  const launcher = await resolveCodexCommand(options.command, { cwd, environment: sourceEnv });
  const proxy = options.provider ? await openRepositoryProvider(options.provider, tools, signal) : undefined;
  try {
    const retained = new Set(['path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'lang',
      'localappdata', 'appdata', 'systemdrive', 'electron_run_as_node']);
    const environment: NodeJS.ProcessEnv = proxy
      ? Object.fromEntries(Object.entries(sourceEnv).filter(([name]) => retained.has(name.toLowerCase())))
      : { ...sourceEnv };
    const home = options.home ?? options.environment.CODEX_HOME;
    if (home) Object.assign(environment, { CODEX_HOME: home, USERPROFILE: home, HOME: home });
    Object.assign(environment, proxy?.environment);
    const config = [
      'model_reasoning_effort="high"', 'approval_policy="never"', 'sandbox_mode="read-only"',
      'web_search="disabled"', 'project_doc_max_bytes=0',
      ...Object.entries(nativeProjectFeatures).map(([feature, enabled]) => 'features.' + feature + '=' + enabled),
      ...(proxy?.config ?? []),
    ];
    const turn = await runNativeProjectTurn({
      launcher, config, model: options.model, modelProvider: proxy ? 'recast_project' : undefined, effort: 'high',
      cwd, environment, tools, execute: options.execute, prompt: options.prompt, signal,
      // Codex binds dynamic tool names at thread/start. The provider and the
      // dispatcher expose only this turn's tools, even on a resumed owner.
      resumeTool: options.retainSession && !tools.some(tool => tool.name === repairReplayTool.name) ? repairReplayTool : undefined,
      sessionId: options.sessionId, retainSession: options.retainSession ?? Boolean(options.sessionId),
    });
    if (turn.error) throw Error(turn.error);
    if (!turn.lastMessage.trim()) throw Error('Codex completed the repository turn without a final response.');
    const usage = proxy?.usage.requests
      ? { inputTokens: proxy.usage.inputTokens, outputTokens: proxy.usage.outputTokens, cacheReadTokens: proxy.usage.cacheReadTokens }
      : turn.usage;
    return {
      sessionId: turn.threadId, lastMessage: turn.lastMessage,
      startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, usage, calls: turn.calls, exitCode: 0 as const,
    };
  } finally {
    await proxy?.close();
  }
}
