// SequencePanel — a webview that renders a SequenceTrace as a Mermaid
// sequenceDiagram, plus a small clickable sidebar with one entry per message
// so we can offer per-message reveal (which Mermaid's own click binding
// doesn't support for sequenceDiagram).
//
// Deliberately separate from DiagramPanel: that one is now Cytoscape-only.
// Sequence diagrams have no persistent layout (Mermaid lays out fresh each
// render), so there's no LayoutStore wiring here.

import * as vscode from 'vscode';
import type {
  SequenceTrace,
  SequenceMessage,
} from '../graph/sequenceBuilder.js';
import { renderSequenceTraceMermaid } from '../render/mermaidSequence.js';
import { nonce as makeNonce } from './html.js';

export interface SequencePanelOptions {
  /** Used in the panel title. */
  title: string;
}

export class SequencePanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private trace: SequenceTrace;

  static createOrReveal(
    extensionUri: vscode.Uri,
    trace: SequenceTrace,
    options: SequencePanelOptions,
  ): SequencePanel {
    const panel = vscode.window.createWebviewPanel(
      'jarbibi.sequenceDiagram',
      options.title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources')],
      },
    );
    return new SequencePanel(panel, trace, options.title);
  }

  private constructor(panel: vscode.WebviewPanel, trace: SequenceTrace, title: string) {
    this.panel = panel;
    this.trace = trace;
    this.panel.title = title;
    this.renderHtml();
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg)),
      this.panel.onDidDispose(() => this.dispose()),
    );
  }

  private renderHtml(): void {
    const mermaidSrc = renderSequenceTraceMermaid(this.trace).source;
    const nonce = makeNonce();
    const cspSource = this.panel.webview.cspSource;
    const title = this.panel.title;
    const notes = this.trace.notes;

    // Build a serializable index of messages for the sidebar — only the
    // fields the webview needs. Locations are passed as plain values; the
    // extension host resolves them back to Uris on receipt.
    const sidebarMessages = this.trace.messages.map((m) => ({
      id: m.id,
      index: m.index + 1, // 1-based to match Mermaid's autonumber
      depth: m.depth,
      label: m.label,
      from: this.participantLabel(m.fromParticipantId),
      to: this.participantLabel(m.toParticipantId),
    }));

    this.panel.webview.html = buildSequenceHtml({
      cspSource,
      nonce,
      title,
      mermaidSource: mermaidSrc,
      sidebarMessagesJson: JSON.stringify(sidebarMessages),
      notes,
    });
  }

  private participantLabel(participantId: string): string {
    const p = this.trace.participants.find((x) => x.id === participantId);
    return p ? p.label : participantId;
  }

  private async onMessage(msg: unknown): Promise<void> {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as { kind?: string; nodeId?: string; participantId?: string; messageId?: string };
    if (m.kind === 'revealSequenceTarget' && typeof m.nodeId === 'string') {
      await this.handleReveal(m.nodeId);
      return;
    }
  }

  /**
   * `nodeId` here is one of:
   *   - a participant id ("p0", "p1", …) → reveal the first call site where
   *     that participant appears as callee, or its definition.
   *   - a message id ("m0", "m1", …) → reveal that specific call site.
   */
  private async handleReveal(nodeId: string): Promise<void> {
    let target: SequenceMessage | undefined;
    if (nodeId.startsWith('m')) {
      target = this.trace.messages.find((x) => x.id === nodeId);
    } else if (nodeId.startsWith('p')) {
      // Prefer the first message TO this participant — that's a real call
      // site that the user is asking about by tapping the participant.
      target = this.trace.messages.find((x) => x.toParticipantId === nodeId);
      // Fallback: first message FROM this participant (root or intermediate).
      if (!target) target = this.trace.messages.find((x) => x.fromParticipantId === nodeId);
    }
    if (!target) {
      vscode.window.showInformationMessage(`Jarbibi: nothing to reveal for ${nodeId}.`);
      return;
    }
    const loc = target.callSite ?? target.calleeLocation;
    try {
      const doc = await vscode.workspace.openTextDocument(loc.uri);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        selection: loc.range,
        preview: false,
      });
    } catch (e) {
      vscode.window.showWarningMessage(
        `Jarbibi: could not open ${loc.uri.toString()} — ${String(e)}`,
      );
    }
  }

  dispose(): void {
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}

// ──────────────────── HTML template ────────────────────

interface SequenceHtmlArgs {
  cspSource: string;
  nonce: string;
  title: string;
  mermaidSource: string;
  sidebarMessagesJson: string;
  notes: string[];
}

