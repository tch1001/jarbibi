// Command handlers for outgoing + incoming call graphs.

import * as vscode from 'vscode';
import { buildCallGraphFromCursor } from '../graph/lspCallGraph.js';
import { DiagramPanel } from '../webview/DiagramPanel.js';
import type { LayoutStore } from '../storage/LayoutStore.js';

export async function showCallGraph(
  extensionUri: vscode.Uri,
  layoutStore: LayoutStore,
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

  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Jarbibi: walking ${direction} calls (depth ≤ ${maxDepth})…`,
      cancellable: false,
    },
    () => buildCallGraphFromCursor(editor, {
      direction, maxDepth, maxNodes, includeExternalSymbols,
    }),
  );

  if (!result.graph) {
    const d = result.diagnostic;
    if (d?.reason === 'no-symbol') {
      vscode.window.showInformationMessage(
        `Jarbibi: no callable found at or around the cursor in ${d.languageId} file. ` +
        `Tried ${d.triedPositions} position(s). Place the cursor on a function or method name and try again.`,
      );
    } else if (d?.reason === 'no-call-hierarchy') {
      const hint = d.languageId === 'rust'
        ? ' For rust-analyzer specifically, make sure indexing is finished — check the bottom status bar. Also, click directly on the function identifier (not the `fn` keyword, not the body).'
        : '';
      vscode.window.showInformationMessage(
        `Jarbibi: found symbol "${d.nearestSymbol}" in ${d.languageId} but the language server returned no call hierarchy.${hint}`,
      );
    } else {
      vscode.window.showInformationMessage(
        `Jarbibi: no call hierarchy at cursor (${d?.languageId ?? 'unknown'} file).`,
      );
    }
    return;
  }

  if (result.graph.nodes.length === 1 && result.graph.edges.length === 0) {
    vscode.window.showInformationMessage(
      `Jarbibi: ${direction} call graph for "${result.graph.nodes[0].label}" is empty — either it has no ${direction} calls in workspace code, ` +
      `or dynamic dispatch hid them. Try enabling jarbibi.callGraph.includeExternalSymbols to see calls into third-party crates.`,
    );
    return;
  }

  DiagramPanel.createOrReveal(extensionUri, result.graph, { flavor: 'callGraph', direction }, layoutStore);
}
