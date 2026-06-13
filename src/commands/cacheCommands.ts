// Cache management commands.
//
// "View Layout Cache"  → QuickPick lists every stored layout; selecting one
//                         deletes it.
// "Clear Layout Cache" → confirm + nuke all stored layouts.

import * as vscode from 'vscode';
import { LayoutStore } from '../storage/LayoutStore.js';

export async function viewLayoutCache(store: LayoutStore): Promise<void> {
  const keys = store.list();
  if (keys.length === 0) {
    vscode.window.showInformationMessage('Jarbibi: no saved layouts yet.');
    return;
  }
  const items: vscode.QuickPickItem[] = keys.map((k) => ({
    label: prettyKey(k),
    description: `${Object.keys(store.get(k)).length} nodes positioned`,
    detail: k,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `Stored layouts (${keys.length}). Select one to delete.`,
    canPickMany: false,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked) return;
  const confirm = await vscode.window.showWarningMessage(
    `Delete saved layout for "${picked.label}"?`,
    { modal: true },
    'Delete',
  );
  if (confirm === 'Delete') {
    await store.delete(picked.detail!);
    vscode.window.showInformationMessage(`Jarbibi: deleted layout for ${picked.label}.`);
  }
}

export async function clearLayoutCache(store: LayoutStore): Promise<void> {
  const count = store.list().length;
  if (count === 0) {
    vscode.window.showInformationMessage('Jarbibi: no saved layouts to clear.');
    return;
  }
  const confirm = await vscode.window.showWarningMessage(
    `Clear all ${count} saved Jarbibi layouts? Open diagrams will keep their current view but new opens will use the default dagre layout.`,
    { modal: true },
    'Clear all',
  );
  if (confirm === 'Clear all') {
    await store.clearAll();
    vscode.window.showInformationMessage(`Jarbibi: cleared ${count} saved layouts.`);
  }
}

/**
 * Turn a graph key like "cg:outgoing:file:///foo/src/main.rs#42:8::api_positions"
 * into a human-readable label.
 */
function prettyKey(key: string): string {
  const m = key.match(/^(cg|ch|tr):(?:(outgoing|incoming):)?(.+)$/);
  if (!m) return key;
  const flavor = { cg: 'Call graph', ch: 'Class hierarchy', tr: 'Type relations' }[m[1]] ?? m[1];
  const direction = m[2] ? ` (${m[2]})` : '';
  const rootId = m[3];
  // rootId is "uri#line:char::label" — pull the label out
  const labelMatch = rootId.match(/::([^:]+)$/);
  const label = labelMatch ? labelMatch[1] : rootId;
  const fileMatch = rootId.match(/^([^#]+)/);
  const file = fileMatch ? fileMatch[1].split('/').slice(-2).join('/') : '';
  return `${flavor}${direction} — ${label}  ·  ${file}`;
}
