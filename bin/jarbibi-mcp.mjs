#!/usr/bin/env node
// Jarbibi MCP server — stdio JSON-RPC.
//
// Lets an LLM (Claude Code, Cursor, etc.) inspect the verifiable structural
// data the Jarbibi VS Code extension extracts (functions, locals, in-file
// calls, external calls) and decide which decorative rows to hide so the
// resulting Code Map only shows semantically important calls.
//
// Usage:   node bin/jarbibi-mcp.mjs [<workspace-path>]
// Default workspace path is the current working directory.
//
// State files (written by the VS Code extension, read here):
//   <workspace>/.jarbibi/<sanitized>.codemap.json   (source of truth)
//   <workspace>/.jarbibi/<sanitized>.hidden.json    (read+write)
//
// The extension is the only thing that PARSES code. This server never runs
// tree-sitter itself — it only reads/writes JSON. If <file>.codemap.json is
// missing the user must open that file in VS Code with Jarbibi first.

import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

const WORKSPACE = path.resolve(process.argv[2] ?? process.cwd());
const BRIDGE_DIR = path.join(WORKSPACE, '.jarbibi');

function sanitize(relPath) {
  return relPath
    .replace(/^\.\//, '')
    .replace(/[\\/]/g, '__')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
}

function codemapPath(relOrAbs) {
  const rel = path.isAbsolute(relOrAbs) ? path.relative(WORKSPACE, relOrAbs) : relOrAbs;
  return path.join(BRIDGE_DIR, sanitize(rel) + '.codemap.json');
}
function hiddenPath(relOrAbs) {
  const rel = path.isAbsolute(relOrAbs) ? path.relative(WORKSPACE, relOrAbs) : relOrAbs;
  return path.join(BRIDGE_DIR, sanitize(rel) + '.hidden.json');
}

async function listCodeMaps() {
  if (!existsSync(BRIDGE_DIR)) return [];
  const entries = await readdir(BRIDGE_DIR);
  return entries
    .filter((n) => n.endsWith('.codemap.json'))
    .map((n) => n.replace(/\.codemap\.json$/, '').replace(/__/g, '/'));
}

async function readJson(p) {
  const bytes = await readFile(p, 'utf8');
  return JSON.parse(bytes);
}

async function writeJson(p, obj) {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(obj, null, 2));
}

// ─── Tool implementations ───────────────────────────────────────────────

const SERVER_INSTRUCTIONS = `
Jarbibi MCP exposes the verifiable structural shape of a source file as seen
by the Jarbibi VS Code extension: every function/method, its locals, its
in-file calls (resolved to call sites), and every external call grouped by
receiver. This is the source of truth — Jarbibi parses code with tree-sitter,
no LLM in the loop, so the data here cannot hallucinate. Prefer these tools
over your own reading of the source when the question is "who calls X" /
"what does Y call" / "what locals does Z have".

How to use it to reduce visual noise in a Code Map:
1. The user has a Code Map open for some file. Each function shows up to four
   sections: 'calls in this file', 'calls outside this file', 'called by in
   this file', and (if anything is hidden) 'hidden calls'.
2. Call get_code_map(file_path) to see all rows and their hide-keys. A
   hide-key is a stable string identifying a row:
      intra-call:   "intra:<targetName>"
      inter-call:   "inter:<receiver>::<calleeName>"
      caller:       "caller:<callerNodeId>"
   The hideKeyRules field in the response repeats this so you don't have to
   guess.
3. Decide which calls are decorative (logging, error formatting, trivial
   getters, .clone(), .to_string(), Vec::new(), etc.) vs semantic (the calls
   that explain what the function actually DOES).
4. Call apply_hides({file_path, hides: { "<functionId>": ["<hideKey>", ...] }})
   to hide the decorative rows. The list REPLACES any prior hides for that
   function. Pass an empty array to un-hide everything for a function.
5. Verify by calling get_code_map again — the codemap.json itself doesn't
   change but you can confirm with get_hides(file_path).

When making hide decisions, lean toward keeping rows whose receiver is 'self'
or 'this' — those usually represent state transitions. Hide standard-library
constructors and string/number formatting helpers by default unless the user
indicated otherwise.
`.trim();

