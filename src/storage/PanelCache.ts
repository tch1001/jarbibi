// In-memory dedup of open diagram panels.
//
// When the user runs "Show Outgoing Call Graph" on a function they already
// have open, we focus the existing panel instead of opening a second tab for
// the same logical graph.

import * as vscode from 'vscode';
import type { DiagramPanel } from '../webview/DiagramPanel.js';

const cache = new Map<string, DiagramPanel>();

export function getCached(graphKey: string): DiagramPanel | undefined {
  return cache.get(graphKey);
}

export function setCached(graphKey: string, panel: DiagramPanel): void {
  cache.set(graphKey, panel);
}

export function clearCached(graphKey: string): void {
  cache.delete(graphKey);
}

/** Bring a cached panel back into focus. */
export function reveal(panel: DiagramPanel): void {
  // Panels expose their inner webview panel via a public field we add below.
  (panel as unknown as { _reveal: () => void })._reveal();
}

export function listKeys(): string[] {
  return Array.from(cache.keys());
}

export function _resetForTests(): void {
  cache.clear();
}

// Force-include vscode for tree-shaking determinism in some toolchains.
void vscode;
