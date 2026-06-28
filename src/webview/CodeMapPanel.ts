// CodeMapPanel v2 — persistent side panel that auto-rebuilds the per-file
// graph as you navigate. Adds, vs v1:
//
//   - Node height proportional to LOC, signature shown under the name
//   - Detail strip on the right showing locals + external calls
//   - Layout persistence per-file via LayoutStore
//   - Toolbar: Reset layout, Fit
//   - Cursor sync: when the editor selection moves inside a function body,
//     that function node lights up in the graph
//   - Hover sync: a HoverProvider notes the position the user is hovering,
//     and we highlight the matching node + (if applicable) the matching
//     external-call row in the detail strip

import * as vscode from 'vscode';
import { buildFileMap, type FileMap, type FileMapNode } from '../graph/tsFileMap.js';
import { nonce as makeNonce } from './html.js';
import { LayoutStore } from '../storage/LayoutStore.js';
import { log } from '../log.js';
import {
  writeCodeMapBridge,
  readHiddenBridge,
  hiddenJsonGlobPattern,
  sourceFileForHiddenJson,
} from '../mcp/mcpBridge.js';

export class CodeMapPanel {
  private static current: CodeMapPanel | undefined;

  static showOrCreate(extensionUri: vscode.Uri, layoutStore: LayoutStore): void {
    if (CodeMapPanel.current) {
      CodeMapPanel.current.panel.reveal(vscode.ViewColumn.Beside, true);
      void CodeMapPanel.current.refresh();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'jarbibi.codeMap',
      'Jarbibi: Code Map',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources')] },
    );
    CodeMapPanel.current = new CodeMapPanel(panel, extensionUri, layoutStore);
  }

  private readonly disposables: vscode.Disposable[] = [];
  private currentUri: vscode.Uri | undefined;
  /** Most recent extracted file map — kept for cursor/hover lookups. */
  private lastFileMap: FileMap | undefined;
  private inFlight = false;
  private queued = false;
  /** Set when the first webview 'ready' message arrives. */
  private webviewReady = false;
  /** Latest selection position from the editor — debounced through this. */
  private pendingHighlight: { line: number; character: number; uri: string; source: 'cursor' | 'hover' } | null = null;
  private highlightTimer: NodeJS.Timeout | null = null;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    _extensionUri: vscode.Uri,
    private readonly layoutStore: LayoutStore,
  ) {
    this.renderShell();
    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m)),
      // Active editor changed → rebuild against the new file. Skip when the
      // editor we activated is the same file we're already showing (clicking
      // a row in the panel programmatically focuses that editor, which would
      // otherwise loop back into a refresh + cy.fit reset).
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (!ed || !isRealSourceFile(ed.document)) return;
        if (ed.document.uri.toString() === this.currentUri?.toString()) return;
        void this.refresh();
      }),
      // File edited → rebuild if it's the file we're showing.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (!isRealSourceFile(e.document)) return;
        if (e.document.uri.toString() === this.currentUri?.toString()) void this.refresh();
      }),
      // Cursor moved in the editor → highlight matching node in graph.
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (!isRealSourceFile(e.textEditor.document)) return;
        if (e.textEditor.document.uri.toString() !== this.currentUri?.toString()) return;
        // Cursor moved = strong (orange) highlight.
        this.scheduleHighlight(e.textEditor.document.uri, e.selections[0].active, 'cursor');
      }),
      // Hover provider: every time VS Code shows a hover popup in any supported
      // language, we get the cursor position. We never return a hover — we just
      // forward the position to the panel for highlighting.
      vscode.languages.registerHoverProvider(
        ['rust', 'typescript', 'typescriptreact', 'javascript', 'python', 'go'],
        {
          provideHover: (doc, pos) => {
            if (doc.uri.toString() === this.currentUri?.toString()) {
              // Hover = subtle (blue) highlight; distinct from cursor.
              this.scheduleHighlight(doc.uri, pos, 'hover');
            }
            return null;
          },
        },
      ),
      // MCP bridge: refresh whenever an LLM writes a new hidden.json that
      // applies to the file we're currently displaying.
      (() => {
        const w = vscode.workspace.createFileSystemWatcher(hiddenJsonGlobPattern());
        const onChange = (hiddenUri: vscode.Uri) => {
          const src = sourceFileForHiddenJson(hiddenUri);
          if (src && src.toString() === this.currentUri?.toString()) {
            log('mcp', `hidden.json changed for current file → refresh`);
            void this.refresh();
          }
        };
        w.onDidCreate(onChange);
        w.onDidChange(onChange);
        w.onDidDelete(onChange);
        return w;
      })(),
    );
    log('codemap', 'panel created; waiting for webview ready');
  }

  /** Coalesce rapid cursor / hover moves to one highlight per 30ms. */
  private scheduleHighlight(uri: vscode.Uri, pos: vscode.Position, source: 'cursor' | 'hover'): void {
    this.pendingHighlight = { line: pos.line, character: pos.character, uri: uri.toString(), source };
    if (this.highlightTimer) return;
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null;
      if (!this.pendingHighlight) return;
      this.emitHighlight();
    }, 30);
  }

  private emitHighlight(): void {
    if (!this.pendingHighlight || !this.lastFileMap || !this.webviewReady) return;
    const { line, character, source } = this.pendingHighlight;
    let match: FileMapNode | undefined;
    for (const n of this.lastFileMap.nodes) {
      if (!n.bodyRange) continue;
      if (!n.bodyRange.contains(new vscode.Position(line, character))) continue;
      if (!match || rangeArea(n.bodyRange) < rangeArea(match.bodyRange!)) match = n;
    }
    void this.panel.webview.postMessage({
      kind: 'highlight',
      source,                       // 'cursor' or 'hover' — webview styles each differently
      nodeId: match?.id ?? null,
      line, character,
    });
    this.pendingHighlight = null;
  }

  private async refresh(): Promise<void> {
    if (this.inFlight) { this.queued = true; return; }
    this.inFlight = true;
    try {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        log('codemap', 'refresh: no active editor');
        void this.panel.webview.postMessage({
          kind: 'status',
          message: 'No active editor. Focus a source file to populate the code map.',
        });
        return;
      }
      this.currentUri = editor.document.uri;
      log('codemap', `refresh: ${editor.document.uri.path} (${editor.document.languageId}, ${editor.document.lineCount} lines)`);

      const t0 = performance.now();
      let fileMap;
      try {
        fileMap = await buildFileMap(editor.document);
      } catch (e) {
        log('codemap', 'buildFileMap THREW:', e);
        void this.panel.webview.postMessage({
          kind: 'error',
          message: 'tree-sitter failed: ' + (e instanceof Error ? e.message : String(e)),
          file: editor.document.uri.path,
        });
        return;
      }
      if (!fileMap) {
        log('codemap', `language "${editor.document.languageId}" not supported`);
        void this.panel.webview.postMessage({
          kind: 'unsupported',
          languageId: editor.document.languageId,
          file: editor.document.uri.path,
        });
        return;
      }
      this.lastFileMap = fileMap;
      const built = performance.now();
      log('codemap', `built: nodes=${fileMap.nodes.length} edges=${fileMap.edges.length} parse=${fileMap.perf.parseMs.toFixed(1)}ms extract=${fileMap.perf.extractMs.toFixed(1)}ms total=${(built - t0).toFixed(1)}ms`);

      const layoutKey = makeLayoutKey(fileMap.uri);
      const savedPositions = this.layoutStore.get(layoutKey);
      // Merge the user's H-key hides (LayoutStore) with anything an LLM has
      // written via the MCP bridge. Both source-of-truths are unioned.
      const localHidden = this.layoutStore.getHidden(layoutKey);
      const mcpHidden = await readHiddenBridge(fileMap.uri);
      const savedHidden: Record<string, string[]> = {};
      for (const [pid, keys] of Object.entries(localHidden)) savedHidden[pid] = [...keys];
      for (const [pid, keys] of mcpHidden) {
        const merged = new Set([...(savedHidden[pid] ?? []), ...keys]);
        savedHidden[pid] = [...merged];
      }
      // Fire-and-forget export so the LLM can read this file's structure
      // via the MCP server. Debouncing is handled by the inFlight guard
      // above — we only get here once per coalesced refresh.
      void writeCodeMapBridge(fileMap);

      const payload = {
        kind: 'map' as const,
        file: editor.document.uri.path,
        languageId: fileMap.languageId,
        nodes: fileMap.nodes.map((n) => ({
          id: n.id, label: n.label, kind: n.kind,
          ownerId: n.ownerId, fieldCount: n.fieldCount,
          range: rangeToJson(n.range),
          bodyRange: n.bodyRange ? rangeToJson(n.bodyRange) : undefined,
          loc: n.loc, signature: n.signature,
          locals: n.locals, externals: n.externals,
        })),
        edges: fileMap.edges.map((e) => ({
          from: e.from, to: e.to, kind: e.kind,
          site: e.site ? rangeToJson(e.site) : undefined,
        })),
        savedPositions,
        savedHidden,
        perf: {
          parseMs: fileMap.perf.parseMs,
          extractMs: fileMap.perf.extractMs,
          extensionTotalMs: performance.now() - t0,
        },
      };
      await Promise.resolve(this.panel.webview.postMessage(payload));
      log('codemap', `posted ${fileMap.nodes.length} nodes / ${fileMap.edges.length} edges`);
    } catch (e) {
      log('codemap', 'refresh outer THREW:', e);
    } finally {
      this.inFlight = false;
      if (this.queued) { this.queued = false; void this.refresh(); }
    }
  }

  private async onMessage(msg: any): Promise<void> {
    if (msg?.kind === 'ready') {
      log('codemap', 'webview ready; first refresh');
      this.webviewReady = true;
      void this.refresh();
      return;
    }
    if (msg?.kind === 'webviewError') {
      log('codemap', 'WEBVIEW ERROR:', msg.message, msg.stack);
      return;
    }
    if (msg?.kind === 'reveal' && typeof msg.nodeId === 'string') {
      await this.handleReveal(msg.nodeId, msg.rangeOverride);
      return;
    }
    if (msg?.kind === 'savePosition' && msg.nodeId && msg.position && this.currentUri) {
      const key = makeLayoutKey(this.currentUri);
      await this.layoutStore.setNodePosition(key, msg.nodeId, msg.position);
      return;
    }
    if (msg?.kind === 'resetLayout' && this.currentUri) {
      const key = makeLayoutKey(this.currentUri);
      await this.layoutStore.delete(key);
      // Tell the webview to re-run the auto-layout.
      void this.panel.webview.postMessage({ kind: 'doRelayout' });
      return;
    }
    if (msg?.kind === 'saveHidden' && msg.parentId && Array.isArray(msg.hiddenKeys) && this.currentUri) {
      const key = makeLayoutKey(this.currentUri);
      await this.layoutStore.setHiddenForParent(key, msg.parentId, msg.hiddenKeys);
      return;
    }
  }

  /**
   * @param rangeOverride  if set, jump there instead of the node's primary range.
   *                       Used by detail-strip clicks (locals + external calls).
   */
  private async handleReveal(nodeId: string, rangeOverride?: { sl: number; sc: number; el: number; ec: number }): Promise<void> {
    if (!this.lastFileMap || !this.currentUri) return;
    const node = this.lastFileMap.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const target = rangeOverride
      ? new vscode.Range(rangeOverride.sl, rangeOverride.sc, rangeOverride.el, rangeOverride.ec)
      : node.range;
    try {
      const doc = await vscode.workspace.openTextDocument(this.currentUri);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        selection: target,
        preview: false,
      });
    } catch (e) {
      log('codemap', 'reveal failed:', e);
    }
  }

  private renderShell(): void {
    this.panel.webview.html = buildShellHtml(this.panel.webview.cspSource, makeNonce());
  }

  private dispose(): void {
    while (this.disposables.length) this.disposables.pop()?.dispose();
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    CodeMapPanel.current = undefined;
  }
}

