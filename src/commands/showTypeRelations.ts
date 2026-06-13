// Command handler for the Rust-friendly type-relations diagram.
//
// Surfaces: implementations, supertraits, and users (functions/types that
// reference the symbol). Works on any language exposing implementations + refs,
// but it was designed specifically because Rust's trait-based system makes the
// traditional class-hierarchy view less useful.

import * as vscode from 'vscode';
import { buildTypeRelationsFromCursor } from '../graph/lspTypeRelations.js';
import { DiagramPanel } from '../webview/DiagramPanel.js';
import type { LayoutStore } from '../storage/LayoutStore.js';

export async function showTypeRelations(extensionUri: vscode.Uri, layoutStore: LayoutStore): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage(
      'Jarbibi: open a source file and place the cursor on a struct / enum / trait first.',
    );
    return;
  }

  const config = vscode.workspace.getConfiguration('jarbibi.callGraph');
  const maxNodes = config.get<number>('maxNodes', 80);
  const includeExternalSymbols = config.get<boolean>('includeExternalSymbols', false);

  const graph = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Jarbibi: probing implementations + references…',
      cancellable: false,
    },
    () => buildTypeRelationsFromCursor(editor, {
      maxNodes, maxReferences: 200, includeExternalSymbols,
    }),
  );

  if (!graph) {
    vscode.window.showInformationMessage(
      'Jarbibi: no type at cursor. Place the cursor on a struct, enum, trait, or class name.',
    );
    return;
  }

  if (graph.nodes.length === 1 && graph.edges.length === 0) {
    vscode.window.showInformationMessage(
      `Jarbibi: "${graph.nodes[0].label}" has no implementations and no in-workspace users. ` +
      `If this is in a public crate, try enabling jarbibi.callGraph.includeExternalSymbols.`,
    );
    return;
  }

  DiagramPanel.createOrReveal(extensionUri, graph, { flavor: 'typeRelations' }, layoutStore);
}
