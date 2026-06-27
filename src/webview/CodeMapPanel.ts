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
  private pendingHighlight: { line: number; character: number; uri: string } | null = null;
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
      // Active editor changed → rebuild against the new file.
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed && isRealSourceFile(ed.document)) void this.refresh();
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
        this.scheduleHighlight(e.textEditor.document.uri, e.selections[0].active);
      }),
      // Hover provider: every time VS Code shows a hover popup in any supported
      // language, we get the cursor position. We never return a hover — we just
      // forward the position to the panel for highlighting.
      vscode.languages.registerHoverProvider(
        ['rust', 'typescript', 'typescriptreact', 'javascript', 'python', 'go'],
        {
          provideHover: (doc, pos) => {
            if (doc.uri.toString() === this.currentUri?.toString()) {
              this.scheduleHighlight(doc.uri, pos);
            }
            return null;
          },
        },
      ),
    );
    log('codemap', 'panel created; waiting for webview ready');
  }

  /** Coalesce rapid cursor moves to one highlight per 30ms. */
  private scheduleHighlight(uri: vscode.Uri, pos: vscode.Position): void {
    this.pendingHighlight = { line: pos.line, character: pos.character, uri: uri.toString() };
    if (this.highlightTimer) return;
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null;
      if (!this.pendingHighlight) return;
      this.emitHighlight();
    }, 30);
  }

  private emitHighlight(): void {
    if (!this.pendingHighlight || !this.lastFileMap || !this.webviewReady) return;
    const { line, character } = this.pendingHighlight;
    // Find the deepest function node whose bodyRange contains the position.
    let match: FileMapNode | undefined;
    for (const n of this.lastFileMap.nodes) {
      if (!n.bodyRange) continue;
      if (!n.bodyRange.contains(new vscode.Position(line, character))) continue;
      // Prefer the deepest (smallest) match.
      if (!match || rangeArea(n.bodyRange) < rangeArea(match.bodyRange!)) match = n;
    }
    void this.panel.webview.postMessage({
      kind: 'highlight',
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
        edges: fileMap.edges,
        savedPositions,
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
</div>
<div id="layout">
  <div id="cy"></div>
  <aside id="detail"><div class="placeholder">Click or hover a function to see its locals and external calls.</div></aside>
</div>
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
  const cy = cytoscape({
    container: document.getElementById('cy'),
    elements: [],
    style: [
      { selector: 'node', style: {
          'shape': 'round-rectangle',
          'background-color': '#1c2128',
          'border-color': '#484f58', 'border-width': 1,
          'color': '#e6edf3', 'font-size': 11,
          'font-family': 'ui-monospace, monospace',
          'text-valign': 'center', 'text-halign': 'center',
          'text-wrap': 'wrap', 'text-max-width': 320,
          'padding': 6,
          'width': 220,
          'height': 'data(heightPx)',
          'label': 'data(displayLabel)',
      } },
      { selector: 'node[kind = "type"]', style: {
          'background-color': '#1e40af', 'border-color': '#3b82f6',
          'color': '#ffffff', 'font-weight': 'bold',
      } },
      { selector: 'node.hl', style: {
          'border-color': '#f0883e', 'border-width': 3,
      } },
      { selector: 'edge', style: {
          'width': 1.4, 'line-color': '#484f58',
          'target-arrow-color': '#484f58', 'target-arrow-shape': 'triangle',
          'curve-style': 'straight', 'arrow-scale': 0.9,
      } },
      { selector: 'edge[kind = "has-method"]', style: {
          'line-color': '#3b82f6', 'target-arrow-color': '#3b82f6',
          'line-style': 'dashed',
      } },
    ],
    wheelSensitivity: 0.3,
    userPanningEnabled: false,
    userZoomingEnabled: false,
    boxSelectionEnabled: false,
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

  // ─────────── node click → reveal ───────────
  cy.on('tap', 'node', (e) => {
    vscode.postMessage({ kind: 'reveal', nodeId: e.target.id() });
    showDetailFor(e.target.id());
  });

  // ─────────── drag persistence ───────────
  cy.on('dragfree', 'node', (e) => {
    const n = e.target;
    vscode.postMessage({ kind: 'savePosition', nodeId: n.id(), position: n.position() });
  });

  // ─────────── toolbar ───────────
  document.getElementById('btn-fit').addEventListener('click', () => cy.fit(undefined, 30));
  document.getElementById('btn-reset').addEventListener('click', () => {
    vscode.postMessage({ kind: 'resetLayout' });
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

  // ─────────── most recent file map for detail-strip rendering ───────────
  let currentNodes = [];

  function clampLoc(loc) {
    const px = 30 + (loc || 1) * 4;     // baseline 30 + 4px per LOC
    return Math.max(30, Math.min(280, px));
  }
  function buildNodeLabel(n) {
    if (n.kind === 'type') {
      return n.label + (n.fieldCount ? ' (' + n.fieldCount + ')' : '');
    }
    // Method / function: name on top, signature underneath.
    const head = n.label + (n.signature ? n.signature : '()');
    const locLine = n.loc ? '  ' + n.loc + ' LOC' : '';
    return head + locLine;
  }

  function showDetailFor(nodeId) {
    const n = currentNodes.find((x) => x.id === nodeId);
    const d = document.getElementById('detail');
    if (!n || n.kind === 'type') {
      d.innerHTML = '<div class="placeholder">Select or hover a function to see its locals and external calls.</div>';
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
    }

    if (n.externals && n.externals.length > 0) {
      // Sort groups by receiver kind (self / this first, then types, then unknown)
      const order = { 'self': 1, 'self-field': 2, 'this': 3, 'this-field': 4, 'type': 5, 'variable': 6, 'free': 7, 'unknown': 8 };
      const sorted = n.externals.slice().sort((a, b) =>
        (order[a.receiverKind] || 99) - (order[b.receiverKind] || 99));
      for (const g of sorted) {
        const receiverLabel = g.receiver || (g.receiverKind === 'free' ? '<free>' : '<unknown>');
        html += '<div class="group externals">';
        html += '<div class="head"><span class="recv">' + escapeText(receiverLabel) + '</span> <span class="kind">' + escapeText(g.receiverKind) + '</span></div>';
        for (const c of g.calls) {
          html += '<div class="item" data-range="' + JSON.stringify(c.range).replace(/"/g, '&quot;') + '">' + escapeText(c.name) + '()</div>';
        }
        html += '</div>';
      }
    }

    if ((!n.locals || n.locals.length === 0) && (!n.externals || n.externals.length === 0)) {
      html += '<div class="placeholder">No locals or external calls extracted.</div>';
    }

    d.innerHTML = html;
    // Click handlers on items → reveal that range in the editor.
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
      cy.nodes().removeClass('hl');
      if (msg.nodeId) {
        const n = cy.getElementById(msg.nodeId);
        if (n && n.length) {
          n.addClass('hl');
          showDetailFor(msg.nodeId);
        }
      }
      return;
    }
    if (msg.kind === 'doRelayout') {
      cy.layout({ name: 'dagre', rankDir: 'LR', nodeSep: 30, rankSep: 80 }).run();
      cy.fit(undefined, 30);
      return;
    }
    if (msg.kind !== 'map') return;

    document.getElementById('cy').style.display = '';
    document.getElementById('detail').style.display = '';
    document.getElementById('unsupp').style.display = 'none';
    document.getElementById('file').textContent = msg.file;

    const recvT = performance.now();
    currentNodes = msg.nodes;

    const elements = [];
    for (const n of msg.nodes) {
      elements.push({
        data: {
          id: n.id,
          kind: n.kind,
          displayLabel: buildNodeLabel(n),
          heightPx: n.kind === 'type' ? 40 : clampLoc(n.loc),
        },
      });
    }
    let eid = 0;
    for (const e of msg.edges) {
      elements.push({ data: { id: 'e' + (eid++), source: e.from, target: e.to, kind: e.kind } });
    }

    cy.elements().remove();
    cy.add(elements);
    cy.layout({ name: 'dagre', rankDir: 'LR', nodeSep: 30, rankSep: 80 }).run();

    // Apply saved positions over the dagre output.
    const saved = msg.savedPositions || {};
    if (Object.keys(saved).length > 0) {
      cy.batch(() => {
        for (const id of Object.keys(saved)) {
          const n = cy.getElementById(id);
          if (n && n.length) n.position(saved[id]);
        }
      });
    }
    cy.fit(undefined, 30);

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