function buildSequenceHtml(args: SequenceHtmlArgs): string {
  const subtitle = '(static call-tree approximation — does not reflect runtime order)';
  const notesHtml = args.notes.length
    ? `<div class="notes">${args.notes.map(escapeHtml).map((n) => `<div>· ${n}</div>`).join('')}</div>`
    : '';

  // The Mermaid source is embedded as a JSON-encoded string then dropped into
  // a `<pre class="mermaid">` block; we do it via JS so we don't have to
  // worry about HTML escaping the Mermaid syntax.
  const mermaidJson = JSON.stringify(args.mermaidSource);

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
  header { padding: 6px 14px; border-bottom: 1px solid var(--border); }
  header h1 { font-size: 12px; font-weight: 600; margin: 0; }
  header .subtitle { font-size: 11px; color: var(--muted); margin-top: 2px; font-style: italic; }
  .notes { padding: 4px 14px; font-size: 11px; color: var(--muted); border-bottom: 1px solid var(--border); }
  .layout { display: flex; height: calc(100vh - 60px); }
  #diagram-wrap { flex: 1 1 auto; overflow: auto; padding: 14px; }
  #diagram-wrap .mermaid { min-width: 100%; }
  #sidebar {
    flex: 0 0 320px; border-left: 1px solid var(--border);
    overflow-y: auto; padding: 6px 0; font-size: 12px;
  }
  #sidebar h2 {
    font-size: 11px; font-weight: 600; color: var(--muted);
    text-transform: uppercase; letter-spacing: 0.06em;
    margin: 6px 12px 4px; padding: 0;
  }
  .msg-row {
    display: flex; align-items: baseline; gap: 6px;
    padding: 4px 12px; cursor: pointer; border-left: 2px solid transparent;
  }
  .msg-row:hover { background: var(--vscode-list-hoverBackground, #161b22); border-left-color: var(--accent); }
  .msg-num {
    color: var(--muted); font-family: var(--vscode-editor-font-family, ui-monospace, monospace);
    font-size: 11px; min-width: 22px; text-align: right;
  }
  .msg-arrow { color: var(--muted); }
  .msg-label { font-family: var(--vscode-editor-font-family, ui-monospace, monospace); font-size: 11px; }
  .msg-from, .msg-to { color: var(--accent); }
  .err { padding: 14px; color: #f85149; font-family: var(--vscode-editor-font-family, monospace); }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(args.title)}</h1>
  <div class="subtitle">${escapeHtml(subtitle)}</div>
</header>
${notesHtml}
<div class="layout">
  <div id="diagram-wrap">
    <pre class="mermaid" id="diagram"></pre>
    <div id="err" class="err" style="display:none;"></div>
  </div>
  <aside id="sidebar">
    <h2>Messages</h2>
    <div id="msg-list"></div>
  </aside>
</div>

<script nonce="${args.nonce}" type="module">
  import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';

  const vscode = acquireVsCodeApi();
  const mermaidSource = ${mermaidJson};
  const messages = ${args.sidebarMessagesJson};

  // Mermaid 11 click handlers are looked up on window. We expose ours BEFORE
  // mermaid.run() so the bindings resolve.
  window.jarbibiOnSequenceParticipantClick = function (participantId) {
    vscode.postMessage({ kind: 'revealSequenceTarget', nodeId: participantId });
  };
  window.jarbibiOnSequenceMessageClick = function (messageId) {
    vscode.postMessage({ kind: 'revealSequenceTarget', nodeId: messageId });
  };

  mermaid.initialize({
    startOnLoad: false,
    theme: 'dark',
    securityLevel: 'loose', // required for click callbacks to fire
    sequence: {
      diagramMarginX: 20,
      diagramMarginY: 10,
      actorMargin: 60,
      width: 160,
      height: 50,
      boxMargin: 10,
      noteMargin: 10,
      messageMargin: 35,
      wrap: true,
    },
  });

  const target = document.getElementById('diagram');
  target.textContent = mermaidSource;
  mermaid.run({ nodes: [target] }).catch((err) => {
    const errEl = document.getElementById('err');
    errEl.style.display = 'block';
    errEl.textContent = 'Mermaid render error: ' + (err && err.message ? err.message : String(err));
  });

  // Build the clickable sidebar — gives us per-message reveal that Mermaid's
  // own sequenceDiagram click syntax doesn't natively support.
  const list = document.getElementById('msg-list');
  for (const m of messages) {
    const row = document.createElement('div');
    row.className = 'msg-row';
    row.title = 'Reveal this call site in the editor';
    const indent = '  '.repeat(Math.min(m.depth, 4));
    row.innerHTML =
      '<span class="msg-num">' + m.index + '.</span>' +
      '<span class="msg-from">' + escapeText(m.from) + '</span>' +
      '<span class="msg-arrow">→</span>' +
      '<span class="msg-to">' + escapeText(m.to) + '</span>' +
      '<span class="msg-arrow">·</span>' +
      '<span class="msg-label">' + escapeText(indent + m.label) + '</span>';
    row.addEventListener('click', () => {
      vscode.postMessage({ kind: 'revealSequenceTarget', nodeId: m.id });
    });
    list.appendChild(row);
  }

  function escapeText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
