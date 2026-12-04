import { lstat, readdir } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { ModuleTarget } from '@forexplore/contracts';
import { readProjectFile, relativePath, resolveSafePath } from '../../../services/translation-verifier/src/host/tools/project-files';

type Target = Pick<ModuleTarget, 'name' | 'signature' | 'module'>;
const publicDoc = /\.(?:md|rst|txt|adoc)$/i;
const rootDoc = /^(?:readme|requirements?)(?:[.-][\w-]+)?(?:\.(?:md|rst|txt|adoc))?$/i;
const excludedPart = /^(?:\.|__tests?__|tests?|testing|fixtures?|evaluation|results|coverage|node_modules|dist|build|private|hidden)(?:$|[._-])/i;
const ignoredWords = new Set('a an and api bool class const def default export float for from function get in int interface method module new of or public return self src static str string the to void'.split(' '));
export const REPOSITORY_CONTRACT_LIMIT = 160_000;

/** Remove demonstration code before selecting behavioral clauses. In a large document
 * the opening fence and its contents may otherwise land in different ranked passages. */
export function publicContractProse(text: string): string {
  let fence: string | undefined;
  return text.split(/(?<=\n)/).map(line => {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      return '\n';
    }
    if (marker) { fence = marker; return '\n'; }
    return /^\s*(?:>>>|\.\. code(?:-block)?::|\.\. sourcecode::)/.test(line) ||
      /^(?: {4}|\t)\S/.test(line) ? '\n' : line;
  }).join('');
}

function terms(text: string): Set<string> {
  const result = new Set<string>();
  for (const raw of text.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? []) {
    if (raw.length < 2 || ignoredWords.has(raw)) continue;
    result.add(raw);
    if (/^[\p{Script=Han}]{3,}$/u.test(raw)) {
      for (let index = 1; index < raw.length; index++) result.add(raw.slice(index - 1, index + 1));
    }
  }
  return result;
}

function passageScore(target: Target) {
  const words = terms([target.name, target.signature, ...(target.module?.coreApis ?? []),
    ...(target.module?.sourceFiles ?? []).map(file => basename(file, extname(file)))].join(' '));
  return (source: string) => [...terms(source)].reduce((n, word) => n + Number(words.has(word)), 0);
}

/** Only the three public document locations are considered. A path mentioned in
 * prose can select a document under docs/ but cannot expand that boundary. */
