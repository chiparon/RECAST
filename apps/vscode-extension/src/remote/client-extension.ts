import type * as vscode from 'vscode';
import { setupRemoteWorkbench } from './workbench';

export function activate(context: vscode.ExtensionContext): void {
  setupRemoteWorkbench(context, true);
}
