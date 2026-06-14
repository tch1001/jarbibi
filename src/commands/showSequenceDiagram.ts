// Command handler for the sequence-diagram view.
//
// Mirrors showCallGraph.ts: get the editor, read the shared call-graph
// configuration knobs, build the trace, open the panel.

import * as vscode from 'vscode';
import { buildSequenceTraceFromCursor } from '../graph/sequenceBuilder.js';
import { SequencePanel } from '../webview/SequencePanel.js';

export async function showSequenceDiagram(extensionUri: vscode.Uri): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage(
      'Jarbibi: open a source file and place the cursor on a function or method first.',
    );
    return;
  }

  // Reuse the call-graph knobs — there's no semantic difference between a
  // BFS for the graph view and a DFS for the sequence view in terms of how
  // deep we want to go or how many nodes we'll tolerate.
  const config = vscode.workspace.getConfiguration('jarbibi.callGraph');
  const maxDepth = config.get<number>('maxDepth', 3);
  const maxNodes = config.get<number>('maxNodes', 80);
  const includeExternalSymbols = config.get<boolean>('includeExternalSymbols', false);

  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Jarbibi: building sequence diagram (depth ≤ ${maxDepth})…`,
      cancellable: false,
    },
    () => buildSequenceTraceFromCursor(editor, { maxDepth, maxNodes, includeExternalSymbols }),
  );

  if (!result.trace) {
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
    } else if (d?.reason === 'empty-result') {
      vscode.window.showInformationMessage(
        `Jarbibi: the function under the cursor has no outgoing calls in workspace code. ` +
        `Try enabling jarbibi.callGraph.includeExternalSymbols to include calls into third-party code.`,
      );
    } else {
      vscode.window.showInformationMessage(
        `Jarbibi: no call hierarchy at cursor (${d?.languageId ?? 'unknown'} file).`,
      );
    }
    return;
  }

  SequencePanel.createOrReveal(
    extensionUri,
    result.trace,
    { title: `Sequence — ${result.trace.rootLabel}` },
  );
}
