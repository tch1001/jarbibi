// Webview HTML template. Hosts Mermaid + a tiny shim that:
//   1. Renders the Mermaid source we pass in
//   2. Intercepts click bindings from Mermaid (`jarbibiOnNodeClick(nodeId)`)
//      and forwards them to the extension via postMessage
//
// Mermaid is loaded from CDN. For air-gapped remote workspaces we'll ship a
// local copy in resources/ later — see roadmap.md.

export interface WebviewContentArgs {
  cspSource: string;
  nonce: string;
  mermaidSrc: string;
  title: string;
  notes: string[];
}

export function buildWebviewHtml(args: WebviewContentArgs): string {
  const escapedMermaid = args.mermaidSrc.replace(/[`$\\]/g, '\\$&');
  const notesHtml = args.notes.length
    ? `<div class="notes">${args.notes.map(escapeHtml).map((n) => `<div>· ${n}</div>`).join('')}</div>`
    : '';

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="
  default-src 'none';
  style-src ${args.cspSource} 'unsafe-inline' https://cdn.jsdelivr.net;
  script-src 'nonce-${args.nonce}' https://cdn.jsdelivr.net;
  font-src ${args.cspSource} https://cdn.jsdelivr.net data:;
  img-src ${args.cspSource} https: data:;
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
  html, body { height: 100%; margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: var(--vscode-font-family, -apple-system, sans-serif); }
  header { padding: 8px 14px; border-bottom: 1px solid var(--border); display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  header h1 { font-size: 13px; font-weight: 600; margin: 0; }
  header .meta { font-size: 11px; color: var(--muted); }
  .notes { padding: 6px 14px; font-size: 11px; color: var(--muted); border-bottom: 1px solid var(--border); }
  #diagram { padding: 18px; overflow: auto; }
  #diagram svg { max-width: 100%; height: auto; }
  .err { padding: 14px; color: #f85149; font-family: var(--vscode-editor-font-family, monospace); }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(args.title)}</h1>
  <span class="meta">click any node → reveal in editor</span>
</header>
${notesHtml}
<div id="diagram"><div class="muted">rendering…</div></div>

<script nonce="${args.nonce}" src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>
<script nonce="${args.nonce}">
  const vscode = acquireVsCodeApi();
  // Mermaid click bindings call this. We forward to the host.
  window.jarbibiOnNodeClick = function(nodeId) {
    vscode.postMessage({ kind: 'reveal', nodeId: nodeId });
  };

  const src = \`${escapedMermaid}\`;
  mermaid.initialize({
    startOnLoad: false,
    theme: 'dark',
    securityLevel: 'loose',
    flowchart: { useMaxWidth: true, htmlLabels: true, nodeSpacing: 30, rankSpacing: 60 },
  });
  mermaid.render('rendered', src).then((res) => {
    document.getElementById('diagram').innerHTML = res.svg;
    if (res.bindFunctions) res.bindFunctions(document.getElementById('diagram'));
  }).catch((err) => {
    document.getElementById('diagram').innerHTML =
      '<div class="err">Mermaid render error: ' + String(err && err.message ? err.message : err) + '</div>';
    console.error(err);
  });

  // Listen for highlight messages from host (cursor-position sync — Phase 2)
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg && msg.kind === 'highlight' && msg.nodeId) {
      // Phase 2: highlight a node in the SVG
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
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

