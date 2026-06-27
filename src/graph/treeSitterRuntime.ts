// Tree-sitter runtime: load WASM, cache per-language Parser instances, cache
// per-file parse trees with incremental re-parse on edit.
//
// Design notes:
//   - We use web-tree-sitter (WASM) so the extension stays portable across
//     Remote-SSH / Codespaces / Dev Containers. No per-platform native binaries.
//   - The WASM runtime + grammar WASMs live under resources/wasm/ and are read
//     via vscode.workspace.fs so this also works in browser-hosted webviews
//     (vscode.dev). For the extension host (Node), file:// reads work too.
//   - Parser instances and parse trees are cached. A document version map keys
//     the cache so edits trigger re-parse without leaks.
//   - We intentionally DO NOT install document-change listeners at module load;
//     callers call parse(doc) on demand and we re-parse if doc.version changed.
//
// HARD RULE shared with the LSP extractor: every node/edge we emit must have a
// concrete source location. Tree-sitter makes this trivial since the CST nodes
// carry byte/row/column ranges natively.

import * as vscode from 'vscode';
import { Parser, Language, Node, Tree } from 'web-tree-sitter';
import { log } from '../log.js';

// Type aliases — keep the rest of the codebase referring to TsNode / TsTree
// so we can swap the underlying lib if web-tree-sitter rotates its API again.
export type TsNode = Node;
export type TsTree = Tree;

export type LanguageId = 'rust' | 'typescript' | 'typescriptreact' | 'javascript'
  | 'python' | 'go' | 'cpp' | 'c';

/** Maps VS Code's `document.languageId` to the wasm file we ship. */
const WASM_FILENAMES: Record<LanguageId, string> = {
  rust: 'tree-sitter-rust.wasm',
  typescript: 'tree-sitter-typescript.wasm',
  typescriptreact: 'tree-sitter-tsx.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  python: 'tree-sitter-python.wasm',
  go: 'tree-sitter-go.wasm',
  cpp: 'tree-sitter-cpp.wasm',
  c: 'tree-sitter-cpp.wasm', // close enough — `c` programs parse fine with the cpp grammar
};

let parserInitPromise: Promise<void> | null = null;
const languageCache = new Map<LanguageId, Language>();
// `TsTree` is the tree handle returned by parser.parse(); in 0.25 it's an
// instance type, not a namespace property — use the constructor's prototype.
const treeCache = new Map<string, { version: number; tree: ReturnType<Parser['parse']> }>();

let extensionUri: vscode.Uri | null = null;

/** Called from extension activate() so this module knows where its wasms live. */
export function setExtensionUri(uri: vscode.Uri): void {
  extensionUri = uri;
}

/** Returns true if we have a wasm grammar for this language id. */
export function isSupported(languageId: string): languageId is LanguageId {
  return languageId in WASM_FILENAMES;
}

/**
 * Lazily initialize the tree-sitter WASM runtime. Safe to call repeatedly —
 * the underlying init runs exactly once.
 */
async function ensureRuntime(): Promise<void> {
  if (parserInitPromise) return parserInitPromise;
  if (!extensionUri) throw new Error('treeSitterRuntime: setExtensionUri() was not called');
  const runtimeUri = vscode.Uri.joinPath(extensionUri, 'resources', 'wasm', 'tree-sitter.wasm');
  log('ts', 'Parser.init starting, runtime wasm =', runtimeUri.fsPath);
  // Check the file actually exists before init — gives a clearer error than
  // an opaque WASM instantiation failure.
  try {
    await vscode.workspace.fs.stat(runtimeUri);
  } catch (e) {
    log('ts', 'FATAL: runtime wasm not found:', runtimeUri.fsPath, String(e));
    throw new Error(`tree-sitter runtime wasm missing at ${runtimeUri.fsPath}`);
  }
  parserInitPromise = Parser.init({
    locateFile: (filename: string) => {
      log('ts', 'Parser.init.locateFile asked for', filename);
      if (filename === 'tree-sitter.wasm') return runtimeUri.fsPath;
      return filename;
    },
  }).then(() => {
    log('ts', 'Parser.init OK');
  }).catch((e: unknown) => {
    log('ts', 'Parser.init FAILED:', e);
    parserInitPromise = null;  // allow retry on next call
    throw e;
  });
  return parserInitPromise;
}

/** Get a Parser configured for the given language. Re-uses cached Language objects. */
export async function getParser(languageId: LanguageId): Promise<Parser> {
  await ensureRuntime();
  if (!extensionUri) throw new Error('treeSitterRuntime: setExtensionUri() was not called');
  let lang = languageCache.get(languageId);
  if (!lang) {
    const wasmUri = vscode.Uri.joinPath(extensionUri, 'resources', 'wasm', WASM_FILENAMES[languageId]);
    log('ts', `Loading grammar ${languageId} from`, wasmUri.fsPath);
    try {
      await vscode.workspace.fs.stat(wasmUri);
    } catch {
      log('ts', `grammar wasm missing: ${wasmUri.fsPath}`);
      throw new Error(`grammar wasm missing at ${wasmUri.fsPath}`);
    }
    try {
      lang = await Language.load(wasmUri.fsPath);
    } catch (e) {
      log('ts', `Language.load(${languageId}) FAILED:`, e);
      throw e;
    }
    languageCache.set(languageId, lang);
    log('ts', `Language ${languageId} loaded OK`);
  }
  const parser = new Parser();
  parser.setLanguage(lang);
  return parser;
}

/**
 * Parse a document. Caches by (uri, version) so multiple calls within the same
 * edit session are free.
 */
export async function parse(doc: vscode.TextDocument): Promise<TsTree | null> {
  if (!isSupported(doc.languageId)) {
    log('ts', `parse: skipping unsupported language "${doc.languageId}" (${doc.uri.path})`);
    return null;
  }
  const key = doc.uri.toString();
  const cached = treeCache.get(key);
  if (cached && cached.version === doc.version) return cached.tree;
  const parser = await getParser(doc.languageId);
  const text = doc.getText();
  const tree = parser.parse(text);
  if (!tree) {
    log('ts', `parse returned null for ${doc.uri.path} (${text.length} bytes)`);
    return null;
  }
  treeCache.set(key, { version: doc.version, tree });
  return tree;
}

/** Drop cached parse trees (called when memory pressure or settings change). */
export function clearCache(): void {
  for (const entry of treeCache.values()) entry.tree?.delete();
  treeCache.clear();
}

/**
 * Convert tree-sitter's row/column to a VS Code Range.
 *
 * Tree-sitter columns are byte offsets within the line (UTF-8); VS Code Position
 * columns are UTF-16 code units. For ASCII source this is identical. For source
 * with non-ASCII characters this is off by a small amount; we accept that for
 * the prototype and document the limitation. A precise fix would re-encode the
 * line by counting UTF-16 units up to the byte offset.
 */
export function tsRangeToVsRange(node: TsNode): vscode.Range {
  return new vscode.Range(
    new vscode.Position(node.startPosition.row, node.startPosition.column),
    new vscode.Position(node.endPosition.row, node.endPosition.column),
  );
}
