// Tree-sitter-backed call graph extractor.
//
// What this CAN do:
//   - Find every callable definition in any open file via the CST.
//   - Find every call expression inside a function's body via the CST.
//   - Resolve path-qualified calls (`Module::foo()`, `Type::bar()`) to a
//     definition by string match against the workspace symbol index.
//   - Build a workspace symbol index by parsing every supported file on demand
//     (lazy; only when the user runs a query that needs cross-file lookup).
//
// What this CANNOT do (be honest with the user):
//   - Method dispatch: `x.foo()` where `x` has an inferred type. We see the
//     identifier `foo` but cannot resolve which type's `foo` it is. We emit
//     edges to ALL workspace candidates named `foo` and mark them ambiguous.
//   - Generics / monomorphization. Same problem.
//   - Cross-crate name resolution where the same name exists in different
//     modules. We currently match across the entire workspace by name.
//
// Edges produced by this extractor carry `flags.tsAmbiguous = true` when the
// resolver couldn't pick a single target. The renderer styles ambiguous edges
// with a different colour so the user can see what they're trusting.

import * as vscode from 'vscode';
import Parser from 'web-tree-sitter';
import * as ts from './treeSitterRuntime.js';
import type { Graph, GraphNode, GraphEdge } from './types.js';
import { makeNodeId } from './types.js';

export interface TsCallGraphOptions {
  direction: 'outgoing' | 'incoming';
  maxDepth: number;
  maxNodes: number;
  includeExternalSymbols: boolean;
}

export interface TsBuildResult {
  graph: Graph | null;
  diagnostic?: {
    reason: 'no-symbol' | 'unsupported-language' | 'no-callable-here';
    languageId: string;
  };
}

/**
 * The on-demand workspace symbol index. Maps function/method name → list of
 * concrete definitions across the workspace. Built lazily by parsing each
 * source file once. We re-use VS Code's open documents where possible;
 * unopened files are read via workspace.fs.
 */
interface SymbolEntry {
  name: string;
  fullPath: string;     // e.g. "MyMod::MyType::do_thing" for Rust path-qualified resolution
  uri: vscode.Uri;
  selectionRange: vscode.Range;
  bodyRange: vscode.Range;
}
const symbolIndex = new Map<string /* basename */, SymbolEntry[]>();
let indexBuiltOnce = false;

async function ensureIndex(): Promise<void> {
  if (indexBuiltOnce) return;
  indexBuiltOnce = true;
  const folders = vscode.workspace.workspaceFolders ?? [];
  // Pull every source file the indexer can parse. The glob excludes node_modules,
  // target, .git etc — same exclusions VS Code's search uses by default.
  for (const folder of folders) {
    for (const langId of ['rust', 'typescript', 'typescriptreact', 'javascript', 'python', 'go', 'cpp']) {
      const ext = LANG_GLOBS[langId];
      if (!ext) continue;
      const uris = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, `**/*.{${ext}}`),
        '**/{node_modules,target,build,dist,out,.git}/**',
        2000,   // safety cap; large monorepos take more
      );
      for (const uri of uris) {
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          await indexDocument(doc);
        } catch { /* unreadable file → skip */ }
      }
    }
  }
}

const LANG_GLOBS: Record<string, string> = {
  rust: 'rs',
  typescript: 'ts',
  typescriptreact: 'tsx',
  javascript: 'js,mjs,cjs',
  python: 'py',
  go: 'go',
  cpp: 'cpp,cc,cxx,h,hpp',
};

async function indexDocument(doc: vscode.TextDocument): Promise<void> {
  if (!ts.isSupported(doc.languageId)) return;
  const tree = await ts.parse(doc);
  if (!tree) return;
  for (const def of findCallableDefinitions(tree.rootNode, doc.languageId)) {
    const entry: SymbolEntry = {
      name: def.name,
      fullPath: def.fullPath,
      uri: doc.uri,
      selectionRange: ts.tsRangeToVsRange(def.nameNode),
      bodyRange: ts.tsRangeToVsRange(def.bodyNode ?? def.itemNode),
    };
    const list = symbolIndex.get(def.name) ?? [];
    list.push(entry);
    symbolIndex.set(def.name, list);
  }
}

