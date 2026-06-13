// Webview HTML template. Hosts Cytoscape.js + cytoscape-dagre and a small
// bridge to the extension host:
//   - tap on node → postMessage { kind: 'reveal', nodeId }
//   - dragfree on node → postMessage { kind: 'savePosition', nodeId, position }
//
// Cytoscape is loaded from CDN. For air-gapped remote workspaces we'll
// vendor the bundle to resources/ later.

export interface WebviewContentArgs {
  cspSource: string;
  nonce: string;
  elementsJson: string;            // pre-serialized Cytoscape elements
  stylesheetJson: string;          // pre-serialized stylesheet array
  savedPositionsJson: string;      // pre-serialized Record<nodeId, {x, y}>
  title: string;
  notes: string[];
}

export function buildWebviewHtml(args: WebviewContentArgs): string {
  const notesHtml = args.notes.length
    ? `<div class="notes">${args.notes.map(escapeHtml).map((n) => `<div>· ${n}</div>`).join('')}</div>`
    : '';

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="
  default-src 'none';
  style-src ${args.cspSource} 'unsafe-inline';
  script-src 'nonce-${args.nonce}' https://cdn.jsdelivr.net;
  font-src ${args.cspSource} data:;
  img-src ${args.cspSource} data:;
" />
<title>${escapeHtml(args.title)}</title>
<style>
  :root {
    --bg: var(--vscode-editor-background, #0d1117);
    --fg: var(--vscode-editor-foreground, #e6edf3);
    --muted: var(--vscode-descriptionForeground, #8b949e);
    --border: var(--vscode-panel-border, #30363d);
    --accent: var(--vscode-focusBorder, #58a6ff);
  }
  html, body { height: 100%; margin: 0; padding: 0; background: var(--bg); color: var(--fg);
    font-family: var(--vscode-font-family, -apple-system, sans-serif); overflow: hidden; }
  header { padding: 6px 14px; border-bottom: 1px solid var(--border); display: flex; align-items: baseline;
    gap: 12px; flex-wrap: wrap; }
  header h1 { font-size: 12px; font-weight: 600; margin: 0; }
  header .meta { font-size: 11px; color: var(--muted); }
  header .actions { margin-left: auto; display: flex; gap: 8px; }
  .btn { background: transparent; border: 1px solid var(--border); color: var(--fg); padding: 2px 8px;
    border-radius: 3px; cursor: pointer; font-size: 11px; font-family: inherit; }
  .btn:hover { background: var(--border); }
  .notes { padding: 4px 14px; font-size: 11px; color: var(--muted); border-bottom: 1px solid var(--border); }
  #cy { width: 100%; height: calc(100vh - 32px); }
  .err { padding: 14px; color: #f85149; font-family: var(--vscode-editor-font-family, monospace); }
  /* Floating peek-style tooltip on node hover. */
  #peek {
    position: fixed; pointer-events: none; display: none;
    background: var(--vscode-editorHoverWidget-background, #1c2128);
    border: 1px solid var(--vscode-editorHoverWidget-border, #484f58);
    border-radius: 4px; max-width: 720px; min-width: 340px;
    box-shadow: 0 6px 24px rgba(0,0,0,0.5);
    z-index: 100; padding: 6px 0; font-size: 12px;
  }
  #peek .peek-header {
    padding: 4px 10px 6px; color: var(--muted); font-size: 11px;
    font-family: var(--vscode-editor-font-family, ui-monospace, monospace);
    border-bottom: 1px solid var(--border);
  }
  #peek pre {
    margin: 0; padding: 6px 10px;
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace);
    font-size: 12px; line-height: 1.4;
    color: var(--vscode-editor-foreground, #e6edf3);
    white-space: pre; overflow-x: auto;
  }
  #peek .loading { padding: 8px 10px; color: var(--muted); font-style: italic; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(args.title)}</h1>
  <span class="meta">click any node → reveal call site · scroll to zoom · drag background to pan · drag a node to reposition</span>
  <span class="actions">
    <button class="btn" id="btn-reset-layout" title="Re-layout the graph using dagre and clear saved positions">Reset layout</button>
    <button class="btn" id="btn-fit" title="Fit graph to viewport">Fit</button>
  </span>
</header>
${notesHtml}
<div id="cy"></div>
<div id="peek" role="tooltip"></div>

<script nonce="${args.nonce}" src="https://cdn.jsdelivr.net/npm/cytoscape@3.30.2/dist/cytoscape.min.js"></script>
<script nonce="${args.nonce}" src="https://cdn.jsdelivr.net/npm/dagre@0.8.5/dist/dagre.min.js"></script>
<script nonce="${args.nonce}" src="https://cdn.jsdelivr.net/npm/cytoscape-dagre@2.5.0/cytoscape-dagre.js"></script>
<script nonce="${args.nonce}">
  const vscode = acquireVsCodeApi();
  const elements = ${args.elementsJson};
  const stylesheet = ${args.stylesheetJson};
  const savedPositions = ${args.savedPositionsJson};

  cytoscape.use(window.cytoscapeDagre);

  // If we have ANY saved positions, use 'preset' layout so the saved ones stick.
  // Nodes without a saved position get their preset position from the dagre run
  // we do first.
  const hasSaved = Object.keys(savedPositions).length > 0;

  const cy = cytoscape({
    container: document.getElementById('cy'),
    elements: elements,
    style: stylesheet,
    layout: { name: 'dagre', rankDir: 'LR', nodeSep: 40, rankSep: 90, edgeSep: 20 },
    wheelSensitivity: 0.3,
  });

  // Apply saved positions over the dagre output.
  if (hasSaved) {
    cy.batch(() => {
      for (const node of cy.nodes()) {
        const saved = savedPositions[node.id()];
        if (saved) node.position(saved);
      }
    });
    // Re-fit to keep the graph in view after position overrides.
    cy.fit(undefined, 30);
  }

  // Click on a node → reveal in editor (extension picks call site if available).
  cy.on('tap', 'node', (e) => {
    vscode.postMessage({ kind: 'reveal', nodeId: e.target.id() });
  });

  // Click on an edge → navigate to the FAR end from where the user clicked.
  // Tapping near the source jumps to the target; near the target jumps to the
  // source. Extension picks which side wins based on the distances we send.
  cy.on('tap', 'edge', (e) => {
    const edge = e.target;
    const clickPos = e.position;
    const sourcePos = edge.source().position();
    const targetPos = edge.target().position();
    const dx1 = clickPos.x - sourcePos.x, dy1 = clickPos.y - sourcePos.y;
    const dx2 = clickPos.x - targetPos.x, dy2 = clickPos.y - targetPos.y;
    vscode.postMessage({
      kind: 'revealEdge',
      edgeId: edge.id(),
      distToSource: Math.hypot(dx1, dy1),
      distToTarget: Math.hypot(dx2, dy2),
    });
  });

  // Drag finished → persist position
  cy.on('dragfree', 'node', (e) => {
    const n = e.target;
    vscode.postMessage({ kind: 'savePosition', nodeId: n.id(), position: n.position() });
  });

  // ───────── hover peek tooltip ─────────
  const peek = document.getElementById('peek');
  let hoverTimer = null;
  let currentHoverId = null;
  const previewCache = new Map();   // nodeId → { text, header }

  function positionPeek(renderedPos) {
    // Place tooltip to the right of the node, falling back to left if out of viewport.
    const margin = 14;
    const rect = peek.getBoundingClientRect();
    let x = renderedPos.x + 18;
    let y = renderedPos.y + 18;
    if (x + rect.width + margin > window.innerWidth) x = renderedPos.x - rect.width - 18;
    if (y + rect.height + margin > window.innerHeight) y = window.innerHeight - rect.height - margin;
    if (x < margin) x = margin;
    if (y < margin) y = margin;
    peek.style.left = x + 'px';
    peek.style.top = y + 'px';
  }

  function showPeekFor(nodeId, renderedPos) {
    const cached = previewCache.get(nodeId);
    if (cached) {
      peek.innerHTML = '<div class="peek-header">' + escapeText(cached.header || '') + '</div>'
        + '<pre>' + escapeText(cached.text || '') + '</pre>';
    } else {
      peek.innerHTML = '<div class="loading">Loading preview…</div>';
      vscode.postMessage({ kind: 'previewRequest', nodeId: nodeId });
    }
    peek.style.display = 'block';
    positionPeek(renderedPos);
  }

  cy.on('mouseover', 'node', (e) => {
    const node = e.target;
    currentHoverId = node.id();
    if (hoverTimer) clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      if (currentHoverId === node.id()) showPeekFor(node.id(), e.renderedPosition);
    }, 280);
  });

  cy.on('mouseout', 'node', () => {
    currentHoverId = null;
    if (hoverTimer) clearTimeout(hoverTimer);
    peek.style.display = 'none';
  });

  function escapeText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  document.getElementById('btn-reset-layout').addEventListener('click', () => {
    vscode.postMessage({ kind: 'resetLayout' });
    cy.layout({ name: 'dagre', rankDir: 'LR', nodeSep: 40, rankSep: 90, edgeSep: 20 }).run();
  });

  document.getElementById('btn-fit').addEventListener('click', () => cy.fit(undefined, 30));

  // Listen for preview responses + highlight events from the extension host.
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.kind === 'previewResponse' && msg.nodeId && msg.ok) {
      previewCache.set(msg.nodeId, { text: msg.text, header: msg.header });
      if (currentHoverId === msg.nodeId && peek.style.display === 'block') {
        peek.innerHTML = '<div class="peek-header">' + escapeText(msg.header || '') + '</div>'
          + '<pre>' + escapeText(msg.text || '') + '</pre>';
      }
    } else if (msg.kind === 'highlight' && msg.nodeId) {
      const n = cy.getElementById(msg.nodeId);
      if (n && n.length) { cy.elements().unselect(); n.select(); cy.center(n); }
    }
  });
</script>
</body>
</html>`;
}

export function nonce(): string {
  let s = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
