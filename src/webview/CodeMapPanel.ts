// CodeMapPanel — the PoC: a side panel that auto-rebuilds a file map every
// time the active editor changes. Header shows full latency breakdown:
//
//   parse · extract · post · render · TOTAL
//
// Goal of this file: prove (or disprove) that tree-sitter is fast enough to
// power a "graph that follows your cursor" UX. Nothing more.

import * as vscode from 'vscode';
import { buildFileMap } from '../graph/tsFileMap.js';
import { nonce as makeNonce } from './html.js';
import { log } from '../log.js';

export class CodeMapPanel {
  private static current: CodeMapPanel | undefined;

  static showOrCreate(extensionUri: vscode.Uri): void {
    if (CodeMapPanel.current) {
      CodeMapPanel.current.panel.reveal(vscode.ViewColumn.Beside, true);
      void CodeMapPanel.current.refresh();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'jarbibi.codeMap',
      'Jarbibi: Code Map (PoC)',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources')] },
    );
    CodeMapPanel.current = new CodeMapPanel(panel, extensionUri);
  }

  private readonly disposables: vscode.Disposable[] = [];
  private currentUri: vscode.Uri | undefined;
  /** Debounce: drop refresh requests if one is in flight. */
  private inFlight = false;
  /** Coalescing: if a request arrived while one was running, queue exactly one rerun. */
  private queued = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    _extensionUri: vscode.Uri,  // reserved for future localResourceRoots access
  ) {
    this.renderShell();
    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m)),
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed && isRealSourceFile(ed.document)) this.refresh();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (!isRealSourceFile(e.document)) return;
        if (e.document.uri.toString() === this.currentUri?.toString()) this.refresh();
      }),
    );
    // Don't refresh yet — wait for the webview to post 'ready'. Otherwise the
    // first postMessage races the CDN scripts loading and gets dropped.
    log('codemap', 'panel created; waiting for webview ready');
  }

  private async refresh(): Promise<void> {
    if (this.inFlight) { this.queued = true; return; }
    this.inFlight = true;
    try {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        log('codemap', 'refresh: no active editor; skipping');
        this.panel.webview.postMessage({
          kind: 'status',
          message: 'No active editor. Focus a source file to populate the code map.',
        });
        return;
      }
      this.currentUri = editor.document.uri;
      log('codemap', `refresh: ${editor.document.uri.path} (${editor.document.languageId}, ${editor.document.lineCount} lines)`);

      const totalT0 = performance.now();
      let fileMap;
      try {
        fileMap = await buildFileMap(editor.document);
      } catch (e) {
        log('codemap', 'buildFileMap THREW:', e);
        this.panel.webview.postMessage({
          kind: 'error',
          message: 'tree-sitter failed: ' + (e instanceof Error ? e.message : String(e)),
          file: editor.document.uri.path,
        });
        return;
      }
      const builtAt = performance.now();
      if (!fileMap) {
        log('codemap', `language "${editor.document.languageId}" not supported by tree-sitter`);
        this.panel.webview.postMessage({
          kind: 'unsupported',
          languageId: editor.document.languageId,
          file: editor.document.uri.path,
        });
        return;
      }
      log('codemap', `built: nodes=${fileMap.nodes.length} edges=${fileMap.edges.length} parse=${fileMap.perf.parseMs.toFixed(1)}ms extract=${fileMap.perf.extractMs.toFixed(1)}ms total=${(builtAt - totalT0).toFixed(1)}ms`);
      const payload = {
        kind: 'map' as const,
        file: editor.document.uri.path,
        languageId: fileMap.languageId,
        nodes: fileMap.nodes.map((n) => ({
          id: n.id, label: n.label, kind: n.kind,
          ownerId: n.ownerId, fieldCount: n.fieldCount,
          range: rangeToJson(n.range),
        })),
        edges: fileMap.edges,
        perf: {
          parseMs: fileMap.perf.parseMs,
          extractMs: fileMap.perf.extractMs,
          buildTotalMs: builtAt - totalT0,
          extensionTotalMs: 0,
        },
      };
      payload.perf.extensionTotalMs = performance.now() - totalT0;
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
      log('codemap', 'webview reported ready; triggering first refresh');
      void this.refresh();
      return;
    }
    if (msg?.kind === 'webviewError') {
      log('codemap', 'WEBVIEW JS ERROR:', msg.message, msg.stack);
      return;
    }
    if (msg?.kind === 'reveal' && typeof msg.nodeId === 'string') {
      // Look up in the most-recent file map; for the PoC we re-extract because
      // we didn't keep the structure around.
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const fm = await buildFileMap(editor.document);
      const node = fm?.nodes.find((n) => n.id === msg.nodeId);
      if (!node) return;
      const doc = await vscode.workspace.openTextDocument(editor.document.uri);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One, selection: node.range, preview: false,
      });
    }
  }

  private renderShell(): void {
    this.panel.webview.html = buildShellHtml(this.panel.webview.cspSource, makeNonce());
  }

  private dispose(): void {
    while (this.disposables.length) this.disposables.pop()?.dispose();
    CodeMapPanel.current = undefined;
  }
}

