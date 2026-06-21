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
  /* Selection rect for left-click rubber-band */
  #select-rect {
    position: fixed; pointer-events: none;
    border: 1px solid var(--vscode-focusBorder, #58a6ff);
    background: rgba(88, 166, 255, 0.15);
    z-index: 60; display: none;
  }
  /* Cursors */
  body.panning, body.panning #cy { cursor: grabbing !important; }
  #cy canvas { cursor: default; }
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
  /* Click-debug overlay (toggled via "Debug" button). */
  #debug-marker, #debug-target {
    position: absolute; pointer-events: none; width: 18px; height: 18px;
    border-radius: 50%; z-index: 200; display: none;
    transform: translate(-50%, -50%);
  }
  #debug-marker { background: rgba(248, 81, 73, 0.65); border: 2px solid #f85149; }
  #debug-target { background: rgba(63, 185, 80, 0.50); border: 2px solid #3fb950; }
  #debug-stats {
    position: fixed; bottom: 8px; left: 8px; z-index: 200;
    background: var(--bg); border: 1px solid var(--border); padding: 6px 10px;
    border-radius: 4px; font-family: ui-monospace, monospace; font-size: 11px;
    display: none; max-width: 60vw; line-height: 1.45;
  }
  .btn.dbg-on { color: #f0883e; border-color: #f0883e; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(args.title)}</h1>
  <span class="meta">L-click node → reveal · shift+L-drag bg → select · R-drag → pan · wheel → pan ↕ · shift+wheel → pan ↔ · ⌘/ctrl+wheel → zoom · edge click → pan to mirror</span>
  <span class="actions">
    <button class="btn" id="btn-reset-layout" title="Re-layout the graph using dagre and clear saved positions">Reset layout</button>
    <button class="btn" id="btn-fit" title="Fit graph to viewport">Fit</button>
    <button class="btn" id="btn-debug" title="Show click math overlay">Debug</button>
  </span>
</header>
${notesHtml}
<div id="cy"></div>
<div id="debug-marker"></div>
<div id="debug-target"></div>
<div id="debug-stats"></div>
<div id="peek" role="tooltip"></div>
<div id="select-rect"></div>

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
    // All input is custom (see handlers below):
    //   - L-drag background = rubber-band select
    //   - R-drag            = pan (with grabbing cursor)
    //   - wheel             = pan vertically
    //   - shift+wheel       = pan horizontally
    //   - cmd/ctrl+wheel    = zoom centered on cursor
    userPanningEnabled: false,
    userZoomingEnabled: false,
    boxSelectionEnabled: false,
    selectionType: 'additive',
  });

  // Settle the viewport BEFORE the user starts interacting. cy.fit() can run
  // with stale container dimensions if the iframe isn't fully laid out yet,
  // which manifests as "first edge click pans to the wrong place." Call
  // resize() to recompute container size, then fit() to set pan+zoom from
  // current size.
  function settleViewport() {
    cy.resize();
    cy.fit(undefined, 40);
  }
  settleViewport();
  window.addEventListener('load', settleViewport);
  // ResizeObserver catches panel resize after first paint.
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => cy.resize()).observe(document.getElementById('cy'));
  }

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

  // ───────── input controls ─────────
  // Single-tap on a node → reveal in editor (extension picks call site).
  cy.on('tap', 'node', (e) => {
    // Distinguish click-to-reveal from rubber-band end: only reveal if we
    // are not currently rubber-banding. (rubberBand handles its own cleanup.)
    if (rubberBand) return;
    // Cytoscape's default tap-to-select would accumulate a multi-selection
    // when selectionType is 'additive'. Plain clicks should NOT select.
    // Only shift+click (which we handle below) or rubber-band should select.
    if (!e.originalEvent || !e.originalEvent.shiftKey) {
      e.target.unselect();
    }
    vscode.postMessage({ kind: 'reveal', nodeId: e.target.id() });
  });

  const container = cy.container();

  // Suppress the browser context menu so right-click drag pan works cleanly.
  container.addEventListener('contextmenu', (e) => e.preventDefault());

  // ─── Wheel: plain = pan vertical, shift = pan horizontal, cmd/ctrl = zoom at cursor ───
  container.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) {
      // Cursor-anchored zoom. Zoom factor: 1.1x in, 1/1.1x out, scaled by
      // wheel intensity. Cytoscape's renderedPosition keeps the cursor over
      // the same model point as we change zoom.
      const cRect = container.getBoundingClientRect();
      const rPos = { x: e.clientX - cRect.left, y: e.clientY - cRect.top };
      const step = Math.exp(-e.deltaY * 0.0015);   // smooth scaling, capped by exp curve
      const newZoom = Math.max(0.05, Math.min(8, cy.zoom() * step));
      cy.zoom({ level: newZoom, renderedPosition: rPos });
    } else if (e.shiftKey) {
      // Shift+wheel → horizontal pan. Use deltaY because most mice only have
      // a vertical wheel; fall back to deltaX when the trackpad provides it.
      const dx = e.deltaX !== 0 ? e.deltaX : e.deltaY;
      cy.panBy({ x: -dx, y: 0 });
    } else {
      cy.panBy({ x: -e.deltaX, y: -e.deltaY });
    }
  }, { passive: false });

  // ─── Right-click drag → pan ───
  let rightPan = null;  // { lastX, lastY }
  container.addEventListener('mousedown', (e) => {
    if (e.button !== 2) return;        // only right button
    rightPan = { lastX: e.clientX, lastY: e.clientY };
    document.body.classList.add('panning');
    hidePeek();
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

  // ─── Left-click drag on background → rubber-band selection ───
  // We use the DOM event for clientX/Y (in page coords) and translate to
  // Cytoscape model coords via the container's bounding rect.
  let rubberBand = null;        // { startX, startY, moved }
  const RUBBER_BAND_THRESHOLD = 4;  // px before we consider it a drag, not a click
  const selRectEl = document.getElementById('select-rect');

  // tapstart with e.target === cy means we hit the background (not a node/edge).
  cy.on('tapstart', (e) => {
    if (e.target !== cy) return;                       // hit a node/edge — let other handlers run
    if (e.originalEvent && e.originalEvent.button !== 0) return;  // only left button
    // Plain background click does nothing. Rubber-band ONLY starts when shift
    // is held. This matches macOS/Linux conventions and prevents accidental
    // multi-select when the user is just trying to click around.
    if (!e.originalEvent || !e.originalEvent.shiftKey) return;
    rubberBand = {
      startX: e.originalEvent.clientX,
      startY: e.originalEvent.clientY,
      moved: false,
    };
    hidePeek();
  });

  window.addEventListener('mousemove', (e) => {
    if (!rubberBand) return;
    const dx = e.clientX - rubberBand.startX;
    const dy = e.clientY - rubberBand.startY;
    if (!rubberBand.moved && Math.hypot(dx, dy) < RUBBER_BAND_THRESHOLD) return;
    rubberBand.moved = true;
    const x1 = Math.min(rubberBand.startX, e.clientX);
    const y1 = Math.min(rubberBand.startY, e.clientY);
    const w  = Math.abs(dx), h = Math.abs(dy);
    selRectEl.style.display = 'block';
    selRectEl.style.left = x1 + 'px';
    selRectEl.style.top = y1 + 'px';
    selRectEl.style.width = w + 'px';
    selRectEl.style.height = h + 'px';
  });

  window.addEventListener('mouseup', (e) => {
    if (!rubberBand) return;
    selRectEl.style.display = 'none';
    if (rubberBand.moved) {
      const cRect = container.getBoundingClientRect();
      const x1 = Math.min(rubberBand.startX, e.clientX) - cRect.left;
      const y1 = Math.min(rubberBand.startY, e.clientY) - cRect.top;
      const x2 = Math.max(rubberBand.startX, e.clientX) - cRect.left;
      const y2 = Math.max(rubberBand.startY, e.clientY) - cRect.top;
      // Rubber-band always EXTENDS the selection (since shift was required to start).
      cy.nodes().forEach((node) => {
        const rp = node.renderedPosition();
        if (rp.x >= x1 && rp.x <= x2 && rp.y >= y1 && rp.y <= y2) node.select();
      });
    }
    rubberBand = null;
  });

  // Edge click → pan the graph view (NOT the editor) to the "mirror point" of
  // the click on the far side of the edge.
  //
  // Math in RENDERED (screen) coordinates — avoids depending on cy.zoom() being
  // settled, which was the cause of the "first click pans wrong" bug.
  //   N_r = nearest node centre in screen coords
  //   F_r = far node centre in screen coords
  //   click_r = click point in screen coords (e.renderedPosition)
  //   target_r = F_r - (click_r - N_r)   // mirror across the far end
  // We want target_r at screen centre (w/2, h/2) AFTER panning. Since panning
  // by (dx, dy) shifts everything by (dx, dy) in screen coords:
  //   dx = w/2 - target_r.x,  dy = h/2 - target_r.y
  // Then animate cy.pan() by that delta. No zoom term, no model<->screen math.
  // Debug overlay state
  let DEBUG = false;
  const dbgMarker = document.getElementById('debug-marker');
  const dbgTarget = document.getElementById('debug-target');
  const dbgStats  = document.getElementById('debug-stats');

  document.getElementById('btn-debug').addEventListener('click', (e) => {
    DEBUG = !DEBUG;
    e.target.classList.toggle('dbg-on', DEBUG);
    if (!DEBUG) {
      dbgMarker.style.display = 'none';
      dbgTarget.style.display = 'none';
      dbgStats.style.display = 'none';
    }
  });

  cy.on('tap', 'edge', (e) => {
    const edge = e.target;
    cy.resize();
    const click = e.renderedPosition;
    const sPos  = edge.source().renderedPosition();
    const tPos  = edge.target().renderedPosition();
    const ds = Math.hypot(click.x - sPos.x, click.y - sPos.y);
    const dt = Math.hypot(click.x - tPos.x, click.y - tPos.y);
    const near = ds < dt ? sPos : tPos;
    const far  = ds < dt ? tPos : sPos;
    const target = { x: far.x - (click.x - near.x), y: far.y - (click.y - near.y) };
    const w = cy.width(), h = cy.height();
    const dx = w / 2 - target.x;
    const dy = h / 2 - target.y;
    const cur = cy.pan();

    if (DEBUG) {
      // Place markers in PAGE coords (cy container is positioned absolutely
      // inside <body>; its bounding rect gives the offset).
      const r = cy.container().getBoundingClientRect();
      dbgMarker.style.left = (r.left + click.x) + 'px';
      dbgMarker.style.top  = (r.top  + click.y) + 'px';
      dbgMarker.style.display = 'block';
      dbgTarget.style.left = (r.left + target.x) + 'px';
      dbgTarget.style.top  = (r.top  + target.y) + 'px';
      dbgTarget.style.display = 'block';
      dbgStats.innerHTML = (
        '<b>edge:</b> ' + edge.source().id().slice(-20) + ' → ' + edge.target().id().slice(-20) +
        '<br><span style="color:#f85149">red</span> click_r: (' + click.x.toFixed(1) + ', ' + click.y.toFixed(1) + ')' +
        '<br><span style="color:#3fb950">green</span> target_r (where camera goes): (' + target.x.toFixed(1) + ', ' + target.y.toFixed(1) + ')' +
        '<br>near: (' + near.x.toFixed(1) + ', ' + near.y.toFixed(1) + ')' +
        '  far: (' + far.x.toFixed(1) + ', ' + far.y.toFixed(1) + ')' +
        '<br>screen: ' + w + ' × ' + h + '  pan: (' + cur.x.toFixed(1) + ', ' + cur.y.toFixed(1) + ') zoom: ' + cy.zoom().toFixed(3) +
        '<br>delta: (' + dx.toFixed(1) + ', ' + dy.toFixed(1) + ')'
      );
      dbgStats.style.display = 'block';
    }

    cy.animate({
      pan: { x: cur.x + dx, y: cur.y + dy },
      duration: 260, easing: 'ease-in-out-cubic',
    });
  });

  // Multi-node group drag: when more than one node is selected, dragging any
  // one of them moves the entire selection. Cytoscape doesn't do this natively
  // — we track each selected node's grab-time position and apply the delta to
  // its peers as the user drags.
  let groupDragStart = null;  // Map<nodeId, {x,y}> when a group drag is active

  cy.on('grab', 'node', (e) => {
    hidePeek();   // get the tooltip out of the way while the user moves nodes
    const sel = cy.nodes(':selected');
    if (sel.length > 1 && sel.contains(e.target)) {
      groupDragStart = new Map();
      sel.forEach((n) => groupDragStart.set(n.id(), { ...n.position() }));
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
        const n = cy.getElementById(id);
        if (n && n.length) n.position({ x: p.x + dx, y: p.y + dy });
      });
    });
  });

  // Drag finished → persist position for every moved node.
  cy.on('dragfree', 'node', (e) => {
    if (groupDragStart) {
      groupDragStart.forEach((_p, id) => {
        const n = cy.getElementById(id);
        if (n && n.length) {
          vscode.postMessage({ kind: 'savePosition', nodeId: id, position: n.position() });
        }
      });
      groupDragStart = null;
    } else {
      const n = e.target;
      vscode.postMessage({ kind: 'savePosition', nodeId: n.id(), position: n.position() });
    }
  });

  // ───────── hover peek tooltip ─────────
  const peek = document.getElementById('peek');
  let hoverTimer = null;
  let currentHoverId = null;
  const previewCache = new Map();   // nodeId → { text, header }

  function hidePeek() {
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    currentHoverId = null;
    peek.style.display = 'none';
  }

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