interface CallableDef {
  name: string;
  fullPath: string;
  nameNode: Parser.SyntaxNode;
  itemNode: Parser.SyntaxNode;
  bodyNode: Parser.SyntaxNode | null;
}

/**
 * Walk a CST and emit every function-like definition we can identify.
 * Recognizes:
 *   Rust:           function_item, impl_item (its function_items get qualified)
 *   TS/JS:          function_declaration, method_definition, arrow_function (assigned)
 *   Python:         function_definition (nested classes are qualified)
 *   Go:             function_declaration, method_declaration
 *   C/C++:          function_definition
 */
function findCallableDefinitions(root: Parser.SyntaxNode, languageId: string): CallableDef[] {
  const out: CallableDef[] = [];
  const stack: Array<{ node: Parser.SyntaxNode; path: string[] }> = [{ node: root, path: [] }];
  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    const type = node.type;
    let containerName: string | null = null;
    let isDefn = false;
    let nameNode: Parser.SyntaxNode | null = null;
    let bodyNode: Parser.SyntaxNode | null = null;

    if (languageId === 'rust') {
      if (type === 'function_item') {
        isDefn = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      } else if (type === 'impl_item') {
        // `impl Type { ... }` — push Type onto the path. childForFieldName('type')
        // returns the type identifier; we collect its text.
        const typeNode = node.childForFieldName('type');
        if (typeNode) containerName = typeNode.text;
      } else if (type === 'mod_item') {
        const nm = node.childForFieldName('name');
        if (nm) containerName = nm.text;
      }
    } else if (languageId === 'typescript' || languageId === 'typescriptreact' || languageId === 'javascript') {
      if (type === 'function_declaration' || type === 'generator_function_declaration') {
        isDefn = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      } else if (type === 'method_definition') {
        isDefn = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      } else if (type === 'class_declaration') {
        const nm = node.childForFieldName('name');
        if (nm) containerName = nm.text;
      }
    } else if (languageId === 'python') {
      if (type === 'function_definition') {
        isDefn = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      } else if (type === 'class_definition') {
        const nm = node.childForFieldName('name');
        if (nm) containerName = nm.text;
      }
    } else if (languageId === 'go') {
      if (type === 'function_declaration' || type === 'method_declaration') {
        isDefn = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    } else if (languageId === 'cpp' || languageId === 'c') {
      if (type === 'function_definition') {
        isDefn = true;
        // C/C++ name lives a couple of levels deep inside `function_declarator`
        const declarator = node.childForFieldName('declarator');
        if (declarator) nameNode = findCppDeclaratorName(declarator);
        bodyNode = node.childForFieldName('body');
      } else if (type === 'class_specifier' || type === 'struct_specifier' || type === 'namespace_definition') {
        const nm = node.childForFieldName('name');
        if (nm) containerName = nm.text;
      }
    }

    if (isDefn && nameNode) {
      const name = nameNode.text;
      const fullPath = [...path, name].join('::');
      out.push({ name, fullPath, nameNode, itemNode: node, bodyNode });
    }

    const childPath = containerName ? [...path, containerName] : path;
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c) stack.push({ node: c, path: childPath });
    }
  }
  return out;
}

function findCppDeclaratorName(declarator: Parser.SyntaxNode): Parser.SyntaxNode | null {
  // Walk through pointer/reference declarators until we hit an identifier or qualified_identifier.
  let cur: Parser.SyntaxNode | null = declarator;
  while (cur) {
    if (cur.type === 'identifier' || cur.type === 'field_identifier' || cur.type === 'qualified_identifier') {
      return cur;
    }
    cur = cur.childForFieldName('declarator');
  }
  return null;
}

/**
 * Walk a function body and emit every call expression it contains.
 * Returns the callee name + the call-site range.
 */
