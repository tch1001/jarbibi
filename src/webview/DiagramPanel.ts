// DiagramPanel — one webview panel per graph open.
//
// Owns:
//   - The webview lifecycle (create / dispose)
//   - The L1 graph snapshot the panel was opened with
//   - The bidirectional source-link bridge:
//       diagram click → revealSource(nodeId)
//       editor cursor change → highlight(nodeId)   (Phase 2 wiring)

import * as vscode from 'vscode';
import type { Graph } from '../graph/types.js';
import { buildWebviewHtml, nonce } from './html.js';
import { renderCallGraphMermaid, renderClassHierarchyMermaid, clearIdMap } from '../render/mermaid.js';

export class DiagramPanel {
  static activePanels = new Set<DiagramPanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private graph: Graph;

  static create(
    extensionUri: vscode.Uri,
    graph: Graph,
    flavor: 'callGraph' | 'classHierarchy',
  ): DiagramPanel {
    const panel = vscode.window.createWebviewPanel(
      'jarbibi.diagram',
      graph.title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources')],
      },
    );
    return new DiagramPanel(panel, graph, flavor);
  }

  private constructor(panel: vscode.WebviewPanel, graph: Graph, flavor: 'callGraph' | 'classHierarchy') {
    this.panel = panel;
    this.graph = graph;
    DiagramPanel.activePanels.add(this);

    clearIdMap();
    const mermaidSrc = flavor === 'callGraph'
      ? renderCallGraphMermaid(graph)
      : renderClassHierarchyMermaid(graph);

    this.panel.webview.html = buildWebviewHtml({
      cspSource: this.panel.webview.cspSource,
      nonce: nonce(),
      mermaidSrc,
      title: graph.title,
      notes: graph.meta.notes ?? [],
    });

    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg)),
      this.panel.onDidDispose(() => this.dispose()),
    );
  }

  private async onMessage(msg: { kind: string; nodeId?: string }): Promise<void> {
    if (msg.kind === 'reveal' && msg.nodeId) {
      const node = this.graph.nodes.find((n) => n.id === msg.nodeId);
      if (!node) return;

      const config = vscode.workspace.getConfiguration('jarbibi');
      const usePeek = config.get<boolean>('navigation.peekMode', true);

      if (usePeek && await this.tryPeek(node.location.uri, node.location.range)) {
        return;
      }
      // Fallback (or peek disabled): open the file in the editor.
      await this.openInEditor(node.location.uri, node.location.range);
    }
  }

  /**
   * Show the target as a peek-widget overlay inside the user's active editor.
   *
   * Why: VS Code's `showTextDocument` always adds the navigation to the
   * workbench's back/forward history. There is no public API to suppress this
   * (microsoft/vscode#19461). The peek widget is an overlay that does NOT
   * switch editors and does NOT touch the navigation history — exactly what we
   * want when the user is just inspecting a node, not committing to navigate.
   *
   * Returns true on success; false if we couldn't find an anchor editor or the
   * peek command threw — the caller falls back to a real editor switch.
   */
  private async tryPeek(targetUri: vscode.Uri, targetRange: vscode.Range): Promise<boolean> {
    // Find a "main" editor to anchor the peek widget. Prefer column 1; fall back
    // to any visible editor that isn't the diagram panel's own column.
    const anchor =
      vscode.window.visibleTextEditors.find((e) => e.viewColumn === vscode.ViewColumn.One)
      ?? vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme !== 'jarbibi')
      ?? vscode.window.activeTextEditor;

    if (!anchor) return false;

    try {
      await vscode.commands.executeCommand(
        'editor.action.peekLocations',
        anchor.document.uri,
        anchor.selection.active,
        [new vscode.Location(targetUri, targetRange)],
        'peek',
      );
      return true;
    } catch {
      return false;
    }
  }

  private async openInEditor(targetUri: vscode.Uri, targetRange: vscode.Range): Promise<void> {
    try {
      const doc = await vscode.workspace.openTextDocument(targetUri);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        selection: targetRange,
        preview: false,
      });
    } catch (e) {
      vscode.window.showWarningMessage(
        `Jarbibi: could not open ${targetUri.toString()} — ${String(e)}`,
      );
    }
  }

  dispose(): void {
    DiagramPanel.activePanels.delete(this);
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
