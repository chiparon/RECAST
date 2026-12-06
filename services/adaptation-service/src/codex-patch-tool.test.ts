import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { resolveCodexCommand } from './codex-command';
import { codexPatchToolFile, writeCodexPatchTool } from './codex-patch-tool';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
async function fixture(parent?: string) {
  const root = parent ? join(parent, 'staging') : await mkdtemp(join(tmpdir(), 'recast patch 空格-'));
  if (parent) await mkdir(root);
  else roots.push(root);
  await mkdir(join(root, '.agent-tmp'));
  await mkdir(join(root, 'target'));
  return root;
}
const patch = '*** Begin Patch\n*** Add File: target/文件 name.cs\n+public const string Text = "租户 \\ path $value `tick";\n*** End Patch';
const shellTimeoutMs = 30_000;

it('preserves patch bytes across the actual platform shell and a Node CLI launcher', async () => {
  const root = await fixture();
  const cli = join(root, 'capture.cjs');
  await writeFile(cli, "require('node:fs').writeFileSync('captured.txt', process.argv[3]);");
  await writeCodexPatchTool(root, { executable: process.execPath, args: [cli] });
  await writeFile(join(root, 'change.patch'), '\uFEFF' + patch.replaceAll('\n', '\r\n') + '\r\n');
  const quote = (value: string) => `'${value.replaceAll("'", process.platform === 'win32' ? "''" : `'"'"'`)}'`;
  const command = `${quote(process.execPath)} ${codexPatchToolFile} change.patch`;
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `& ${command}; exit $LASTEXITCODE`], { cwd: root, encoding: 'utf8', windowsHide: true })
    : spawnSync('sh', ['-c', command], { cwd: root, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(await readFile(join(root, 'captured.txt'), 'utf8')).toBe(patch);
}, shellTimeoutMs + 5_000);

it('retains the real patch failure and nonzero exit code for diagnosis', async () => {
  const root = await fixture();
  const cli = join(root, 'failure.cjs');
  await writeFile(cli, "process.stderr.write('Failed to find expected lines: original context');process.exitCode=17;");
  await writeCodexPatchTool(root, { executable: process.execPath, args: [cli] });
  await writeFile(join(root, 'change.patch'), patch);
  const result = spawnSync(process.execPath, [codexPatchToolFile, 'change.patch'], { cwd: root, encoding: 'utf8' });
  expect(result.status).toBe(17);
  expect(JSON.parse(await readFile(join(root, '.agent-tmp/recast-patch-results.jsonl'), 'utf8'))).toMatchObject({ exitCode: 17, error: expect.stringContaining('original context') });
});

