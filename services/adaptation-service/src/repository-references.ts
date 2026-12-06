import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** Public task supplied by an embedding host. Paths describe the task; they do not grant access. */
export interface RepositoryTaskInput {
  requirement: string;
  modules: readonly { name: string; path: string; language?: string; description?: string }[];
  readFiles: readonly string[];
}
export interface RepositoryReferences {
  readonly roots: readonly string[];
  read(name: string): Promise<{ path: string; entries: string[] } | { path: string; content: string; encoding: string; hash: string }>;
}
export interface ReferenceSource {
  repositoryId: string;
  displayName: string;
  directory: string;
  commit?: string;
  indexedFiles(): Promise<readonly { relativePath: string; sha256: string }[]>;
}

async function git(directory: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  return (await exec('git', ['--no-replace-objects', '-C', directory, ...args], {
    encoding: 'buffer', windowsHide: true, maxBuffer: 128 * 1024 * 1024, signal,
  })).stdout;
}

function safeName(name: string) {
  return !name.includes('\\') && !name.includes(':') && name.split('/').every(part =>
    part && part !== '.' && part !== '..' && !['.git', '.env', '.env.local', '.env.production', '.npmrc', 'id_rsa', 'id_ed25519'].includes(part.toLowerCase()));
}

/** References are bound by the trusted host. A Git symlink is a blob of link text. */
export async function openRepositoryReferences(sources: readonly ReferenceSource[], signal: AbortSignal): Promise<RepositoryReferences> {
  const files = new Map<string, () => Promise<Buffer>>();
  const directories = new Map<string, Set<string>>();
  const roots: string[] = [];
  for (const source of sources) {
    signal.throwIfAborted();
    const directory = await realpath(source.directory);
    let label = safeName(source.displayName) ? source.displayName : source.repositoryId;
    let reader: (file: string) => Promise<Buffer>;
    let names: string[];
    if (source.commit && /^[\da-f]{40}(?:[\da-f]{24})?$/i.test(source.commit)) {
      const remote = await git(directory, ['remote', 'get-url', 'origin'], signal).then(b => b.toString().trim()).catch(() => '');
      const slug = /(?:\/|:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote)?.[1];
      if (slug && safeName(slug)) label = slug;
      // Running in a registered subdirectory must expose just that subtree.
      const tree = await git(directory, ['ls-tree', '-rz', source.commit, '--', '.'], signal);
      const blobs = new Map<string, string>();
      for (const row of tree.toString('utf8').split('\0')) {
        const tab = row.indexOf('\t');
        if (tab < 0) continue;
        const [, type, blob] = row.slice(0, tab).split(' ');
        const file = row.slice(tab + 1);
        if (type === 'blob' && /^[\da-f]{40}(?:[\da-f]{24})?$/i.test(blob!) && safeName(file)) blobs.set(file, blob!);
      }
      names = [...blobs.keys()];
      reader = file => git(directory, ['cat-file', 'blob', blobs.get(file)!]);
    } else {
      const index = new Map((await source.indexedFiles()).filter(f => safeName(f.relativePath)).map(f => [f.relativePath, f.sha256]));
      names = [...index.keys()];
      reader = async file => {
        const absolute = await realpath(path.join(directory, file));
        if (path.relative(directory, absolute) !== file.split('/').join(path.sep)) throw Error('Reference file moved outside its indexed path.');
        const bytes = await readFile(absolute);
        if (sha256(bytes) !== index.get(file)) throw Error('Reference changed since indexing.');
        return bytes;
      };
    }
    let root = 'history/' + label;
    if (directories.has(root)) root += '-' + source.repositoryId;
    roots.push(root);
    directories.set(root, new Set());
    for (const name of names) {
      const parts = name.split('/');
      let parent = root;
      for (const [i, part] of parts.entries()) {
        const children = directories.get(parent) ?? new Set<string>();
        children.add(part + (i + 1 === parts.length ? '' : '/'));
        directories.set(parent, children);
        parent += '/' + part;
      }
      files.set(parent, () => reader(name));
    }
  }
  return { roots, async read(name) {
    const entries = directories.get(name.replace(/\/$/, ''));
    if (entries) return { path: name, entries: [...entries].sort() };
    const read = files.get(name);
    if (!read) throw Error('Outside reference inventory.');
    const data = await read();
    const binary = data.includes(0) || !Buffer.from(data.toString('utf8')).equals(data);
    const encoding = binary ? 'base64' : 'utf8';
    return { path: name, content: data.toString(encoding), encoding, hash: sha256(data) };
  } };
}
