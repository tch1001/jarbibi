// Per-graph layout persistence. Backed by ExtensionContext.globalState so
// layouts survive across VS Code sessions.

import * as vscode from 'vscode';

export interface NodePosition { x: number; y: number; }
export type LayoutMap = Record<string /* nodeId */, NodePosition>;

const STATE_PREFIX = 'jarbibi.layout.';
const INDEX_KEY = 'jarbibi.layout.__index__';
const HIDDEN_PREFIX = 'jarbibi.hidden.';

/** Map from parent node id → list of stable hide keys (hideKey strings). */
export type HiddenMap = Record<string /* parentId */, string[]>;

export class LayoutStore {
  constructor(private readonly state: vscode.Memento) {}

  get(graphKey: string): LayoutMap {
    return this.state.get<LayoutMap>(STATE_PREFIX + graphKey) ?? {};
  }

  async setNodePosition(graphKey: string, nodeId: string, pos: NodePosition): Promise<void> {
    const current = this.get(graphKey);
    current[nodeId] = pos;
    await this.state.update(STATE_PREFIX + graphKey, current);
    await this.touchIndex(graphKey);
  }

  /** Replace all positions for a graph. Used when the user "reset layout" too. */
  async setAll(graphKey: string, layout: LayoutMap): Promise<void> {
    await this.state.update(STATE_PREFIX + graphKey, layout);
    await this.touchIndex(graphKey);
  }

  async delete(graphKey: string): Promise<void> {
    await this.state.update(STATE_PREFIX + graphKey, undefined);
    const idx = this.state.get<string[]>(INDEX_KEY) ?? [];
    await this.state.update(INDEX_KEY, idx.filter((k) => k !== graphKey));
  }

  // ─── Hidden-rows store (used by Code Map) ───
  getHidden(graphKey: string): HiddenMap {
    return this.state.get<HiddenMap>(HIDDEN_PREFIX + graphKey) ?? {};
  }
  async setHiddenForParent(graphKey: string, parentId: string, hideKeys: string[]): Promise<void> {
    const current = this.getHidden(graphKey);
    if (hideKeys.length === 0) delete current[parentId];
    else current[parentId] = hideKeys;
    await this.state.update(HIDDEN_PREFIX + graphKey, current);
  }
  async clearHidden(graphKey: string): Promise<void> {
    await this.state.update(HIDDEN_PREFIX + graphKey, undefined);
  }

  async clearAll(): Promise<void> {
    const keys = this.list();
    for (const k of keys) await this.state.update(STATE_PREFIX + k, undefined);
    await this.state.update(INDEX_KEY, []);
  }

  /** Every stored graph key. Used by the "view layout cache" command. */
  list(): string[] {
    return this.state.get<string[]>(INDEX_KEY) ?? [];
  }

  private async touchIndex(graphKey: string): Promise<void> {
    const idx = this.state.get<string[]>(INDEX_KEY) ?? [];
    if (!idx.includes(graphKey)) {
      idx.push(graphKey);
      await this.state.update(INDEX_KEY, idx);
    }
  }
}

/**
 * Stable key for "this is the same logical graph" — used for both the layout
 * cache and the panel dedup cache.
 *
 * We intentionally exclude option fields (maxDepth, maxNodes, includeExternal)
 * so that nudging depth from 3 to 5 reuses both the panel and the saved
 * positions. The user's mental model is "I am looking at the call graph of
 * function X" — they shouldn't lose their layout because they bumped a knob.
 */
export function makeGraphKey(
  flavor: 'callGraph' | 'classHierarchy' | 'typeRelations',
  rootId: string,
  direction?: 'outgoing' | 'incoming',
): string {
  if (flavor === 'callGraph') return `cg:${direction ?? 'outgoing'}:${rootId}`;
  if (flavor === 'classHierarchy') return `ch:${rootId}`;
  return `tr:${rootId}`;
}
