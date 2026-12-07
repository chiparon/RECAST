import { createHash } from 'node:crypto';
import { readFile, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { WorkspaceCompilation, WorkspaceCompileCommand } from '@forexplore/contracts';
import type { CodeIntelligenceHost } from './code-intelligence-host';
import { ProjectPipeline } from './project-pipeline';
import { ProjectPipelineFiles } from './project-pipeline-files';
import { upgradeRetainedTestRunner } from '@forexplore/translation-verifier-service/test-artifacts';
import { buildProjectPipelineModules } from './project-pipeline-plan';
import { ProjectPipelineBackend } from './project-pipeline-backend';
import { validateFrozenProject } from './project-frozen-acceptance';
import { runRetainedSuiteReplay } from './project-integration-guards';
import { planProjectWorkflow } from './project-repository-workflow';
import type { PipelineModel } from './project-module-verifier';
import type { RepositoryTaskInput } from '@forexplore/adaptation-service/repository-references';
import type { ProjectPipelineRun, ProjectVerifierBudget } from './project-pipeline-types';


const runtimeService = () => require('@forexplore/adaptation-service/workspace-compiler') as {
  compileWorkspace(root: string, command: WorkspaceCompileCommand, signal: AbortSignal, options?: { pythonInterpreter?: string }): Promise<WorkspaceCompilation>;
};


type Verification = NonNullable<ProjectPipelineRun['configuration']>['verification'];

export interface ProjectExecutionOptions {
  storageRoot: string;
  extensionPath: string;
  codeIntelligence: CodeIntelligenceHost;
  ensureStarted(): Promise<unknown>;
  endpoint(): { url: string; token?: string };
  selectRoot(root: string): void;
  model(): Promise<PipelineModel>;
  verifierBudget?: ProjectVerifierBudget;
  repositoryTask?: RepositoryTaskInput;
  workflow?: 'repository' | 'modules';
  settings(): { compileCommand?: WorkspaceCompileCommand; verification?: Verification };
  checkInput(root: string): void;
  resolvePython(root: string): Promise<string>;
  onSave?(id: string): PromiseLike<void>;
  changed(run: ProjectPipelineRun): void;
}

export class ProjectExecution {
  readonly files: ProjectPipelineFiles;
  readonly pipeline: ProjectPipeline;
  private pythonInterpreter?: string;
  private config?: NonNullable<ProjectPipelineRun['configuration']>;
  constructor(private readonly options: ProjectExecutionOptions) {
    this.files = new ProjectPipelineFiles(options.storageRoot);
    const backend = new ProjectPipelineBackend({ codeIntelligence: options.codeIntelligence,
      repositoryTask: options.repositoryTask,
      endpoint: () => options.endpoint().url, ensureStarted: () => options.ensureStarted(), model: options.model,
      pythonInterpreter: () => this.pythonInterpreter,
      compileCommand: () => this.config!.compileCommand, protectedFiles: () => this.config?.verification?.protectedFiles ?? [],
      codexCommand: process.env.ADAPTATION_CODEX_COMMAND?.trim(), codexHome: process.env.ADAPTATION_CODEX_HOME?.trim(),
    });
    this.pipeline = new ProjectPipeline({
      proactiveIntegration: true,
      initialize: (run, signal, log) => backend.prepare(run, signal, log),
      checkpoint: run => this.files.checkpoint(run),
      verifyBatch: (...args) => backend.verifyBatch(...args),
      defects: {
        propose: (task, run, hooks) => backend.proposeDefectRepair(task, run, hooks),
        reviewTests: (...args) => backend.reviewRepairTests(...args),
        stage: (run, task, changes) => this.files.stageRepair(run, task, changes),
        apply: (run, task) => this.files.applyRepair(run, task),
      },
      replayProviders: async (module, run, signal, log) => {
        const [result] = await backend.verifyFinal(run, await this.files.productionHash(run), signal, log, module.id);
        module.moduleVerification = result!.moduleVerification;
        if (module.moduleVerification?.testSuite) module.retainedTests = module.moduleVerification.testSuite;
        log(`${module.name} 当前项目行为复验：${module.moduleVerification?.disposition ?? '未验证'}`);
      },
      restore: async (run, signal, log) => {
        log('正在核对断点文件、骨架基线和写入范围…');
        await this.files.assertResumable(run); signal.throwIfAborted();
        this.pythonInterpreter = undefined;
        if (run.modules.some(module => module.target.language === 'Python')) {
          const entry = (await options.codeIntelligence.explorerData()).find(item => item.repository.role === 'target' &&
            item.repository.repositoryId === run.repositoryId && item.projectId === run.projectId);
          const project = entry?.index.projects.find(item => item.projectId === run.projectId);
          if (!entry || !project) throw new Error('请先重新选择原目标工程，再恢复 Python 验证。');
          await this.selectPython(path.resolve(entry.repository.localPath, project.relativePath), log);
        }
        const settings = options.settings();
        this.config = structuredClone(run.configuration ?? {
          compileCommand: settings.compileCommand
            ?? run.modules.flatMap(module => module.translation?.compilations ?? [])[0]?.command
            ?? { executable: process.execPath, args: [path.join(options.extensionPath, 'dist/extension/workspace-compile.cjs')], timeoutMs: 120_000 },
          verification: settings.verification,
          verifierBudget: options.verifierBudget,
        });
        run.configuration = structuredClone(this.config);
        options.selectRoot(this.files.output(run));
        await options.ensureStarted(); signal.throwIfAborted();
        if (!run.checkpoint) log('旧任务未保存文件断点；已检查写入范围，交付前将重新验收完整项目。');
        await backend.prepare(run, signal, log, true);
      },
      finish: () => backend.close(),
      prepare: async (input, signal, log) => {
        log('正在读取目标项目索引…'); signal.throwIfAborted();
        const entry = (await options.codeIntelligence.explorerData()).find(item => item.repository.repositoryId === input.repositoryId && item.projectId === input.projectId && item.repository.role === 'target');
        if (!entry || entry.index.analysisRevision !== entry.repository.activeRevision) throw new Error('只能执行当前已导入目标项目的活动版本，请重新选择目标项目。');
        log('正在准备目标项目的功能模块；未完成的建模会自动继续…');
        const analysis = await options.codeIntelligence.ensureProjectModel({ repositoryId: input.repositoryId,
          analysisRevision: entry.index.analysisRevision, projectId: input.projectId }, signal);
        signal.throwIfAborted();
        const root = await realpath(entry.repository.localPath);
        options.checkInput(root);
        options.selectRoot(root); await options.ensureStarted(); signal.throwIfAborted();
        const settings = options.settings();
        const project = entry.index.projects.find(project => project.projectId === input.projectId)!;
        const compileCommand = settings.compileCommand ?? {
          executable: process.execPath, args: [path.join(options.extensionPath, 'dist/extension/workspace-compile.cjs')], timeoutMs: 120_000, ...(project.relativePath ? { cwd: project.relativePath } : {}),
        };
        const verification = settings.verification;
        const originalModules: ProjectPipelineRun['modules'] = [];
        const indexedModules = buildProjectPipelineModules(entry.index, entry.projectId, analysis.proposal!.modules, verification?.protectedFiles, originalModules);
        const { modules, workflow } = planProjectWorkflow(indexedModules, options.workflow ?? 'repository', originalModules);
        this.config = { compileCommand, workflow, ...(verification ? { verification } : {}), ...(options.verifierBudget ? { verifierBudget: options.verifierBudget } : {}) };
        if (this.config.verifierBudget) log(`本次每次 Verifier 调用预算为 ${this.config.verifierBudget.maxDurationMs / 60_000} 分钟，最多 ${this.config.verifierBudget.maxFeedbackRounds} 轮反馈。`);
        this.pythonInterpreter = undefined;
        if (modules.some(module => module.target.language === 'Python')) await this.selectPython(path.resolve(root, project.relativePath), log);
        signal.throwIfAborted();
        const current = this.pipeline.current!;
        log('正在创建独立输出副本并固定源文件快照…');
        const output = await this.files.snapshot(root, current.id, signal);
        // Hash the copied bytes against the index, so stale models cannot authorize a new source tree.
        for (const file of entry.index.files.filter(file => file.projectId === input.projectId)) {
          if (file.relativePath.split('/').some(part => part.toLowerCase() === '.venv' || ['.git', '.forexplore', 'node_modules', 'bin', 'obj', 'dist', 'target', 'build'].includes(part))) continue;
          const copied = await readFile(path.join(output.outputRoot, file.relativePath)).catch(() => undefined);
          if (!copied || createHash('sha256').update(copied).digest('hex') !== file.sha256) throw new Error(`目标文件与索引快照不一致，请刷新索引后重试：${file.relativePath}`);
        }
        log(verification ? '已绑定宿主配置的固定验收测试；保护文件不进入代码写入范围。' :
          workflow === 'repository' ? '未配置固定公开检查；最终验收将重放已冻结的测试。' : '将使用模块 Verifier 验证需求行为；未配置额外固定验收命令。');
        return { projectName: `${entry.repository.displayName} / ${project.displayName}`, analysisRevision: entry.index.analysisRevision,
          analysisHash: entry.index.analysisHash, modules, configuration: structuredClone(this.config), ...output };
      },
      search: (module, input, signal) => backend.search(module, input, signal),
      prepareRepositoryGuides: (module, input, run, signal, log) => backend.prepareRepositoryGuides(module, input, run, signal, log),
      generate: (module, run, hooks) => backend.generate(module, run, hooks),
      validate: async (run, signal, log) => {
        const root = this.files.output(run), config = this.config!;
        if (run.configuration?.workflow === 'repository') {
          return validateFrozenProject(run, signal, {
            assertWriteScope: () => this.files.assertWriteScope(run),
            sourceHash: () => this.files.sourceHash(run),
            protectedHashes: () => this.protectedHashes(root, config.verification?.protectedFiles ?? []),
            testSuites: () => this.files.testSuites(run),
            compile: (command, activeSignal) => runtimeService().compileWorkspace(root, command, activeSignal),
            replay: (suite, activeSignal) => runRetainedSuiteReplay(root, suite, activeSignal, this.pythonInterpreter),
          }, log);
        }
        await this.files.assertWriteScope(run);
        const protectedBefore = await this.protectedHashes(root, config.verification?.protectedFiles ?? []);
        const compilation = await runtimeService().compileWorkspace(root, config.compileCommand, signal);
        let verification = compilation.success && config.verification ? await runtimeService().compileWorkspace(root, config.verification.command, signal) : undefined;
        await this.files.assertWriteScope(run);
        const productionHash = await this.files.productionHash(run);
        const modules = compilation.success && (!verification || verification.success)
          ? (await backend.verifyFinal(run, productionHash, signal, log ?? (() => {}))).map(module => ({ id: module.id, verification: module.moduleVerification! })) : undefined;
        await this.files.assertWriteScope(run);
        const suites = await this.files.testSuites(run);
        if (suites.length) await upgradeRetainedTestRunner(root);
        const beforeReplay = await this.files.sourceHash(run);
        const retainedTests = compilation.success && suites.length
          ? await runtimeService().compileWorkspace(root, { executable: process.execPath, args: ['.recast-tests/run.cjs'], timeoutMs: 2 * 60 * 60 * 1000 }, signal, { pythonInterpreter: this.pythonInterpreter }) : undefined;
        if (modules && suites.length && config.verification) verification = await runtimeService().compileWorkspace(root, config.verification.command, signal);
        if (retainedTests) log?.(`交付测试重放：${retainedTests.success ? '通过' : '失败'}，共 ${suites.length} 个模块测试目录。`);
        const retainedTestFailures = suites.filter(suite => retainedTests?.output.includes(`RECAST_SUITE_FAILED ${JSON.stringify(suite.id)}`)).map(suite => suite.id);
        await this.files.assertWriteScope(run);
        const sourceHash = await this.files.sourceHash(run);
        if (await this.files.productionHash(run) !== productionHash || sourceHash !== beforeReplay) throw new Error('最终验证期间生产代码或交付测试发生变化，禁止发布。');
        for (const module of modules ?? []) module.verification.sourceHash = sourceHash;
        const protectedAfter = await this.protectedHashes(root, config.verification?.protectedFiles ?? []);
        return { compilation, ...(verification ? { verification } : {}), protectedFilesUnchanged: JSON.stringify(protectedBefore) === JSON.stringify(protectedAfter),
          sourceHash, coverage: null, ...(modules ? { modules } : {}), ...(retainedTests ? { retainedTests, retainedTestFailures } : {}) };
      },
      sourceHash: run => this.files.sourceHash(run), publish: (run, signal) => this.files.publish(run, signal),
      save: async run => { await this.files.save(run); await options.onSave?.(run.id); },
      changed: options.changed,
    });
  }
  get busy(): boolean { return this.pipeline.busy; }
  private async selectPython(root: string, log: (message: string) => void): Promise<void> {
    this.pythonInterpreter = await this.options.resolvePython(root);
    log(`Python 验证环境检查通过：${this.pythonInterpreter}`);
  }
  private async protectedHashes(root: string, files: string[]): Promise<string[]> {
    return Promise.all(files.map(async file => {
      const absolute = await realpath(path.resolve(root, file)), relative = path.relative(root, absolute);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !(await lstat(absolute)).isFile()) throw new Error('固定验收文件不在输出工程内。');
      return createHash('sha256').update(await readFile(absolute)).digest('hex');
    }));
  }
}
