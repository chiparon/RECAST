import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RepositoryProvider {
  baseUrl: string;
  apiKey: string;
}
type ProjectTool = { name: string; description: string; inputSchema: object };
const sourceTools = ['compile', 'edit_file', 'list_files', 'read_file', 'write_file'];

/** Codex may advertise built-ins in addition to dynamic tools even in read-only mode.
 * Present the registered project tools as plain Responses functions, as the CLI baseline does. */
export async function openRepositoryProvider(provider: RepositoryProvider, tools: readonly ProjectTool[], signal: AbortSignal) {
  signal.throwIfAborted();
  const allowed = new Set(tools.map(tool => tool.name));
  if (!sourceTools.every(tool => allowed.has(tool)) || allowed.size !== tools.length ||
      allowed.size !== sourceTools.length + Number(allowed.has('run_tests'))) throw Error('Invalid repository tool registration.');
  const base = new URL(provider.baseUrl.replace(/\/+$/, '') + '/');
  if (!['http:', 'https:'].includes(base.protocol)) throw Error('Invalid repository model endpoint.');
  const token = randomBytes(32).toString('hex');
  const lifetime = new AbortController();
  const upstream = AbortSignal.any([signal, lifetime.signal]);
  const functions = tools.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, parameters: inputSchema, strict: false }));
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 };
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401).end(); return; }
      if (req.method !== 'POST' || !['/responses', '/responses/compact'].includes(req.url ?? '')) { res.writeHead(404).end(); return; }
      const compact = req.url === '/responses/compact';
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!compact) {
        body.tools = functions;
        if (Array.isArray(body.input)) body.input = body.input.filter((item: { type?: string }) => item?.type !== 'additional_tools');
        body.store = false;
      }
      const response = await fetch(new URL(compact ? 'responses/compact' : 'responses', base), {
        method: 'POST', redirect: 'error', signal: upstream, headers: { Authorization: 'Bearer ' + provider.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const mime = response.headers.get('content-type') ?? 'application/json';
      const text = await response.text();
      if (response.ok && !compact) {
        const frames = mime.includes('text/event-stream')
          ? text.split(/\r?\n\r?\n/).flatMap(frame => {
            const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            return data && data !== '[DONE]' ? [JSON.parse(data)] : [];
          }) : [{ response: JSON.parse(text) }];
        for (const frame of frames) {
          for (const item of [...(frame.response?.output ?? []), ...(frame.item ? [frame.item] : [])]) {
            if (item.type === 'function_call' && !allowed.has(item.name)) throw Error('Provider returned a tool outside the registered repository interface.');
            if (['local_shell_call', 'custom_tool_call', 'web_search_call', 'computer_call', 'mcp_call', 'shell_call', 'apply_patch_call'].includes(item.type)) throw Error('Provider returned an unregistered native tool.');
          }
        }
        const terminal = frames.reverse().find((frame: { response?: { usage?: unknown } }) => frame.response?.usage)?.response;
        if (terminal?.usage) {
          usage.requests++;
          usage.inputTokens += terminal.usage.input_tokens ?? 0;
          usage.outputTokens += terminal.usage.output_tokens ?? 0;
          usage.cacheReadTokens += terminal.usage.input_tokens_details?.cached_tokens ?? 0;
        }
      }
      const retry = response.headers.get('retry-after');
      if (retry) res.setHeader('Retry-After', retry);
      res.writeHead(response.status, { 'Content-Type': mime }).end(response.ok ? text : text.replaceAll(provider.apiKey, '[redacted]'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Repository model request failed.';
      if (!res.destroyed) res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: detail.replaceAll(provider.apiKey, '[redacted]') } }));
    }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const id = 'recast_project';
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return {
    usage,
    config: [`model_provider="${id}"`, `model_providers.${id}.name="RECAST project tools"`,
      `model_providers.${id}.base_url="${url}"`, `model_providers.${id}.wire_api="responses"`,
      `model_providers.${id}.env_key="RECAST_PROJECT_PROVIDER_KEY"`, `model_providers.${id}.supports_websockets=false`,
      `model_providers.${id}.request_max_retries=2`, `model_providers.${id}.stream_max_retries=2`],
    environment: { RECAST_PROJECT_PROVIDER_KEY: token } as NodeJS.ProcessEnv,
    async close() {
      lifetime.abort();
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
