import { createHash } from 'node:crypto';
import type { ProjectPipelineModule, ProjectPipelineRun, ProjectVerificationBatch } from './project-pipeline-types';
import { passedFrozenWitness } from './project-defect-repair';

export function planVerificationBatches(owner: ProjectPipelineModule): ProjectVerificationBatch[] {
  const pending = new Set(owner.target.module?.sourceFiles);
  const batches: ProjectVerificationBatch[] = [];
  const original = owner.guidanceModules?.length ? owner.guidanceModules : [owner];
  for (const unit of [...original, owner]) {
    for (const file of unit.target.module?.sourceFiles ?? []) {
      if (!pending.delete(file)) continue;
      const declarations = owner.publicDeclarations?.filter(line => line.startsWith(file + ' · '));
      const singleFile = unit.target.module!.sourceFiles.length === 1;
      const name = singleFile ? unit.name : `${unit.name} / ${file}`;
      const coreApis = singleFile ? unit.target.module!.coreApis : (declarations ?? []).map(line => line.split(' · ')[1]!);
      const id = 'behavior-' + createHash('sha256').update(JSON.stringify([unit.id, file])).digest('hex').slice(0, 24);
      batches.push({ id, originalModuleId: unit.id, name, publicDeclarations: declarations,
        target: { ...unit.target, id, name, path: file, signature: singleFile ? unit.target.signature : (declarations ?? []).join('\n'),
          module: { ...unit.target.module!, sourceFiles: [file], coreApis } } });
    }
  }
  return batches;
}

/** Legacy runs keep their module suite. New repository runs retain one suite per batch. */
export function verificationSubjects(run: Pick<ProjectPipelineRun, 'modules'>) {
  return run.modules.filter(module => !module.taskKind).flatMap<ProjectPipelineModule | ProjectVerificationBatch>(module =>
    module.verificationBatches?.length ? module.verificationBatches : [module]);
}

/** A sibling batch may exercise a callable that another batch intentionally left out. */
export function incompleteRepositoryVerification(run: Pick<ProjectPipelineRun, 'modules' | 'validation'>): boolean {
  if (run.validation?.retainedTests?.success === false) return true;
  const replays = new Map(run.validation?.frozenSuites?.map(({ id, replay }) => [id, replay]));
  const observed = new Set<string>(), unchecked = new Set<string>();
  for (const subject of verificationSubjects(run)) {
    const report = subject.moduleVerification;
    if (!('originalModuleId' in subject)) {
      if (report && (report.awaitingBehaviorAfterEntryRepair || report.uncheckedBehaviors?.length ||
          ['agent-uncertain', 'test-environment'].includes(report.disposition))) return true;
      continue;
    }
    if (!report || report.awaitingBehaviorAfterEntryRepair || ['agent-uncertain', 'test-environment'].includes(report.disposition)) return true;
    if (report.disposition === 'not-applicable') continue;
    const replay = replays.get(subject.id);
    if (!replay?.success || !replay.cases?.passed.length) return true;
    for (const name of report.uncheckedBehaviors ?? []) unchecked.add(name);
    const targets = report.result?.functions ?? [];
    const repaired = targets.length === 1 && report.disposition === 'production-defect' &&
      passedFrozenWitness(report, report.testSuite ?? subject.retainedTests, replay);
    for (const item of targets) {
      if (item.executed && (item.status === 'passed' || repaired)) observed.add(item.target.path + '#' + (item.target.signature ?? item.target.name));
    }
  }
  return [...unchecked].some(name => !observed.has(name));
}

export function splitDraftedBehaviors(batch: ProjectVerificationBatch): ProjectVerificationBatch[] {
  const draft = batch.contractTestDraft;
  // A shared file from an older draft must remain with its entire set of assertions.
  if (!draft || draft.scenarios.length < 2 || draft.files.some(file => file.scenarioIndex === undefined)) return [batch];
  const { clarifications, ...behaviorDraft } = draft;
  const seen = new Set<string>();
  // Preserve file-level clarification notes once when splitting executable assignments.
  return draft.scenarios.flatMap((scenario, index) => {
    const files = draft.files.filter(file => file.scenarioIndex === index).map(({ name, content }) => ({ name, content }));
    const key = JSON.stringify([scenario.input, scenario.expected, scenario.requirementQuote, files]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ ...batch, id: batch.id + '-' + index,
      contractTestDraft: { ...behaviorDraft, ...(index === 0 && clarifications ? { clarifications } : {}), scenarios: [scenario], files } }];
  });
}

/** Share one implementation owner wherever the pinned production inventory fits
 * one runtime request. Keep the modular path for mixed runtimes and large trees. */
export function planProjectWorkflow(modules: ProjectPipelineModule[], requested: 'repository' | 'modules', originalModules = modules) {
  const first = modules[0];
  const files = [...new Set(modules.flatMap(unit => unit.target.module?.sourceFiles ?? []))];
  if (requested === 'modules' || !first?.target.module || !files.length || files.length > 128 ||
      modules.some(unit => !unit.target.module || unit.target.language !== first.target.language)) {
    return { workflow: 'modules' as const, modules };
  }
  const name = modules.map(unit => unit.name).join(' / ');
  const summary = modules.map(unit => [unit.name, unit.target.documentation].filter(Boolean).join('\n')).join('\n\n');
  const coreApis = [...new Set(modules.flatMap(unit => unit.target.module?.coreApis ?? []))];
  const id = 'repository-implementation';
  const owner: ProjectPipelineModule = {
    id, name, status: 'pending', candidates: [], dependsOn: [],
    guidanceModules: originalModules.map(({ id, name, target }) => ({ id, name, target })),
    publicDeclarations: [...new Set(modules.flatMap(unit => unit.publicDeclarations ?? []))],
    target: { ...first.target, id, name, signature: coreApis.join('\n'), documentation: summary,
      module: { ...first.target.module, moduleId: undefined, sourceFiles: files, coreApis, dependsOn: [] } },
  };
  return { workflow: 'repository' as const, modules: [owner] };
}
