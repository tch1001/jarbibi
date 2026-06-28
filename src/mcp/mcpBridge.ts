// File-based bridge between the VS Code extension and the stdio MCP server.
//
// The extension writes one JSON per open file:
//   .jarbibi/<sanitized-path>.codemap.json   ← current parsed structure
//   .jarbibi/<sanitized-path>.hidden.json    ← which call rows are hidden
//
// The MCP server (bin/jarbibi-mcp.mjs) reads both files via the same path
// scheme. When the LLM writes a new hidden.json the extension picks it up via
// a workspace file watcher and merges it with the user's H-key hides on the
// next refresh.
//
// The bridge is *workspace-scoped*. Files outside a workspace aren't exported
// (there's nowhere durable to put the JSON).

import * as vscode from 'vscode';
import * as path from 'path';
import { log } from '../log.js';
import type { FileMap } from '../graph/tsFileMap.js';

const BRIDGE_DIR = '.jarbibi';

/** Sanitized stable file name for the bridge: relative path with separators
 *  replaced by `__` so the filename is human-readable but unique. */
function sanitize(relPath: string): string {
  return relPath
    .replace(/^\.\//, '')
    .replace(/[\\/]/g, '__')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
}

function workspaceFor(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
  return vscode.workspace.getWorkspaceFolder(uri);
}

function bridgePaths(
  uri: vscode.Uri,
): { dir: vscode.Uri; codemap: vscode.Uri; hidden: vscode.Uri; relPath: string } | null {
  const ws = workspaceFor(uri);
  if (!ws) return null;
  const rel = path.relative(ws.uri.fsPath, uri.fsPath);
  const sanitized = sanitize(rel);
  const dir = vscode.Uri.joinPath(ws.uri, BRIDGE_DIR);
  return {
    dir,
    codemap: vscode.Uri.joinPath(dir, sanitized + '.codemap.json'),
    hidden: vscode.Uri.joinPath(dir, sanitized + '.hidden.json'),
    relPath: rel,
  };
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Write the current code map to .jarbibi/<file>.codemap.json. No-op outside
 *  a workspace. */
export async function writeCodeMapBridge(fileMap: FileMap): Promise<void> {
  const paths = bridgePaths(fileMap.uri);
  if (!paths) return;
  try {
    await vscode.workspace.fs.createDirectory(paths.dir);
    const payload = {
      filePath: paths.relPath,
      languageId: fileMap.languageId,
      nodes: fileMap.nodes.map((n) => ({
        id: n.id, label: n.label, kind: n.kind,
        ownerId: n.ownerId,
        range: rangeToJson(n.range),
        bodyRange: n.bodyRange ? rangeToJson(n.bodyRange) : undefined,
        loc: n.loc, signature: n.signature,
        // For LLM context: locals + externals are surfaced because hiding
        // suggestions need to know what kind of call each row is.
        locals: n.locals?.map((v) => ({
          name: v.name, typeHint: v.typeHint, range: v.range,
        })),
        externals: n.externals,
      })),
      edges: fileMap.edges.map((e) => ({
        from: e.from, to: e.to, kind: e.kind,
        site: e.site ? rangeToJson(e.site) : undefined,
      })),
      // Stable hide-key recipe so the LLM can produce the same strings the
      // panel uses without guessing.
      hideKeyRules: {
        intraCall: "intra:<targetName>",
        interCall: "inter:<receiver>::<calleeName>",
        caller: "caller:<callerNodeId>",
      },
      generatedAt: new Date().toISOString(),
    };
    await vscode.workspace.fs.writeFile(paths.codemap, enc.encode(JSON.stringify(payload, null, 2)));
  } catch (e) {
    log('mcp', 'writeCodeMapBridge failed:', e);
  }
}

/** Read .jarbibi/<file>.hidden.json. Returns parent_id → Set<hide_key>. */
export async function readHiddenBridge(uri: vscode.Uri): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const paths = bridgePaths(uri);
  if (!paths) return out;
  try {
    const bytes = await vscode.workspace.fs.readFile(paths.hidden);
    const parsed = JSON.parse(dec.decode(bytes)) as {
      hidden?: Record<string, string[]>;
    };
    if (parsed.hidden) {
      for (const [parentId, keys] of Object.entries(parsed.hidden)) {
        if (Array.isArray(keys)) out.set(parentId, new Set(keys));
      }
    }
  } catch {
    // file may not exist yet — empty result is fine
  }
  return out;
}

/** File-system glob pattern that matches all .hidden.json files in any
 *  workspace folder. Used by the panel to set up a file watcher. */
export function hiddenJsonGlobPattern(): vscode.GlobPattern {
  return `**/${BRIDGE_DIR}/*.hidden.json`;
}

/** Resolve a .hidden.json watcher event back to the source file URI it
 *  applies to. Returns null if the file is outside any workspace or the name
 *  doesn't decode to an existing file. */
export function sourceFileForHiddenJson(hiddenUri: vscode.Uri): vscode.Uri | null {
  const ws = vscode.workspace.getWorkspaceFolder(hiddenUri);
  if (!ws) return null;
  const base = path.basename(hiddenUri.fsPath);
  const m = base.match(/^(.+)\.hidden\.json$/);
  if (!m) return null;
  const sanitized = m[1];
  const rel = sanitized.replace(/__/g, '/');
  return vscode.Uri.joinPath(ws.uri, rel);
}

function rangeToJson(r: vscode.Range): { sl: number; sc: number; el: number; ec: number } {
  return { sl: r.start.line, sc: r.start.character, el: r.end.line, ec: r.end.character };
}
