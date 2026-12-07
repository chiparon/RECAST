import path from 'node:path';
import * as vscode from 'vscode';
import type { HostToWebviewMessage, WebviewToHostMessage } from './protocol/messages';
import type { WorkspaceCompileCommand } from '@forexplore/contracts';
import type { ProjectPipelineRun } from './project-pipeline-types';
import { checkVerifierPython } from './verifier-environment';
import { ProjectExecution, type ProjectExecutionOptions } from './project-execution';

const lastRunKey = 'forexplore.projectPipeline.lastRun';
type HostOptions = Pick<ProjectExecutionOptions, 'codeIntelligence' | 'endpoint' | 'selectRoot' | 'model' | 'verifierBudget' | 'repositoryTask' | 'workflow'> & {
  context: vscode.ExtensionContext;
  services: { ensureStarted(): Promise<unknown> };
  publish(message: HostToWebviewMessage): void;
};
export class ProjectPipelineHost {
  private readonly execution: ProjectExecution;
  private readonly knownRuns = new Set<string>();
  constructor(private readonly options: HostOptions) {
    const previous = options.context.globalState.get<string>(lastRunKey);
    if (previous) this.knownRuns.add(previous);
    this.execution = new ProjectExecution({
      ...options, storageRoot: options.context.globalStorageUri.fsPath, extensionPath: options.context.extensionPath,
      ensureStarted: () => options.services.ensureStarted(),
      resolvePython: checkVerifierPython,
      settings: () => {
        const settings = vscode.workspace.getConfiguration('forexplore');
        return { compileCommand: settings.inspect<WorkspaceCompileCommand>('backend.compileCommand')?.globalValue,
          verification: settings.inspect<NonNullable<ProjectPipelineRun['configuration']>['verification']>('backend.verification')?.globalValue };
      },
      checkInput: root => {
        if (!vscode.workspace.isTrusted) throw new Error('请先信任工作区。');
        for (const document of vscode.workspace.textDocuments) if (document.isDirty && document.uri.scheme === 'file') {
          const relative = path.relative(root, document.uri.fsPath);
          if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error('目标工程存在未保存文件，请先保存后开始。');
        }
      },
      onSave: id => options.context.globalState.update(lastRunKey, id),
      changed: run => { this.knownRuns.add(run.id); options.publish({ type: 'PROJECT_PIPELINE_STATE', run }); },
    });
  }
  private get files() { return this.execution.files; }
  private get pipeline() { return this.execution.pipeline; }
  get busy() { return this.pipeline.busy; }
  async restore(): Promise<void> {
    const run = this.pipeline.current; if (run) { this.options.publish({ type: 'PROJECT_PIPELINE_STATE', run }); return; }
    const id = this.options.context.globalState.get<string>(lastRunKey);
    if (id) { const previous = await this.files.read(id).catch(() => undefined); if (previous) this.options.publish({ type: 'PROJECT_PIPELINE_STATE', run: previous }); }
  }
  async handle(message: Extract<WebviewToHostMessage, { type: 'START_PROJECT_PIPELINE' | 'PROJECT_PIPELINE_ACTION' }>): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('请先信任工作区。');
    if (message.type === 'START_PROJECT_PIPELINE') { this.pipeline.start(message.input); return; }
    if (!this.knownRuns.has(message.runId)) throw new Error('本窗口不存在该项目运行。');
    if (message.action === 'cancel') { this.pipeline.cancel(message.runId); return; }
    const run = this.pipeline.current?.id === message.runId ? this.pipeline.current! : await this.files.read(message.runId);
    if (message.action === 'resume' || message.action === 'retry-module') {
      this.pipeline.resume(run, message.action === 'retry-module' ? message.moduleId : undefined); return;
    }
    if (message.action === 'read') { this.options.publish({ type: 'PROJECT_PIPELINE_STATE', run }); return; }
    if (message.action === 'open-diff') {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: await this.files.diff(run), language: 'diff' })); return;
    }
    if (message.action === 'open-output') {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(this.files.output(run)), { forceNewWindow: true }); return;
    }
    const report = path.join(this.files.directory(run.id), 'acceptance-report.md');
    await this.pipeline.flush();
    if (message.action === 'open-report') { await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(report))); return; }
    if (message.action === 'export-report') {
      const destination = await vscode.window.showSaveDialog({ title: '导出项目验收报告', defaultUri: vscode.Uri.file(path.join(this.files.directory(run.id), `recast-report-${run.id}.md`)), filters: { Markdown: ['md'], JSON: ['json'] } });
      if (destination?.scheme === 'file') {
        const source = destination.fsPath.toLowerCase().endsWith('.json') ? path.join(this.files.directory(run.id), 'run.json') : report;
        await vscode.workspace.fs.writeFile(destination, await vscode.workspace.fs.readFile(vscode.Uri.file(source)));
      }
    }
  }
  dispose(): void { const run = this.pipeline.current; if (run) this.pipeline.cancel(run.id); }
}
