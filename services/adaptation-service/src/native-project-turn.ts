import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export type NativeProjectTool = {
  name: string;
  description: string;
  inputSchema: object;
  type?: 'function';
  deferLoading?: boolean;
};
export type NativeProjectCall = { tool: string; path?: string; success: boolean; at: string; resultSuccess?: boolean };
type TokenUsage = { inputTokens: number; outputTokens: number; cacheReadTokens: number };
type NativeProjectTurnOptions = {
  launcher: { executable: string; args: string[] };
  config?: readonly string[];
  model?: string;
  modelProvider?: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  cwd: string;
  environment: NodeJS.ProcessEnv;
  tools: readonly NativeProjectTool[];
  resumeTool?: NativeProjectTool;
  execute(name: string, args: Record<string, unknown>): Promise<unknown>;
  prompt: string;
  sessionId?: string;
  /** Persistent owner thread retained for a later, explicit repair turn. */
  retainSession?: boolean;
  preflightOnly?: boolean;
  signal: AbortSignal;
};

const instructions = 'Use the supplied project tools to read, edit and build the project. Only listed writable files may be changed. Finish by returning your final response.';

export const nativeProjectFeatures = {
  shell_tool: false,
  unified_exec: false,
  multi_agent: false,
  apps: false,
  view_image: false,
  code_mode: false,
  code_mode_only: false,
  code_mode_host: false,
  skip_host_skill_discovery: true,
};

/** Run a single native Codex app-server turn through the registered project tools. */
export async function runNativeProjectTurn(options: NativeProjectTurnOptions) {
  const { launcher, config = [], cwd, signal, tools } = options;
  signal.throwIfAborted();
  const child = spawn(launcher.executable,
    [...launcher.args, ...config.flatMap(value => ['-c', value]), 'app-server', '--listen', 'stdio://'],
    { cwd, env: options.environment, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  let finishTurn!: (turn: any) => void;
  let failTurn!: (error: Error) => void;
  const completed = new Promise<any>((resolve, reject) => { finishTurn = resolve; failTurn = reject; });
  completed.catch(() => {});
  const calls: NativeProjectCall[] = [];
  const allowedTools = new Set(tools.map(tool => tool.name));
  let sequence = 0;
  let stderr = '';
  let lastMessage = '';
  let usage: TokenUsage | undefined;
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
  const request = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  function fail(error: Error) {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    failTurn(error);
  }
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
  child.once('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise<void>(resolve => child.once('close', code => {
    fail(Error('Codex CLI exited ' + code + ': ' + stderr));
    resolve();
  }));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id != null && !message.method) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry?.reject(Error(JSON.stringify(message.error)));
      else entry?.resolve(message.result);
    } else if (message.id != null && message.method === 'item/tool/call') {
      const { tool, arguments: args } = message.params;
      void (async () => {
        let success = true;
        let result: unknown;
        try {
          signal.throwIfAborted();
          if (!allowedTools.has(tool)) throw Error('Tool outside project scope');
          result = await options.execute(tool, args ?? {});
        } catch (error) {
          success = false;
          result = { error: String(error) };
        }
        const passed = (result as { success?: unknown } | undefined)?.success;
        calls.push({
          tool, ...(typeof args?.path === 'string' ? { path: args.path } : {}), success,
          at: new Date().toISOString(), ...(typeof passed === 'boolean' ? { resultSuccess: passed } : {}),
        });
        if (!child.stdin.destroyed) send({
          id: message.id,
          result: { success, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] },
        });
      })().catch(fail);
    } else if (message.id != null) {
      send({ id: message.id, error: { code: -32601, message: 'Outside the benchmark project interface' } });
    } else if (message.method === 'item/completed' && message.params?.item?.type === 'agentMessage') {
      lastMessage = message.params.item.text ?? '';
    } else if (message.method === 'thread/tokenUsage/updated') {
      const total = message.params?.tokenUsage?.total;
      if (total) usage = { inputTokens: total.inputTokens, outputTokens: total.outputTokens, cacheReadTokens: total.cachedInputTokens ?? 0 };
    } else if (message.method === 'turn/completed') {
      finishTurn(message.params.turn);
    }
  });
  const abort = () => {
    fail(Error('Codex trial cancelled'));
    child.kill();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await request('initialize', {
      clientInfo: { name: 'recast_benchmark', version: '1.0' },
      capabilities: { experimentalApi: true },
    });
    send({ method: 'initialized' });
    const params = {
      model: options.model, modelProvider: options.modelProvider, cwd,
      sandbox: 'read-only', approvalPolicy: 'never', developerInstructions: instructions,
    };
    const thread = options.sessionId
      ? await request('thread/resume', { ...params, threadId: options.sessionId })
      : await request('thread/start', {
        ...params, ephemeral: !options.retainSession,
        dynamicTools: [
          ...tools.map(tool => ({ type: 'function', ...tool, deferLoading: false })),
          ...(options.resumeTool ? [options.modelProvider
            ? { type: 'function', ...options.resumeTool, deferLoading: false }
            : { type: 'namespace', name: 'verifier', description: 'Replay a case assigned during repair.',
                tools: [{ type: 'function', ...options.resumeTool, deferLoading: true }] }] : []),
        ],
      });
    const threadId: string = thread.thread.id;
    if (options.preflightOnly) {
      return { threadId, turnId: null, status: 'preflight', calls, error: null, lastMessage, usage };
    }
    await request('turn/start', {
      threadId, effort: options.effort, input: [{ type: 'text', text: options.prompt }],
    });
    const turn = await completed;
    const error = turn.status === 'completed' ? null : (turn.error?.message ?? 'Codex turn ' + turn.status);
    lastMessage ||= turn.items?.filter((item: { type: string }) => item.type === 'agentMessage').at(-1)?.text ?? '';
    return { threadId, turnId: turn.id, status: turn.status, calls, error, lastMessage, usage };
  } finally {
    signal.removeEventListener('abort', abort);
    lines.close();
    child.stdin.end();
    child.kill();
    await closed;
  }
}
