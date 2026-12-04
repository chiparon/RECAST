import { afterEach, expect, it } from 'vitest';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { contractDraftRequirement, readPublicContractDocuments } from './project-contract-requirements';
import { documentedPythonCallBindings } from './project-contract-python-call-binding';

const roots: string[] = [];
const module = { name: 'Public tickets', signature: 'childFare(age)', module: {
  sourceFiles: ['src/fares.ts'], coreApis: ['childFare(age)'], dependsOn: [],
} };
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function project(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'contract-requirements-')); roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(root, dirname(file)), { recursive: true }); await writeFile(join(root, file), text);
  }
  return root;
}

it('captures allowed original examples for host binding before trimming author evidence', async () => {
  const facade = '~~~python\nimport widget as api\napi.build()\n~~~';
  const root = await project({
    'requirements/public.md': '# Widget\n\n' + facade + '\n\nWidget builds a value.',
    'requirements/unrelated.md': '# Large behavioral specification\n\n' + 'public text '.repeat(16_000),
    'requirements/tests/oracle.md': facade.replace('api.build()', 'api.hidden()'),
  });
  const sourceFiles = ['src/widget/__init__.py'];
  let calls: string[] | undefined;
  const text = await contractDraftRequirement(root, 'Document the public Widget API.', {
    name: 'Widget', signature: 'build()', module: { sourceFiles, coreApis: ['build'], dependsOn: [] },
  }, [], new AbortController().signal, true, true, documents => {
    calls = documentedPythonCallBindings(documents.map(document => document.text), sourceFiles);
  });
  expect(calls).toEqual(['widget.build']);
  expect(text).toContain('Widget builds a value.');
  expect(text).not.toContain('api.build()');
});

it('selects requirement passages by API, section and explicit document binding without reading test or implementation files', async () => {
  const root = await project({
    'requirements/customer/part-02.md': '# Child fare rules\n\nUnder twelve travels free.\n\n# Other\n\nBattery characteristics.',
    'README.md': 'childFare is expressed in cents.',
    'README.py': 'childFare private source',
    'src/fares.ts': 'childFare implementation detail',
    'requirements/customer/hidden.expected.md': 'childFare hidden assertion',
    'requirements/tests/oracle.md': 'childFare private test',
    'requirements/secret.md': 'childFare protected QA case',
    'docs/product guide.md': 'The published currency is USD.',
    'docs/billing.md': 'Refunds have no surcharge.',
    'docs/unused.md': 'childFare unrelated document',
    'docs/raw.ts': 'childFare internal code',
  });
  await link(join(root, 'src/fares.ts'), join(root, 'requirements/linked.md'));
  const text = await contractDraftRequirement(root,
    'Support users per [policy](docs/product guide.md#currency) and docs/billing.md. See docs/raw.ts.', module, ['requirements/secret.md'], new AbortController().signal);
  expect(text).toContain('Under twelve travels free.'); expect(text).toContain('childFare is expressed in cents.');
  expect(text).toContain('The published currency is USD.'); expect(text).toContain('Refunds have no surcharge.');
  for (const excluded of ['Battery characteristics.', 'private source', 'implementation detail', 'hidden assertion', 'private test',
    'protected QA case', 'unrelated document', 'internal code']) expect(text).not.toContain(excluded);
});

it('uses a named read-only requirement index and its published sections while keeping other protected files private', async () => {
  const root = await project({ 'REQUIREMENTS.md': '[Public fares](requirements/fares.md)',
    'requirements/fares.md': 'childFare returns zero for a child aged four.',
    'requirements/secret.md': 'childFare unlisted oracle' });
  const files = ['REQUIREMENTS.md', 'requirements/fares.md', 'requirements/secret.md'];
  const evidence = await contractDraftRequirement(root, 'Implement the fares in REQUIREMENTS.md.', module, files, new AbortController().signal, true);
  expect(evidence).toContain('childFare returns zero');
  expect(evidence).not.toContain('unlisted oracle');
});

it('prefers module passages within the total model budget and respects cancellation', async () => {
  const root = await project({
    'requirements/00-introduction.md': 'General background without domain terms.\n\n'.repeat(1500),
    'requirements/positive.md': '# childFare\n\nYoung children travel free.\n\n' + 'Tickets are invoiced.\n\n'.repeat(5000),
  });
  const requirement = 'Implement public fares.';
  const result = await contractDraftRequirement(root, requirement, module, [], new AbortController().signal);
  expect(result.length).toBeLessThanOrEqual(64_000);
  expect(result.startsWith(requirement)).toBe(true);
  expect(result).toContain('Young children travel free.');
  expect(result).not.toContain('General background');
  const signal = AbortSignal.abort(new Error('cancelled'));
  await expect(contractDraftRequirement(root, requirement, module, [], signal)).rejects.toThrow('cancelled');
});

it('preserves the full public specification and section scope for deterministic checks outside the model budget', async () => {
  const text = '# Package\n\n' + 'General public introduction.\n'.repeat(2600) + '\n## Exports\n\nA separately specified name.';
  const root = await project({ 'REQUIREMENTS.md': '[guide](requirements/guide.md)',
    'requirements/guide.md': text, 'requirements/secret.md': 'protected validation' });
  const requirement = 'See REQUIREMENTS.md.', files = ['REQUIREMENTS.md', 'requirements/guide.md', 'requirements/secret.md'];
  const docs = await readPublicContractDocuments(root, requirement, module, files, new AbortController().signal, true);
  expect(docs.find(doc => doc.path === 'requirements/guide.md')?.text).toBe(text);
  expect(docs.some(doc => doc.path.endsWith('secret.md'))).toBe(false);
  expect((await contractDraftRequirement(root, requirement, module, files, new AbortController().signal, true)).length).toBeLessThanOrEqual(64_000);
  const assembled = await contractDraftRequirement(root, requirement, module, files, new AbortController().signal, true, true);
  expect(assembled).toContain(text);
  expect(assembled).not.toContain('protected validation');
});

it('does not rank example output as an independent requirement when the repository specification exceeds the model budget', async () => {
  const text = '# Fares\n\nchildFare is free below age six.\n\n~~~\n\n' + 'childFare example output only\n\n'.repeat(6500) + '~~~\n';
  const root = await project({ 'README.md': text });
  const result = await contractDraftRequirement(root, 'Implement fares.', module, [], new AbortController().signal, true, true);
  expect(result).toContain('childFare is free below age six.');
  expect(result).not.toContain('example output only');
});
