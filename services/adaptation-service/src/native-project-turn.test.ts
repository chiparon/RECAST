import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runNativeProjectTurn } from './native-project-turn';

it('uses one native turn with full tool results and preserves explicit owner resume', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'recast-native-project-test-'));
  try {
    const script = join(directory, 'cli.cjs');
    const cwd = join(directory, 'cwd');
    await mkdir(cwd);
    await writeFile(script, `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://']);
      assert.deepEqual(fs.readdirSync(process.cwd()), []);
      const send = message => console.log(JSON.stringify(message));
      let threadId, turns = 0;
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params, result } = JSON.parse(line);
        if (method === 'initialize') {
          assert.equal(params.clientInfo.name, 'recast_benchmark');
          send({ id, result: {} });
        } else if (method === 'thread/start' || method === 'thread/resume') {
          assert.equal(params.approvalPolicy, 'never');
          assert.equal(params.sandbox, 'read-only');
          assert.match(params.developerInstructions, /^Use the supplied project tools/);
          if (method === 'thread/start') {
            assert.deepEqual(params.dynamicTools.map(tool => [tool.name, tool.deferLoading]), [['read_file', false]]);
            threadId = params.ephemeral ? 'ephemeral-thread' : 'owner-thread';
          } else {
            assert.equal(params.threadId, 'owner-thread');
            assert.equal(params.dynamicTools, undefined);
            threadId = 'owner-thread';
          }
          send({ id, result: { thread: { id: threadId } } });
        } else if (method === 'turn/start') {
          assert.equal(++turns, 1);
          assert.equal(params.threadId, threadId);
          assert.equal(params.effort, 'high');
          assert.deepEqual(params.input, [{ type: 'text', text: 'project requirements' }]);
          send({ id, result: {} });
          send({ id: 'read', method: 'item/tool/call', params: { tool: 'read_file', arguments: { path: 'main.py' } } });
        } else if (id === 'read') {
          assert.equal(result.success, true);
          assert.deepEqual(JSON.parse(result.contentItems[0].text), { content: 'x'.repeat(40_000), hash: 'original' });
          send({ id: 'denied', method: 'item/tool/call', params: { tool: 'unknown' } });
        } else if (id === 'denied') {
          assert.equal(result.success, false);
          assert.deepEqual(JSON.parse(result.contentItems[0].text), { error: 'Error: Tool outside project scope' });
          send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'finished' } } });
          send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 18, outputTokens: 7, cachedInputTokens: 3 } } } });
          send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } });
        }
      });
    `);
    const execute = vi.fn(async () => ({ content: 'x'.repeat(40_000), hash: 'original' }));
    const options = {
      launcher: { executable: process.execPath, args: [script] }, effort: 'high' as const,
      cwd, environment: process.env, tools: [{ name: 'read_file', description: 'Read source.', inputSchema: {} }],
      execute, prompt: 'project requirements', signal: AbortSignal.timeout(10_000),
    };
    const preflight = await runNativeProjectTurn({ ...options, preflightOnly: true });
    expect(preflight).toMatchObject({ status: 'preflight', turnId: null, threadId: 'ephemeral-thread', calls: [] });
    expect(execute).not.toHaveBeenCalled();

    const owner = await runNativeProjectTurn({ ...options, retainSession: true });
    expect(owner).toMatchObject({ status: 'completed', threadId: 'owner-thread', lastMessage: 'finished',
      usage: { inputTokens: 18, outputTokens: 7, cacheReadTokens: 3 },
      calls: [{ tool: 'read_file', path: 'main.py', success: true }, { tool: 'unknown', success: false }],
    });
    const repair = await runNativeProjectTurn({ ...options, sessionId: owner.threadId, retainSession: true });
    expect(repair).toMatchObject({ status: 'completed', threadId: 'owner-thread', lastMessage: 'finished' });
    expect(execute.mock.calls).toEqual([['read_file', { path: 'main.py' }], ['read_file', { path: 'main.py' }]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
