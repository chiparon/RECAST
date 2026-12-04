import { indexModuleHierarchy, type Language, type ProjectModule, type StructuralIndex } from '@forexplore/contracts';
import { orderModulesByDependency } from './module-order';
import type { ProjectPipelineModule } from './project-pipeline-types';
import { sampleContractDeclarations } from './project-contract-declarations';

const source = /\.(java|kt|kts|cs|ts|tsx|js|jsx|mjs|cjs|py|go|rs|c|cc|cpp|cxx|h|hpp|hh|hxx)$/i;
const testDirectory = /(?:^|\/)(?:test|tests|__tests__|spec)(?:\/|$)/i;
const testName = /(?:Test|Tests|Spec)\.[^.]+$|\.(?:test|spec)\.[^.]+$/;

export function indexedPublicDeclarations(symbols: StructuralIndex['symbols'], ownerOf: (file: string) => string | undefined) {
  const declarations = new Map<string, string[]>();
  const byKey = new Map((symbols ?? []).map(symbol => [symbol.symbolKey, symbol]));
  for (const symbol of symbols ?? []) {
    const owner = ownerOf(symbol.relativePath);
    if (!owner || !symbol.signature || !['function', 'method', 'constructor'].includes(symbol.kind)) continue;
    if (symbol.languageId === 'python') {
      // Python has no export modifier. Exclude private names and closures inside public functions.
      if (symbol.name.startsWith('_') || symbol.qualifiedName.split('.').some(part => part.startsWith('_'))) continue;
      let parent = symbol.containerSymbolKey && byKey.get(symbol.containerSymbolKey);
      while (parent && parent.kind === 'class') parent = parent.containerSymbolKey && byKey.get(parent.containerSymbolKey);
      if (parent) continue;
    } else if (!symbol.exported) continue;
    const entries = declarations.get(owner) ?? [];
    entries.push(`${symbol.relativePath} · ${symbol.qualifiedName} · ${symbol.signature.slice(0, 480)}`);
    declarations.set(owner, entries);
  }
  return new Map([...declarations].map(([owner, entries]) => [owner, sampleContractDeclarations(entries)]));
}

export function scheduledPrerequisites(module: ProjectPipelineModule): string[] {
  return [...new Set([...module.dependsOn, ...(module.generationPrerequisites ?? [])])];
}

/** Keep the original ID, file ownership and permissions even for a runtime-discovered cycle. */
export function nextGenerationModule(modules: ProjectPipelineModule[]): ProjectPipelineModule | undefined {
  const pending = modules.filter(module => module.status !== 'completed' && !module.taskKind);
  const unfinished = new Set(pending.map(module => module.id));
  const ready = pending.find(module => !scheduledPrerequisites(module).some(id => unfinished.has(id)));
  if (ready || !pending.length) return ready;
  // All remaining modules wait for one another. Pick the first member of a
  // cycle that has no prerequisite outside that cycle.
  const ordered = orderModulesByDependency(pending.map(module => ({ id: module.id, dependsOn: scheduledPrerequisites(module), module })));
  return ordered[0]?.module;
}

