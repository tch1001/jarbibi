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
import { renderCallGraphMermaid, renderClassHierarchyMermaid, renderTypeRelationsMermaid, clearIdMap } from '../render/mermaid.js';

export class DiagramPanel {
  static activePanels = new Set<DiagramPanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private graph: Graph;

  static create(
    extensionUri: vscode.Uri,
    graph: Graph,
    flavor: 'callGraph' | 'classHierarchy' | 'typeRelations',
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

  private constructor(panel: vscode.WebviewPanel, graph: Graph, flavor: 'callGraph' | 'classHierarchy' | 'typeRelations') {
    this.panel = panel;
    this.graph = graph;
    DiagramPanel.activePanels.add(this);

    clearIdMap();
    const mermaidSrc =
      flavor === 'callGraph'      ? renderCallGraphMermaid(graph) :
      flavor === 'typeRelations'  ? renderTypeRelationsMermaid(graph) :
                                    renderClassHierarchyMermaid(graph);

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
      try {
        const doc = await vscode.workspace.openTextDocument(node.location.uri);
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.One,
          selection: node.location.range,
          preview: false,
        });
      } catch (e) {
        vscode.window.showWarningMessage(
          `Jarbibi: could not open ${node.location.uri.toString()} — ${String(e)}`,
        );
      }
    }
  }

  dispose(): void {
    DiagramPanel.activePanels.delete(this);
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
