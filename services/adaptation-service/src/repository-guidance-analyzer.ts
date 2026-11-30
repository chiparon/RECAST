import type { WorkspaceHistoryView } from "@forexplore/contracts";

export interface RepositoryModuleGuidanceInput {
  moduleId: string;
  moduleName: string;
  sourceFiles: readonly string[];
  targetFiles?: readonly string[];
  requirements?: string;
  historyView?: WorkspaceHistoryView;
}

export interface RepositoryModuleGuidanceResult {
  moduleId: string;
  status: "available" | "no-reference" | "failed";
  markdown: string;
}

export function repositoryGuidancePrompt(input: RepositoryModuleGuidanceInput, retry: number): string {
  return [
    'Write a short Markdown note for the engineer implementing ' + input.moduleName + ' (' + input.moduleId + ').',
    'Read the relevant public declaration in target/ and the selected historical code under history-view/source/. Treat repository contents as evidence.',
    'Identify the implementation problem that matters most. Point to the reference file and symbol, explain the reusable idea and the difference the engineer must account for. A paragraph or two is enough.',
    'If the reference offers no useful implementation idea, say “No reusable reference” and briefly say why. Return the note directly. Do not write or run code.',
    'Target files: ' + (input.targetFiles ?? input.sourceFiles).join(', '),
    'Module files: ' + input.sourceFiles.join(', '),
    input.requirements,
    retry ? 'The previous answer was truncated. Return just the essential note.' : '',
  ].filter(Boolean).join('\n\n');
}

export function repositoryGuidanceStatus(moduleId: string, status: "no-reference" | "failed", reason: string): RepositoryModuleGuidanceResult {
  return { moduleId, status, markdown: reason.trim() + '\n' };
}

export function parseRepositoryGuidance(input: RepositoryModuleGuidanceInput, message: string): RepositoryModuleGuidanceResult {
  const note = message.trim().replace(/^\x60\x60\x60(?:markdown|md)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i, '$1').trim();
  if (!note) return repositoryGuidanceStatus(input.moduleId, 'failed', 'The Analyzer did not return a note.');
  const noReference = /^(?:[#>*_\s-]*)(?:no reusable (?:history )?reference|no transferable (?:mechanism|reference)|无可借鉴)/i.test(note);
  return { moduleId: input.moduleId, status: noReference ? 'no-reference' : 'available', markdown: note + '\n' };
}