function rangeToJson(r: vscode.Range): { sl: number; sc: number; el: number; ec: number } {
  return { sl: r.start.line, sc: r.start.character, el: r.end.line, ec: r.end.character };
}

/**
 * Filter out non-source documents — Output panel, Debug Console, SCM input,
 * search results, walkthroughs, etc. all show up as "editors" but their URIs
 * use schemes other than `file:` (or `vscode-remote:` for remote workspaces).
 *
 * Without this, opening the Output channel to read jarbibi's own logs causes
 * an infinite loop: refresh logs → log append fires onDidChangeTextDocument
 * on the output URI → refresh triggers → ...
 */
function isRealSourceFile(doc: vscode.TextDocument): boolean {
  const scheme = doc.uri.scheme;
  return scheme === 'file' || scheme === 'vscode-remote' || scheme === 'vscode-vfs';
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
  }
  html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--fg);
    font-family: var(--vscode-font-family, -apple-system, sans-serif); overflow: hidden; }
  #perf { padding: 6px 10px; border-bottom: 1px solid var(--border);
    font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted);
    display: flex; gap: 14px; align-items: baseline; }
  #perf .file { color: var(--fg); flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #perf .stat { white-space: nowrap; }
  #perf .stat .v { color: var(--accent); }
  #perf .stat.slow .v { color: var(--bad); }
  #perf .stat.fast .v { color: var(--good); }
  #cy { width: 100%; height: calc(100vh - 28px); }
  #unsupp { padding: 20px; color: var(--muted); font-size: 13px; }
  body.panning, body.panning #cy { cursor: grabbing !important; }
</style>
</head><body>
<div id="perf">
  <span class="file" id="file">—</span>
  <span class="stat" id="s-parse">parse <span class="v">—</span></span>
  <span class="stat" id="s-extract">extract <span class="v">—</span></span>
  <span class="stat" id="s-post">post <span class="v">—</span></span>
  <span class="stat" id="s-render">render <span class="v">—</span></span>
  <span class="stat" id="s-total">TOTAL <span class="v">—</span></span>
</div>
<div id="cy"></div>
<div id="unsupp" style="display:none;"></div>

