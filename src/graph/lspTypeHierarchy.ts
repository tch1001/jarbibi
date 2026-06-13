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

async function findTypeHierarchySeed(
  editor: vscode.TextEditor,
): Promise<TypeHierarchyItem | null> {
  const document = editor.document;
  const tryAt = async (pos: vscode.Position): Promise<TypeHierarchyItem | null> => {
    const r = await vscode.commands.executeCommand<TypeHierarchyItem[]>(
      'vscode.prepareTypeHierarchy', document.uri, pos,
    );
    return r && r.length > 0 ? r[0] : null;
  };
  let item = await tryAt(editor.selection.active);
  if (item) return item;
  const wordRange = document.getWordRangeAtPosition(editor.selection.active);
  if (wordRange) {
    item = await tryAt(wordRange.start);
    if (item) return item;
  }
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider', document.uri,
  );
  if (symbols && symbols.length > 0) {
    const enclosing = findDeepestTypeEnclosing(symbols, editor.selection.active);
    if (enclosing) return tryAt(enclosing.selectionRange.start);
  }
  return null;
}

function findDeepestTypeEnclosing(
  symbols: vscode.DocumentSymbol[],
  position: vscode.Position,
): vscode.DocumentSymbol | null {
  const typeKinds = new Set<vscode.SymbolKind>([
    vscode.SymbolKind.Class,
    vscode.SymbolKind.Interface,
    vscode.SymbolKind.Struct,
    vscode.SymbolKind.Enum,
  ]);
  let best: vscode.DocumentSymbol | null = null;
  const walk = (list: vscode.DocumentSymbol[]): void => {
    for (const s of list) {
      if (!s.range.contains(position)) continue;
      if (typeKinds.has(s.kind)) best = s;
      if (s.children && s.children.length > 0) walk(s.children);
    }
  };
  walk(symbols);
  return best;
}

export async function buildTypeHierarchyFromCursor(
  editor: vscode.TextEditor,
  options: TypeHierarchyOptions,
): Promise<Graph | null> {
  const root = await findTypeHierarchySeed(editor);
  if (!root) return null;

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
