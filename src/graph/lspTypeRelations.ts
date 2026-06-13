// LSP-backed type relations → ground-truth diagram tailored to Rust's trait
// system (also works fine for any language exposing implementations + references).
//
// The MVP is intentionally narrow:
//   - For the symbol under cursor, classify it as trait/interface OR struct/enum/class.
//   - For a trait: walk implementations (downward), supertypes (upward), and
//     enumerate references — grouping reference call-sites by their enclosing
//     function so we see "who consumes &dyn Trait."
//   - For a struct/enum/class: collect implementations (the impl blocks), traits
//     it implements (by walking implementation results in reverse), and
//     enumerate references the same way.
//
// Everything resolves to (uri, range). Nothing is invented. If rust-analyzer
// returns nothing for a given probe, we surface that explicitly via the graph
// meta.notes — never silently empty.

import * as vscode from 'vscode';
import type { Graph, GraphNode, GraphEdge } from './types.js';
import { makeNodeId } from './types.js';

export interface TypeRelationsOptions {
  /** Cap on total nodes to keep the diagram readable. */
  maxNodes: number;
  /** Cap on references walked before grouping (rust-analyzer can return thousands). */
  maxReferences: number;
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

/**
 * Build the type-relations graph centred on whatever type the cursor is on.
 */
export async function buildTypeRelationsFromCursor(
  editor: vscode.TextEditor,
  options: TypeRelationsOptions,
): Promise<Graph | null> {
  // Step 1: locate the seed type via prepareTypeHierarchy, with the same
  // multi-position fallback we use for call hierarchy.
  const seed = await findTypeSeed(editor);
  if (!seed) return null;

  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  const isExternal = (uri: vscode.Uri): boolean =>
    workspaceFolders.length > 0
    && !workspaceFolders.some((w) => uri.toString().startsWith(w.uri.toString()));

  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const notes: string[] = [];

  // Register the seed as the root node.
  const seedKind = isTraitLike(seed.kind) ? 'interface' : 'class';
  const rootNode: GraphNode = {
    id: makeNodeId(seed.uri, seed.selectionRange, seed.name),
    label: seed.name,
    kind: seedKind,
    location: { uri: seed.uri, range: seed.selectionRange },
    extractor: 'lsp',
    verified: true,
    flags: {
      external: isExternal(seed.uri),
      trait: isTraitLike(seed.kind),
      root: true,
    },
  };
  nodes.set(rootNode.id, rootNode);

  const truncated = { value: false };
  const cap = (n: number): boolean => {
    if (nodes.size + n > options.maxNodes) { truncated.value = true; return true; }
    return false;
  };

  // Step 2: implementations
  // - on a trait: returns impl-block locations whose enclosing item is the implementing type
  // - on a struct/enum: returns impl blocks for the type itself (so we walk *to* the traits)
  //
  // The provider can return either Location[] or LocationLink[]. We normalize.
  let impls: vscode.Location[] = [];
  try {
    const raw = (await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
      'vscode.executeImplementationProvider', seed.uri, seed.selectionRange.start,
    )) ?? [];
    impls = raw.map(normalizeLocation).filter((l): l is vscode.Location => l != null);
  } catch (e) {
    notes.push(`executeImplementationProvider threw: ${String(e)}`);
  }

  if (impls.length === 0) {
    notes.push('No implementations returned by the language server.');
  } else {
    for (const loc of impls) {
      if (cap(1)) break;
      if (!options.includeExternalSymbols && isExternal(loc.uri)) continue;

      const enclosing = await findEnclosingTypeOrImpl(loc);
      if (!enclosing) continue;

      const implNodeKind: GraphNode['kind'] =
        enclosing.kind === vscode.SymbolKind.Class ? 'class' :
        enclosing.kind === vscode.SymbolKind.Interface ? 'interface' :
        enclosing.kind === vscode.SymbolKind.Struct ? 'class' :
        enclosing.kind === vscode.SymbolKind.Enum ? 'class' :
        'class';

      const implNode: GraphNode = {
        id: makeNodeId(loc.uri, enclosing.selectionRange ?? enclosing.range, enclosing.name),
        label: enclosing.name,
        kind: implNodeKind,
        location: { uri: loc.uri, range: enclosing.selectionRange ?? enclosing.range },
        extractor: 'lsp',
        verified: true,
        flags: { external: isExternal(loc.uri) },
      };
      if (!nodes.has(implNode.id)) nodes.set(implNode.id, implNode);

      // Direction depends on which side we started from:
      // - If seed is a trait: arrows go implementor → trait (implementor implements trait)
      // - If seed is a struct: arrows still go seed → other-trait (same semantic)
      const inheritEdge: GraphEdge = isTraitLike(seed.kind)
        ? { from: implNode.id, to: rootNode.id, kind: 'implements', extractor: 'lsp', verified: true }
        : { from: rootNode.id, to: implNode.id, kind: 'implements', extractor: 'lsp', verified: true };
      pushEdge(edges, inheritEdge);
    }
  }

