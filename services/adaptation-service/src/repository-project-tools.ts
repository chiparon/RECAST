import { createHash } from 'node:crypto';
import { TranslationWorkspaceFiles } from './workspace-translation-files';
import { applyWorkspaceEdits, parseWorkspaceEdits } from './workspace-translation-edits';
import { workspaceTranslatorTools } from './workspace-translation-agent';
import type { RepositoryReferences, RepositoryTaskInput } from './repository-references';

export type PublicRepairCall = { call: string; requirementQuote: string; projection?: 'strings' };
export type RepairCheck = { neighbor: string } | PublicRepairCall;
export type FrozenRepairReplay = ((changes: ReadonlyMap<string, string>, signal: AbortSignal, check?: RepairCheck) => Promise<{
  success: boolean;
  outcome: 'passed' | 'failed' | 'unchanged' | 'changed' | 'unavailable';
  cases: Array<{ id: string; status: 'passed' | 'failed' | 'unobserved'; message?: string }>;
  regressions?: Array<{ id: string; status: 'failed' | 'unobserved'; message?: string }>;
  comparison?: { call: string; baseline: string; staged: { status: 'value'; value: string } | { status: 'error'; error: string } };
  detail?: string;
}>) & { neighbors?: string[]; publicCalls?: boolean; testFiles?: Array<{ path: string; sha256: string }> };

const objectTool = (name: string, description: string, properties: Record<string, unknown> = {}) => ({
  name, description, inputSchema: { type:'object', properties, additionalProperties:false, required:[] },
});
export const repositoryTools = [
  objectTool('list_files', 'List the supplied workspace inventory, writable files and module tests.'),
  ...workspaceTranslatorTools.filter(tool => ['read_file', 'write_file', 'edit_file'].includes(tool.name))
    .map(({name,description,inputSchema}) => ({name,description,inputSchema})),
  objectTool('compile', 'Run the public project build.'),
  objectTool('run_tests', 'Run public project tests or a listed module. The public-call module compares a qualified Python call with literal arguments and a verbatim requirementQuote naming the public operation. Optional strings projection compares the string forms of a returned iterable.', {
    module: {type:'string'}, call: {type:'string'}, requirementQuote: {type:'string'}, projection: {type:'string', enum:['strings']},
  }),
];

