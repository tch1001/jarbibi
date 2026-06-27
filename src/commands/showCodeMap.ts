// Command handler for the Code Map (per-file semantic graph).

import * as vscode from 'vscode';
import { CodeMapPanel } from '../webview/CodeMapPanel.js';
import type { LayoutStore } from '../storage/LayoutStore.js';

export function showCodeMap(extensionUri: vscode.Uri, layoutStore: LayoutStore): void {
  CodeMapPanel.showOrCreate(extensionUri, layoutStore);
}
