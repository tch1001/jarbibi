// Single output channel for everything jarbibi logs.
// Visible as "Jarbibi" in VS Code's Output panel.

import * as vscode from 'vscode';

let channel: vscode.OutputChannel | undefined;

export function getChannel(): vscode.OutputChannel {
  if (!channel) channel = vscode.window.createOutputChannel('Jarbibi');
  return channel;
}

export function log(tag: string, ...args: unknown[]): void {
  const ts = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
  const parts = args.map((a) => {
    if (a instanceof Error) return `${a.message}\n${a.stack ?? ''}`;
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  });
  getChannel().appendLine(`[${ts}] [${tag}] ${parts.join(' ')}`);
}

export function showChannel(): void {
  getChannel().show(true);
}
