/** Replay a trusted Host record without invoking the Integration Agent. */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { integrationGuards } from '../apps/vscode-extension/src/project-integration-guards.js';
import { resolveCodexCommand } from '../services/adaptation-service/src/codex-command.js';
import { replayIntegrationChanges, type IntegrationReplayRecord } from '../services/adaptation-service/src/integration-repair-review.js';

const { values } = parseArgs({ options: {
  target: { type: 'string' }, record: { type: 'string' }, codex: { type: 'string' }, python: { type: 'string' },
} });
if (!values.target || !values.record) {
  throw new Error('Usage: node --import tsx scripts/replay-integration-repairs.mts --target <project> --record <host-record> [--codex <command>] [--python <interpreter>]');
}
const source = resolve(values.target);
const record = JSON.parse(await readFile(resolve(values.record), 'utf8')) as IntegrationReplayRecord;
const retained = await integrationGuards(source, record.guards.filter(guard => guard.reportsCases)
  .map(guard => {
    if (!guard.id.startsWith('retained:')) throw new Error('Unsupported retained guard: ' + guard.id);
    return guard.id.slice('retained:'.length);
  }));
const guards = record.guards.map(guard => {
  if (!guard.reportsCases) return guard;
  const current = retained.find(entry => entry.id === guard.id);
  if (!current) throw new Error('Retained guard is missing: ' + guard.id);
  // A VS Code run can record Electron's executable. The retained runner is
  // a Node script, so rebuild the same command with this process's executable.
  guard.command = { ...guard.command, executable: current.command.executable };
  return current;
});
let deferred = false;
const changes = await replayIntegrationChanges({
  source, guards, signal: new AbortController().signal,
  sandbox: await resolveCodexCommand(values.codex ?? process.env.ADAPTATION_CODEX_COMMAND ?? 'codex',
    { cwd: process.cwd(), environment: process.env }),
  pythonInterpreter: values.python ?? process.env.PYTHON_COMMAND,
  log: message => console.error(message),
  saveDeferred: async () => { deferred = true; },
}, record);
console.log(JSON.stringify({ deferred, changes }, null, 2));
if (deferred) process.exitCode = 2;
