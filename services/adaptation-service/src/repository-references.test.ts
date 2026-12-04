import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openRepositoryReferences } from './repository-references';

it('reads only registered subtrees at their pinned commit and never the dirty or untracked copy', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reference-corpus-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  try {
    run('init', '-q');
    await mkdir(path.join(directory, 'lib'));
    await writeFile(path.join(directory, 'lib', 'logic'), 'pinned');
    await writeFile(path.join(directory, 'sibling'), 'outside');
    run('add', '.');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=', 'commit', '--no-gpg-sign', '-qm', 'fixture');
    run('remote', 'add', 'origin', 'https://example.invalid/example/mechanisms.git');
    await writeFile(path.join(directory, 'lib', 'logic'), 'modified');
    await writeFile(path.join(directory, 'lib', 'private'), 'untracked');
    const corpus = await openRepositoryReferences([{ directory: path.join(directory, 'lib'), repositoryId: 'test-id',
      displayName: 'test', commit: run('rev-parse', 'HEAD'), indexedFiles: async () => [] }], new AbortController().signal);
    expect(corpus.roots).toEqual(['history/example/mechanisms']);
    const root = corpus.roots[0]!;
    expect(await corpus.read(root)).toMatchObject({ entries: ['logic'] });
    expect(await corpus.read(root + '/logic')).toMatchObject({ content: 'pinned', encoding: 'utf8' });
    await expect(corpus.read(root + '/../sibling')).rejects.toThrow();
    await expect(corpus.read(root + '/private')).rejects.toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('reads indexed non-Git sources only while their bytes still match the index', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reference-index-'));
  try {
    await writeFile(path.join(directory, 'logic'), 'indexed');
    const corpus = await openRepositoryReferences([{ directory, repositoryId: 'folder', displayName: 'local',
      indexedFiles: async () => [{ relativePath: 'logic', sha256: createHash('sha256').update('indexed').digest('hex') }] }], new AbortController().signal);
    expect(await corpus.read('history/local/logic')).toMatchObject({ content: 'indexed' });
    await writeFile(path.join(directory, 'logic'), 'changed');
    await expect(corpus.read('history/local/logic')).rejects.toThrow('changed since indexing');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
