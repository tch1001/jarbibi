// Coverage harness with web-tree-sitter 0.22 API
import { readFileSync } from 'node:fs';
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
const rust = await Parser.Language.load(join(ROOT, 'resources/wasm/tree-sitter-rust.wasm'));
const parser = new Parser();
parser.setLanguage(rust);

const fixture = readFileSync(join(ROOT, 'test/coverage-fixture/lib.rs'), 'utf8');
const tree = parser.parse(fixture);
if (!tree) { console.error('no tree'); process.exit(1); }

function findCallables(root) {
  const out = [];
  const stack = [{ node: root, path: [] }];
  while (stack.length > 0) {
    const { node, path } = stack.pop();
    let containerName = null;
    if (node.type === 'function_item') {
      const nm = node.childForFieldName('name');
      const body = node.childForFieldName('body');
      if (nm) out.push({ name: nm.text, fullPath: [...path, nm.text].join('::'), body, item: node });
    } else if (node.type === 'impl_item') {
      const t = node.childForFieldName('type'); if (t) containerName = t.text;
    } else if (node.type === 'mod_item') {
      const nm = node.childForFieldName('name'); if (nm) containerName = nm.text;
    }
    const childPath = containerName ? [...path, containerName] : path;
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c) stack.push({ node: c, path: childPath });
    }
  }
  return out;
}

function findCalls(bodyNode) {
  const out = [];
  const stack = [bodyNode];
  while (stack.length > 0) {
    const n = stack.pop();
    if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function');
      if (fn) {
        const text = fn.text;
        const isQualified = text.includes('::') || text.includes('.');
        const trailing = text.split(/::|\./).slice(-1)[0]?.trim() ?? text;
        out.push({ text, name: trailing, isQualified, range: [n.startPosition, n.endPosition] });
      }
    } else if (n.type === 'macro_invocation') {
      const macroPath = n.childForFieldName('macro');
      if (macroPath) {
        const text = macroPath.text;
        const trailing = text.split('::').slice(-1)[0]?.trim() ?? text;
        out.push({ text: text + '!', name: trailing, isQualified: text.includes('::'), range: [n.startPosition, n.endPosition] });
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
  return out;
}

const callables = findCallables(tree.rootNode);
const byName = new Map();
for (const c of callables) {
  const list = byName.get(c.name) ?? []; list.push(c); byName.set(c.name, list);
}

console.log('=== Workspace symbol index (tree-sitter) ===');
for (const [name, list] of byName.entries()) {
  console.log(`  ${name}:  ${list.map((c) => c.fullPath).join(', ')}`);
}

const seed = callables.find((c) => c.fullPath === 'Engine::run');
if (!seed) { console.error('seed not found'); process.exit(1); }

console.log(`\n=== Outgoing calls from ${seed.fullPath} ===`);
const calls = findCalls(seed.body);
let confident = 0, ambiguous = 0, unresolved = 0;
for (const call of calls) {
  const candidates = byName.get(call.name) ?? [];
  let resolved = candidates;
  if (call.isQualified) {
    const tail = call.text.replace(/\./g, '::');
    resolved = candidates.filter((c) => c.fullPath.endsWith(tail));
    if (resolved.length === 0) resolved = candidates;
  }
  let status;
  if (candidates.length === 0) { status = 'UNRESOLVED'; unresolved++; }
  else if (resolved.length === 1) { status = 'OK'; confident++; }
  else { status = 'AMBIGUOUS'; ambiguous++; }
  const targets = resolved.map((r) => r.fullPath).join(', ') || '(none)';
  console.log(`  L${call.range[0].row + 1}  ${status.padEnd(10)} ${call.text.padEnd(30)} → ${targets}`);
}

console.log(`\n=== Summary ===`);
console.log(`  confident:  ${confident}`);
console.log(`  ambiguous:  ${ambiguous}`);
console.log(`  unresolved: ${unresolved}`);

console.log(`\n=== What LSP would say (manual ground truth) ===`);
const truth = [
  ['L11', 'Engine::compute',  'tree-sitter: OK (qualified). LSP: same.'],
  ['L13', 'crate::util::add', 'tree-sitter: OK (qualified). LSP: same.'],
  ['L17', 'self.step',        'tree-sitter: AMBIGUOUS (Engine::step OR util::step). LSP: picks Engine::step via type inference.'],
  ['L19', 'println!',         'tree-sitter: catches the macro. LSP: usually skips macros in CallHierarchy.'],
  ['L21', 'describe',         'tree-sitter: OK (only one workspace `describe`). LSP: same; could also resolve the trait dispatch inside it.'],
  ['L23', 'external_unknown', 'tree-sitter: UNRESOLVED (correct). LSP: same.'],
];
for (const [loc, name, note] of truth) console.log(`  ${loc.padEnd(4)} ${name.padEnd(22)} ${note}`);
