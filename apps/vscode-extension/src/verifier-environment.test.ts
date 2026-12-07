// @vitest-environment node
import path from 'node:path';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const ui = vi.hoisted(() => ({ inspect: vi.fn(), update: vi.fn(), showQuickPick: vi.fn(), showOpenDialog: vi.fn(),
  showInformationMessage: vi.fn(), showErrorMessage: vi.fn(), withProgress: vi.fn(), showWarningMessage: vi.fn(), executeCommand: vi.fn(), trusted: true }));
const resolvePython = vi.hoisted(() => vi.fn());
vi.mock('vscode', () => ({
  workspace: { getConfiguration: () => ui, get isTrusted() { return ui.trusted; } },
  window: ui, commands: ui, ConfigurationTarget: { Global: 1 }, ProgressLocation: { Notification: 1 },
}));
vi.mock('@forexplore/translation-verifier-service/python-environment', () => ({ resolveVerifierPython: resolvePython }));
import { checkVerifierPython, configureVerifierEnvironment } from './verifier-environment';
const selected = path.resolve('interpreter with spaces', 'python');
let root: string;
beforeEach(async () => {
  vi.resetAllMocks(); ui.trusted = true;
  root = await mkdtemp(path.join(tmpdir(), 'recast-settings-'));
  ui.withProgress.mockImplementation((_options, run) => run());
  ui.showOpenDialog.mockResolvedValue([{ scheme: 'file', fsPath: root }]);
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

it('uses the user selection only for this run, then restores discovery without accepting a repository override', async () => {
  vi.stubEnv('PYTHON_COMMAND', 'inherited');
  ui.inspect.mockReturnValue({ globalValue: selected, workspaceValue: 'from-repo' });
  resolvePython.mockResolvedValue(selected);
  expect(await checkVerifierPython('target')).toBe(selected);
  expect(resolvePython).toHaveBeenLastCalledWith('target', expect.objectContaining({ PYTHON_COMMAND: selected }));
  expect(process.env.PYTHON_COMMAND).toBe('inherited');
  ui.inspect.mockReturnValue({ workspaceValue: 'from-repo' });
  await checkVerifierPython('target');
  expect(resolvePython).toHaveBeenLastCalledWith('target', process.env);
});
it('only saves an explicit native file choice and clears the user setting on reset', async () => {
  await writeFile(path.join(root, 'pyproject.toml'), '');
  ui.showQuickPick.mockResolvedValue({ id: 'select' });
  ui.showOpenDialog.mockResolvedValueOnce([{ scheme: 'file', fsPath: root }]).mockResolvedValueOnce(undefined);
  await configureVerifierEnvironment();
  expect(ui.update).not.toHaveBeenCalled();
  ui.showOpenDialog.mockResolvedValueOnce([{ scheme: 'file', fsPath: root }]).mockResolvedValueOnce([{ scheme: 'file', fsPath: selected }]);
  await configureVerifierEnvironment();
  expect(ui.update).toHaveBeenLastCalledWith('verifier.pythonPath', selected, 1);
  ui.showQuickPick.mockResolvedValue({ id: 'reset' });
  await configureVerifierEnvironment();
  expect(ui.update).toHaveBeenLastCalledWith('verifier.pythonPath', undefined, 1);
});
it.each([
  ['pom.xml', '<project/>', 'maven'], ['build.gradle', '', 'gradle'],
  ['test.csproj', '<Project/>', 'dotnet'], ['CMakeLists.txt', '', 'CMake / CTest'],
  ['package.json', '{"devDependencies":{"vitest":"*"}}', '缺少 @vitest/coverage-v8'],
  ['go.mod', 'module example', '尚无内置行为验证器'], ['Cargo.toml', '', '尚无内置行为验证器'],
])('inspects %s without invoking Python or writing a harness in the project', async (file, content, expected) => {
  await writeFile(path.join(root, file), content);
  ui.showQuickPick.mockResolvedValue({ id: 'check' });
  await configureVerifierEnvironment();
  expect(ui.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining(expected), expect.anything());
  expect(ui.showQuickPick.mock.calls[0]![0]).not.toContainEqual(expect.objectContaining({ id: 'select' }));
  expect(resolvePython).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual([file]);
});
it('lets the user choose the environment for a mixed project', async () => {
  await writeFile(path.join(root, 'package.json'), '{}');
  await writeFile(path.join(root, 'pyproject.toml'), '');
  ui.showQuickPick.mockResolvedValueOnce('JS/TS').mockResolvedValueOnce({ id: 'check' });
  await configureVerifierEnvironment();
  expect(ui.showQuickPick.mock.calls[0]![0]).toEqual(['Python', 'JS/TS']);
  expect(ui.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Jest or Vitest'), expect.anything());
  expect(resolvePython).not.toHaveBeenCalled();
});
it.each([['build', 'compileCommand'], ['accept', 'verification']])('opens the pipeline setting for %s', async (id, setting) => {
  await writeFile(path.join(root, 'go.mod'), 'module sample');
  ui.showQuickPick.mockResolvedValue({ id });
  await configureVerifierEnvironment();
  expect(ui.executeCommand).toHaveBeenCalledWith('workbench.action.openSettings', '@id:forexplore.backend.' + setting);
});
it('rejects relative paths and untrusted workspaces before launching the interpreter', async () => {
  ui.inspect.mockReturnValue({ globalValue: './python' });
  await expect(checkVerifierPython('target')).rejects.toThrow('绝对路径');
  ui.trusted = false;
  await expect(checkVerifierPython('target')).rejects.toThrow('信任工作区');
  expect(resolvePython).not.toHaveBeenCalled();
});