export function repositoryProjectTools(input: {
  root: string; requirement: string; visible: readonly string[]; writable: readonly string[];
  task?: RepositoryTaskInput; references?: RepositoryReferences; guide?: { name: string; markdown: string };
  frozenTests?: { paths: string[]; read(path: string): string };
  repairTests?: {
    baseline: ReadonlyMap<string, string>;
    initialChanges: ReadonlyMap<string, string>;
    neighbors?: string[];
    publicCalls?: boolean;
    run(changes: ReadonlyMap<string, string>, check?: RepairCheck): ReturnType<FrozenRepairReplay>;
  };
  compile(): Promise<unknown>; test?(): Promise<unknown>;
}) {
  const available = new Set([...input.visible,...input.writable]);
  const readFiles = input.task ? input.task.readFiles.filter(file=>available.has(file)) : [...available].sort();
  // A constrained defect repair may own a subset of the original delivery.
  const allowed = new Set(input.writable);
  const modules = input.task?.modules.filter(module=>allowed.has(module.path)) ?? input.writable.map(path=>({name:path,path}));
  const writeFiles = [...new Set([...modules.map(module=>module.path), ...input.writable])];
  for (const file of writeFiles) if (!readFiles.includes(file)) readFiles.push(file);
  const inventory = { readFiles, writeFiles, moduleTests: input.repairTests
    ? ['frozen', ...(input.repairTests.neighbors ?? []), ...(input.repairTests.publicCalls ? ['public-call'] : [])] : [],
    ...(input.frozenTests ? { frozenTests: input.frozenTests.paths } : {}) };
  const stagedChanges = new Map(input.repairTests?.initialChanges);
  const hashes = new Map<string, string|null>();
  const files = new TranslationWorkspaceFiles(input.root);
  const hash = (value: string|null) => value===null ? null : createHash('sha256').update(value).digest('hex');
  const roots = input.references?.roots ?? [];
  const basePrompt = [
    input.task?.requirement ?? input.requirement,
    'Public module manifest:\n'+JSON.stringify(modules),
    'Workspace inventory:\n'+JSON.stringify(inventory),
  ].join('\n\n');
  const prompt = basePrompt
    + (roots.length ? '\nRead-only public reference repositories (read_file on a directory lists its entries): '+JSON.stringify(roots) : '')
    + (input.guide ? '\n\nAnalyzer notes ('+input.guide.name+'):\n'+input.guide.markdown : '');
  async function execute(name: string,args: Record<string,unknown>) {
    if (name==='list_files') return {...inventory,...(roots.length?{readOnlyHistory:roots}:{})};
    if (name==='compile') return input.compile();
    if (name==='run_tests') {
      if (args.module === 'public-call' && input.repairTests?.publicCalls) {
        if (Object.keys(args).some(key => !['module', 'call', 'requirementQuote', 'projection'].includes(key)) ||
            typeof args.call !== 'string' || !args.call.trim() || args.call.length > 2_000 ||
            typeof args.requirementQuote !== 'string' || !args.requirementQuote.trim() || args.requirementQuote.length > 2_000 ||
            (args.projection !== undefined && args.projection !== 'strings')) throw Error('Invalid public-call selection.');
        return input.repairTests.run(new Map(stagedChanges), {
          call: args.call, requirementQuote: args.requirementQuote, projection: args.projection,
        });
      }
      if (Object.keys(args).some(key => key !== 'module')) throw Error('run_tests accepts only a listed module selection.');
      if (args.module === 'frozen' && input.repairTests) return input.repairTests.run(new Map(stagedChanges));
      if (typeof args.module === 'string' && input.repairTests?.neighbors?.includes(args.module)) {
        return input.repairTests.run(new Map(stagedChanges), { neighbor: args.module });
      }
      if (args.module !== undefined) throw Error('Unknown public test selection');
      if (!input.test) throw Error('No public project tests configured.');
      return input.test();
    }
    const file = args.path;
    if (typeof file!=='string') throw Error('File path required.');
    if (!['read_file','write_file','edit_file'].includes(name)) throw Error('Tool outside project scope.');
    if (input.frozenTests?.paths.includes(file)) {
      if (name !== 'read_file') throw Error('Frozen verification tests are read-only.');
      return { path: file, content: input.frozenTests.read(file) };
    }
    if (input.guide && file===input.guide.name && name==='read_file') return {path:file,content:input.guide.markdown,hash:hash(input.guide.markdown)};
    if (!readFiles.includes(file)) {
      if (input.references && file.startsWith('history/')) {
        if (name!=='read_file') throw Error('Read-only reference');
        return input.references.read(file);
      }
      throw Error('File outside readable inventory');
    }
    const before=files.read(file), previous=hash(before);
    if (name==='read_file') {hashes.set(file,previous);return {path:file,content:before,hash:previous};}
    if (!allowed.has(file)) throw Error('File outside write scope');
    if (args.expectedHash!==previous || hashes.get(file)!==previous) throw Error('Read the latest file and supply its hash');
    const after = name==='edit_file' ? applyWorkspaceEdits(before??'', parseWorkspaceEdits(args.edits)) : args.content;
    if (typeof after!=='string') throw Error('write_file requires content');
    files.write(file,before,after);
    if (input.repairTests) {
      if (after === input.repairTests.baseline.get(file)) stagedChanges.delete(file);
      else stagedChanges.set(file, after);
    }
    const updated=hash(after);hashes.set(file,updated);
    return {path:file,hash:updated};
  }
  return {prompt,execute,inventory};
}