// ─────────── helpers ───────────

function rangeToJson(r: vscode.Range): { sl: number; sc: number; el: number; ec: number } {
  return { sl: r.start.line, sc: r.start.character, el: r.end.line, ec: r.end.character };
}

function isRealSourceFile(doc: vscode.TextDocument): boolean {
  const scheme = doc.uri.scheme;
  return scheme === 'file' || scheme === 'vscode-remote' || scheme === 'vscode-vfs';
}

function rangeArea(r: vscode.Range): number {
  // Line span as a proxy for "tightness" of the match (we want the deepest fn).
  return (r.end.line - r.start.line + 1) * 1000 + (r.end.character - r.start.character);
}

function makeLayoutKey(uri: vscode.Uri): string {
  return `fileMap:${uri.toString()}`;
}

// ─────────── webview shell ───────────

function buildShellHtml(cspSource: string, nonce: string): string {
  return /* html */ `<!DOCTYPE html>
<html><head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="
  default-src 'none';
  style-src ${cspSource} 'unsafe-inline';
  script-src 'nonce-${nonce}' https://cdn.jsdelivr.net;
" />
<style>
  :root {
    --bg: var(--vscode-editor-background, #0d1117);
    --fg: var(--vscode-editor-foreground, #e6edf3);
    --muted: var(--vscode-descriptionForeground, #8b949e);
    --border: var(--vscode-panel-border, #30363d);
    --accent: var(--vscode-focusBorder, #58a6ff);
    --bad: #f85149;
    --good: #3fb950;
    --highlight: #f0883e;
  }
  html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--fg);
    font-family: var(--vscode-font-family, -apple-system, sans-serif); overflow: hidden; }
  #header {
    display: flex; align-items: center; gap: 12px;
    padding: 6px 10px; border-bottom: 1px solid var(--border);
    font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted);
  }
  #header .file { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg); }
  #header .stat { white-space: nowrap; }
  #header .stat .v { color: var(--accent); }
  #header .stat.slow .v { color: var(--bad); }
  #header .stat.fast .v { color: var(--good); }
  .btn {
    background: transparent; border: 1px solid var(--border); color: var(--fg);
    padding: 3px 9px; border-radius: 3px; cursor: pointer; font: inherit; font-size: 11px;
  }
  .btn:hover { background: var(--border); }
  body.panning, body.panning #cy { cursor: grabbing !important; }
  #select-rect {
    position: fixed; pointer-events: none; display: none;
    border: 1px dashed var(--accent);
    background: rgba(88, 166, 255, 0.08);
    z-index: 9;
  }
  #ctxmenu {
    position: fixed; display: none; z-index: 1000;
    background: var(--bg); color: var(--fg);
    border: 1px solid var(--border); border-radius: 4px;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
    min-width: 160px; font-size: 12px; padding: 4px 0;
  }
  #ctxmenu .item {
    padding: 5px 12px; cursor: pointer; display: flex; justify-content: space-between; gap: 12px;
  }
  #ctxmenu .item:hover { background: var(--border); }
  #ctxmenu .item .key { color: var(--muted); font-family: ui-monospace, monospace; }
  #ctxmenu .item.disabled { color: var(--muted); cursor: default; }
  #ctxmenu .item.disabled:hover { background: transparent; }
  #layout { display: flex; height: calc(100vh - 30px); }
  #cy { flex: 1 1 auto; min-width: 0; }
  #detail {
    flex: 0 0 320px; border-left: 1px solid var(--border);
    overflow-y: auto; padding: 8px 10px; font-size: 12px;
  }
  #detail .placeholder { color: var(--muted); font-style: italic; }
  #detail h2 {
    font-size: 12px; font-weight: 600; margin: 4px 0;
    color: var(--fg); font-family: ui-monospace, monospace;
  }
  #detail .sig { color: var(--muted); font-family: ui-monospace, monospace; word-break: break-word; margin-bottom: 8px; }
  #detail .group {
    margin: 6px 0; border: 1px solid var(--border); border-radius: 4px;
    overflow: hidden;
  }
  #detail .group .head {
    padding: 4px 8px; background: rgba(255,255,255,0.02);
    font-family: ui-monospace, monospace; font-size: 11px;
    display: flex; gap: 6px; align-items: baseline;
  }
  #detail .group .head .kind { color: var(--muted); font-size: 10px; }
  #detail .group .head .recv { color: var(--accent); }
  #detail .group .item {
    padding: 3px 12px; cursor: pointer;
    font-family: ui-monospace, monospace; font-size: 11px;
    border-top: 1px solid var(--border);
  }
  #detail .group .item:hover, #detail .group .item.hl { background: rgba(240,136,62,0.15); }
  #detail .locals .item .ty { color: var(--muted); }
  #unsupp { padding: 20px; color: var(--muted); font-size: 13px; }
</style>
</head><body>
<div id="header">
  <span class="file" id="file">—</span>
  <span class="stat" id="s-parse">parse <span class="v">—</span></span>
  <span class="stat" id="s-extract">extract <span class="v">—</span></span>
  <span class="stat" id="s-render">render <span class="v">—</span></span>
  <span class="stat" id="s-total">TOTAL <span class="v">—</span></span>
  <button class="btn" id="btn-fit" title="Fit graph to viewport">Fit</button>
  <button class="btn" id="btn-reset" title="Re-run dagre layout; drop saved positions">Reset layout</button>
  <button class="btn" id="btn-detail-toggle" title="Show / hide the right detail panel">Hide details</button>
  <span style="color: var(--muted); font-size: 10px;" title="Press H while hovering a call row to hide / unhide it.">H = hide</span>
</div>
<div id="layout">
  <div id="cy"></div>
  <aside id="detail"><div class="placeholder">Click a function to see its local variables.</div></aside>
</div>
<div id="select-rect"></div>
<div id="ctxmenu"></div>
<div id="unsupp" style="display:none;"></div>

<script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/cytoscape@3.30.2/dist/cytoscape.min.js"></script>
<script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/dagre@0.8.5/dist/dagre.min.js"></script>
<script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/cytoscape-dagre@2.5.0/cytoscape-dagre.js"></script>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  window.addEventListener('error', (e) => {
    try { vscode.postMessage({ kind: 'webviewError', message: e.message, stack: (e.error && e.error.stack) || '' }); } catch {}
  });
  window.addEventListener('unhandledrejection', (e) => {
    try { vscode.postMessage({ kind: 'webviewError', message: 'unhandled rejection: ' + ((e.reason && e.reason.message) || e.reason), stack: ((e.reason && e.reason.stack) || '') }); } catch {}
  });
  if (typeof cytoscape !== 'function') {
    document.getElementById('cy').style.display = 'none';
    const u = document.getElementById('unsupp');
    u.style.display = 'block'; u.style.color = '#f85149';
    u.textContent = 'Cytoscape did not load. CSP may be blocking https://cdn.jsdelivr.net.';
    vscode.postMessage({ kind: 'webviewError', message: 'cytoscape global undefined after script load' });
  }
  if (window.cytoscapeDagre) cytoscape.use(window.cytoscapeDagre);

  // ─────────── Cytoscape ───────────
  // Layout strategy: each function is a PARENT compound node containing
  // child "row" nodes (signature line, params, return, intra-file calls,
  // inter-file calls). We let dagre lay out only the parent functions and
  // type nodes; child rows are placed manually inside their parent after
  // layout, top-to-bottom in section order.
  // Tables stay compact so dagre can lay them out densely as a DAG.
  // The "few commits ago" feel comes from shrinking each node's footprint.
  const ROW_HEIGHT = 13;               // was 16
  const ROW_PAD = 6;
  const NODE_WIDTH = 250;              // was 280
  const HEADER_HEIGHT = 20;            // was 24
  const SECTION_TITLE_HEIGHT = 12;     // was 16
  const COMPOUND_PADDING = 6;
  const ROW_GAP = 0;                   // tight stack
  const SAFETY_MARGIN = 4;

  const cy = cytoscape({
    container: document.getElementById('cy'),
    elements: [],
    style: [
      // Parent compound (the function "table" itself).
      // min-width / min-height are read from data() so dagre sees the table's
      // true footprint and doesn't crash neighbouring functions on top of it.
      { selector: 'node[role = "table"]', style: {
          'shape': 'round-rectangle',
          'background-color': '#1c2128',
          'background-opacity': 1,
          'border-color': '#484f58', 'border-width': 1,
          // No parent label — the function name lives in a 'header' child row
          // so it visibly sits INSIDE the box (text-valign:top on a compound
          // ends up rendering above the children's union, partly outside).
          'label': '',
          'padding': 4,
          'min-width': 'data(minWidth)',
          'min-height': 'data(minHeight)',
          'compound-sizing-wrt-labels': 'exclude',
      } },
      // Header row at the top of each table (function name + LOC).
      { selector: 'node[role = "header"]', style: {
          'shape': 'rectangle',
          'background-color': '#21262d',
          'border-width': 0,
          'label': 'data(displayLabel)',
          'color': '#e6edf3',
          'font-size': 12, 'font-weight': 'bold',
          'font-family': 'ui-monospace, monospace',
          'text-valign': 'center', 'text-halign': 'center',
          'width': NODE_WIDTH - 6,
          'height': HEADER_HEIGHT,
      } },
      // Section title row (params / returns / calls / externals).
      // text-halign: center positions the text *inside* the box's width;
      // text-halign: left places the anchor at the left EDGE and the text
      // overflows past the node visually (Cytoscape doesn't clip). We center
      // and add a left-margin via text-margin-x for indent, plus truncate
      // labels in JS at NODE_WIDTH-friendly character count.
      { selector: 'node[role = "section"]', style: {
          'shape': 'rectangle',
          'background-color': '#161b22',
          'border-width': 0,
          'label': 'data(displayLabel)',
          'color': '#8b949e',
          'font-size': 8, 'font-weight': 'bold',
          'font-family': 'ui-monospace, monospace',
          'text-valign': 'center', 'text-halign': 'center',
          'width': NODE_WIDTH - 6,
          'height': SECTION_TITLE_HEIGHT,
      } },
      // Individual row inside a section.
      { selector: 'node[role = "row"]', style: {
          'shape': 'rectangle',
          'background-color': '#0d1117',
          'border-width': 0,
          'label': 'data(displayLabel)',
          'color': '#e6edf3',
          'font-size': 9,
          'font-family': 'ui-monospace, monospace',
          'text-valign': 'center', 'text-halign': 'center',
          'width': NODE_WIDTH - 6,
          'height': ROW_HEIGHT,
      } },
      { selector: 'node[role = "row"][rowKind = "intra-call"]', style: { 'color': '#79c0ff' } },
      { selector: 'node[role = "row"][rowKind = "inter-call"]', style: { 'color': '#7ee787' } },
      { selector: 'node[role = "row"][rowKind = "return"]', style: { 'color': '#ffa657' } },
      { selector: 'node[role = "row"][rowKind = "param"]', style: { 'color': '#d2a8ff' } },
      // Caller rows (incoming calls) — pink/red so the direction is obvious
      // against the blue outgoing-call rows.
      { selector: 'node[role = "row"][rowKind = "caller"]', style: { 'color': '#ff7b72' } },
      // Type nodes (struct/enum/trait/class) — simple coloured box.
      { selector: 'node[role = "type"]', style: {
          'shape': 'round-rectangle',
          'background-color': '#1e40af', 'border-color': '#3b82f6',
          'border-width': 1, 'color': '#ffffff', 'font-weight': 'bold',
          'font-size': 12, 'font-family': 'ui-monospace, monospace',
          'text-valign': 'center', 'text-halign': 'center',
          'label': 'data(displayLabel)',
          'padding': 8, 'width': 'label', 'height': 'label',
      } },
      // Two highlight kinds.
      // Hover = subtle blue glow.
      { selector: 'node.hl-hover', style: {
          'border-color': '#58a6ff', 'border-width': 2,
      } },
      // Cursor = strong orange.
      // Selected (multi-select) — gold border, distinct from hover/cursor.
      // Selection ring only on actual data nodes (tables + types), never on
      // decorative rows/sections/header.
      { selector: 'node[role = "table"]:selected, node[role = "type"]:selected', style: {
          'border-color': '#d29922', 'border-width': 3,
      } },
      { selector: 'node.hl-cursor', style: {
          'border-color': '#f0883e', 'border-width': 3,
      } },
      // Default edge — kept dim; specific kinds override.
      { selector: 'edge', style: {
          'width': 1.4, 'line-color': '#484f58',
          'target-arrow-color': '#484f58', 'target-arrow-shape': 'triangle',
          'curve-style': 'bezier', 'arrow-scale': 0.9,
      } },
      // 'has-method' — purple, dashed, drawn between class and its methods.
      { selector: 'edge[kind = "has-method"]', style: {
          'line-color': '#3b82f6', 'target-arrow-color': '#3b82f6',
          'line-style': 'dashed',
      } },
      // 'calls' — in-file function call arrows. Same blue as the intra-call
      // row text colour so the graph and the row are visually paired.
      { selector: 'edge[kind = "calls"]', style: {
          'width': 2.2,
          'line-color': '#79c0ff', 'target-arrow-color': '#79c0ff',
          'curve-style': 'bezier', 'arrow-scale': 1.1,
      } },
    ],
    wheelSensitivity: 0.3,
    userPanningEnabled: false,
    userZoomingEnabled: false,
    boxSelectionEnabled: false,
    selectionType: 'additive',  // so multiple nodes can be selected at once
  });

  // ─────────── input scheme (mirror call-graph view) ───────────
  const container = cy.container();
  container.addEventListener('contextmenu', (e) => e.preventDefault());

  container.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) {
      const cRect = container.getBoundingClientRect();
      const rPos = { x: e.clientX - cRect.left, y: e.clientY - cRect.top };
      const step = Math.exp(-e.deltaY * 0.0015);
      const z = Math.max(0.05, Math.min(8, cy.zoom() * step));
      cy.zoom({ level: z, renderedPosition: rPos });
    } else if (e.shiftKey) {
      const dx = e.deltaX !== 0 ? e.deltaX : e.deltaY;
      cy.panBy({ x: -dx, y: 0 });
    } else {
      cy.panBy({ x: -e.deltaX, y: -e.deltaY });
    }
  }, { passive: false });

  let rightPan = null;
  container.addEventListener('mousedown', (e) => {
    if (e.button !== 2) return;
    rightPan = { lastX: e.clientX, lastY: e.clientY };
    document.body.classList.add('panning');
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!rightPan) return;
    const dx = e.clientX - rightPan.lastX;
    const dy = e.clientY - rightPan.lastY;
    rightPan.lastX = e.clientX; rightPan.lastY = e.clientY;
    cy.panBy({ x: dx, y: dy });
  });
  window.addEventListener('mouseup', (e) => {
    if (rightPan && e.button === 2) { rightPan = null; document.body.classList.remove('panning'); }
  });

  // ─────────── L-drag on background → rubber-band multi-select ───────────
  // No shift required (per user). Plain L-drag draws the selection rectangle.
  // Shift+drag EXTENDS the existing selection; plain drag REPLACES it.
  let rubberBand = null;
  const RUBBER_BAND_THRESHOLD = 4;
  const selRectEl = document.getElementById('select-rect');
  cy.on('tapstart', (e) => {
    if (e.target !== cy) return;
    if (e.originalEvent && e.originalEvent.button !== 0) return;
    rubberBand = {
      startX: e.originalEvent.clientX, startY: e.originalEvent.clientY,
      moved: false,
      isShift: !!(e.originalEvent && e.originalEvent.shiftKey),
    };
  });
  window.addEventListener('mousemove', (e) => {
    if (!rubberBand) return;
    const dx = e.clientX - rubberBand.startX;
    const dy = e.clientY - rubberBand.startY;
    if (!rubberBand.moved && Math.hypot(dx, dy) < RUBBER_BAND_THRESHOLD) return;
    rubberBand.moved = true;
    const x1 = Math.min(rubberBand.startX, e.clientX);
    const y1 = Math.min(rubberBand.startY, e.clientY);
    selRectEl.style.display = 'block';
    selRectEl.style.left = x1 + 'px';
    selRectEl.style.top = y1 + 'px';
    selRectEl.style.width = Math.abs(dx) + 'px';
    selRectEl.style.height = Math.abs(dy) + 'px';
  });
  window.addEventListener('mouseup', (e) => {
    if (!rubberBand) return;
    selRectEl.style.display = 'none';
    if (rubberBand.moved) {
      // Plain drag replaces the selection; shift+drag adds to it.
      if (!rubberBand.isShift) cy.nodes(':selected').unselect();
      const cRect = container.getBoundingClientRect();
      const x1 = Math.min(rubberBand.startX, e.clientX) - cRect.left;
      const y1 = Math.min(rubberBand.startY, e.clientY) - cRect.top;
      const x2 = Math.max(rubberBand.startX, e.clientX) - cRect.left;
      const y2 = Math.max(rubberBand.startY, e.clientY) - cRect.top;
      cy.nodes('node[role = "table"], node[role = "type"]').forEach((node) => {
        const rp = node.renderedPosition();
        if (rp.x >= x1 && rp.x <= x2 && rp.y >= y1 && rp.y <= y2) node.select();
      });
    } else {
      // Plain click on background with no drag → clear selection.
      if (!rubberBand.isShift) cy.nodes(':selected').unselect();
    }
    rubberBand = null;
  });

  // ─────────── group drag: if user grabs a SELECTED node, drag the whole selection ───────────
  let groupDragStart = null;
  cy.on('grab', 'node', (e) => {
    const n = e.target;
    if (n.data('role') !== 'table' && n.data('role') !== 'type') { groupDragStart = null; return; }
    const sel = cy.nodes(':selected');
    if (sel.length > 1 && sel.contains(n)) {
      groupDragStart = new Map();
      sel.forEach((s) => groupDragStart.set(s.id(), { ...s.position() }));
    } else {
      groupDragStart = null;
    }
  });
  cy.on('drag', 'node', (e) => {
    if (!groupDragStart) return;
    const dragger = e.target;
    const start = groupDragStart.get(dragger.id());
    if (!start) return;
    const dx = dragger.position().x - start.x;
    const dy = dragger.position().y - start.y;
    cy.batch(() => {
      groupDragStart.forEach((p, id) => {
        if (id === dragger.id()) return;
        const node = cy.getElementById(id);
        if (node && node.length) node.position({ x: p.x + dx, y: p.y + dy });
      });
    });
  });

  // ─────────── node click → reveal OR multi-select ───────────
  cy.on('tap', 'node', (e) => {
    const n = e.target;
    const role = n.data('role');
    const oe = e.originalEvent;
    // cmd (mac) / ctrl (win+linux) / shift all extend a multi-selection.
    const isMulti = !!(oe && (oe.metaKey || oe.ctrlKey || oe.shiftKey));

    if (role === 'header' || role === 'row') {
      // Treat as a click on the parent.
      const parent = n.parent().first();
      if (!parent || !parent.length) return;
      if (isMulti) {
        if (parent.selected()) parent.unselect();
        else parent.select();
        return;
      }
      if (role === 'row') {
        const meta = rowMeta.get(n.id());
        const navId = meta?.parentId || parent.id();
        vscode.postMessage({
          kind: 'reveal', nodeId: navId, rangeOverride: meta?.range,
        });
        if (navId) showDetailFor(navId);
        return;
      }
      // header tap on the parent without multi: reveal parent function.
      cy.nodes(':selected').unselect();
      vscode.postMessage({ kind: 'reveal', nodeId: parent.id() });
      showDetailFor(parent.id());
      return;
    }

    if (role === 'section') {
      // The only non-decorative section is "hidden calls" — clicking it
      // expands/collapses. Use preserve so the viewport doesn't move.
      if (n.data('sectionKind') === 'hidden') {
        if (expandedHiddenSections.has(n.id())) expandedHiddenSections.delete(n.id());
        else expandedHiddenSections.add(n.id());
        rebuildAll('preserve');
      }
      return;
    }
    if (role === 'table' || role === 'type') {
      if (isMulti) {
        if (n.selected()) n.unselect();
        else n.select();
        return;
      }
      // Plain click on a function: clear selection first so the click
      // doesn't accidentally retain a stale multi-selection from earlier.
      cy.nodes(':selected').unselect();
      vscode.postMessage({ kind: 'reveal', nodeId: n.id() });
      showDetailFor(n.id());
    }
  });

  // Track which row the mouse is over so the H key knows the target.
  cy.on('mouseover', 'node', (e) => {
    if (e.target.data('role') === 'row') hoveredRowId = e.target.id();
  });
  cy.on('mouseout', 'node', (e) => {
    if (hoveredRowId === e.target.id()) hoveredRowId = null;
  });

  // H key while hovering a row → toggle into / out of "hidden calls".
  // Core hide-toggle, shared by H-key and the right-click menu.
  function toggleHideRow(rowId) {
    const row = cy.getElementById(rowId);
    if (!row || !row.length) return false;
    const hideKey = row.data('hideKey');
    if (!hideKey) return false;
    const parentId = row.parent().first()?.id();
    if (!parentId) return false;
    let set = hiddenRowKeys.get(parentId);
    if (!set) { set = new Set(); hiddenRowKeys.set(parentId, set); }
    if (set.has(hideKey)) set.delete(hideKey);
    else set.add(hideKey);
    vscode.postMessage({ kind: 'saveHidden', parentId, hiddenKeys: Array.from(set) });
    rebuildAll('preserve');
    return true;
  }

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'h' && e.key !== 'H') return;
    if (!hoveredRowId) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    toggleHideRow(hoveredRowId);
  });

  // ─────────── Right-click context menu on rows ───────────
  const ctxMenu = document.getElementById('ctxmenu');
  function hideCtxMenu() { ctxMenu.style.display = 'none'; }
  // Tap on background → close any open menu.
  cy.on('tap', (e) => { if (e.target === cy) hideCtxMenu(); });
  window.addEventListener('mousedown', (e) => {
    // Close if clicking anywhere outside the menu itself.
    if (!ctxMenu.contains(e.target)) hideCtxMenu();
  });

  cy.on('cxttap', 'node', (e) => {
    const n = e.target;
    if (n.data('role') !== 'row') return;
    const oe = e.originalEvent;
    if (!oe) return;
    const hideKey = n.data('hideKey');
    const parentId = n.parent().first()?.id();
    const isHidden = hideKey && parentId && hiddenRowKeys.get(parentId)?.has(hideKey);
    const hideable = !!hideKey;
    const label = hideable
      ? (isHidden ? 'Unhide' : 'Hide')
      : 'Hide (not hideable)';
    ctxMenu.innerHTML =
      '<div class="item' + (hideable ? '' : ' disabled') + '" data-action="hide">' +
        '<span>' + label + '</span><span class="key">H</span>' +
      '</div>' +
      '<div class="item" data-action="reveal"><span>Reveal in editor</span><span class="key">⏎</span></div>';
    ctxMenu.style.left = oe.clientX + 'px';
    ctxMenu.style.top = oe.clientY + 'px';
    ctxMenu.style.display = 'block';
    const rowId = n.id();
    for (const it of ctxMenu.querySelectorAll('.item')) {
      it.addEventListener('click', () => {
        const act = it.getAttribute('data-action');
        if (act === 'hide' && hideable) toggleHideRow(rowId);
        else if (act === 'reveal') {
          const meta = rowMeta.get(rowId);
          const pid = meta?.parentId || n.parent().first()?.id();
          vscode.postMessage({ kind: 'reveal', nodeId: pid, rangeOverride: meta?.range });
        }
        hideCtxMenu();
      });
    }
  });

  // ─────────── drag persistence (only for table / type parents) ───────────
  function restackParentChildren(parentId) {
    const parent = cy.getElementById(parentId);
    if (!parent || !parent.length) return;
    const childIds = childIdsByParent.get(parentId);
    if (!childIds || childIds.length === 0) return;
    cy.batch(() => {
      const pPos = parent.position();
      const parentH = parent.data('minHeight') || 100;
      // Children stack from the parent's top edge inward. Parent's TOP edge
      // is at pPos.y - parentH/2. First child centre = top + padding + h/2.
      let y = pPos.y - parentH / 2 + COMPOUND_PADDING;
      for (const cid of childIds) {
        const child = cy.getElementById(cid);
        if (!child || !child.length) continue;
        const role = child.data('role');
        const h = role === 'header' ? HEADER_HEIGHT
                : role === 'section' ? SECTION_TITLE_HEIGHT
                : ROW_HEIGHT;
        child.position({ x: pPos.x, y: y + h / 2 });
        y += h + ROW_GAP;
      }
    });
  }

  cy.on('dragfree', 'node', (e) => {
    const n = e.target;
    const role = n.data('role');
    if (role !== 'table' && role !== 'type') return;
    // Group drag: persist + re-stack EVERY moved parent in the selection.
    if (groupDragStart) {
      for (const id of groupDragStart.keys()) {
        const node = cy.getElementById(id);
        if (!node || !node.length) continue;
        const r = node.data('role');
        if (r !== 'table' && r !== 'type') continue;
        vscode.postMessage({ kind: 'savePosition', nodeId: id, position: node.position() });
        restackParentChildren(id);
      }
      groupDragStart = null;
      return;
    }
    // Single drag: just the moved parent.
    vscode.postMessage({ kind: 'savePosition', nodeId: n.id(), position: n.position() });
    restackParentChildren(n.id());
  });

  // ─────────── drag-anywhere: row/section drags move the parent ───────────
  // Children are ungrabbed (so Cytoscape ignores their pointer events for
  // dragging), so we add a DOM capture-phase mousedown handler. If the click
  // lands on a row/section, we run our own drag loop on the parent. Below
  // a small movement threshold we don't preventDefault, so plain clicks
  // (including shift+click for multi-select) still reach Cytoscape.
  let manualDrag = null;
  const MANUAL_DRAG_THRESHOLD = 4;
  function hitTestChildChrome(clientX, clientY) {
    const cRect = container.getBoundingClientRect();
    const x = clientX - cRect.left;
    const y = clientY - cRect.top;
    let hit = null;
    cy.nodes('node[role = "row"], node[role = "section"], node[role = "header"]').forEach((n) => {
      if (hit) return;
      const bb = n.renderedBoundingBox({ includeOverlays: false });
      if (x >= bb.x1 && x <= bb.x2 && y >= bb.y1 && y <= bb.y2) {
        hit = n;
      }
    });
    return hit;
  }
  container.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (manualDrag) return;
    const hit = hitTestChildChrome(e.clientX, e.clientY);
    if (!hit) return;
    const parent = hit.parent().first();
    if (!parent || !parent.length) return;
    // If the parent is part of a multi-selection, drag the whole group.
    const sel = cy.nodes(':selected');
    let groupStart = null;
    if (sel.length > 1 && sel.contains(parent)) {
      groupStart = new Map();
      sel.forEach((s) => {
        const r = s.data('role');
        if (r === 'table' || r === 'type') {
          groupStart.set(s.id(), { x: s.position('x'), y: s.position('y') });
        }
      });
    }
    manualDrag = {
      parent,
      parentId: parent.id(),
      startMouse: { x: e.clientX, y: e.clientY },
      startPos: { x: parent.position('x'), y: parent.position('y') },
      moved: false,
      zoom: cy.zoom(),
      groupStart,
    };
  }, true);
  window.addEventListener('mousemove', (e) => {
    if (!manualDrag) return;
    const dx = (e.clientX - manualDrag.startMouse.x) / manualDrag.zoom;
    const dy = (e.clientY - manualDrag.startMouse.y) / manualDrag.zoom;
    if (!manualDrag.moved) {
      const pix = Math.hypot(e.clientX - manualDrag.startMouse.x, e.clientY - manualDrag.startMouse.y);
      if (pix < MANUAL_DRAG_THRESHOLD) return;
      manualDrag.moved = true;
    }
    e.preventDefault();
    cy.batch(() => {
      if (manualDrag.groupStart) {
        manualDrag.groupStart.forEach((p, id) => {
          const node = cy.getElementById(id);
          if (node && node.length) node.position({ x: p.x + dx, y: p.y + dy });
        });
      } else {
        manualDrag.parent.position({
          x: manualDrag.startPos.x + dx,
          y: manualDrag.startPos.y + dy,
        });
      }
    });
    if (manualDrag.groupStart) {
      manualDrag.groupStart.forEach((_, id) => restackParentChildren(id));
    } else {
      restackParentChildren(manualDrag.parentId);
    }
  }, true);
  window.addEventListener('mouseup', () => {
    if (!manualDrag) return;
    const md = manualDrag;
    manualDrag = null;
    if (!md.moved) return;
    if (md.groupStart) {
      md.groupStart.forEach((_, id) => {
        const node = cy.getElementById(id);
        if (node && node.length) {
          vscode.postMessage({ kind: 'savePosition', nodeId: id, position: node.position() });
        }
      });
    } else {
      vscode.postMessage({
        kind: 'savePosition',
        nodeId: md.parentId,
        position: md.parent.position(),
      });
    }
  }, true);

  // ─────────── toolbar ───────────
  document.getElementById('btn-fit').addEventListener('click', () => cy.fit(undefined, 30));
  document.getElementById('btn-reset').addEventListener('click', () => {
    vscode.postMessage({ kind: 'resetLayout' });
  });
  // Right detail panel toggle. Cytoscape canvas needs to know its container
  // resized, so we kick it with cy.resize() after the style change.
  const detailEl = document.getElementById('detail');
  const detailBtn = document.getElementById('btn-detail-toggle');
  let detailHidden = false;
  detailBtn.addEventListener('click', () => {
    detailHidden = !detailHidden;
    detailEl.style.display = detailHidden ? 'none' : '';
    detailBtn.textContent = detailHidden ? 'Show details' : 'Hide details';
    // Defer the resize so the layout reflow has completed.
    requestAnimationFrame(() => cy.resize());
  });

  // ─────────── stats UI ───────────
  function fmt(ms) {
    if (ms == null) return '—';
    if (ms < 1) return ms.toFixed(2) + 'ms';
    if (ms < 100) return ms.toFixed(1) + 'ms';
    return Math.round(ms) + 'ms';
  }
  function paintStat(id, ms) {
    const el = document.getElementById(id);
    el.classList.remove('slow', 'fast');
    el.querySelector('.v').textContent = fmt(ms);
    if (ms != null) {
      if (ms < 20) el.classList.add('fast');
      else if (ms > 100) el.classList.add('slow');
    }
  }

  // ─────────── data + per-row index ───────────
  let currentNodes = [];
  const childIdsByParent = new Map();
  const rowMeta = new Map();
  const tableHeightCache = new Map();
  // Hide state: parentId (function node id) → Set<hideKey>. hideKey is a
  // stable string (e.g. "inter:self.db::query") that survives re-parses
  // because it's derived from the call's textual identity, not its row id.
  const hiddenRowKeys = new Map();
  // Hidden-calls section ids that the user has expanded to peek inside.
  const expandedHiddenSections = new Set();
  // The node id currently being hovered in the GRAPH (for the H-key target).
  let hoveredRowId = null;
  // Last map payload from the extension — re-used by rebuildAll() on hide
  // toggles so we don't have to round-trip through the extension just to
  // re-stack a different set of rows.
  let lastMapPayload = null;
  let lastSeenFile = null;
  // The file URI we have already auto-fit for. Null means the next map should
  // fit. Reset Layout (mode='fresh') also nulls this so the freshly-laid
  // graph fills the viewport.
  let hasFittedForFile = null;
  // Set briefly so the next 'map' handler invocation knows it's a soft rebuild
  // (e.g. from a hide toggle) and shouldn't call cy.fit() — which would reset
  // the user's pan/zoom every time they hide a row.
  let suppressFit = false;
  // mode:
  //   'preserve' — keep current parent positions (hide/unhide path)
  //   'fresh'    — drop all savedPositions, re-run dagre from scratch (reset)
  function rebuildAll(mode) {
    if (!lastMapPayload) return;
    // Only suppress the final cy.fit() on a 'preserve' rebuild (e.g. hide).
    // For a fresh reset, we WANT cy.fit() so the freshly-laid graph fills view.
    suppressFit = mode !== 'fresh';
    let payload;
    if (mode === 'fresh') {
      hasFittedForFile = null;  // force a fit on reset
      payload = { ...lastMapPayload, savedPositions: {} };
    } else {
      const livePositions = { ...(lastMapPayload.savedPositions || {}) };
      cy.nodes('node[role = "table"], node[role = "type"]').forEach((n) => {
        livePositions[n.id()] = { x: n.position('x'), y: n.position('y') };
      });
      payload = { ...lastMapPayload, savedPositions: livePositions };
    }
    // Keep lastMapPayload in sync so subsequent rebuilds start from this state.
    lastMapPayload = payload;
    window.dispatchEvent(new MessageEvent('message', { data: payload }));
  }

  // Parse params text into individual parameter rows.
  // Rust: "(a: T1, b: T2)"  → ["a: T1", "b: T2"]
  // TS:   "(a: T1, b?: T2)" → ["a: T1", "b?: T2"]
  function splitParams(sig) {
    if (!sig) return [];
    // Strip leading "(" and the matching trailing ")", but stop at the FIRST
    // unbalanced ")" so we don't eat into the return-type suffix.
    let s = sig.trim();
    if (s[0] !== '(') return [];
    let depth = 0;
    let end = -1;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(' || s[i] === '<' || s[i] === '[' || s[i] === '{') depth++;
      else if (s[i] === ')' || s[i] === '>' || s[i] === ']' || s[i] === '}') {
        depth--;
        if (depth === 0 && s[i] === ')') { end = i; break; }
      }
    }
    if (end < 1) return [];
    const inner = s.slice(1, end).trim();
    if (!inner) return [];
    // Split on commas that are at depth 0.
    const parts = [];
    let cur = '';
    depth = 0;
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === '(' || c === '<' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === '>' || c === ']' || c === '}') depth--;
      if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; }
      else cur += c;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }

  // Extract the return-type suffix from a signature.
  // Rust: "(...) -> T" → "T"
  // TS:   "(...) : T"  → "T"
  function extractReturnType(sig) {
    if (!sig) return null;
    // Find the closing paren at depth 0
    let depth = 0;
    let close = -1;
    for (let i = 0; i < sig.length; i++) {
      if (sig[i] === '(') depth++;
      else if (sig[i] === ')') { depth--; if (depth === 0) { close = i; break; } }
    }
    if (close < 0) return null;
    let after = sig.slice(close + 1).trim();
    if (after.startsWith('->')) after = after.slice(2).trim();
    else if (after.startsWith(':')) after = after.slice(1).trim();
    return after || null;
  }

  // Build a 'displayLabel' for an intra-file call row.
  function rowIntraText(targetName) {
    return clipRow('→ ' + targetName + '()');
  }
  // Build a 'displayLabel' for an in-file CALLER row (inbound call).
  function rowCallerText(sourceName) {
    return clipRow('← ' + sourceName + '()');
  }
  // Inter-file call: "self.db.query()" → "self.db ⤳ query"
  function rowInterText(group, call) {
    const receiver = group.receiver || (group.receiverKind === 'free' ? '' : '?');
    if (!receiver) return clipRow('⤳ ' + call.name + '()');
    return clipRow(receiver + ' ⤳ ' + call.name + '()');
  }
  // Hard cap to keep row text inside its node width. 9px monospace = ~5.5px/char,
  // NODE_WIDTH 250 minus padding gives ~42 chars.
  function clipRow(text) {
    const max = 42;
    if (text.length <= max) return text;
    return text.slice(0, max - 1) + '…';
  }

  function showDetailFor(nodeId) {
    const n = currentNodes.find((x) => x.id === nodeId);
    const d = document.getElementById('detail');
    if (!n || n.kind === 'type') {
      d.innerHTML = '<div class="placeholder">Select or hover a function to see its locals.</div>';
      return;
    }
    let html = '';
    html += '<h2>' + escapeText(n.label) + '</h2>';
    if (n.signature) html += '<div class="sig">' + escapeText(n.signature) + '</div>';
    if (n.loc != null) html += '<div class="sig">' + n.loc + ' LOC</div>';

    if (n.locals && n.locals.length > 0) {
      html += '<div class="group locals">';
      html += '<div class="head"><span class="recv">Local variables</span> <span class="kind">' + n.locals.length + '</span></div>';
      for (const v of n.locals) {
        const ty = v.typeHint ? ' <span class="ty">' + escapeText(v.typeHint) + '</span>' : '';
        html += '<div class="item" data-range="' + JSON.stringify(v.range).replace(/"/g, '&quot;') + '">' + escapeText(v.name) + ty + '</div>';
      }
      html += '</div>';
    } else {
      html += '<div class="placeholder">No local variables in this function.</div>';
    }

    d.innerHTML = html;
    for (const el of d.querySelectorAll('.item')) {
      el.addEventListener('click', () => {
        try {
          const r = JSON.parse(el.getAttribute('data-range'));
          vscode.postMessage({ kind: 'reveal', nodeId: nodeId, rangeOverride: r });
        } catch {}
      });
    }
  }

  function escapeText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ─────────── messages from the extension ───────────
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.kind === 'unsupported') {
      document.getElementById('cy').style.display = 'none';
      document.getElementById('detail').style.display = 'none';
      const u = document.getElementById('unsupp');
      u.style.display = 'block'; u.style.color = '';
      u.textContent = 'Tree-sitter has no grammar for "' + msg.languageId + '". '
        + 'Code map will reactivate when you focus a supported file (rust / ts / tsx / js / py / go).';
      document.getElementById('file').textContent = msg.file;
      paintStat('s-parse', null); paintStat('s-extract', null);
      paintStat('s-render', null); paintStat('s-total', null);
      return;
    }
    if (msg.kind === 'error') {
      document.getElementById('cy').style.display = 'none';
      document.getElementById('detail').style.display = 'none';
      const u = document.getElementById('unsupp');
      u.style.display = 'block'; u.style.color = '#f85149';
      u.textContent = 'Error: ' + msg.message + ' — open the Jarbibi output channel for full logs.';
      document.getElementById('file').textContent = msg.file || '';
      return;
    }
    if (msg.kind === 'status') {
      document.getElementById('cy').style.display = 'none';
      document.getElementById('detail').style.display = 'none';
      const u = document.getElementById('unsupp');
      u.style.display = 'block'; u.style.color = '';
      u.textContent = msg.message;
      return;
    }
    if (msg.kind === 'highlight') {
      // Two kinds of highlight, styled differently:
      //   source === 'cursor' → strong orange border (caret moved into this fn)
      //   source === 'hover'  → subtle blue border  (user dwelt on this symbol)
      const cls = msg.source === 'hover' ? 'hl-hover' : 'hl-cursor';
      // Clear ONLY this kind so the other one stays visible — cursor + hover
      // can both light up the same or different nodes at once.
      cy.nodes().removeClass(cls);
      if (msg.nodeId) {
        const n = cy.getElementById(msg.nodeId);
        if (n && n.length) {
          n.addClass(cls);
          // Cursor changes update the detail strip; hover doesn't (to avoid
          // detail-strip thrashing as the mouse moves).
          if (msg.source === 'cursor') showDetailFor(msg.nodeId);
        }
      }
      return;
    }
    if (msg.kind === 'doRelayout') {
      // Reset Layout: drop savedPositions so dagre's output is what we see,
      // and let the final cy.fit() run (no suppressFit) so the freshly-laid
      // graph fills the viewport.
      if (lastMapPayload) rebuildAll('fresh');
      return;
    }
    if (msg.kind !== 'map') return;

    // Stash for rebuildAll() — used by H-key hide/show without re-extracting.
    lastMapPayload = msg;

    document.getElementById('cy').style.display = '';
    document.getElementById('detail').style.display = '';
    document.getElementById('unsupp').style.display = 'none';
    document.getElementById('file').textContent = msg.file;

    const recvT = performance.now();
    currentNodes = msg.nodes;

    // Apply saved hidden state from extension. We track the file URI; the
    // first time we see a given file, replace; subsequent rebuilds keep our
    // in-memory state (which already reflects user H-toggles).
    if (lastSeenFile !== msg.file) {
      lastSeenFile = msg.file;
      hiddenRowKeys.clear();
      if (msg.savedHidden) {
        for (const parentId of Object.keys(msg.savedHidden)) {
          hiddenRowKeys.set(parentId, new Set(msg.savedHidden[parentId]));
        }
      }
    }

    // Build elements: types stay simple, functions become compound parents
    // with child rows for params / return / intra calls / inter calls.
    childIdsByParent.clear();
    rowMeta.clear();
    tableHeightCache.clear();

    const elements = [];
    // Map name → in-file function node id (used to make intra-call rows clickable).
    const idByName = new Map();
    for (const n of msg.nodes) {
      if (n.kind === 'method' || n.kind === 'function') idByName.set(n.label, n.id);
    }
    // Pre-index intra-call edges so each function can look up its outgoing
    // calls AND its incoming callers in O(1). The reverse map drives the new
    // "called by in this file" section.
    const intraEdgesByFrom = new Map();  // fromId → [{ targetId, targetName, site }]
    const intraEdgesByTo = new Map();    // toId   → [{ sourceId, sourceName, site }]
    for (const e of msg.edges) {
      if (e.kind !== 'calls') continue;
      const fromNode = msg.nodes.find((x) => x.id === e.from);
      const toNode = msg.nodes.find((x) => x.id === e.to);
      if (!intraEdgesByFrom.has(e.from)) intraEdgesByFrom.set(e.from, []);
      if (!intraEdgesByTo.has(e.to)) intraEdgesByTo.set(e.to, []);
      intraEdgesByFrom.get(e.from).push({
        targetId: e.to, targetName: toNode?.label, site: e.site,
      });
      intraEdgesByTo.get(e.to).push({
        sourceId: e.from, sourceName: fromNode?.label, site: e.site,
      });
    }

    for (const n of msg.nodes) {
      if (n.kind === 'type') {
        elements.push({
          data: {
            id: n.id, role: 'type',
            displayLabel: n.label + (n.fieldCount ? ' (' + n.fieldCount + ')' : ''),
            kind: n.kind,
          },
        });
        continue;
      }
      // Function or method → table parent.
      const params = splitParams(n.signature || '');
      const retType = extractReturnType(n.signature || '');
      // Outgoing intra calls (this function → in-file callee) with call sites.
      // Sorted by line so the rendered order matches the source's flow.
      const intraEdges = intraEdgesByFrom.get(n.id) || [];
      const intraSeen = new Set();
      const intraDedup = [];
      for (const ed of intraEdges) {
        if (!ed.targetName || intraSeen.has(ed.targetName)) continue;
        intraSeen.add(ed.targetName);
        intraDedup.push(ed);
      }
      intraDedup.sort((a, b) => (a.site?.sl ?? 0) - (b.site?.sl ?? 0));
      // Incoming callers (whoever calls this function inside this file).
      const callerEdges = intraEdgesByTo.get(n.id) || [];
      const callerSeen = new Set();
      const callerDedup = [];
      for (const ed of callerEdges) {
        if (callerSeen.has(ed.sourceId)) continue;
        callerSeen.add(ed.sourceId);
        callerDedup.push(ed);
      }
      callerDedup.sort((a, b) => (a.site?.sl ?? 0) - (b.site?.sl ?? 0));
      const externals = n.externals || [];

      // Parent table node. We push a placeholder now and patch its min-height
      // after we know how many rows the function ends up with.
      const headerText = (n.label || '') + (n.loc ? '  ' + n.loc + ' LOC' : '');
      const parentElementIndex = elements.length;
      elements.push({
        data: {
          id: n.id, role: 'table',
          kind: n.kind,
          minWidth: NODE_WIDTH,
          minHeight: HEADER_HEIGHT + 20,  // placeholder; patched below
        },
      });

      const childIds = [];
      // Header child row — function name + LOC, drawn INSIDE the box.
      const headerId = n.id + '/hdr';
      elements.push({
        data: {
          id: headerId, parent: n.id, role: 'header',
          displayLabel: headerText,
        },
      });
      childIds.push(headerId);
      // Per-row record kept ALONGSIDE the element so we can re-stack after
      // hide toggles without rebuilding the whole graph.
      // { rowId, secId, kind: 'section'|'row', rowKind, label, range, hideKey }
      const rowSpecs = [];

      const sectionExpanded = new Map(); // secId → bool

      const addRow = (idSuffix, rowKind, label, range, hideKey) => {
        const rowId = n.id + '/' + idSuffix;
        elements.push({
          data: {
            id: rowId, parent: n.id, role: 'row',
            rowKind, displayLabel: label,
            hideKey: hideKey || '',
          },
        });
        childIds.push(rowId);
        rowSpecs.push({ id: rowId, kind: 'row', rowKind, label, range, hideKey });
        if (range) rowMeta.set(rowId, { parentId: n.id, range });
        return rowId;
      };
      const addSection = (idSuffix, label, sectionKind) => {
        const secId = n.id + '/sec-' + idSuffix;
        elements.push({
          data: {
            id: secId, parent: n.id, role: 'section',
            displayLabel: label, sectionKind: sectionKind || idSuffix,
          },
        });
        childIds.push(secId);
        rowSpecs.push({ id: secId, kind: 'section', sectionKind: sectionKind || idSuffix, label });
        return secId;
      };

      // PARAMS
      if (params.length > 0) {
        addSection('params', 'params', 'params');
        let pi = 0;
        for (const p of params) addRow('p' + (pi++), 'param', p, null, null);
      }
      // RETURN
      if (retType) {
        addSection('return', 'return', 'return');
        addRow('ret', 'return', retType, null, null);
      }
      // INTRA-FILE CALLS — separate visible vs hidden via hiddenRowKeys.
      // Navigation target is the call SITE (the invocation), not the callee's
      // declaration: ctrl-click in the editor handles the declaration; the
      // panel gives faster access to the invocation site instead.
      const fileHiddenKeys = hiddenRowKeys.get(n.id) || new Set();
      const visibleIntra = [];
      const hiddenIntra = [];
      let intraIdx = 0;
      for (const ed of intraDedup) {
        const hideKey = 'intra:' + ed.targetName;
        const item = {
          idSuffix: 'i' + (intraIdx++),
          targetName: ed.targetName,
          targetId: ed.targetId,
          site: ed.site,
          hideKey,
        };
        (fileHiddenKeys.has(hideKey) ? hiddenIntra : visibleIntra).push(item);
      }
      if (visibleIntra.length > 0) {
        addSection('intra', 'calls in this file', 'intra');
        for (const it of visibleIntra) {
          // Nav target: stay on the current function but jump to the
          // invocation line — that's the row.range field.
          const rowId = addRow(it.idSuffix, 'intra-call', rowIntraText(it.targetName),
            it.site || null, it.hideKey);
          // The reveal handler expects parentId = the function whose body
          // contains the site. That is the CURRENT function n.
          if (it.site) rowMeta.set(rowId, { parentId: n.id, range: it.site });
        }
      }

      // CALLED BY IN THIS FILE — incoming intra edges, sorted by line.
      // Clicking a caller jumps to the invocation site in the caller's body.
      const visibleCallers = [];
      const hiddenCallers = [];
      let callerIdx = 0;
      for (const ed of callerDedup) {
        const hideKey = 'caller:' + ed.sourceId;
        const item = {
          idSuffix: 'c' + (callerIdx++),
          sourceName: ed.sourceName,
          sourceId: ed.sourceId,
          site: ed.site,
          hideKey,
        };
        (fileHiddenKeys.has(hideKey) ? hiddenCallers : visibleCallers).push(item);
      }
      if (visibleCallers.length > 0) {
        addSection('callers', 'called by in this file', 'callers');
        for (const it of visibleCallers) {
          const rowId = addRow(it.idSuffix, 'caller', rowCallerText(it.sourceName),
            it.site || null, it.hideKey);
          // Navigation: jump to the invocation site INSIDE the caller's body.
          if (it.site) rowMeta.set(rowId, { parentId: it.sourceId, range: it.site });
        }
      }

      // INTER-FILE CALLS (externals) — flattened and ordered by source line so
      // the rendered flow matches the function body.
      const visibleInter = [];
      const hiddenInter = [];
      let interIdx = 0;
      for (const g of externals) {
        for (const c of g.calls) {
          const hideKey = 'inter:' + (g.receiver || '') + '::' + c.name;
          const item = { idSuffix: 'x' + (interIdx++), group: g, call: c, hideKey };
          (fileHiddenKeys.has(hideKey) ? hiddenInter : visibleInter).push(item);
        }
      }
      visibleInter.sort((a, b) => (a.call.range?.sl ?? 0) - (b.call.range?.sl ?? 0));
      hiddenInter.sort((a, b) => (a.call.range?.sl ?? 0) - (b.call.range?.sl ?? 0));
      if (visibleInter.length > 0) {
        addSection('inter', 'calls outside this file', 'inter');
        for (const it of visibleInter) {
          addRow(it.idSuffix, 'inter-call', rowInterText(it.group, it.call), it.call.range, it.hideKey);
        }
      }

      // HIDDEN CALLS — collapsible section, only shown if anything hidden.
      const totalHidden = hiddenIntra.length + hiddenInter.length + hiddenCallers.length;
      if (totalHidden > 0) {
        const secId = addSection('hidden', '▸ hidden calls (' + totalHidden + ')', 'hidden');
        const expanded = expandedHiddenSections.has(secId);
        if (expanded) {
          const idx = elements.findIndex((el) => el.data && el.data.id === secId);
          if (idx >= 0) elements[idx].data.displayLabel = '▾ hidden calls (' + totalHidden + ')';
          for (const it of hiddenIntra) {
            const rowId = addRow(it.idSuffix + '-h', 'intra-call', rowIntraText(it.targetName),
              it.site || null, it.hideKey);
            if (it.site) rowMeta.set(rowId, { parentId: n.id, range: it.site });
          }
          for (const it of hiddenInter) {
            addRow(it.idSuffix + '-h', 'inter-call', rowInterText(it.group, it.call), it.call.range, it.hideKey);
          }
          for (const it of hiddenCallers) {
            const rowId = addRow(it.idSuffix + '-h', 'caller', rowCallerText(it.sourceName),
              it.site || null, it.hideKey);
            if (it.site) rowMeta.set(rowId, { parentId: it.sourceId, range: it.site });
          }
        }
      }

      childIdsByParent.set(n.id, childIds);
      // Patch the parent's minHeight now that we know how many rows it has.
      // The compound's rendered bounding box is:
      //    COMPOUND_PADDING (top+bottom)
      //  + HEADER_HEIGHT (label band)
      //  + Σ child heights
      //  + (N-1) × ROW_GAP
      //  + SAFETY_MARGIN
      // This must be at LEAST as big as the real footprint; if it's smaller,
      // Cytoscape compound-fit grows the parent past it and dagre has already
      // placed the neighbour too close, causing overlap.
      let totalChildHeight = 0;
      for (const cid of childIds) {
        const isHeader = cid.endsWith('/hdr');
        const isSection = cid.indexOf('/sec-') !== -1;
        totalChildHeight += isHeader ? HEADER_HEIGHT
                          : isSection ? SECTION_TITLE_HEIGHT
                          : ROW_HEIGHT;
      }
      const gaps = Math.max(0, childIds.length - 1) * ROW_GAP;
      // Symmetric padding top + bottom so the children's bbox centre matches
      // the parent's centre. If they don't, Cytoscape's compound autosize
      // shifts the parent every time we re-stack (visible as a small
      // post-drag jump). Two paddings + total child height + gaps.
      elements[parentElementIndex].data.minHeight =
        2 * COMPOUND_PADDING + totalChildHeight + gaps;
    }

    let eid = 0;
    for (const e of msg.edges) {
      elements.push({ data: { id: 'e' + (eid++), source: e.from, target: e.to, kind: e.kind } });
    }

    cy.elements().remove();
    cy.add(elements);

    // Children (header / row / section) are decorative chrome inside the
    // table — they must NOT be draggable on their own and must NOT participate
    // in selection. ungrabify blocks drag while leaving programmatic
    // .position() working; unselectify excludes them from :selected matches.
    cy.nodes('node[role = "row"], node[role = "section"], node[role = "header"]')
      .ungrabify().unselectify();

    // Toposort DAG layout: run dagre over ONLY parent compounds (tables +
    // types) and the call/has-method edges. cytoscape-dagre includes any
    // child nodes if we don't scope, which scatters the layout because the
    // children have no edges between them. Scoping with eles: keeps dagre
    // focused on the inter-function structure, giving us the LR-pointing,
    // toposorted DAG the user wants. Children are positioned manually below.
    // - 'network-simplex' ranker produces tighter columns than longest-path
    //   when the call graph has good signal (most workspaces do).
    // Two-zone layout:
    //   1. Connected zone: any table/type that has an in-file call edge
    //      (incoming or outgoing) gets dagre LR — toposorted DAG.
    //   2. Isolated zone: tables with no call edges to any other in-file
    //      function. dagre would otherwise stack them in column 0, which
    //      gives a useless vertical wall. We grid-arrange them BELOW the
    //      dagre output so they're easy to scan but don't crowd the DAG.
    const allParents = cy.nodes('node[role = "table"], node[role = "type"]');
    const callEdges = cy.edges('edge[kind = "calls"], edge[kind = "has-method"]');
    const connectedIds = new Set();
    callEdges.forEach((e) => {
      connectedIds.add(e.data('source'));
      connectedIds.add(e.data('target'));
    });
    const connected = allParents.filter((n) => connectedIds.has(n.id()));
    const isolated  = allParents.filter((n) => !connectedIds.has(n.id()));

    if (connected.length > 0) {
      // Manual LR DAG layout. cytoscape-dagre interacts unreliably with
      // compound nodes — even with eles restricted to parents, the compound
      // autosize confuses dagre into single-column outputs. This is a
      // deterministic longest-path layering instead.
      const COL_SEP = 80;
      const ROW_SEP = 30;
      const succ = new Map();  // id → Set<id>
      const pred = new Map();
      connected.forEach((n) => { succ.set(n.id(), new Set()); pred.set(n.id(), new Set()); });
      callEdges.forEach((e) => {
        const s = e.data('source'), t = e.data('target');
        if (succ.has(s) && pred.has(t)) {
          succ.get(s).add(t);
          pred.get(t).add(s);
        }
      });
      const rank = new Map();
      // Cycle-safe longest-path: DFS from each node, memoizing.
      function rankOf(id, stack) {
        if (rank.has(id)) return rank.get(id);
        if (stack.has(id)) return 0;  // break the cycle
        stack.add(id);
        let best = 0;
        for (const p of pred.get(id)) best = Math.max(best, rankOf(p, stack) + 1);
        stack.delete(id);
        rank.set(id, best);
        return best;
      }
      connected.forEach((n) => rankOf(n.id(), new Set()));
      const byRank = new Map();
      for (const [id, r] of rank.entries()) {
        if (!byRank.has(r)) byRank.set(r, []);
        byRank.get(r).push(id);
      }
      const sortedRanks = [...byRank.keys()].sort((a, b) => a - b);
      let xCursor = 0;
      for (const r of sortedRanks) {
        const ids = byRank.get(r);
        // Sort within rank by average predecessor rank-y (barycenter) to keep
        // edges short — first rank has no preds so we leave declaration order.
        let maxW = 0;
        for (const id of ids) {
          maxW = Math.max(maxW, cy.getElementById(id).width());
        }
        let yCursor = 0;
        for (const id of ids) {
          const node = cy.getElementById(id);
          const h = node.height();
          node.position({ x: xCursor + maxW / 2, y: yCursor + h / 2 });
          yCursor += h + ROW_SEP;
        }
        xCursor += maxW + COL_SEP;
      }
    }

    // Stack the connected zone's children first so we can measure its bbox.
    for (const parentId of childIdsByParent.keys()) {
      if (connectedIds.has(parentId)) restackParentChildren(parentId);
    }

    if (isolated.length > 0) {
      // Compute the connected zone's bbox so we can place isolated nodes
      // BELOW it without overlap.
      let bottomY = 0, leftX = 0;
      if (connected.length > 0) {
        const bb = connected.boundingBox({ includeOverlays: false });
        bottomY = bb.y2 + 80;  // gap below
        leftX = bb.x1;
      } else {
        // Empty connected zone: anchor isolated grid at origin.
        bottomY = 0;
        leftX = 0;
      }
      // Grid layout: NODE_WIDTH-wide columns, table-height-aware rows.
      // Pick column count from container width so they wrap nicely. cy.width()
      // can be 0 or tiny the first time the panel renders (canvas not measured
      // yet), which collapses the grid to 1 column — i.e. a vertical stack of
      // every table. Fall back to a sqrt(N) column count so the grid is at
      // least square-ish in that case.
      const cyW = cy.width();
      const colW = NODE_WIDTH + 30;
      let cols = cyW > colW ? Math.floor((cyW - 30) / colW) : 0;
      if (cols < 2) cols = Math.max(2, Math.ceil(Math.sqrt(isolated.length)));
      isolated.forEach((node, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        // Tall rows because tables vary; use the max minHeight as a safe pitch.
        const rowH = (node.data('minHeight') || 120) + 30;
        node.position({
          x: leftX + col * colW + NODE_WIDTH / 2,
          y: bottomY + row * rowH + rowH / 2,
        });
      });
      // Now stack the isolated tables' children.
      for (const parentId of childIdsByParent.keys()) {
        if (!connectedIds.has(parentId)) restackParentChildren(parentId);
      }
    }

    // Apply saved positions (parents only), then re-stack their children so
    // they follow.
    const saved = msg.savedPositions || {};
    if (Object.keys(saved).length > 0) {
      cy.batch(() => {
        for (const id of Object.keys(saved)) {
          const n = cy.getElementById(id);
          if (!n || !n.length) continue;
          const r = n.data('role');
          if (r === 'table' || r === 'type') n.position(saved[id]);
        }
      });
      for (const parentId of childIdsByParent.keys()) restackParentChildren(parentId);
    }
    // Auto-fit only on the FIRST map for a given file (or after Reset
    // Layout). Subsequent rebuilds — text edits, hide toggles, hidden-section
    // toggles, panel reveals — preserve the user's pan/zoom.
    if (suppressFit) {
      suppressFit = false;
    } else if (hasFittedForFile !== msg.file) {
      cy.fit(undefined, 30);
      hasFittedForFile = msg.file;
    }

    paintStat('s-parse', msg.perf.parseMs);
    paintStat('s-extract', msg.perf.extractMs);
    const renderMs = performance.now() - recvT;
    paintStat('s-render', renderMs);
    paintStat('s-total', msg.perf.extensionTotalMs + renderMs);
  });

  // Tell the extension we're ready.
  vscode.postMessage({ kind: 'ready' });
</script>
</body></html>`;
}
