import path from 'node:path';
import * as vscode from 'vscode';
import { resolveVerifierPython } from '../../../services/translation-verifier/src/host/testing/python-environment';

const key = 'verifier.pythonPath';
const settings = () => vscode.workspace.getConfiguration('forexplore');
// Executables are a machine/user preference. Never consume a repository override.
const preference = () => settings().inspect<string>(key)?.globalValue?.trim();

export async function checkVerifierPython(root: string): Promise<string> {
  if (!vscode.workspace.isTrusted) throw new Error('请先信任工作区，再检查 Python 验证环境。');
  const selected = preference();
  if (selected && (!path.isAbsolute(selected) || /[\r\n\0]/.test(selected))) {
    throw new Error('RECAST 设置中的 Python 路径必须是解释器文件的绝对路径。');
  }
  try {
    return await resolveVerifierPython(root, selected ? { ...process.env, PYTHON_COMMAND: selected } : process.env);
  } catch (error) {
    throw new Error(`项目 ${root} 的 Python 验证环境不可用。请在 RECAST 设置 → 验证环境中选择解释器，或在该环境中补齐依赖后重新检查。\n${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function configureVerifierEnvironment(): Promise<void> {
  const current = preference();
  const action = await vscode.window.showQuickPick([
    { label: '检查项目验证环境', id: 'check', description: '选择项目目录，检查 Python 版本和测试依赖' },
    { label: '选择 Python 解释器文件', id: 'select' },
    ...(current ? [{ label: '恢复自动发现', id: 'reset' }] : []),
  ], { title: 'RECAST · Python 验证环境', placeHolder: `当前：${current || '自动发现'}` });
  if (!action) return;
  if (action.id === 'reset') {
    await settings().update(key, undefined, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage('已恢复自动发现，下次验证时生效。');
    return;
  }
  const check = action.id === 'check';
  if (check && !vscode.workspace.isTrusted) { void vscode.window.showWarningMessage('请先信任工作区，再检查 Python 验证环境。'); return; }
  const [uri] = await vscode.window.showOpenDialog({
    title: check ? '选择要验证的 Python 项目根目录（含 pyproject.toml，如有）' : '选择 python 或 python.exe 解释器文件',
    canSelectFolders: check, canSelectFiles: !check, canSelectMany: false,
  }) ?? [];
  if (!uri) return;
  if (!['file','vscode-remote'].includes(uri.scheme) || !path.isAbsolute(uri.fsPath)) throw new Error('请选择当前扩展宿主上的本地路径。');
  if (!check) {
    await settings().update(key, uri.fsPath, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`已保存解释器：${uri.fsPath}。下次验证时生效。`);
    return;
  }
  try {
    const python = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在检查 Python 验证环境…' }, () => checkVerifierPython(uri.fsPath));
    void vscode.window.showInformationMessage(`环境检查通过：${python}\n项目：${uri.fsPath}`, { modal: true });
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error), { modal: true });
  }
}
