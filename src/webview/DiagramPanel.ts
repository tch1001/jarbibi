// DiagramPanel — one webview panel per (logical) graph.
//
// Responsibilities:
//   - Webview lifecycle (create / dispose)
//   - Click bridge (graph node → reveal source / call site)
//   - Drag bridge (node moved → persist position)
//   - Panel dedup via PanelCache
//   - Layout restore on creation via LayoutStore

import * as vscode from 'vscode';
import type { Graph } from '../graph/types.js';
import { buildWebviewHtml, nonce } from './html.js';
import { toCytoscapeBundle, CYTOSCAPE_STYLESHEET } from '../render/cytoscape.js';
import { LayoutStore, makeGraphKey } from '../storage/LayoutStore.js';
import { getCached, setCached, clearCached } from '../storage/PanelCache.js';

export type DiagramFlavor = 'callGraph' | 'classHierarchy' | 'typeRelations';

export interface DiagramPanelOptions {
  flavor: DiagramFlavor;
  /** For call graphs only — distinguishes outgoing vs incoming in the cache key. */
  direction?: 'outgoing' | 'incoming';
}

export class DiagramPanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private graph: Graph;
  private readonly graphKey: string;
  private readonly layoutStore: LayoutStore;

  /**
   * Open a diagram. If a panel for the same logical graph already exists,
   * focus that one instead of creating a new tab.
   */
  static createOrReveal(
    extensionUri: vscode.Uri,
    graph: Graph,
    options: DiagramPanelOptions,
    layoutStore: LayoutStore,
  ): DiagramPanel {
    const key = makeGraphKey(options.flavor, graph.rootId ?? '', options.direction);
    const existing = getCached(key);
    if (existing) {
      existing.refresh(graph);
      existing._reveal();
      return existing;
    }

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
    const dp = new DiagramPanel(panel, graph, key, layoutStore);
    setCached(key, dp);
    return dp;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    graph: Graph,
    graphKey: string,
    layoutStore: LayoutStore,
  ) {
    this.panel = panel;
    this.graph = graph;
    this.graphKey = graphKey;
    this.layoutStore = layoutStore;

    this.renderHtml();

    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg)),
      this.panel.onDidDispose(() => this.dispose()),
    );
  }

  /** Update the underlying graph (called when an existing panel is revealed for a freshly extracted graph). */
  refresh(newGraph: Graph): void {
    this.graph = newGraph;
    this.panel.title = newGraph.title;
    this.renderHtml();
  }

  /** Bring this panel back to the foreground. Public so PanelCache + commands can call. */
  _reveal(): void {
    this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Beside, false);
  }

  private renderHtml(): void {
    const bundle = toCytoscapeBundle(this.graph);
    const savedPositions = this.layoutStore.get(this.graphKey);
    this.panel.webview.html = buildWebviewHtml({
      cspSource: this.panel.webview.cspSource,
      nonce: nonce(),
      elementsJson: JSON.stringify(bundle.elements),
      stylesheetJson: CYTOSCAPE_STYLESHEET,
      savedPositionsJson: JSON.stringify(savedPositions),
      title: this.graph.title,
      notes: this.graph.meta.notes ?? [],
    });
  }

  private async onMessage(msg: any): Promise<void> {
    if (msg.kind === 'reveal' && msg.nodeId) {
      await this.handleReveal(msg.nodeId);
      return;
    }
    if (msg.kind === 'revealEdge' && msg.edgeId && typeof msg.distToSource === 'number' && typeof msg.distToTarget === 'number') {
      await this.handleRevealEdge(msg.edgeId, msg.distToSource, msg.distToTarget);
      return;
    }
    if (msg.kind === 'previewRequest' && msg.nodeId) {
      const preview = await this.buildPreview(msg.nodeId);
      this.panel.webview.postMessage({ kind: 'previewResponse', nodeId: msg.nodeId, ...preview });
      return;
    }
    if (msg.kind === 'savePosition' && msg.nodeId && msg.position) {
      await this.layoutStore.setNodePosition(this.graphKey, msg.nodeId, msg.position);
      return;
    }
    if (msg.kind === 'resetLayout') {
      await this.layoutStore.delete(this.graphKey);
      return;
    }
  }

  /**
   * Prefer the location of this node's first outgoing edge over the node's own
   * definition. The edge location is the call expression range — clicking A
   * lands on the line inside A that calls B, which is more informative than
   * landing on A's signature.
   */
  private async handleReveal(nodeId: string): Promise<void> {
    const node = this.graph.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const callSiteEdge = this.graph.edges.find((e) => e.from === nodeId && e.location);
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

  /**
   * Edge click → navigate to the far end from where the user clicked. If you
   * tap close to the source end, jump to the target; close to target, jump to
   * source. Makes traversing a big graph fast: drag-zoom into an edge, click
   * its far end to follow the call.
   */
  private async handleRevealEdge(edgeId: string, distToSource: number, distToTarget: number): Promise<void> {
    const edge = this.graph.edges.find((_, i) => `e${i}` === edgeId);
    if (!edge) return;
    const farNodeId = distToSource < distToTarget ? edge.to : edge.from;
    await this.handleReveal(farNodeId);
  }

  /**
   * Build a peek-style code excerpt for a node: ~5 lines centred on the
   * node's location range. Returned as plain text plus the source URI so the
   * webview can show "filename:line" in the tooltip header.
   */
  private async buildPreview(nodeId: string): Promise<{ ok: boolean; text?: string; header?: string; error?: string }> {
    const node = this.graph.nodes.find((n) => n.id === nodeId);
    if (!node) return { ok: false, error: 'node not in graph' };
    try {
      const doc = await vscode.workspace.openTextDocument(node.location.uri);
      const startLine = Math.max(0, node.location.range.start.line - 1);
      const endLine = Math.min(doc.lineCount - 1, node.location.range.start.line + 6);
      const lines: string[] = [];
      for (let i = startLine; i <= endLine; i++) {
        lines.push(`${(i + 1).toString().padStart(4, ' ')}  ${doc.lineAt(i).text}`);
      }
      const file = node.location.uri.path.split('/').slice(-1)[0];
      const header = `${file}:${node.location.range.start.line + 1}`;
      return { ok: true, text: lines.join('\n'), header };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  dispose(): void {
    clearCached(this.graphKey);
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
