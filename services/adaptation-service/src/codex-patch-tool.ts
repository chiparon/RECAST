import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { codexFilePatchSource } from './codex-file-patch';

export const codexPatchToolFile = 'RECAST_APPLY_PATCH.cjs';

/** Keep legacy Codex patch syntax while supporting OS-independent file transport. */
export async function writeCodexPatchTool(root: string, launcher: { executable: string; args: string[] }): Promise<string> {
  const source = `const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const launcher = ${JSON.stringify(launcher)};
${codexFilePatchSource}
const root = __dirname;
const started = Date.now();
let status = 1, stderr = '', stdout = '';
try {
  if (process.argv.length !== 3) throw new Error('Usage: RECAST_APPLY_PATCH.cjs <UTF-8 patch file>');
  const file = path.resolve(root, process.argv[2]);
  const relative = path.relative(root, file);
  if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('Patch file must be inside staging.');
  const bytes = fs.readFileSync(file);
  const patch = bytes.toString('utf8').replace(/^\\uFEFF/, '').replace(/\\r\\n/g, '\\n').trimEnd();
  if (!Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes) || patch.includes('\\0')) throw new Error('Patch file must be UTF-8 text.');
  if (!patch.startsWith('*** Begin Patch\\n') || !patch.endsWith('\\n*** End Patch')) throw new Error('Patch must have Begin Patch and End Patch markers.');
  // Windows restricted-token processes cannot always create libuv named pipes.
  // File descriptors keep the transport shell-free without requiring those pipes.
  const scratch = path.join(root, '.agent-tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const prefix = path.join(scratch, 'patch-' + require('node:crypto').randomUUID());
  const diffFile = prefix + '.diff';
  const outFile = prefix + '.stdout', errFile = prefix + '.stderr';
  const out = fs.openSync(outFile, 'wx', 0o600), err = fs.openSync(errFile, 'wx', 0o600);
  let result, fileTransport = false;
  try {
    const options = {
      cwd: root, shell: false, windowsHide: true, timeout: 30000, stdio: ['ignore', out, err],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    };
    // Allow room for launcher arguments and Windows quoting expansion. This
    // threshold only selects a transport and never rejects the edit.
    if (Buffer.byteLength(patch) + Buffer.byteLength(JSON.stringify(launcher)) < 15000) {
      result = spawnSync(launcher.executable, [...launcher.args, '--codex-run-as-apply-patch', patch], options);
    }
    if (!result || result.error?.code === 'E2BIG') {
      fileTransport = true;
      const diff = codexPatchToGitDiff(patch, root);
      if (diff) {
        fs.writeFileSync(diffFile, diff, { flag: 'wx', mode: 0o600 });
        // Git applies paths relative to the enclosing repository prefix when
        // run in a nested directory, even with --no-index. Stage independently.
        const env = { ...options.env, GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync(root)) };
        delete env.GIT_DIR;
        delete env.GIT_WORK_TREE;
        result = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--no-index', '--whitespace=nowarn', '--', diffFile], { ...options, env });
      } else result = { status: 0 };
    }
  } catch (error) {
    result = { status: 1, error };
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
    fs.rmSync(diffFile, { force: true });
  }
  status = result.status ?? 1;
  stdout = fs.readFileSync(outFile, 'utf8');
  if (fileTransport && status === 0 && !stdout) stdout = 'Success. Applied the patch to staging.\\n';
  stderr = fs.readFileSync(errFile, 'utf8') + (result.error ? '\\n' + result.error.message : '');
  fs.unlinkSync(outFile); fs.unlinkSync(errFile);
} catch (error) { stderr = error.message; }
try {
  fs.mkdirSync(path.join(root, '.agent-tmp'), { recursive: true });
  fs.appendFileSync(path.join(root, '.agent-tmp', 'recast-patch-results.jsonl'), JSON.stringify({
    exitCode: status, durationMs: Date.now() - started, error: status === 0 ? '' : stderr.slice(-4000)
  }) + '\\n');
} catch (error) { stderr += '\\nCould not retain patch diagnostics: ' + error.message; status = 1; }
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr + '\\n');
process.exitCode = status;
`;
  await writeFile(join(root, codexPatchToolFile), source, { mode: 0o444 });
  return source;
}

export function codexPatchInstructions(): string {
  const quote = (value: string) => process.platform === 'win32'
    ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", `'"'"'`)}'`;
  const command = `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${codexPatchToolFile} .agent-tmp/change.patch`;
  return `Host patch entry: write a UTF-8 patch file under .agent-tmp/, then run ${command}. ` +
    'The file uses the usual *** Begin Patch / *** End Patch format. A single patch can cover related changes across the authorized files. ' +
    'The native apply_patch tool may also be used if exposed directly. For shell-based patching use the host helper to preserve quotes, Unicode and newlines. ' +
    'Do not modify the host helper or create replacement patch launchers. It reports the actual patch exit code and retains diagnostics in .agent-tmp/recast-patch-results.jsonl.';
}
