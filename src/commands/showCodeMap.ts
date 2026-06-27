// Command handler for the speed-PoC code map.

import * as vscode from 'vscode';
import { CodeMapPanel } from '../webview/CodeMapPanel.js';

export function showCodeMap(extensionUri: vscode.Uri): void {
  CodeMapPanel.showOrCreate(extensionUri);
}