it('applies one large Codex patch to several files through file transport', async () => {
  const root = await fixture();
  const line = '段落 "quotes" \\ $ ` '.repeat(4_000);
  await writeFile(join(root, 'target', '输入 文件.js'), 'anchor\nold\nkeep\ntail\n');
  await writeFile(join(root, 'target', 'remove.txt'), 'obsolete');
  await writeFile(join(root, 'target', 'before.js'), 'move\n');
  await writeCodexPatchTool(root, { executable: 'unneeded-legacy-cli', args: [] });
  await writeFile(join(root, 'change.patch'), [
    '*** Begin Patch',
    '*** Update File: target/输入 文件.js',
    '@@ anchor',
    '-old',
    '+' + line,
    ' keep',
    '@@',
    '-tail',
    '+done',
    '*** End of File',
    '*** Add File: target/新增 文件.js',
    '+new',
    '*** Delete File: target/remove.txt',
    '*** Update File: target/before.js',
    '*** Move to: target/nested/after file.js',
    '@@',
    '-move',
    '+moved',
    '*** End Patch',
  ].join('\n'));
  const result = spawnSync(process.execPath, [codexPatchToolFile, 'change.patch'], { cwd: root, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(await readFile(join(root, 'target', '输入 文件.js'), 'utf8')).toBe('anchor\n' + line + '\nkeep\ndone\n');
  expect(await readFile(join(root, 'target', '新增 文件.js'), 'utf8')).toBe('new\n');
  expect(await readFile(join(root, 'target', 'nested', 'after file.js'), 'utf8')).toBe('moved\n');
  await expect(readFile(join(root, 'target', 'remove.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(root, 'target', 'before.js'))).rejects.toMatchObject({ code: 'ENOENT' });
});

const fileFormatPatch = [
  '*** Begin Patch',
  '*** Update File: target/windows.txt', '@@', ' before', '-old', '+new', ' after',
  '*** Update File: target/empty.txt', '@@', '+filled',
  '*** Update File: target/remove-last.txt', '@@', '-last',
  '*** Delete File: target/delete-empty.txt',
  '*** Add File: target/added-empty.txt',
  '*** Add File: target/large.txt', '+' + 'a'.repeat(25_000),
  '*** End Patch',
].join('\n');

async function writeFileFormatInputs(root: string) {
  await writeFile(join(root, 'target', 'windows.txt'), 'before\r\nold\r\nafter\r\n');
  await writeFile(join(root, 'target', 'empty.txt'), '');
  await writeFile(join(root, 'target', 'remove-last.txt'), 'last\n');
  await writeFile(join(root, 'target', 'delete-empty.txt'), '');
}

async function expectFileFormatResults(root: string) {
  expect(await readFile(join(root, 'target', 'windows.txt'), 'utf8')).toBe('before\r\nnew\r\nafter\r\n');
  expect(await readFile(join(root, 'target', 'empty.txt'), 'utf8')).toBe('filled\n');
  expect(await readFile(join(root, 'target', 'remove-last.txt'), 'utf8')).toBe('');
  expect(await readFile(join(root, 'target', 'added-empty.txt'), 'utf8')).toBe('');
  expect(await readFile(join(root, 'target', 'large.txt'), 'utf8')).toBe('a'.repeat(25_000) + '\n');
  await expect(readFile(join(root, 'target', 'delete-empty.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
}

it.each([false, true])('applies a large patch with CRLF and empty files (inside Git: %s)', async inGit => {
  const parent = await fixture();
  const root = inGit ? await fixture(parent) : parent;
  if (inGit) {
    const git = spawnSync('git', ['init', '--quiet'], { cwd: parent, encoding: 'utf8' });
    expect(git.status, git.stderr).toBe(0);
    await writeFile(join(parent, 'target', 'windows.txt'), 'untouched\n');
  }
  await writeFileFormatInputs(root);
  await writeCodexPatchTool(root, { executable: 'unneeded-legacy-cli', args: [] });
  await writeFile(join(root, 'change.patch'), fileFormatPatch.replaceAll('\n', '\r\n'));
  const result = spawnSync(process.execPath, [codexPatchToolFile, 'change.patch'], { cwd: root, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  await expectFileFormatResults(root);
  if (inGit) expect(await readFile(join(parent, 'target', 'windows.txt'), 'utf8')).toBe('untouched\n');
});

it.runIf(process.env.RECAST_CODEX_NATIVE_TEST === '1')('matches native Codex on the large patch with CRLF and empty files', async () => {
  const root = await fixture();
  await writeFileFormatInputs(root);
  const launcher = await resolveCodexCommand(process.env.RECAST_CODEX_COMMAND || 'codex', { cwd: root, environment: process.env });
  const result = spawnSync(launcher.executable, [...launcher.args, '--codex-run-as-apply-patch', fileFormatPatch], { cwd: root, encoding: 'utf8' });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  await expectFileFormatResults(root);
});

it.each([
  ['*** Update File: target/main.js\n@@\n-wrong context\n+unexpected', 'Failed to find expected lines'],
  ['*** Add File: ../outside.txt\n+unexpected', 'Patch path must be inside staging'],
])('rejects an invalid large patch before writing any of its files', async (invalidSection, expectedError) => {
  const root = await fixture();
  await writeFile(join(root, 'target', 'main.js'), 'before\n');
  await writeCodexPatchTool(root, { executable: 'unneeded-legacy-cli', args: [] });
  await writeFile(join(root, 'change.patch'), [
    '*** Begin Patch', '*** Add File: target/large.js', '+' + 'large'.repeat(20_000),
    invalidSection, '*** End Patch',
  ].join('\n'));
  const result = spawnSync(process.execPath, [codexPatchToolFile, 'change.patch'], { cwd: root, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(expectedError);
  expect(await readFile(join(root, 'target', 'main.js'), 'utf8')).toBe('before\n');
  await expect(readFile(join(root, 'target', 'large.js'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.runIf(process.env.RECAST_CODEX_NATIVE_TEST === '1')('applies quoted Unicode source through the installed Codex patch engine', async () => {
  const root = await fixture();
  const launcher = await resolveCodexCommand(process.env.RECAST_CODEX_COMMAND || 'codex', { cwd: root, environment: process.env });
  await writeCodexPatchTool(root, launcher);
  await writeFile(join(root, 'change.patch'), patch);
  const result = spawnSync(process.execPath, [codexPatchToolFile, 'change.patch'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  expect(result.status, result.stderr).toBe(0);
  expect(await readFile(join(root, 'target/文件 name.cs'), 'utf8')).toBe('public const string Text = "租户 \\ path $value `tick";\n');
});