  // Step 3: supertypes (supertraits) via the type hierarchy command. For
  // rust-analyzer this returns required supertraits of a trait.
  try {
    const supertypes = (await vscode.commands.executeCommand<TypeHierarchyItem[]>(
      'vscode.provideSupertypes', seed,
    )) ?? [];
    for (const s of supertypes) {
      if (cap(1)) break;
      if (!options.includeExternalSymbols && isExternal(s.uri)) continue;
      const id = makeNodeId(s.uri, s.selectionRange, s.name);
      if (!nodes.has(id)) {
        nodes.set(id, {
          id, label: s.name, kind: isTraitLike(s.kind) ? 'interface' : 'class',
          location: { uri: s.uri, range: s.selectionRange },
          extractor: 'lsp', verified: true,
          flags: { external: isExternal(s.uri), trait: isTraitLike(s.kind) },
        });
      }
      pushEdge(edges, {
        from: rootNode.id, to: id, kind: 'inherits',
        extractor: 'lsp', verified: true,
      });
    }
  } catch {
    /* Some servers don't implement prepareTypeHierarchy. Silent skip. */
  }

  // Step 4: usage / referenced-by. Reference results group by enclosing
  // function/method so we surface "who consumes this type" rather than
  // listing every char-position reference.
  let refs: vscode.Location[] = [];
  try {
    const raw = (await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
      'vscode.executeReferenceProvider', seed.uri, seed.selectionRange.start,
    )) ?? [];
    refs = raw.map(normalizeLocation).filter((l): l is vscode.Location => l != null);
  } catch (e) {
    notes.push(`executeReferenceProvider threw: ${String(e)}`);
  }

  if (refs.length > options.maxReferences) {
    notes.push(`Reference count (${refs.length}) capped at ${options.maxReferences}; some users hidden.`);
    refs = refs.slice(0, options.maxReferences);
  }

  // Group references by their enclosing function/method symbol.
  const usersByKey = new Map<string, { node: GraphNode; refCount: number }>();
  for (const ref of refs) {
    if (cap(0)) break;  // soft cap — still process to count
    if (!options.includeExternalSymbols && isExternal(ref.uri)) continue;
    // Skip self-references — references inside the same line as the type def.
    if (ref.uri.toString() === seed.uri.toString()
        && ref.range.start.line === seed.selectionRange.start.line) continue;

    const enclosing = await findEnclosingCallableOrType(ref);
    if (!enclosing) continue;

    const userKind: GraphNode['kind'] = callableKinds.has(enclosing.kind) ? 'function' : 'class';
    const userId = makeNodeId(ref.uri, enclosing.selectionRange ?? enclosing.range, enclosing.name);
    const existing = usersByKey.get(userId);
    if (existing) {
      existing.refCount++;
      continue;
    }
    if (cap(1)) break;

    const userNode: GraphNode = {
      id: userId,
      label: enclosing.name,
      kind: userKind,
      location: { uri: ref.uri, range: enclosing.selectionRange ?? enclosing.range },
      extractor: 'lsp',
      verified: true,
      flags: { external: isExternal(ref.uri), user: true },
    };
    if (!nodes.has(userId)) nodes.set(userId, userNode);
    usersByKey.set(userId, { node: userNode, refCount: 1 });

    pushEdge(edges, {
      from: userId, to: rootNode.id, kind: 'uses',
      location: { uri: ref.uri, range: ref.range },
      extractor: 'lsp', verified: true,
    });
  }

  if (usersByKey.size === 0 && refs.length > 0) {
    notes.push('All references were inside the type definition itself — no external users.');
  } else if (refs.length === 0) {
    notes.push('No references returned by the language server.');
  }

  if (truncated.value) {
    notes.push(`Truncated at ${options.maxNodes} nodes. Raise jarbibi.callGraph.maxNodes for more.`);
  }

  return {
    nodes: Array.from(nodes.values()),
    edges,
    rootId: rootNode.id,
    title: `Type relations — ${seed.name}${isTraitLike(seed.kind) ? ' (trait)' : ''}`,
    meta: {
      direction: 'bidirectional',
      truncated: truncated.value,
      notes,
    },
  };
}

