// Benchmark: how long does tree-sitter take to parse + extract a per-file
// semantic graph, for files of varying sizes?
//
// We feed it the actual Jarbibi source files (TypeScript), a synthetic large
// Rust file (the wasm-built tree-sitter-rust grammar.json output isn't ideal
// for this, so we generate one), and report per-file timings.
//
// Run: node test/run-codemap-bench.mjs

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Parser from '/home/degen2/jarbibi/node_modules/web-tree-sitter/tree-sitter.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(__dirname, '..');

await Parser.init({
  locateFile(fn) {
    if (fn === 'tree-sitter.wasm') return join(ROOT, 'resources/wasm/tree-sitter.wasm');
    return fn;
  },
});

const langs = {
  rust: await loadLang('tree-sitter-rust.wasm'),
  typescript: await loadLang('tree-sitter-typescript.wasm'),
  python: await loadLang('tree-sitter-python.wasm'),
  go: await loadLang('tree-sitter-go.wasm'),
};
async function loadLang(file) {
  return Parser.Language.load(join(ROOT, 'resources/wasm', file));
}

function pickLang(file) {
  if (file.endsWith('.rs')) return 'rust';
  if (file.endsWith('.ts') || file.endsWith('.tsx')) return 'typescript';
  if (file.endsWith('.py')) return 'python';
  if (file.endsWith('.go')) return 'go';
  return null;
}

// Mirror of tsFileMap's extract logic for benchmarking. Identical in shape,
// so we measure the same work.
function extract(tree, languageId) {
  const nodes = [];
  const edges = [];
  const callMap = new Map();
  const nodesByName = new Map();
  function register(n) {
    nodes.push(n);
    if (n.kind !== 'type') {
      const list = nodesByName.get(n.label) ?? [];
      list.push(n); nodesByName.set(n.label, list);
    }
  }
  const stack = [{ node: tree.rootNode, ownerStack: [] }];
  while (stack.length > 0) {
    const { node, ownerStack } = stack.pop();
    const owner = ownerStack[ownerStack.length - 1];
    let newOwner = null, isCallable = false, nameNode = null, bodyNode = null;

    if (languageId === 'rust') {
      if (['struct_item', 'enum_item', 'trait_item'].includes(node.type)) {
        const nm = node.childForFieldName('name');
        if (nm) { newOwner = { id: idOf(node), label: nm.text, kind: 'type' }; register(newOwner); }
      } else if (node.type === 'function_item') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      } else if (node.type === 'impl_item') {
        const t = node.childForFieldName('type');
        if (t) newOwner = ownerStack.find((o) => o.label === t.text) ?? null;
      }
    } else if (languageId === 'typescript') {
      if (['class_declaration', 'interface_declaration', 'type_alias_declaration'].includes(node.type)) {
        const nm = node.childForFieldName('name');
        if (nm) { newOwner = { id: idOf(node), label: nm.text, kind: 'type' }; register(newOwner); }
      } else if (['method_definition', 'function_declaration'].includes(node.type)) {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    } else if (languageId === 'python') {
      if (node.type === 'class_definition') {
        const nm = node.childForFieldName('name');
        if (nm) { newOwner = { id: idOf(node), label: nm.text, kind: 'type' }; register(newOwner); }
      } else if (node.type === 'function_definition') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    } else if (languageId === 'go') {
      if (node.type === 'type_declaration') {
        // skip walking into for benchmark — we still register
        for (let i = 0; i < node.namedChildCount; i++) {
          const s = node.namedChild(i);
          if (s?.type === 'type_spec') {
            const nm = s.childForFieldName('name');
            if (nm) register({ id: idOf(s), label: nm.text, kind: 'type' });
          }
        }
      } else if (['function_declaration', 'method_declaration'].includes(node.type)) {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    }

    if (isCallable && nameNode) {
      const callable = { id: idOf(node), label: nameNode.text, kind: owner ? 'method' : 'function', ownerId: owner?.id };
      register(callable);
      if (owner) edges.push({ from: owner.id, to: callable.id, kind: 'has-method' });
      if (bodyNode) callMap.set(callable.id, listCallees(bodyNode, languageId));
    }
    const childOwnerStack = newOwner ? [...ownerStack, newOwner] : ownerStack;
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c) stack.push({ node: c, ownerStack: childOwnerStack });
    }
  }
  for (const [callerId, callees] of callMap.entries()) {
    for (const calleeName of callees) {
      const targets = nodesByName.get(calleeName) ?? [];
      for (const t of targets) {
        if (t.id === callerId) continue;
        edges.push({ from: callerId, to: t.id, kind: 'calls' });
      }
    }
  }
  return { nodes, edges };
}

