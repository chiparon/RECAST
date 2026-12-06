import { isNewProjectIntegrationSource } from './project-integration-context';

/** Classify a target change the same way during recovery and final publication.
 * Only NEW, non-deliverable artifacts are disposable. An existing fixture, even
 * one named like a cache, is still protected by its original write scope. */
export function stagingWriteDisposition(path: string, existing: boolean, deleted: boolean,
  allowed: ReadonlySet<string>, integration: boolean): 'publish' | 'discard' | 'correct' {
  if (deleted) return 'correct';
  if (allowed.has(path)) return 'publish';
  if (existing) return 'correct';
  if (/\.(?:log|tmp|patch|diff|tsbuildinfo)$/i.test(path)
    || /(?:^|\/)__pycache__\/[^/]+\.pyc$/.test(path)
    || /(?:^|\/)\.pytest_cache\/(?:\.gitignore|CACHEDIR\.TAG|README\.md|v\/cache\/(?:nodeids|lastfailed|stepwise))$/.test(path)) return 'discard';
  if (integration && isNewProjectIntegrationSource(path, [...allowed])) return 'publish';
  return 'correct';
}
