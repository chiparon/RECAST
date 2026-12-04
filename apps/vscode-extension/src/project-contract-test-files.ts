import Parser from 'tree-sitter';
import { createDefaultLanguageRegistry } from '../../../services/code-indexer/src/language-registry';
import type { ContractTestDraft } from '../../../services/translation-verifier/src/types';

const grammar = createDefaultLanguageRegistry().get('python')!.grammar;
const separator = '\n\n';
const maxFileChars = 16_000;
type TestFile = ContractTestDraft['files'][number];
type Bundle = { content: string; fragments: Array<{ file: TestFile; testName?: string }>; names: Set<string> };

export function availablePythonTestFilename(name: string, used: ReadonlySet<string>): string {
  if (!used.has(name.toLowerCase())) return name;
  const extension = name.endsWith('_test.py') ? '_test.py' : '.py';
  const stem = name.slice(0, -extension.length);
  for (let index = 2; ; index++) {
    const suffix = `_${index}`;
    const candidate = stem.slice(0, 120 - extension.length - suffix.length) + suffix + extension;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

function pythonTestName(parser: Parser, source: string): string | undefined {
  const root = parser.parse(source).rootNode;
  const statements = root.namedChildren.filter(node => node.type !== 'comment');
  const entry = statements.at(-1);
  if (root.hasError || statements.slice(0, -1).some(node => node.type !== 'import_statement' || node.text !== 'import pytest')) return;
  const fn = entry?.type === 'decorated_definition' ? entry.childForFieldName('definition') : entry;
  if (entry?.type === 'decorated_definition' && entry.namedChildren.some(node => node.type === 'decorator' &&
      node.firstNamedChild?.childForFieldName('function')?.text !== 'pytest.mark.parametrize')) return;
  const name = fn?.type === 'function_definition' ? fn.childForFieldName('name')?.text : undefined;
  if (name && /^test_\w+$/.test(name)) return name;
}

/** Assemble independently audited functions only after their assertions have been kept. */
export function groupPythonContractTests(draft: ContractTestDraft, requestedNames: ReadonlyMap<string, string>): ContractTestDraft {
  if (draft.framework !== 'pytest' || !requestedNames.size) return draft;
  const groups = new Map<string, { name: string; tests: TestFile[] }>();
  for (const file of draft.files) {
    const name = requestedNames.get(file.name) ?? file.name;
    const key = name.toLowerCase();
    const group = groups.get(key) ?? { name, tests: [] };
    group.tests.push(file);
    groups.set(key, group);
  }
  const reserved = new Set(groups.keys());
  const parser = new Parser();
  parser.setLanguage(grammar as never);
  const locations = new Map<string, { name: string; offset: number }>();
  const scenarios = draft.scenarios.slice();
  const files: TestFile[] = [];
  for (const { name, tests } of groups.values()) {
    const bundles: Bundle[] = [];
    for (const file of tests) {
      const testName = tests.length > 1 ? pythonTestName(parser, file.content) : undefined;
      const bundle = testName && bundles.find(item => item.names.size && !item.names.has(testName) &&
        item.content.length + separator.length + file.content.length <= maxFileChars);
      const target: Bundle = bundle || { content: '', fragments: [], names: new Set() };
      if (!bundle) bundles.push(target);
      if (testName) target.names.add(testName);
      target.fragments.push({ file, testName });
      target.content += (bundle ? separator : '') + file.content;
    }
    for (const [index, bundle] of bundles.entries()) {
      const filename = index === 0 ? name : availablePythonTestFilename(name, reserved);
      reserved.add(filename.toLowerCase());
      const shared = bundle.fragments.length > 1;
      let offset = 0;
      const indices = bundle.fragments.map(({ file }) => file.scenarioIndex!);
      for (const { file, testName } of bundle.fragments) {
        locations.set(file.name, { name: filename, offset });
        if (shared) {
          const scenarioIndex = file.scenarioIndex!;
          scenarios[scenarioIndex] = { ...scenarios[scenarioIndex]!, testName };
        }
        offset += (file.content.match(/\n/g)?.length ?? 0) + 2;
      }
      files.push({ name: filename, content: bundle.content,
        ...(shared ? { scenarioIndices: indices } : { scenarioIndex: indices[0] }) });
    }
  }
  const assertionEvidence = draft.assertionEvidence?.map(evidence => {
    const location = locations.get(evidence.file)!;
    return { ...evidence, file: location.name, line: evidence.line + location.offset };
  });
  return { ...draft, scenarios, files, ...(assertionEvidence ? { assertionEvidence } : {}) };
}
