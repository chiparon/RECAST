import path from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import tar from 'tar-stream';

const ignored = new Set(['.git', '.forexplore', '.forexpore', '.recast-build', '.agent-tmp', 'node_modules', '.venv', '__pycache__', '.pytest_cache', '.vscode', 'coverage', '.ssh', '.aws', '.codex']);
const maxBytes = 512 * 1024 * 1024;
function excluded(name) {
  return ignored.has(name.toLowerCase()) || /^\.env(?:\.|$)|^id_(?:rsa|ed25519)$|\.(?:pem|key|p12)$/i.test(name);
}

export function packProject(root) {
  const archive = tar.pack();
  async function visit(directory, prefix) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (excluded(item.name) || item.isSymbolicLink()) continue;
      const absolute = path.join(directory, item.name);
      const name = prefix + item.name;
      if (item.isDirectory()) await visit(absolute, name + '/');
      else if (item.isFile()) {
        const info = await lstat(absolute);
        await pipeline(createReadStream(absolute), archive.entry({ name, size: info.size, mode: info.mode & 0o777 }));
      }
    }
  }
  const zipped = createGzip();
  void pipeline(archive, zipped).catch(error => zipped.destroy(error));
  void visit(root, '').then(() => archive.finalize(), error => archive.destroy(error));
  return zipped;
}

// The caller supplies a fresh, private directory. Accept regular project files only.
export async function extractProject(input, directory) {
  const archive = tar.extract();
  let bytes = 0, count = 0;
  async function writeEntry(header, entry) {
      const { name, type, size = 0, mode = 0o644 } = header;
      const parts = name.split('/');
      if (type !== 'file' || parts.some(s => !s || s === '.' || s === '..' || excluded(s) ||
        /[\\:\x00-\x1f<>"|?*]|[. ]$/.test(s) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) throw Error('Invalid project file: ' + name);
      if (++count > 30000 || (bytes += size) > maxBytes) throw Error('Project exceeds the 512 MiB or 30000-file pipeline limit.');
      const file = path.join(directory, ...parts);
      await mkdir(path.dirname(file), { recursive: true });
      await pipeline(entry, createWriteStream(file, { flags: 'wx', mode: mode & 0o755 }));
  }
  archive.on('entry', (header, entry, next) => {
    void writeEntry(header, entry).then(next, error => archive.destroy(error));
  });
  await pipeline(input, createGunzip(), archive);
  if (!count) throw Error('Project contains no files.');
}
