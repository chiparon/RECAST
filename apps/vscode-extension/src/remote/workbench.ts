import * as vscode from 'vscode';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { RemoteProjects, serverUrl, type Job } from './client-api.mjs';

const settings = () => vscode.workspace.getConfiguration('forexplore');
const base = () => settings().inspect<string>('projectServerUrl')?.globalValue?.trim() || '';
const label: Record<string, string> = { created: '待上传', uploading: '上传中', running: '运行中', completed: '完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
export function setupRemoteWorkbench(context: vscode.ExtensionContext, clientOnly = false): boolean {
  const output = vscode.window.createOutputChannel('RECAST 远程任务');
  context.subscriptions.push(output);
  const secret = (url: string) => 'recast.project-server:' + serverUrl(url);
  const client = async () => {
    const url = base(), token = url && await context.secrets.get(secret(url));
    if (!token) throw Error('请先运行「RECAST: 连接项目服务器」。');
    return new RemoteProjects(url, token);
  };
  const command = (name: string, action: (...args: any[]) => unknown) => context.subscriptions.push(
    vscode.commands.registerCommand(name, async (...args: any[]) => {
      try { return await action(...args); } catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); }
    }));
  command('forexplore.connectProjectServer', async () => {
    const input = await vscode.window.showInputBox({ title: '连接 RECAST 项目服务器', prompt: '服务器地址', value: base(), placeHolder: 'http://server:30004', ignoreFocusOut: true });
    if (!input) return;
    const url = serverUrl(input);
    const token = await vscode.window.showInputBox({ title: '服务器连接令牌', prompt: '由服务器管理员提供', password: true, ignoreFocusOut: true });
    if (!token?.trim()) return;
    await new RemoteProjects(url, token.trim()).health();
    await context.secrets.store(secret(url), token.trim());
    await settings().update('projectServerUrl', url, vscode.ConfigurationTarget.Global);
    if (clientOnly) void vscode.window.showInformationMessage('已连接 RECAST 项目服务器。');
    else await vscode.commands.executeCommand('workbench.action.reloadWindow');
  });
  async function submit(selected?: vscode.Uri, suppliedRequirement?: string) {
    const api = await client();
    const choice = selected instanceof vscode.Uri ? [selected] : await vscode.window.showOpenDialog({ title: '选择要上传的项目或骨架', canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri });
    const folder = choice?.[0]; if (!folder) return;
    const method = typeof suppliedRequirement === 'string' ? '指定需求' : await vscode.window.showQuickPick(['输入需求', '从文件读取需求'], { title: '项目需求' });
    if (!method) return;
    let requirement: string | undefined = suppliedRequirement;
    if (method === '输入需求') requirement = await vscode.window.showInputBox({ title: '要实现什么？', ignoreFocusOut: true });
    else if (method === '从文件读取需求') {
      const docs = await vscode.window.showOpenDialog({ title: '选择需求文件', canSelectMany: false });
      if (docs?.[0]) requirement = await readFile(docs[0].fsPath, 'utf8');
    }
    if (!requirement?.trim()) return;
    const text = requirement;
    const job = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在上传 ' + path.basename(folder.fsPath), cancellable: true }, async (_, token) => {
      const controller = new AbortController(), dispose = token.onCancellationRequested(() => controller.abort());
      try { return await api.submit(folder.fsPath, path.basename(folder.fsPath), text, controller.signal); } finally { dispose.dispose(); }
    });
    void vscode.window.showInformationMessage('已提交 ' + job.name + '。关闭 VS Code 后服务器会继续运行。');
    watch(api, job);
    return job;
  }
  let timer: NodeJS.Timeout | undefined;
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = 'forexplore.remoteProjects'; context.subscriptions.push(status, { dispose: () => clearTimeout(timer) });
  let generation = 0;
  function watch(api: RemoteProjects, initial: Job) {
    const current = ++generation; clearTimeout(timer);
    let previous = '';
    async function poll(job: Job) {
      if (current !== generation) return;
      status.text = 'RECAST · ' + (label[job.status] ?? job.status); status.tooltip = job.name + ' · ' + job.message; status.show();
      if (job.message !== previous) { output.appendLine(job.name + ' · ' + job.message); previous = job.message; }
      if (['completed', 'cancelled', 'failed', 'interrupted'].includes(job.status)) return;
      timer = setTimeout(async () => {
        try { await poll(await api.get(job.id)); }
        catch { if (current === generation) { status.text = 'RECAST · 正在重连'; timer = setTimeout(() => void poll(job), 2500); } }
      }, 1600);
    }
    void poll(initial);
  }
  async function jobs() {
    const api = await client(), list = await api.list();
    const pick = await vscode.window.showQuickPick(list.map(job => ({ label: job.name, description: label[job.status] ?? job.status, detail: job.message, job })),
      { title: list.length ? '我的 RECAST 任务' : '还没有任务，请先提交项目' });
    if (!pick) return;
    const job = pick.job; watch(api, job);
    const choices = job.status === 'completed' ? ['下载生成项目', '查看验收报告'] :
      ['running','uploading','created'].includes(job.status) ? ['查看进度', '取消任务'] : ['查看进度'];
    const action = await vscode.window.showQuickPick(choices, { title: job.name, placeHolder: job.message });
    if (action === '查看进度') output.show();
    if (action === '取消任务') await api.cancel(job.id);
    if (action === '查看验收报告') await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: await api.report(job.id), language: 'markdown' }));
    if (action === '下载生成项目') {
      const parent = (await vscode.window.showOpenDialog({ title: '选择保存结果的位置', canSelectFolders: true, canSelectFiles: false, canSelectMany: false }))?.[0];
      if (parent) {
        const dest = await api.download(job.id, parent.fsPath);
        if (await vscode.window.showInformationMessage('项目已保存到 ' + dest, '打开项目')) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dest), true);
      }
    }
  }
  command('forexplore.remoteProjects', jobs); command('forexplore.remoteSubmit', submit);
  if (!base() && !clientOnly) return false;
  command('forexplore.showPanel', async () => {
    if (!base()) return vscode.commands.executeCommand('forexplore.connectProjectServer');
    const pick = await vscode.window.showQuickPick(['提交项目', '我的任务', '更换服务器', ...(clientOnly ? [] : ['切回本地工作台'])], { title: 'RECAST · ' + base() });
    if (pick === '提交项目') await submit();
    if (pick === '我的任务') await jobs();
    if (pick === '更换服务器') await vscode.commands.executeCommand('forexplore.connectProjectServer');
    if (pick === '切回本地工作台') { await settings().update('projectServerUrl', undefined, vscode.ConfigurationTarget.Global); await vscode.commands.executeCommand('workbench.action.reloadWindow'); }
  });
  context.subscriptions.push(vscode.window.registerTreeDataProvider('forexplore.launcher', { getTreeItem: x => x as vscode.TreeItem, getChildren: () => [] }));
  return true;
}
