// @vitest-environment node
import path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const ui = vi.hoisted(() => ({ inspect: vi.fn(), update: vi.fn(), showQuickPick: vi.fn(), showOpenDialog: vi.fn(),
  showInformationMessage: vi.fn(), trusted: true }));
const resolvePython = vi.hoisted(() => vi.fn());
vi.mock('vscode', () => ({
  workspace: { getConfiguration: () => ui, get isTrusted() { return ui.trusted; } },
  window: ui, ConfigurationTarget: { Global: 1 },
}));
vi.mock('../../../services/translation-verifier/src/host/testing/python-environment', () => ({ resolveVerifierPython: resolvePython }));
import { checkVerifierPython, configureVerifierEnvironment } from './verifier-environment';
const selected = path.resolve('interpreter with spaces', 'python');
beforeEach(() => { vi.resetAllMocks(); ui.trusted = true; });
afterEach(() => vi.unstubAllEnvs());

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
  ui.showQuickPick.mockResolvedValue({ id: 'select' });
  await configureVerifierEnvironment();
  expect(ui.update).not.toHaveBeenCalled();
  ui.showOpenDialog.mockResolvedValue([{ scheme: 'file', fsPath: selected }]);
  await configureVerifierEnvironment();
  expect(ui.update).toHaveBeenLastCalledWith('verifier.pythonPath', selected, 1);
  ui.showQuickPick.mockResolvedValue({ id: 'reset' });
  await configureVerifierEnvironment();
  expect(ui.update).toHaveBeenLastCalledWith('verifier.pythonPath', undefined, 1);
});
it('rejects relative paths and untrusted workspaces before launching the interpreter', async () => {
  ui.inspect.mockReturnValue({ globalValue: './python' });
  await expect(checkVerifierPython('target')).rejects.toThrow('绝对路径');
  ui.trusted = false;
  await expect(checkVerifierPython('target')).rejects.toThrow('信任工作区');
  expect(resolvePython).not.toHaveBeenCalled();
});
