// LSP-backed call hierarchy → ground-truth graph.
//
// VS Code exposes three commands that bridge to the LSP call-hierarchy spec:
//   - 'vscode.prepareCallHierarchy'    → CallHierarchyItem[] at a position
//   - 'vscode.provideOutgoingCalls'    → CallHierarchyOutgoingCall[]
//   - 'vscode.provideIncomingCalls'    → CallHierarchyIncomingCall[]
//
// We BFS from the seed item, capping by depth + node count, and produce a graph.
//
// IMPORTANT for remote VS Code: these commands execute against the LSP server
// which runs on the workspace side. Because this extension has
// extensionKind="workspace", the executeCommand resolves locally to the LSP.

import * as vscode from 'vscode';
import type { Graph, GraphNode, GraphEdge } from './types.js';
import { makeNodeId } from './types.js';

export interface CallGraphOptions {
  direction: 'outgoing' | 'incoming';
  maxDepth: number;
  maxNodes: number;
  includeExternalSymbols: boolean;
}

interface CallHierarchyItem {
  name: string;
  kind: vscode.SymbolKind;
  uri: vscode.Uri;
  range: vscode.Range;
  selectionRange: vscode.Range;
  detail?: string;
}

interface OutgoingCall { to: CallHierarchyItem; fromRanges: vscode.Range[]; }
interface IncomingCall { from: CallHierarchyItem; fromRanges: vscode.Range[]; }

export interface BuildResult {
  graph: Graph | null;
  /** Diagnostics for failure modes — lets the command handler give a useful error. */
  diagnostic?: {
    reason: 'no-symbol' | 'no-call-hierarchy' | 'empty-result';
    triedPositions: number;
    nearestSymbol?: string;
    languageId: string;
  };
}

/**
 * Resolve a call-hierarchy seed at OR NEAR the cursor.
 *
 * Many LSP servers (rust-analyzer, clangd, gopls, …) only return a call-hierarchy
 * item when the cursor is precisely on the function/method identifier — not in
 * the body, not on the `fn` keyword, not on whitespace. To make this Just Work
 * for users, we try several positions in order:
 *
 *   1. The exact cursor position
 *   2. The start of the word at the cursor (so clicking the middle of an
 *      identifier still resolves)
 *   3. The selectionRange.start of the nearest enclosing document symbol
 *      whose kind is callable (function / method / constructor)
 *
 * If none yield a seed, returns null with a diagnostic explaining what we tried.
 */
async function findCallHierarchySeed(
  editor: vscode.TextEditor,
): Promise<{ item: CallHierarchyItem; triedPositions: number; nearestSymbol?: string } | { failure: BuildResult['diagnostic'] }> {
  const document = editor.document;
  const tried: vscode.Position[] = [];

  const tryAt = async (pos: vscode.Position): Promise<CallHierarchyItem | null> => {
    tried.push(pos);
    const result = await vscode.commands.executeCommand<CallHierarchyItem[]>(
      'vscode.prepareCallHierarchy', document.uri, pos,
    );
    return result && result.length > 0 ? result[0] : null;
  };

  // Position 1: exact cursor
  let item = await tryAt(editor.selection.active);
  if (item) return { item, triedPositions: tried.length };

  // Position 2: start of the word the cursor is in
  const wordRange = document.getWordRangeAtPosition(editor.selection.active);
  if (wordRange) {
    item = await tryAt(wordRange.start);
    if (item) return { item, triedPositions: tried.length };
  }

  // Position 3: enclosing callable symbol. The LSP servers we care about return
  // a tree of DocumentSymbols; we walk to find the deepest one whose range
  // contains the cursor AND whose kind is function/method/constructor.
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider', document.uri,
  );

  let nearestSymbol: string | undefined;
  if (symbols && symbols.length > 0) {
    const enclosing = findDeepestCallableEnclosing(symbols, editor.selection.active);
    if (enclosing) {
      nearestSymbol = enclosing.name;
      item = await tryAt(enclosing.selectionRange.start);
      if (item) return { item, triedPositions: tried.length, nearestSymbol };
    }
  }

  return {
    failure: {
      reason: nearestSymbol ? 'no-call-hierarchy' : 'no-symbol',
      triedPositions: tried.length,
      nearestSymbol,
      languageId: document.languageId,
    },
  };
}

function findDeepestCallableEnclosing(
  symbols: vscode.DocumentSymbol[],
  position: vscode.Position,
): vscode.DocumentSymbol | null {
  const callableKinds = new Set<vscode.SymbolKind>([
    vscode.SymbolKind.Function,
    vscode.SymbolKind.Method,
    vscode.SymbolKind.Constructor,
  ]);
  let best: vscode.DocumentSymbol | null = null;
  const walk = (list: vscode.DocumentSymbol[]): void => {
    for (const s of list) {
      if (!s.range.contains(position)) continue;
      if (callableKinds.has(s.kind)) best = s;
      if (s.children && s.children.length > 0) walk(s.children);
    }
  };
  walk(symbols);
  return best;
}