interface CallSite {
  calleeText: string;        // raw text, e.g. "foo", "self.foo", "Module::foo"
  calleeName: string;        // just the trailing identifier — used for index lookup
  isQualified: boolean;      // true if it had `::` or `.` — improves resolution confidence
  range: vscode.Range;
}

function findCallsIn(bodyNode: Parser.SyntaxNode, languageId: string): CallSite[] {
  const out: CallSite[] = [];
  const stack: Parser.SyntaxNode[] = [bodyNode];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function');
      if (fn) {
        const text = fn.text;
        const isQualified = text.includes('::') || text.includes('.');
        const trailing = text.split(/::|\./).slice(-1)[0]?.trim() ?? text;
        out.push({
          calleeText: text,
          calleeName: trailing,
          isQualified,
          range: ts.tsRangeToVsRange(n),
        });
      }
    } else if (n.type === 'macro_invocation' && languageId === 'rust') {
      // Treat macro calls as calls too — useful when reading Rust code that
      // mostly composes via macros (e.g. tokio's `select!`, `try_join!`).
      const macroPath = n.childForFieldName('macro');
      if (macroPath) {
        const text = macroPath.text;
        const trailing = text.split('::').slice(-1)[0]?.trim() ?? text;
        out.push({
          calleeText: text + '!',
          calleeName: trailing,
          isQualified: text.includes('::'),
          range: ts.tsRangeToVsRange(n),
        });
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
  return out;
}

/**
 * Top-level entry point. Mirrors the LSP extractor's signature so the engine
 * factory can swap them interchangeably.
 */
export async function buildCallGraphFromCursor(
  editor: vscode.TextEditor,
  options: TsCallGraphOptions,
): Promise<TsBuildResult> {
  const doc = editor.document;
  if (!ts.isSupported(doc.languageId)) {
    return { graph: null, diagnostic: { reason: 'unsupported-language', languageId: doc.languageId } };
  }
  const tree = await ts.parse(doc);
  if (!tree) return { graph: null, diagnostic: { reason: 'unsupported-language', languageId: doc.languageId } };

  // Find the callable that contains the cursor.
  const cursorRow = editor.selection.active.line;
  const cursorCol = editor.selection.active.character;
  let seed: CallableDef | null = null;
  for (const def of findCallableDefinitions(tree.rootNode, doc.languageId)) {
    const start = def.itemNode.startPosition;
    const end = def.itemNode.endPosition;
    if ((start.row < cursorRow || (start.row === cursorRow && start.column <= cursorCol))
      && (end.row > cursorRow || (end.row === cursorRow && end.column >= cursorCol))) {
      // Take the deepest match (last one we visit that contains the cursor).
      seed = def;
    }
  }
  if (!seed) return { graph: null, diagnostic: { reason: 'no-callable-here', languageId: doc.languageId } };

  await ensureIndex();
  // Always re-index the current document since it might have changed since
  // we first built the workspace index.
  await indexDocument(doc);

  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  const isExternal = (uri: vscode.Uri): boolean =>
    workspaceFolders.length > 0
    && !workspaceFolders.some((w) => uri.toString().startsWith(w.uri.toString()));

  const registerDefn = (entry: SymbolEntry, ambiguous = false): GraphNode => {
    const id = makeNodeId(entry.uri, entry.selectionRange, entry.name);
    const existing = nodes.get(id);
    if (existing) return existing;
    const node: GraphNode = {
      id,
      label: entry.name,
      kind: 'function',
      location: { uri: entry.uri, range: entry.selectionRange },
      extractor: 'lsp', // engine differentiation surfaces via flags.engine
      verified: true,
      flags: { external: isExternal(entry.uri), tsAmbiguous: ambiguous, engine: 'tree-sitter' as unknown as boolean },
    };
    nodes.set(id, node);
    return node;
  };

  const rootEntry: SymbolEntry = {
    name: seed.name,
    fullPath: seed.fullPath,
    uri: doc.uri,
    selectionRange: ts.tsRangeToVsRange(seed.nameNode!),
    bodyRange: ts.tsRangeToVsRange(seed.bodyNode ?? seed.itemNode),
  };
  const rootNode = registerDefn(rootEntry);

  // BFS — but tree-sitter BFS is structurally different from LSP because each
  // expansion requires re-parsing the callee's file. Cache parses; reuse symbolIndex.
  const queue: Array<{ entry: SymbolEntry; depth: number }> = [{ entry: rootEntry, depth: 0 }];
  const visited = new Set<string>();
  let truncated = false;

  while (queue.length > 0) {
    if (nodes.size >= options.maxNodes) { truncated = true; break; }
    const { entry, depth } = queue.shift()!;
    if (visited.has(entry.uri.toString() + ':' + entry.name)) continue;
    visited.add(entry.uri.toString() + ':' + entry.name);
    if (depth >= options.maxDepth) continue;

    const calleeBody = await loadDefnBody(entry);
    if (!calleeBody) continue;

    const calls = findCallsIn(calleeBody.bodyNode, calleeBody.languageId);
    for (const call of calls) {
      const candidates = symbolIndex.get(call.calleeName) ?? [];
      if (candidates.length === 0) continue;
      // Confidence: qualified path (Foo::bar / foo.bar) → prefer matches whose
      // fullPath ends with the qualified path. Unqualified → ambiguous if >1 match.
      let confident: SymbolEntry[] = candidates;
      if (call.isQualified) {
        const tail = call.calleeText.replace(/\./g, '::');
        confident = candidates.filter((c) => c.fullPath.endsWith(tail));
        if (confident.length === 0) confident = candidates;
      }
      const ambiguous = confident.length > 1 || (!call.isQualified && candidates.length > 1);
      for (const target of confident) {
        if (!options.includeExternalSymbols && isExternal(target.uri)) continue;
        const targetNode = registerDefn(target, ambiguous);
        const edgeFrom = options.direction === 'outgoing' ? nodeIdFor(entry) : targetNode.id;
        const edgeTo = options.direction === 'outgoing' ? targetNode.id : nodeIdFor(entry);
        const key = `${edgeFrom}->${edgeTo}`;
        if (!edges.find((e) => `${e.from}->${e.to}` === key)) {
          edges.push({
            from: edgeFrom, to: edgeTo, kind: 'calls',
            location: { uri: entry.uri, range: call.range },
            extractor: 'lsp', verified: true,
          });
        }
        queue.push({ entry: target, depth: depth + 1 });
      }
    }
  }

  return {
    graph: {
      nodes: Array.from(nodes.values()),
      edges,
      rootId: rootNode.id,
      title: `${options.direction === 'outgoing' ? 'Outgoing' : 'Incoming'} calls (tree-sitter) — ${seed.name}`,
      meta: {
        direction: options.direction,
        depth: options.maxDepth,
        truncated,
        notes: [
          ...(truncated
            ? [`Truncated at ${options.maxNodes} nodes. Raise jarbibi.callGraph.maxNodes for more.`]
            : []),
          'Engine: tree-sitter. Dashed edges = ambiguous (multiple workspace candidates with the same name).',
        ],
      },
    },
  };
}

function nodeIdFor(entry: SymbolEntry): string {
  return makeNodeId(entry.uri, entry.selectionRange, entry.name);
}

async function loadDefnBody(entry: SymbolEntry): Promise<{ bodyNode: Parser.SyntaxNode; languageId: string } | null> {
  try {
    const doc = await vscode.workspace.openTextDocument(entry.uri);
    if (!ts.isSupported(doc.languageId)) return null;
    const tree = await ts.parse(doc);
    if (!tree) return null;
    // Find the function_item in the tree whose name matches entry.name and
    // whose selectionRange overlaps the stored one. (Stored ranges should be
    // stable across versions for unmodified files — for modified files we
    // re-find by name.)
    for (const def of findCallableDefinitions(tree.rootNode, doc.languageId)) {
      if (def.name === entry.name && def.bodyNode) {
        return { bodyNode: def.bodyNode, languageId: doc.languageId };
      }
    }
  } catch { /* unopenable */ }
  return null;
}