function listCallees(body, languageId) {
  const out = []; const seen = new Set();
  const stack = [body];
  while (stack.length > 0) {
    const n = stack.pop();
    if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function');
      if (fn) {
        const trailing = fn.text.split(/::|\./).slice(-1)[0]?.trim();
        if (trailing && !seen.has(trailing)) { seen.add(trailing); out.push(trailing); }
      }
    } else if (n.type === 'macro_invocation' && languageId === 'rust') {
      const m = n.childForFieldName('macro');
      if (m) {
        const trailing = m.text.split('::').slice(-1)[0]?.trim();
        if (trailing && !seen.has(trailing)) { seen.add(trailing); out.push(trailing); }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i); if (c) stack.push(c);
    }
  }
  return out;
}

function idOf(node) {
  return `n:${node.type}:${node.startPosition.row}:${node.startPosition.column}`;
}

// Collect candidate files
function findFiles(root) {
  const out = [];
  function walk(p) {
    let entries; try { entries = readdirSync(p); } catch { return; }
    for (const name of entries) {
      if (['node_modules', 'target', 'dist', 'out', '.git'].includes(name)) continue;
      const full = join(p, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (pickLang(name)) out.push({ path: full, size: stat.size });
    }
  }
  walk(root);
  return out;
}

const cases = [];
// Bench our own jarbibi src/
for (const f of findFiles(join(ROOT, 'src'))) cases.push(f);
// Synthesize a 2,000-line Rust file for the big-file scenario.
const bigRust = generateLargeRust(2000);
cases.push({ path: '<synthetic-2k-lines.rs>', size: bigRust.length, content: bigRust });
// Also a 10k-line one
const huge = generateLargeRust(10000);
cases.push({ path: '<synthetic-10k-lines.rs>', size: huge.length, content: huge });

function generateLargeRust(lines) {
  const parts = [];
  let i = 0;
  while (i < lines) {
    const idx = parts.length;
    parts.push(`pub struct S${idx} { a: i32, b: String, c: Vec<u8> }`);
    parts.push(`impl S${idx} {`);
    parts.push(`    pub fn new() -> Self { Self { a: 0, b: String::new(), c: vec![] } }`);
    parts.push(`    pub fn process(&self) -> i32 { self.helper() + ${idx} }`);
    parts.push(`    pub fn helper(&self) -> i32 { self.a + ${idx} }`);
    parts.push(`}`);
    parts.push('');
    i += 7;
  }
  return parts.join('\n');
}

// Pre-instantiate parsers per language (mirrors extension behavior).
const parsers = {};
for (const [name, lang] of Object.entries(langs)) {
  const p = new Parser(); p.setLanguage(lang); parsers[name] = p;
}

console.log('size      parse    extract   nodes  edges   file');
console.log('────────────────────────────────────────────────────────────────────────');

const summary = { count: 0, totalParse: 0, totalExtract: 0, totalBytes: 0, slowest: { ms: 0, file: '' } };

for (const f of cases) {
  const lang = pickLang(f.path);
  if (!lang) continue;
  const content = f.content ?? readFileSync(f.path, 'utf8');
  const parser = parsers[lang];
  // Warm cache once (first parse for a language pays JIT overhead)
  parser.parse(content);

  // Now measure (best-of-3)
  let bestParse = Infinity, bestExtract = Infinity, lastNodes = 0, lastEdges = 0;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const tree = parser.parse(content);
    const t1 = performance.now();
    const { nodes, edges } = extract(tree, lang);
    const t2 = performance.now();
    if (t1 - t0 < bestParse) bestParse = t1 - t0;
    if (t2 - t1 < bestExtract) bestExtract = t2 - t1;
    lastNodes = nodes.length; lastEdges = edges.length;
  }
  const sz = `${(f.size / 1024).toFixed(1).padStart(6)}KB`;
  const total = bestParse + bestExtract;
  if (total > summary.slowest.ms) summary.slowest = { ms: total, file: f.path };
  summary.count++; summary.totalParse += bestParse; summary.totalExtract += bestExtract; summary.totalBytes += f.size;
  const shortPath = f.path.startsWith('<') ? f.path : f.path.replace(ROOT + '/', '');
  console.log(`${sz}   ${bestParse.toFixed(1).padStart(6)}ms ${bestExtract.toFixed(1).padStart(7)}ms  ${String(lastNodes).padStart(5)} ${String(lastEdges).padStart(5)}  ${shortPath}`);
}

console.log('────────────────────────────────────────────────────────────────────────');
console.log(`${summary.count} files · ${(summary.totalBytes / 1024).toFixed(0)} KB`);
console.log(`mean parse:   ${(summary.totalParse / summary.count).toFixed(1)}ms`);
console.log(`mean extract: ${(summary.totalExtract / summary.count).toFixed(1)}ms`);
console.log(`slowest:      ${summary.slowest.ms.toFixed(1)}ms  (${summary.slowest.file})`);
console.log(`throughput:   ${(summary.totalBytes / 1024 / ((summary.totalParse + summary.totalExtract) / 1000) | 0)} KB/s`);