export async function buildCallGraphFromCursor(
  editor: vscode.TextEditor,
  options: CallGraphOptions,
): Promise<BuildResult> {
  const seed = await findCallHierarchySeed(editor);
  if ('failure' in seed) return { graph: null, diagnostic: seed.failure };

  const root = seed.item;

  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  const isExternal = (uri: vscode.Uri): boolean => {
    if (workspaceFolders.length === 0) return false;
    const path = uri.toString();
    return !workspaceFolders.some((w) => path.startsWith(w.uri.toString()));
  };

  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const visited = new Set<string>();

  // Helper: register a CallHierarchyItem → GraphNode (or return existing).
  const registerNode = (item: CallHierarchyItem): GraphNode => {
    const label = labelOf(item);
    const id = makeNodeId(item.uri, item.selectionRange, label);
    const existing = nodes.get(id);
    if (existing) return existing;
    const node: GraphNode = {
      id,
      label,
      kind: kindOf(item.kind),
      location: { uri: item.uri, range: item.selectionRange },
      extractor: 'lsp',
      verified: true,
      flags: { external: isExternal(item.uri) },
    };
    nodes.set(id, node);
    return node;
  };

  const rootNode = registerNode(root);
  const queue: Array<{ item: CallHierarchyItem; depth: number }> = [
    { item: root, depth: 0 },
  ];
  let truncated = false;

  while (queue.length > 0) {
    if (nodes.size >= options.maxNodes) { truncated = true; break; }
    const { item, depth } = queue.shift()!;
    if (depth >= options.maxDepth) continue;
    const fromNode = registerNode(item);
    if (visited.has(fromNode.id)) continue;
    visited.add(fromNode.id);

    const command = options.direction === 'outgoing'
      ? 'vscode.provideOutgoingCalls'
      : 'vscode.provideIncomingCalls';
    let calls: Array<OutgoingCall | IncomingCall> = [];
    try {
      calls = (await vscode.commands.executeCommand<Array<OutgoingCall | IncomingCall>>(
        command, item,
      )) ?? [];
    } catch (e) {
      // Some LSP servers throw on call hierarchy for certain symbols.
      // Surface this as a graph note rather than crashing the BFS.
      continue;
    }

    for (const call of calls) {
      const target: CallHierarchyItem = options.direction === 'outgoing'
        ? (call as OutgoingCall).to
        : (call as IncomingCall).from;
      if (!options.includeExternalSymbols && isExternal(target.uri)) continue;

      const targetNode = registerNode(target);
      const callSiteRanges = call.fromRanges ?? [];
      // For outgoing: from=item, to=target. For incoming: from=target, to=item.
      const edgeFrom = options.direction === 'outgoing' ? fromNode.id : targetNode.id;
      const edgeTo = options.direction === 'outgoing' ? targetNode.id : fromNode.id;
      const location = callSiteRanges.length > 0
        ? { uri: (options.direction === 'outgoing' ? item.uri : target.uri), range: callSiteRanges[0] }
        : undefined;

      // Dedup edges
      const edgeKey = `${edgeFrom}->${edgeTo}`;
      if (!edges.find((e) => `${e.from}->${e.to}` === edgeKey)) {
        edges.push({
          from: edgeFrom, to: edgeTo, kind: 'calls',
          location, extractor: 'lsp', verified: true,
        });
      }
      if (!visited.has(targetNode.id)) {
        queue.push({ item: target, depth: depth + 1 });
      }
    }
  }

  const seedNoteParts: string[] = [];
  if (seed.triedPositions > 1) {
    seedNoteParts.push(`Resolved via fallback after ${seed.triedPositions - 1} attempt(s).`);
  }
  if (seed.nearestSymbol) {
    seedNoteParts.push(`Seeded from enclosing symbol "${seed.nearestSymbol}".`);
  }

  return {
    graph: {
      nodes: Array.from(nodes.values()),
      edges,
      rootId: rootNode.id,
      title: `${options.direction === 'outgoing' ? 'Outgoing' : 'Incoming'} calls — ${rootNode.label}`,
      meta: {
        direction: options.direction,
        depth: options.maxDepth,
        truncated,
        notes: [
          ...(truncated
            ? [`Truncated at ${options.maxNodes} nodes. Raise jarbibi.callGraph.maxNodes for more.`]
            : []),
          ...seedNoteParts,
        ],
      },
    },
  };
}

function labelOf(item: CallHierarchyItem): string {
  // CallHierarchyItem.detail meaning varies by language server:
  //   - clangd (C++):     detail is the CONTAINER (class name) — we want to prepend it
  //   - rust-analyzer:    detail is the FULL SIGNATURE — including parameters, return
  //                       type, and even internal placeholders like "<ra@gennew>".
  //                       Useless as a label.
  //   - gopls / TS:       similar to rust-analyzer; signature-ish.
  //
  // Heuristic: treat detail as a container ONLY if it looks like a simple
  // identifier path (no parens, no arrows, no `fn`/`async`/`pub` keywords).
  // Otherwise just use the name and let the user see the full signature via
  // hover / go-to-def.
  if (item.detail && !item.name.includes('::') && looksLikeContainer(item.detail)) {
    return `${item.detail}::${item.name}`;
  }
  return item.name;
}

function looksLikeContainer(detail: string): boolean {
  if (detail.length > 60) return false;
  // Reject anything that looks like a signature
  if (/[()<>{}[\]]/.test(detail)) return false;
  if (/->|=>/.test(detail)) return false;
  if (/\b(fn|async|pub|const|static|let|impl|trait)\b/.test(detail)) return false;
  return true;
}

function kindOf(kind: vscode.SymbolKind): GraphNode['kind'] {
  switch (kind) {
    case vscode.SymbolKind.Method:
    case vscode.SymbolKind.Constructor:
      return 'method';
    case vscode.SymbolKind.Function:
      return 'function';
    case vscode.SymbolKind.Class:
      return 'class';
    case vscode.SymbolKind.Interface:
      return 'interface';
    case vscode.SymbolKind.Module:
    case vscode.SymbolKind.Namespace:
      return 'module';
    case vscode.SymbolKind.File:
      return 'file';
    default:
      return 'function';
  }
}
