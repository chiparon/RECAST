/** Preserve file representation when a project has more interfaces than fit the prompt. */
export function sampleContractDeclarations(declarations: readonly string[], limit = 128): string[] {
  const byFile = new Map<string, string[]>();
  for (const entry of new Set(declarations)) {
    const path = entry.split(' · ', 1)[0]!;
    const group = byFile.get(path);
    if (group) group.push(entry);
    else byFile.set(path, [entry]);
  }
  const result: string[] = [];
  let remaining = [...byFile.values()];
  for (let index = 0; remaining.length && result.length < limit; index++) {
    for (const group of remaining) {
      result.push(group[index]!);
      if (result.length === limit) return result;
    }
    remaining = remaining.filter(group => group.length > index + 1);
  }
  return result;
}