<script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/cytoscape@3.30.2/dist/cytoscape.min.js"></script>
<script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/dagre@0.8.5/dist/dagre.min.js"></script>
<script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/cytoscape-dagre@2.5.0/cytoscape-dagre.js"></script>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  // Catch any uncaught JS error in the webview and forward to the extension log.
  window.addEventListener('error', (e) => {
    try { vscode.postMessage({ kind: 'webviewError', message: e.message, stack: (e.error && e.error.stack) || '' }); } catch {}
  });
  window.addEventListener('unhandledrejection', (e) => {
    try { vscode.postMessage({ kind: 'webviewError', message: 'unhandled rejection: ' + ((e.reason && e.reason.message) || e.reason), stack: ((e.reason && e.reason.stack) || '') }); } catch {}
  });
  // Sanity: confirm Cytoscape actually loaded.
  if (typeof cytoscape !== 'function') {
    document.getElementById('cy').style.display = 'none';
    const u = document.getElementById('unsupp');
    u.style.display = 'block';
    u.style.color = '#f85149';
    u.textContent = 'Cytoscape did not load. CSP may be blocking https://cdn.jsdelivr.net.';
    vscode.postMessage({ kind: 'webviewError', message: 'cytoscape global undefined after script load' });
  }
  if (window.cytoscapeDagre) cytoscape.use(window.cytoscapeDagre);

  const cy = cytoscape({
    container: document.getElementById('cy'),
    elements: [],
    style: [
      { selector: 'node', style: {
          'shape': 'round-rectangle', 'background-color': '#1c2128',
          'border-color': '#484f58', 'border-width': 1,
          'label': 'data(label)', 'color': '#e6edf3', 'font-size': 12,
          'font-family': 'ui-monospace, monospace',
          'text-valign': 'center', 'text-halign': 'center',
          'padding': 10, 'width': 'label', 'height': 'label',
      } },
      { selector: 'node[kind = "type"]', style: {
          'background-color': '#1e40af', 'border-color': '#3b82f6',
          'color': '#ffffff', 'font-weight': 'bold',
          'shape': 'round-rectangle', 'padding': 12,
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
    // Same custom input scheme as the call-graph view (src/webview/html.ts).
    // L-click node → reveal · R-drag → pan (grabbing cursor) · wheel → pan ↕ ·
    // shift+wheel → pan ↔ · cmd/ctrl+wheel → zoom anchored to cursor.
    userPanningEnabled: false,
    userZoomingEnabled: false,
    boxSelectionEnabled: false,
  });

  cy.on('tap', 'node', (e) => {
    vscode.postMessage({ kind: 'reveal', nodeId: e.target.id() });
  });

  // ─── Custom input controls (mirror src/webview/html.ts) ───
  const container = cy.container();

  // Suppress browser context menu so right-drag pan works cleanly.
  container.addEventListener('contextmenu', (e) => e.preventDefault());

  // Wheel: plain = pan ↕, shift = pan ↔, cmd/ctrl = zoom at cursor.
  container.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) {
      const cRect = container.getBoundingClientRect();
      const rPos = { x: e.clientX - cRect.left, y: e.clientY - cRect.top };
      const step = Math.exp(-e.deltaY * 0.0015);
      const newZoom = Math.max(0.05, Math.min(8, cy.zoom() * step));
      cy.zoom({ level: newZoom, renderedPosition: rPos });
    } else if (e.shiftKey) {
      const dx = e.deltaX !== 0 ? e.deltaX : e.deltaY;
      cy.panBy({ x: -dx, y: 0 });
    } else {
      cy.panBy({ x: -e.deltaX, y: -e.deltaY });
    }
  }, { passive: false });

  // Right-mouse drag → pan.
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
    if (rightPan && e.button === 2) {
      rightPan = null;
      document.body.classList.remove('panning');
    }
  });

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

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.kind === 'unsupported') {
      document.getElementById('cy').style.display = 'none';
      const u = document.getElementById('unsupp');
      u.style.display = 'block';
      u.textContent = 'Tree-sitter has no grammar for "' + msg.languageId + '". '
        + 'Code map will reactivate when you focus a supported file (rust / ts / tsx / js / py / go).';
      document.getElementById('file').textContent = msg.file;
      paintStat('s-parse', null); paintStat('s-extract', null);
      paintStat('s-post', null); paintStat('s-render', null); paintStat('s-total', null);
      return;
    }
    if (msg.kind === 'error') {
      document.getElementById('cy').style.display = 'none';
      const u = document.getElementById('unsupp');
      u.style.display = 'block';
      u.style.color = '#f85149';
      u.textContent = 'Error: ' + msg.message + ' — open the Jarbibi output channel for full logs.';
      document.getElementById('file').textContent = msg.file || '';
      paintStat('s-parse', null); paintStat('s-extract', null);
      paintStat('s-post', null); paintStat('s-render', null); paintStat('s-total', null);
      return;
    }
    if (msg.kind === 'status') {
      document.getElementById('cy').style.display = 'none';
      const u = document.getElementById('unsupp');
      u.style.display = 'block';
      u.style.color = '';
      u.textContent = msg.message;
      paintStat('s-parse', null); paintStat('s-extract', null);
      paintStat('s-post', null); paintStat('s-render', null); paintStat('s-total', null);
      return;
    }
    if (msg.kind !== 'map') return;

    document.getElementById('cy').style.display = '';
    document.getElementById('unsupp').style.display = 'none';
    document.getElementById('file').textContent = msg.file;

    const recvT = performance.now();

    // Build Cytoscape elements
    const elements = [];
    for (const n of msg.nodes) {
      const label = n.kind === 'type' && n.fieldCount
        ? n.label + ' (' + n.fieldCount + ')'
        : n.label;
      elements.push({ data: { id: n.id, label, kind: n.kind, ownerId: n.ownerId ?? null } });
    }
    let edgeId = 0;
    for (const e of msg.edges) {
      elements.push({ data: { id: 'e' + (edgeId++), source: e.from, target: e.to, kind: e.kind } });
    }

    cy.elements().remove();
    cy.add(elements);
    cy.layout({ name: 'dagre', rankDir: 'LR', nodeSep: 30, rankSep: 70 }).run();
    cy.fit(undefined, 30);

    const renderEndT = performance.now();
    const renderMs = renderEndT - recvT;

    paintStat('s-parse', msg.perf.parseMs);
    paintStat('s-extract', msg.perf.extractMs);
    paintStat('s-post', null);   // we can't actually measure post-time from inside the webview,
                                 // see comment below.
    paintStat('s-render', renderMs);
    paintStat('s-total', msg.perf.extensionTotalMs + renderMs);
    // Note on 'post' timing: VS Code's postMessage roundtrip is opaque from
    // the extension host without a request/response correlation. For the PoC
    // we hide it from the UI; if it ever becomes the bottleneck we can add a
    // round-trip ack timing.
  });

  // Tell the extension we're listening. The 'ready' handshake exists because
  // the first refresh() ran during constructor — before the webview script
  // even started — and its postMessage was silently dropped by VS Code.
  vscode.postMessage({ kind: 'ready' });
</script>
</body></html>`;
}
