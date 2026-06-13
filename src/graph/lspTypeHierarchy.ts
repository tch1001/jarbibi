// LSP-backed type hierarchy → ground-truth class diagram (lightweight).
//
// vscode commands used:
//   'vscode.prepareTypeHierarchy'  → TypeHierarchyItem[] at a position
//   'vscode.provideSupertypes'     → TypeHierarchyItem[]
//   'vscode.provideSubtypes'       → TypeHierarchyItem[]
//
// Note: this gives the inheritance graph only. Member fields/methods on each
// class come from documentSymbols on the class's file — Phase 3 will pair with
// clang-uml for richer C++ class diagrams.

import * as vscode from 'vscode';
import type { Graph, GraphNode, GraphEdge } from './types.js';
import { makeNodeId } from './types.js';

export interface TypeHierarchyOptions {
  maxDepth: number;
  maxNodes: number;
  includeExternalSymbols: boolean;
}

interface TypeHierarchyItem {
  name: string;
  kind: vscode.SymbolKind;
  uri: vscode.Uri;
  range: vscode.Range;
  selectionRange: vscode.Range;
  detail?: string;
}

export async function buildTypeHierarchyFromCursor(
  editor: vscode.TextEditor,
  options: TypeHierarchyOptions,
): Promise<Graph | null> {
  const position = editor.selection.active;
  const document = editor.document;

  const seeds = await vscode.commands.executeCommand<TypeHierarchyItem[]>(
    'vscode.prepareTypeHierarchy', document.uri, position,
  );
  if (!seeds || seeds.length === 0) return null;
  const root = seeds[0];

  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  const isExternal = (uri: vscode.Uri): boolean =>
    workspaceFolders.length > 0
    && !workspaceFolders.some((w) => uri.toString().startsWith(w.uri.toString()));

  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const visited = new Set<string>();
  let truncated = false;

  const register = (item: TypeHierarchyItem): GraphNode => {
    const id = makeNodeId(item.uri, item.selectionRange, item.name);
    const cached = nodes.get(id);
    if (cached) return cached;
    const node: GraphNode = {
      id,
      label: item.name,
      kind: item.kind === vscode.SymbolKind.Interface ? 'interface' : 'class',
      location: { uri: item.uri, range: item.selectionRange },
      extractor: 'lsp',
      verified: true,
      flags: { external: isExternal(item.uri) },
    };
    nodes.set(id, node);
    return node;
  };

  const rootNode = register(root);

  // Walk supertypes (up) and subtypes (down) independently
  const walk = async (
    direction: 'super' | 'sub',
  ): Promise<void> => {
    const queue: Array<{ item: TypeHierarchyItem; depth: number }> = [
      { item: root, depth: 0 },
    ];
    while (queue.length > 0) {
      if (nodes.size >= options.maxNodes) { truncated = true; break; }
      const { item, depth } = queue.shift()!;
      if (depth >= options.maxDepth) continue;
      const fromNode = register(item);
      const visitKey = `${direction}:${fromNode.id}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      const command = direction === 'super'
        ? 'vscode.provideSupertypes'
        : 'vscode.provideSubtypes';
      let related: TypeHierarchyItem[] = [];
      try {
        related = (await vscode.commands.executeCommand<TypeHierarchyItem[]>(command, item)) ?? [];
      } catch { continue; }

      for (const rel of related) {
        if (!options.includeExternalSymbols && isExternal(rel.uri)) continue;
        const relNode = register(rel);
        // Edge direction: child → parent (inherits). For sub walk: rel is the child.
        const edgeFrom = direction === 'super' ? fromNode.id : relNode.id;
        const edgeTo = direction === 'super' ? relNode.id : fromNode.id;
        const edgeKey = `${edgeFrom}->${edgeTo}`;
        if (!edges.find((e) => `${e.from}->${e.to}` === edgeKey)) {
          edges.push({
            from: edgeFrom, to: edgeTo, kind: 'inherits',
            extractor: 'lsp', verified: true,
          });
        }
        queue.push({ item: rel, depth: depth + 1 });
      }
    }
  };

  await walk('super');
  await walk('sub');

  return {
    nodes: Array.from(nodes.values()),
    edges,
    rootId: rootNode.id,
    title: `Class hierarchy — ${rootNode.label}`,
    meta: {
      direction: 'bidirectional',
      depth: options.maxDepth,
      truncated,
      notes: truncated
        ? [`Truncated at ${options.maxNodes} nodes. Raise jarbibi.callGraph.maxNodes for more.`]
        : [],
    },
  };
}
