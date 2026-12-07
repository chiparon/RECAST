import path from 'node:path';
import * as vscode from 'vscode';
import { access, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { inspectVerifierTools } from '@forexplore/translation-verifier-service/project-toolchain';
import { resolveVerifierPython } from '@forexplore/translation-verifier-service/python-environment';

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


const manifests = {
  Python: /^(?:pyproject\.toml|setup\.(?:cfg|py)|pytest\.ini|requirements\.txt|.+\.py)$/i,
  Java: /^(?:pom\.xml|(?:build|settings)\.gradle(?:\.kts)?)$/i,
  'JS/TS': /^package\.json$/i,
  'C#': /\.(?:csproj|slnx?)$/i,
  'C/C++': /^CMakeLists\.txt$/i,
  Go: /^go\.mod$/i,
  Rust: /^Cargo\.toml$/i,
};
type ProjectLanguage = keyof typeof manifests;

async function pickLanguage(root: string): Promise<ProjectLanguage | undefined> {
  const entries = await readdir(root, { withFileTypes: true });
  const languages = Object.keys(manifests) as ProjectLanguage[];
  const matches = languages.filter(language => entries.some(file => file.isFile() && manifests[language].test(file.name)));
  if (matches.length === 1) return matches[0];
  const choices = matches.length ? matches : languages;
  const selected = await vscode.window.showQuickPick(choices, {
    title: '项目验证环境', placeHolder: matches.length ? '检测到多种语言，选择要检查的环境' : '未识别到工程清单，选择目标语言',
  });
  return choices.find(language => language === selected);
}

async function locateTool(root: string, tool: string): Promise<string | undefined> {
  const dirs = path.isAbsolute(tool) || /[\\/]/.test(tool) ? [root] : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const suffixes = process.platform === 'win32' && !path.extname(tool)
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const file = path.resolve(root, dir, tool + suffix);
      try {
        if (!(await stat(file)).isFile()) continue;
        await access(file, constants.X_OK);
        return file;
      } catch { /* Try the next directory in PATH. */ }
    }
  }
}

async function inspectProject(root: string, language: ProjectLanguage): Promise<string> {
  if (language === 'Python') return 'Python 解释器与 pytest 依赖检查通过：' + await checkVerifierPython(root);
  const { framework, tools, packages } = await inspectVerifierTools(root, language);
  const report = [framework];
  for (const tool of tools) {
    const file = await locateTool(root, tool);
    report.push(file ? tool + '：' + file : '未找到 ' + tool + '，请检查扩展宿主的 PATH 或工程工具配置。');
  }
  const localRequire = createRequire(path.join(root, 'package.json'));
  for (const pkg of packages ?? []) {
    try { report.push(pkg + '：' + localRequire.resolve(pkg + '/package.json')); }
    catch { report.push('缺少 ' + pkg + '，请在该项目中安装测试依赖。'); }
  }
  return report.join('\n');
}

async function pickHostPath(folder: boolean): Promise<string | undefined> {
  const [uri] = await vscode.window.showOpenDialog({
    title: folder ? '选择目标项目根目录' : '选择 Python 解释器文件',
    canSelectFolders: folder, canSelectFiles: !folder, canSelectMany: false,
  }) ?? [];
  if (!uri) return;
  if (!['file', 'vscode-remote'].includes(uri.scheme) || !path.isAbsolute(uri.fsPath)) throw new Error('请选择当前扩展宿主上的本地路径。');
  return uri.fsPath;
}

export async function configureVerifierEnvironment(): Promise<void> {
  if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage('请先信任工作区，再检查项目验证环境。'); return; }
  try {
    const root = await pickHostPath(true);
    if (!root) return;
    const language = await pickLanguage(root);
    if (!language) return;
    const current = language === 'Python' ? preference() : undefined;
    const actions = [
      { label: '检查项目验证环境', id: 'check', description: language === 'Python' ? '检查解释器和测试依赖' : '识别测试框架，查看本机工具和依赖路径' },
      ...(language === 'Python' ? [{ label: '选择 Python 解释器文件', id: 'select', description: current || '当前自动发现' }] : []),
      ...(current ? [{ label: '恢复自动发现 Python 解释器', id: 'reset' }] : []),
      { label: '配置构建命令', id: 'build', description: '打开宿主用户设置，对本机项目生效' },
      { label: '配置固定验收命令', id: 'accept', description: '打开宿主用户设置，对本机项目生效' },
    ];
    const action = await vscode.window.showQuickPick(actions, { title: language + ' · 项目验证环境', placeHolder: root });
    if (!action) return;
    if (action.id === 'check') {
      const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在检查 ' + language + ' 项目环境…' },
        () => inspectProject(root, language));
      await vscode.window.showInformationMessage(report, { modal: true, detail: root });
    } else if (action.id === 'select' || action.id === 'reset') {
      const file = action.id === 'select' ? await pickHostPath(false) : undefined;
      if (action.id === 'select' && !file) return;
      await settings().update(key, file, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(file ? '已保存 Python 解释器：' + file : '已恢复自动发现 Python 解释器。');
    } else {
      const setting = action.id === 'build' ? 'backend.compileCommand' : 'backend.verification';
      await vscode.commands.executeCommand('workbench.action.openSettings', '@id:forexplore.' + setting);
    }
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error), { modal: true });
  }
}
