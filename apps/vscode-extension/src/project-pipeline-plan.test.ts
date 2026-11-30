import { expect, it } from 'vitest';
import type { ProjectModule, StructuralIndex } from '@forexplore/contracts';
import { buildProjectPipelineModules } from './project-pipeline-plan';
import { createDefaultLanguageRegistry } from '../../../services/code-indexer/src/language-registry';
import { indexTreeSitterFile } from '../../../services/code-indexer/src/tree-sitter-indexer';
import { planProjectWorkflow } from './project-repository-workflow';
import type { ProjectPipelineModule } from './project-pipeline-types';

const module = (id: string, sourceFiles: string[], dependsOn: string[] = [], parentId?: string): ProjectModule => ({ id, name: id, kind: 'feature', sourceFiles, dependsOn,
  description: id, evidenceIds: [], symbolKeys: [], ...(parentId ? { parentId } : {}) });
const index = (paths: string[]) => ({ repositoryId: 'repo', analysisRevision: 'revision', files: paths.map(relativePath => ({ relativePath, projectId: 'project', languageId: 'java', role: relativePath.includes('/test/') ? 'test' : 'source' })) }) as StructuralIndex;

it('searches each original cycle member even when their implementations share one owner', () => {
  const members: ProjectPipelineModule[] = [];
  const units = buildProjectPipelineModules(index(['Reader.java', 'Codec.java']), 'project',
    [module('reader', ['Reader.java'], ['codec']), module('codec', ['Codec.java'], ['reader'])], [], members);
  expect(units).toHaveLength(1);
  const [owner] = planProjectWorkflow(units, 'repository', members).modules;
  expect(owner!.guidanceModules!.map(unit => [unit.id, unit.target.module!.sourceFiles])).toEqual([
    ['reader', ['Reader.java']], ['codec', ['Codec.java']],
  ]);
});

it('pins only public callable declarations from each module in the original skeleton', () => {
  const data = index(['Rates.java', 'Bills.java']);
  data.symbols = [
    {relativePath: 'Rates.java', qualifiedName: 'Rates.rate', signature: 'public int rate(int count)', exported: true, kind: 'method'},
    {relativePath: 'Rates.java', qualifiedName: 'Rates.cache', signature: 'private int cache()', exported: false, kind: 'method'},
    {relativePath: 'Bills.java', qualifiedName: 'Bills.amount', signature: 'public int amount()', exported: true, kind: 'method'},
  ] as StructuralIndex['symbols'];
  const units = buildProjectPipelineModules(data, 'project', [module('rates', ['Rates.java']), module('bills', ['Bills.java'])]);
  expect(units.find(item => item.id === 'rates')!.publicDeclarations).toEqual(['Rates.java · Rates.rate · public int rate(int count)']);
});

it('retains public Python skeleton signatures across files while excluding closures and private class members', () => {
  const paths = ['fees.py', 'transfer.py'];
  const sources = [
    Array.from({ length: 140 }, (_, i) => `def fee${i}(amount: int):\n    return amount\n`).join('\n'),
    'def send(amount: int):\n    def local(): pass\n    return local()\nclass _Private:\n    def leak(self): pass\nclass Wallet:\n    def pay(self, cents: int): pass\n',
  ];
  const registry = createDefaultLanguageRegistry();
  const data = index(paths);
  data.files.forEach(file => { file.languageId = 'python'; });
  data.symbols = paths.flatMap((relativePath, i) => indexTreeSitterFile({ relativePath, language: registry.resolvePath(relativePath)!,
    content: sources[i]! }).declarations.map(item => ({ ...item, kind: item.kind === 'implementation' ? 'impl' : item.kind,
      exported: item.isExported, languageId: 'python' as const, analysisRevision: 'revision', repositoryId: 'repo',
      symbolId: item.symbolKey, provider: 'tree-sitter' as const, confidence: 0.75, evidenceLevel: 'structural' as const })));
  const [owner] = buildProjectPipelineModules(data, 'project', [module('wallet', paths)]);
  expect(owner!.publicDeclarations).toHaveLength(128);
  expect(owner!.publicDeclarations!.join('\n')).toContain('def send(amount: int)');
  expect(owner!.publicDeclarations!.join('\n')).toContain('def pay(self, cents: int)');
  expect(owner!.publicDeclarations!.join('\n')).not.toMatch(/def local|def leak/);
});

it('orders a concrete project import before its consumer without expanding writable dependencies', () => {
  const data = index(['Checkout.java', 'Rates.java', 'Foreign.java']);
  const edge = { internal: true, kind: 'import', resolution: 'resolved', sourceRelativePath: 'Checkout.java', targetRelativePath: 'Rates.java' } as StructuralIndex['dependencyEdges'][number];
  data.dependencyEdges = [edge, { ...edge, sourceRelativePath: 'Rates.java', targetRelativePath: 'Foreign.java', resolution: 'ambiguous' },
    { ...edge, sourceRelativePath: 'Rates.java', targetRelativePath: 'Foreign.java', targetRepositoryId: 'external' }];
  const result = buildProjectPipelineModules(data, 'project', ['Checkout', 'Rates', 'Foreign'].map(id => module(id, [id+'.java'])));
  expect(result.map(item => item.id)).toEqual(['Rates', 'Checkout', 'Foreign']);
  expect(result[1]).toMatchObject({ generationPrerequisites: ['Rates'], dependsOn: [], target: { module: { sourceFiles: ['Checkout.java'] } } });
});

it('assigns each production file once, merges cycles and includes unassigned production files', () => {
  const data = index(['a.java', 'b.java', 'shared.java', 'unassigned.java', 'Latest.java', 'src/test/Criteria.java']);
  const modules = [module('parent', []), module('a', ['a.java', 'shared.java'], ['b'], 'parent'), module('b', ['b.java'], ['a'], 'parent'), module('tests', ['src/test/Criteria.java'])];
  const result = buildProjectPipelineModules(data, 'project', modules, ['src/test/Criteria.java']);
  expect(result).toHaveLength(2);
  expect(result[0]!.target.module!.sourceFiles.sort()).toEqual(['a.java', 'b.java', 'shared.java']);
  expect(result[1]!.target.module!.sourceFiles).toEqual(['unassigned.java', 'Latest.java']);
  expect(result.flatMap(item => item.target.module!.sourceFiles)).toHaveLength(5);
});
it('orders prerequisites before consumers and fails explicitly for a generation unit beyond the supported scope', () => {
  const data = index(['api.java', 'contract.java']);
  expect(buildProjectPipelineModules(data, 'project', [module('api', ['api.java'], ['contract']), module('contract', ['contract.java'])]).map(item => item.id)).toEqual(['contract', 'api']);
  const files = Array.from({ length: 129 }, (_, i) => `${i}.java`);
  expect(() => buildProjectPipelineModules(index(files), 'project', [module('huge', files)])).toThrow('128');
});

it('supports C/C++ headers, all native suffixes and mixed native modules without assigning a second writer', () => {
  for (const [files, language] of [[['price.h', 'price.c'], 'C'], [['price.h', 'price.cxx', 'port.hh', 'port.hxx'], 'C++']] as const) {
    const data = index([...files]);
    data.files.forEach(file => { file.languageId = file.relativePath.endsWith('.cxx') ? 'cpp' : 'c'; });
    const result = buildProjectPipelineModules(data, 'project', [{ ...module('price', [...files]), language: 'Mixed' }]);
    expect(result).toHaveLength(1);
    expect(result[0]!.target.language).toBe(language);
    expect(result[0]!.target.module!.sourceFiles).toEqual(files);
  }
});
