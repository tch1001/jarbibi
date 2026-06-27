// Command handlers for outgoing + incoming call graphs.

import * as vscode from 'vscode';
import { buildCallGraphFromCursor as buildLspCallGraph } from '../graph/lspCallGraph.js';
import { buildCallGraphFromCursor as buildTsCallGraph } from '../graph/tsCallGraph.js';
import { isSupported as isTsSupported } from '../graph/treeSitterRuntime.js';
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
  const includeExternalSymbols = config.get<boolean>('includeExternalSymbols', true);

  const engineSetting = vscode.workspace.getConfiguration('jarbibi').get<'tree-sitter' | 'lsp'>('engine', 'tree-sitter');
  // tree-sitter only handles supported languages. For anything else, fall back
  // to LSP and tell the user we did so.
  const useTs = engineSetting === 'tree-sitter' && isTsSupported(editor.document.languageId);
  const engine: 'tree-sitter' | 'lsp' = useTs ? 'tree-sitter' : 'lsp';
  if (engineSetting === 'tree-sitter' && !useTs) {
    vscode.window.showInformationMessage(
      `Jarbibi: tree-sitter does not support ${editor.document.languageId} yet — falling back to LSP.`,
    );
  }

  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Jarbibi (${engine}): walking ${direction} calls (depth ≤ ${maxDepth})…`,
      cancellable: false,
    },
    () => engine === 'tree-sitter'
      ? buildTsCallGraph(editor, { direction, maxDepth, maxNodes, includeExternalSymbols })
            .then(adaptTsResult)
      : buildLspCallGraph(editor, { direction, maxDepth, maxNodes, includeExternalSymbols }),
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

// Tree-sitter's BuildResult uses a different diagnostic shape than LSP. Map it
// into the shape the rest of the handler expects so the user-facing error
// messages stay consistent. tree-sitter never produces a 'no-call-hierarchy'
// reason (no LSP server to be unavailable) but does have 'unsupported-language'
// and 'no-callable-here'.
function adaptTsResult(r: import('../graph/tsCallGraph.js').TsBuildResult): import('../graph/lspCallGraph.js').BuildResult {
  if (r.graph) return { graph: r.graph };
  const d = r.diagnostic;
  if (!d) return { graph: null };
  if (d.reason === 'unsupported-language') {
    return { graph: null, diagnostic: { reason: 'no-symbol', triedPositions: 0, languageId: d.languageId } };
  }
  return { graph: null, diagnostic: { reason: 'no-symbol', triedPositions: 1, languageId: d.languageId } };
}