export async function readPublicContractDocuments(root: string, requirement: string, target: Target,
  protectedFiles: readonly string[], signal: AbortSignal, readLinkedSpecification = false) {
  signal.throwIfAborted();
  const protectedPaths = protectedFiles.map(file => file.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '').toLowerCase());
  const namedPublic = new Set<string>();
  if (readLinkedSpecification) {
    // Write-protected published requirements can be the sole specification.
    // Start only at a named root document and follow its explicit public links.
    const indexes = requirement.match(/\b(?:requirements?|readme)(?:\.[\w-]+)?\.(?:md|rst|txt|adoc)\b/gi) ?? [];
    for (const name of new Set(indexes)) {
      signal.throwIfAborted();
      const info = await lstat(resolveSafePath(root, name)).catch(() => undefined);
      if (!info?.isFile() || info.nlink !== 1 || info.size > 1_024_000) continue;
      const content = await readProjectFile(root, name);
      namedPublic.add(name.toLowerCase());
      for (const match of content.matchAll(/\]\((?:\.\/)?((?:requirements|docs)\/[\w./-]+\.(?:md|rst|txt|adoc))(?:#[^)]*)?\)/gi)) {
        const file = match[1]!;
        if (file.split('/').every(part => part && !excludedPart.test(part))) namedPublic.add(file.toLowerCase());
      }
    }
  }
  const allowed = (file: string) => !protectedPaths.some(path => file.toLowerCase().startsWith(path + '/') || file.toLowerCase() === path && !namedPublic.has(path)) &&
    file.split('/').every(part => !part.startsWith('.') && !excludedPart.test(part) && !/(?:^|[._-])(?:tests?|private|hidden)(?:$|[._-])/i.test(part));
  const candidates = new Set<string>();
  const referenced = new Set<string>();
  for (const file of protectedFiles) if (namedPublic.has(file.toLowerCase()) && allowed(file)) { candidates.add(file); referenced.add(file); }
  // Accept quoted/Markdown link targets (including spaces) as well as bare relative paths.
  const links = /(?:^|[\s(\[<"'`])(?:\.\/)?(docs\/[\w./-]+\.(?:md|rst|txt|adoc))(?=$|[\s)\]>#"',.:`])|(?:\]\(|<|"|`)(?:\.\/)?(docs\/[^\r\n<>")`]+?\.(?:md|rst|txt|adoc))(?=[#)>"`])/gi;
  for (const match of requirement.matchAll(links)) {
    const file = match[1] ?? match[2]!;
    if (allowed(file)) { candidates.add(file); referenced.add(file); }
  }
  const inventory = async (directory: string): Promise<void> => {
    signal.throwIfAborted();
    const entries = await readdir(directory ? resolveSafePath(root, directory) : root, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = directory ? directory + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink() || !allowed(file)) continue;
      if (entry.isDirectory() && (directory || entry.name.toLowerCase() === 'requirements')) await inventory(file);
      else if (entry.isFile() && (directory ? publicDoc.test(file) : rootDoc.test(file) &&
        (!extname(file) || publicDoc.test(file)))) candidates.add(file);
    }
  };
  await inventory('');
  const score = passageScore(target);
  const documents: Array<{ path: string; text: string; rank: number }> = [];
  const ordered = [...candidates].sort((a, b) => Number(referenced.has(b)) - Number(referenced.has(a)) ||
    score(basename(b)) - score(basename(a)) || a.localeCompare(b));
  for (const path of ordered.slice(0, 128)) {
    signal.throwIfAborted();
    let text: string;
    try {
      const info = await lstat(resolveSafePath(root, relativePath(path)));
      if (!info.isFile() || info.nlink !== 1 || info.size > 1_024_000) continue;
      text = await readProjectFile(root, path);
    } catch { continue; } // Missing references, linked paths and unsupported encodings are optional context.
    documents.push({ path, text, rank: score(basename(path, extname(path))) + Number(referenced.has(path)) });
  }
  signal.throwIfAborted();
  return documents;
}

export async function contractDraftRequirement(root: string, requirement: string, target: Target,
  protectedFiles: readonly string[], signal: AbortSignal, readLinkedSpecification = false, repositorySuite = false,
  onPublicDocuments?: (documents: readonly { path: string; text: string }[]) => void): Promise<string> {
  signal.throwIfAborted();
  const limit = repositorySuite ? REPOSITORY_CONTRACT_LIMIT : 64_000;
  let result = requirement.slice(0, limit);
  const hasSpace = limit - result.length >= 64;
  if (!hasSpace && !onPublicDocuments) return result;
  const documents = await readPublicContractDocuments(root, requirement, target, protectedFiles, signal, readLinkedSpecification);
  onPublicDocuments?.(documents);
  if (!hasSpace) return result;
  // Preserve headings, example setup, and qualifications together for the independent author.
  // Only rank individual passages when the public specification will not fit.
  if (repositorySuite && documents.reduce((size, doc) => size + doc.path.length + doc.text.length + 5, result.length) <= limit) {
    const ordered = documents.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }));
    return result + ordered.map(doc => '\n\n[' + doc.path + ']\n' + doc.text).join('');
  }
  const score = passageScore(target);
  const passages: Array<{ path: string; text: string; rank: number }> = [];
  const seen = new Set<string>();
  for (const { path, text, rank: docScore } of documents) {
    let heading = '';
    const source = repositorySuite ? publicContractProse(text) : text;
    for (const block of source.split(/\r?\n\s*\r?\n/g)) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const title = /^#{1,6}\s+([^\r\n]+)/.exec(trimmed);
      if (title) { heading = title[0]; if (heading === trimmed) continue; }
      for (let offset = 0; offset < trimmed.length; offset += 4000) {
        const excerpt = trimmed.slice(offset, offset + 4000);
        const rank = docScore + score(heading) + 2 * score(excerpt);
        const passage = heading && !excerpt.startsWith(heading) ? heading + '\n' + excerpt : excerpt;
        if (rank && !seen.has(passage)) { seen.add(passage); passages.push({ path, rank, text: passage }); }
      }
    }
  }
  for (const passage of passages.sort((a, b) => b.rank - a.rank)) {
    const label = '\n\n[' + passage.path + ']\n';
    const space = limit - result.length - label.length;
    if (space < 32) break;
    result += label + passage.text.slice(0, space);
  }
  signal.throwIfAborted();
  return result;
}
