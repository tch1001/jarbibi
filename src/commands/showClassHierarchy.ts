// Command handler for class hierarchy.

import * as vscode from 'vscode';
import { buildTypeHierarchyFromCursor } from '../graph/lspTypeHierarchy.js';
import { DiagramPanel } from '../webview/DiagramPanel.js';
import type { LayoutStore } from '../storage/LayoutStore.js';

export async function showClassHierarchy(extensionUri: vscode.Uri, layoutStore: LayoutStore): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Jarbibi: open a source file and place the cursor on a class or interface first.');
    return;
  }

  const config = vscode.workspace.getConfiguration('jarbibi.callGraph');
  const maxDepth = config.get<number>('maxDepth', 3);
  const maxNodes = config.get<number>('maxNodes', 80);
  const includeExternalSymbols = config.get<boolean>('includeExternalSymbols', false);

  const graph = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Jarbibi: walking class hierarchy (depth ≤ ${maxDepth})…`,
      cancellable: false,
    },
    () => buildTypeHierarchyFromCursor(editor, { maxDepth, maxNodes, includeExternalSymbols }),
  );

  if (!graph) {
    vscode.window.showInformationMessage(
      'Jarbibi: no type hierarchy at cursor. The language server may not support it for this symbol, or the cursor isn\'t on a type.',
    );
    return;
  }

  DiagramPanel.createOrReveal(extensionUri, graph, { flavor: 'classHierarchy' }, layoutStore);
}
