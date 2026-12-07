import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { openRepositoryProvider } from './repository-provider';

it.each([false, true])('only offers this turn’s tools upstream (Verifier replay: %s)', async repair => {
  const names = ['list_files','read_file','write_file','edit_file','compile'];
  if (repair) names.push('run_tests');
  const tools = names.map(name => ({ name, description: name, inputSchema: { type: 'object' } }));
  const seen: { tools: { name: string }[]; input: unknown[]; store: boolean }[] = [];
  let upstreamKey = '';
  let unexpected = false;
  const upstream = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    upstreamKey = request.headers.authorization ?? '';
    seen.push(JSON.parse(Buffer.concat(chunks).toString()));
    const item = { type: 'function_call', name: unexpected ? (repair ? 'exec_command' : 'run_tests') : names.at(-1) };
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + JSON.stringify({ type: 'response.output_item.done', item }) + '\n\n');
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = await openRepositoryProvider({ baseUrl: 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port, apiKey: 'fixture' },
    tools, new AbortController().signal);
  try {
    const entry = proxy.config.find(line => line.includes('.base_url='))!;
    const url = JSON.parse(entry.slice(entry.indexOf('=') + 1)) + '/responses';
    const opts = { method: 'POST', headers: { Authorization: 'Bearer ' + proxy.environment.RECAST_PROJECT_PROVIDER_KEY }, body: JSON.stringify({
      input: [{ type: 'additional_tools', tools: [{ name: 'exec_command' }] }, { role: 'user', content: 'Implement' }],
      tools: [{ name: 'shell' }], store: true,
    }) };
    expect((await fetch(url, { ...opts, headers: {} })).status).toBe(401);
    expect((await fetch(url, opts)).status).toBe(200);
    expect(upstreamKey).toBe('Bearer fixture');
    expect(seen[0]?.tools.map(tool => tool.name)).toEqual(tools.map(tool => tool.name));
    expect(seen[0]?.input).toEqual([{ role: 'user', content: 'Implement' }]);
    expect(seen[0]?.store).toBe(false);
    unexpected = true;
    expect((await fetch(url, opts)).status).toBe(502);
  } finally {
    await proxy.close();
    await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
  }
});
