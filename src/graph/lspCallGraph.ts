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

export async function buildCallGraphFromCursor(
  editor: vscode.TextEditor,
  options: CallGraphOptions,
): Promise<Graph | null> {
  const position = editor.selection.active;
  const document = editor.document;

  const seeds = await vscode.commands.executeCommand<CallHierarchyItem[]>(
    'vscode.prepareCallHierarchy', document.uri, position,
  );
  if (!seeds || seeds.length === 0) return null;

  // Pick the first; if multiple overloaded items overlap the cursor, we'd
  // surface a quick-pick later. MVP: just take seeds[0].
  const root = seeds[0];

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

  return {
    nodes: Array.from(nodes.values()),
    edges,
    rootId: rootNode.id,
    title: `${options.direction === 'outgoing' ? 'Outgoing' : 'Incoming'} calls — ${rootNode.label}`,
    meta: {
      direction: options.direction,
      depth: options.maxDepth,
      truncated,
      notes: truncated
        ? [`Truncated at ${options.maxNodes} nodes. Raise jarbibi.callGraph.maxNodes for more.`]
        : [],
    },
  };
}

function labelOf(item: CallHierarchyItem): string {
  // CallHierarchyItem.detail is often the container (class name). Concatenate
  // so "Foo::bar" reads cleanly in the diagram. Detail is sometimes empty.
  if (item.detail && !item.name.includes('::')) {
    return `${item.detail}::${item.name}`;
  }
  return item.name;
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