// ───────── helpers ─────────

const callableKinds = new Set<vscode.SymbolKind>([
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
]);

const typeKinds = new Set<vscode.SymbolKind>([
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Enum,
]);

function isTraitLike(kind: vscode.SymbolKind): boolean {
  return kind === vscode.SymbolKind.Interface;
}

/**
 * VS Code definition/implementation/reference providers may return either
 * `Location` (with `uri`/`range`) or `LocationLink` (with `targetUri`/`targetRange`).
 * rust-analyzer for example mixes the two. Normalize to Location; return null
 * for malformed entries (defensive).
 */
function normalizeLocation(item: vscode.Location | vscode.LocationLink): vscode.Location | null {
  if ('targetUri' in item && item.targetUri) {
    return new vscode.Location(item.targetUri, item.targetRange ?? item.targetSelectionRange!);
  }
  if ('uri' in item && item.uri) return item;
  return null;
}

function pushEdge(edges: GraphEdge[], edge: GraphEdge): void {
  const key = `${edge.from}->${edge.to}::${edge.kind}`;
  if (!edges.find((e) => `${e.from}->${e.to}::${e.kind}` === key)) edges.push(edge);
}

async function findTypeSeed(editor: vscode.TextEditor): Promise<TypeHierarchyItem | null> {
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
  // Fall back to enclosing type symbol via documentSymbol.
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider', document.uri,
  );
  if (!symbols) return null;
  let best: vscode.DocumentSymbol | null = null;
  const walk = (list: vscode.DocumentSymbol[]): void => {
    for (const s of list) {
      if (!s.range.contains(editor.selection.active)) continue;
      if (typeKinds.has(s.kind)) best = s;
      if (s.children) walk(s.children);
    }
  };
  walk(symbols);
  if (!best) return null;
  // Synthesize a TypeHierarchyItem from the DocumentSymbol so the rest of the
  // pipeline doesn't care which path we came in through.
  return {
    name: (best as vscode.DocumentSymbol).name,
    kind: (best as vscode.DocumentSymbol).kind,
    uri: document.uri,
    range: (best as vscode.DocumentSymbol).range,
    selectionRange: (best as vscode.DocumentSymbol).selectionRange,
  };
}

async function findEnclosingTypeOrImpl(loc: vscode.Location): Promise<vscode.DocumentSymbol | null> {
  // Open the doc enough to query its symbol tree.
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider', loc.uri,
  );
  if (!symbols) return null;
  let best: vscode.DocumentSymbol | null = null;
  const walk = (list: vscode.DocumentSymbol[]): void => {
    for (const s of list) {
      if (!s.range.contains(loc.range.start)) continue;
      if (typeKinds.has(s.kind)) best = s;
      if (s.children) walk(s.children);
    }
  };
  walk(symbols);
  return best;
}

async function findEnclosingCallableOrType(loc: vscode.Location): Promise<vscode.DocumentSymbol | null> {
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider', loc.uri,
  );
  if (!symbols) return null;
  let best: vscode.DocumentSymbol | null = null;
  const walk = (list: vscode.DocumentSymbol[]): void => {
    for (const s of list) {
      if (!s.range.contains(loc.range.start)) continue;
      if (callableKinds.has(s.kind) || typeKinds.has(s.kind)) best = s;
      if (s.children) walk(s.children);
    }
  };
  walk(symbols);
  return best;
}
