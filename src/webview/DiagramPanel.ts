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

      // Prefer showing a CALL SITE inside this node's body over the node's own
      // definition. If A calls B and the user clicks A, they want to land on
      // the line of A that calls B — not on A's signature. The edge's location
      // is the call-site range provided by the LSP's CallHierarchyOutgoingCall
      // `fromRanges`. When we have multiple outgoing edges we pick the first
      // (source order, since LSP servers return calls in declaration order).
      //
      // Leaf nodes (no outgoing edges in this graph) and edges where the LSP
      // server didn't surface a call site fall back to the node's definition.
      const callSiteEdge = this.graph.edges.find((e) => e.from === msg.nodeId && e.location);
      const target = callSiteEdge?.location ?? node.location;

      try {
        const doc = await vscode.workspace.openTextDocument(target.uri);
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.One,
          selection: target.range,
          preview: false,
        });
      } catch (e) {
        vscode.window.showWarningMessage(
          `Jarbibi: could not open ${target.uri.toString()} — ${String(e)}`,
        );
      }
    }
  }

  dispose(): void {
    DiagramPanel.activePanels.delete(this);
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