const TOOLS = [
  {
    name: 'list_code_maps',
    description: 'List every file in this workspace for which the Jarbibi VS Code extension has exported a code map. These are the files you can query.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const files = await listCodeMaps();
      return { files, workspace: WORKSPACE };
    },
  },
  {
    name: 'get_code_map',
    description: 'Return the parsed structural data for a file: every function, its locals, its in-file calls (with call-site ranges), and every external call grouped by receiver. This is the source of truth — the data is parsed directly from source by tree-sitter, no model-generated content. Use this to answer "who calls X", "what does Y call", "what locals does Z declare" questions accurately.',
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string', description: 'Workspace-relative or absolute path to the file.' } },
      required: ['file_path'],
    },
    handler: async ({ file_path }) => {
      const p = codemapPath(file_path);
      if (!existsSync(p)) {
        return { error: 'No code map exported for this file. Open it in VS Code with the Jarbibi Code Map panel showing.', expectedPath: p };
      }
      return await readJson(p);
    },
  },
  {
    name: 'get_hides',
    description: 'Return the current hide map for a file: { functionId: [hideKey, ...] }. Reflects both LLM-applied hides and user H-key hides as last synced via the MCP bridge.',
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
    },
    handler: async ({ file_path }) => {
      const p = hiddenPath(file_path);
      if (!existsSync(p)) return { hidden: {} };
      return await readJson(p);
    },
  },
  {
    name: 'apply_hides',
    description: 'Replace the hide map for a file. Shape: { hides: { "<functionId>": ["intra:foo", "inter:self.db::query", ...] } }. The VS Code panel will refresh automatically on save. Pass an empty array per function to clear that function\'s hides.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        hides: {
          type: 'object',
          description: 'Map of function id → array of hide-key strings to hide.',
          additionalProperties: { type: 'array', items: { type: 'string' } },
        },
      },
      required: ['file_path', 'hides'],
    },
    handler: async ({ file_path, hides }) => {
      const p = hiddenPath(file_path);
      const payload = { filePath: file_path, hidden: hides, updatedAt: new Date().toISOString() };
      await writeJson(p, payload);
      return { ok: true, wrote: p, functionCount: Object.keys(hides).length };
    },
  },
  {
    name: 'clear_hides',
    description: 'Clear hides for a file. If function_id given, only that function; else clear all.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        function_id: { type: 'string', description: 'Optional. If omitted, clears every function in the file.' },
      },
      required: ['file_path'],
    },
    handler: async ({ file_path, function_id }) => {
      const p = hiddenPath(file_path);
      if (!existsSync(p)) return { ok: true, note: 'no hide file existed' };
      const current = await readJson(p);
      if (!function_id) {
        current.hidden = {};
      } else if (current.hidden) {
        delete current.hidden[function_id];
      }
      current.updatedAt = new Date().toISOString();
      await writeJson(p, current);
      return { ok: true };
    },
  },
];

// ─── JSON-RPC plumbing ──────────────────────────────────────────────────

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  // Each line is one JSON-RPC envelope (line-delimited per MCP transport).
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    void handleLine(line);
  }
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); }
  catch (e) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'jarbibi-mcp', version: '0.1.0' },
          capabilities: { tools: { listChanged: false } },
          instructions: SERVER_INSTRUCTIONS,
        },
      });
      return;
    }
    if (method === 'notifications/initialized') {
      // No response required for notifications.
      return;
    }
    if (method === 'tools/list') {
      send({
        jsonrpc: '2.0', id,
        result: {
          tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        },
      });
      return;
    }
    if (method === 'tools/call') {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${params?.name}` } });
        return;
      }
      try {
        const out = await tool.handler(params.arguments ?? {});
        send({
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] },
        });
      } catch (e) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(e?.message ?? e) } });
      }
      return;
    }
    // Unknown method.
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message ?? e) } });
  }
}

// Best-effort: ensure .jarbibi/ exists so the LLM's first apply_hides call
// doesn't race a missing-directory error.
try {
  if (!existsSync(BRIDGE_DIR)) {
    await mkdir(BRIDGE_DIR, { recursive: true });
  }
} catch { /* ignore */ }

process.stderr.write(`[jarbibi-mcp] ready (workspace=${WORKSPACE})\n`);