/** Every production file has one writer. Parent aggregates never run over their children again. */
export function buildProjectPipelineModules(index: StructuralIndex, projectId: string, proposal: ProjectModule[], protectedFiles: readonly string[] = [],
  originalModules?: ProjectPipelineModule[]): ProjectPipelineModule[] {
  const hierarchy = indexModuleHierarchy(proposal);
  const production = index.files.filter(file => file.projectId === projectId && source.test(file.relativePath) && file.role !== 'test'
    && !file.relativePath.split('/').some(part => part.toLowerCase() === '.venv')
    && !testDirectory.test(file.relativePath) && !testName.test(file.relativePath) && !protectedFiles.includes(file.relativePath));
  const paths = new Set(production.map(file => file.relativePath));
  const owners = new Map<string, string>();
  const ranked = [...proposal].sort((a, b) => (hierarchy.depthById.get(b.id) ?? 0) - (hierarchy.depthById.get(a.id) ?? 0) || a.sourceFiles.length - b.sourceFiles.length);
  for (const module of ranked) for (const file of module.sourceFiles) if (paths.has(file) && !owners.has(file)) owners.set(file, module.id);
  const unassigned = production.filter(file => !owners.has(file.relativePath));
  const units = proposal.map(module => ({ ...module, sourceFiles: production.filter(file => owners.get(file.relativePath) === module.id).map(file => file.relativePath) })).filter(module => module.sourceFiles.length);
  if (unassigned.length) units.push({ id: 'pipeline-unassigned', name: '未归属生产代码', kind: 'feature', description: '根据需求完成其余生产文件，保持既有公开接口。', sourceFiles: unassigned.map(file => file.relativePath), symbolKeys: [], dependsOn: units.map(module => module.id), evidenceIds: [] });
  for (const file of unassigned) owners.set(file.relativePath, 'pipeline-unassigned');
  const byId = new Map(units.map(module => [module.id, module]));
  // Resolve aggregate dependencies to their descendant file owners.
  const dependencies = new Map(units.map(module => [module.id, [...new Set(module.dependsOn.flatMap(id => {
    if (byId.has(id)) return [id];
    return hierarchy.sourceFiles(id).files.flatMap(file => owners.has(file) ? [owners.get(file)!] : []);
  }).filter(id => id !== module.id))]]));
  // Merge each strongly connected component, so a cycle can be planned and compiled as one unit.
  const pending = new Set(units.map(module => module.id)), groups: string[][] = [];
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (from === to) return true;
    if (seen.has(from)) return false; seen.add(from);
    return (dependencies.get(from) ?? []).some(next => reaches(next, to, seen));
  };
  for (const unit of units) {
    if (!pending.has(unit.id)) continue;
    const members = [...pending].filter(id => reaches(unit.id, id) && reaches(id, unit.id));
    groups.push(members); members.forEach(id => pending.delete(id));
  }
  const groupOf = new Map(groups.flatMap(group => group.map(id => [id, group[0]!] as const)));
  const declarations = indexedPublicDeclarations(index.symbols, file => groupOf.get(owners.get(file) ?? ''));
  const generationUnits = groups.map(group => {
    const modules = group.map(id => byId.get(id)!);
    const files = [...new Set(modules.flatMap(module => module.sourceFiles))];
    if (files.length > 128) throw new Error(`模块 ${modules[0]!.name} 含 ${files.length} 个生产文件，超过单次生成上限 128；请细化模块划分。`);
    const name = modules.map(module => module.name).join(' + '), id = group[0]!;
    const nativeFiles = files.every(file => /\.(c|cc|cpp|cxx|h|hpp|hh|hxx)$/i.test(file));
    // A shared .h file does not turn a C++ or mixed native module into C.
    const languageName = nativeFiles
      ? (files.some(file => /\.(cc|cpp|cxx|hpp|hh|hxx)$/i.test(file)) || modules.some(module => ['cpp', 'c++'].includes(module.language?.toLowerCase() ?? '')) ? 'cpp' : 'c')
      : modules[0]!.language ?? production.find(file => file.relativePath === files[0])?.languageId ?? 'unknown';
    const language = ({ java: 'Java', csharp: 'C#', 'c#': 'C#', typescript: 'TypeScript', javascript: 'TypeScript', python: 'Python', rust: 'Rust', go: 'Go', c: 'C', cpp: 'C++', 'c++': 'C++' } as Record<string, Language>)[languageName.toLowerCase()];
    if (!language) throw new Error(`当前生成契约尚不支持目标语言：${languageName}`);
    const dependsOn = [...new Set(group.flatMap(member => dependencies.get(member) ?? []).map(dependency => groupOf.get(dependency)!).filter(dependency => dependency !== id))];
    const unit: ProjectPipelineModule = { id, name, dependsOn, status: 'pending', candidates: [], publicDeclarations: declarations.get(id),
      target: { id: `project-module:${id}`, kind: 'module' as const, name, path: files[0]!, language,
        signature: modules.flatMap(module => module.coreApis ?? []).join('\n'), documentation: modules.map(module => module.description).join('\n'),
        module: { repositoryId: index.repositoryId, analysisRevision: index.analysisRevision, projectId, sourceFiles: files,
          coreApis: modules.flatMap(module => module.coreApis ?? []), dependsOn } },
    };
    // Cyclic peers share a writer, but each searches history for its own responsibility.
    if (originalModules) for (const member of modules) {
      originalModules.push(modules.length === 1 ? unit : {
        id: member.id, name: member.name, dependsOn: dependencies.get(member.id) ?? [], status: 'pending', candidates: [],
        target: { ...unit.target, id: `project-module:${member.id}`, name: member.name, path: member.sourceFiles[0]!,
          signature: member.coreApis?.join('\n') ?? '', documentation: member.description,
          module: { ...unit.target.module!, sourceFiles: member.sourceFiles, coreApis: member.coreApis ?? [], dependsOn: dependencies.get(member.id) ?? [] } },
      });
    }
    return unit;
  });
  // A reference in code can establish ordering even when the model omitted it.
  // Keep inferred edges separate from the declared, writable dependency closure.
  const byGroup = new Map(generationUnits.map(module => [module.id, module]));
  const observed = new Map<string, Set<string>>();
  for (const edge of index.dependencyEdges ?? []) {
    if (!edge.internal || edge.resolution !== 'resolved' || !edge.targetRelativePath ||
      edge.targetRepositoryId && edge.targetRepositoryId !== index.repositoryId ||
      edge.targetAnalysisRevision && edge.targetAnalysisRevision !== index.analysisRevision ||
      !['import', 'export', 'invocation', 'inheritance', 'implementation', 'member-access', 'type-reference'].includes(edge.kind)) continue;
    const consumer = groupOf.get(owners.get(edge.sourceRelativePath) ?? '');
    const provider = groupOf.get(owners.get(edge.targetRelativePath) ?? '');
    if (!consumer || !provider || consumer === provider || byGroup.get(consumer)!.dependsOn.includes(provider)) continue;
    if (!observed.has(consumer)) observed.set(consumer, new Set());
    observed.get(consumer)!.add(provider);
  }
  const ordered = generationUnits.map(module => ({ id: module.id, dependsOn: [...module.dependsOn, ...(observed.get(module.id) ?? [])] }));
  return orderModulesByDependency(ordered).map(({ id }) => ({
    ...byGroup.get(id)!, ...(observed.has(id) ? { generationPrerequisites: [...observed.get(id)!] } : {}),
  }));
}
