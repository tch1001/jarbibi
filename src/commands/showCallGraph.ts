// Command handlers for outgoing + incoming call graphs.

import * as vscode from 'vscode';
import { buildCallGraphFromCursor } from '../graph/lspCallGraph.js';
import { DiagramPanel } from '../webview/DiagramPanel.js';

export async function showCallGraph(
  extensionUri: vscode.Uri,
  direction: 'outgoing' | 'incoming',
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Jarbibi: open a source file and place the cursor on a function or method first.');
    return;
  }

  const config = vscode.workspace.getConfiguration('jarbibi.callGraph');
  const maxDepth = config.get<number>('maxDepth', 3);
  const maxNodes = config.get<number>('maxNodes', 80);
  const includeExternalSymbols = config.get<boolean>('includeExternalSymbols', false);

  const graph = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Jarbibi: walking ${direction} calls (depth ≤ ${maxDepth})…`,
      cancellable: false,
    },
    () => buildCallGraphFromCursor(editor, {
      direction, maxDepth, maxNodes, includeExternalSymbols,
    }),
  );

  if (!graph) {
    vscode.window.showInformationMessage(
      `Jarbibi: no call hierarchy at cursor. The language server may not support it for this symbol, or the cursor isn't on a callable.`,
    );
    return;
  }

  if (graph.nodes.length === 1 && graph.edges.length === 0) {
    vscode.window.showInformationMessage(
      `Jarbibi: ${direction} call graph for "${graph.nodes[0].label}" is empty — either it has no ${direction} calls in workspace code, or dynamic dispatch hid them.`,
    );
    return;
  }

  DiagramPanel.create(extensionUri, graph, 'callGraph');
}
