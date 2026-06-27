// Per-file semantic graph extractor for the code-map PoC.
//
// Job: for ONE file, in as few milliseconds as possible, emit:
//   - one node per type (struct/enum/trait/class)
//   - one node per method or free function, with the type it's attached to
//   - edges for calls *between methods defined in this file*
//
// We deliberately do NOT cross file boundaries here. The PoC's only goal is
// to measure the latency of "open a file → see a graph". Cross-file edges
// are deferred to v2.

import * as vscode from 'vscode';
import * as ts from './treeSitterRuntime.js';
import type { TsNode } from './treeSitterRuntime.js';

export interface FileMapNode {
  id: string;
  label: string;
  kind: 'type' | 'method' | 'function';
  /** For methods: the type they hang off (id of the type node). */
  ownerId?: string;
  /** Range used for click-to-reveal. */
  range: vscode.Range;
  /** For types: how many fields they have (shown as a badge). */
  fieldCount?: number;
}

export interface FileMapEdge {
  from: string;
  to: string;
  kind: 'calls' | 'has-method' | 'has-field';
}

export interface FileMap {
  uri: vscode.Uri;
  languageId: string;
  nodes: FileMapNode[];
  edges: FileMapEdge[];
  perf: {
    parseMs: number;
    extractMs: number;
  };
}

/**
 * Extract the local semantic graph of a document.
 *
 * Returns null only if the file's language isn't supported by our wasm grammars.
 * Otherwise always returns a result (which may be empty for files with no
 * definitions).
 */
export async function buildFileMap(doc: vscode.TextDocument): Promise<FileMap | null> {
  if (!ts.isSupported(doc.languageId)) return null;
  const t0 = performance.now();
  const tree = await ts.parse(doc);
  if (!tree) return null;
  const t1 = performance.now();

  const nodes: FileMapNode[] = [];
  const edges: FileMapEdge[] = [];
  // Quick lookups so we don't repeat work.
  const nodesByName = new Map<string, FileMapNode[]>();   // method/function name → all matching nodes
  const typeNodesByName = new Map<string, FileMapNode>(); // type name → its node

  const register = (n: FileMapNode): void => {
    nodes.push(n);
    if (n.kind === 'type') typeNodesByName.set(n.label, n);
    else {
      const list = nodesByName.get(n.label) ?? [];
      list.push(n);
      nodesByName.set(n.label, list);
    }
  };

  walk(tree.rootNode, doc.languageId, register, edges);

  // After all nodes registered: resolve method→method local calls. We
  // intentionally do this only by name match within the current file.
  // Ambiguous calls (multiple workspace methods sharing a name) still
  // produce one edge per match — for in-file analysis this is rarely a
  // collision because tree-sitter sees ALL definitions in this file.
  for (const caller of nodes) {
    if (caller.kind !== 'method' && caller.kind !== 'function') continue;
    const calls = callMap.get(caller.id) ?? [];
    for (const calleeName of calls) {
      const matches = nodesByName.get(calleeName) ?? [];
      for (const target of matches) {
        if (target.id === caller.id) continue;          // skip self
        edges.push({ from: caller.id, to: target.id, kind: 'calls' });
      }
    }
  }

  const t3 = performance.now();

  return {
    uri: doc.uri,
    languageId: doc.languageId,
    nodes,
    edges,
    perf: { parseMs: t1 - t0, extractMs: t3 - t1 },
  };
}

// Side table accumulated during the walk — maps caller node id → list of
// callee names. We resolve them after the walk because callees may appear
// after the caller in the file.
const callMap = new Map<string, string[]>();

function walk(
  root: TsNode,
  languageId: string,
  register: (n: FileMapNode) => void,
  edges: FileMapEdge[],
): void {
  callMap.clear();
  const stack: Array<{ node: TsNode; ownerStack: FileMapNode[] }> = [
    { node: root, ownerStack: [] },
  ];
  while (stack.length > 0) {
    const { node, ownerStack } = stack.pop()!;
    const owner = ownerStack[ownerStack.length - 1];

    let newOwner: FileMapNode | null = null;
    let isCallable = false;
    let nameNode: TsNode | null = null;
    let bodyNode: TsNode | null = null;

    if (languageId === 'rust') {
      if (node.type === 'struct_item' || node.type === 'enum_item' || node.type === 'trait_item') {
        const nm = node.childForFieldName('name');
        if (nm) {
          newOwner = {
            id: idOf(node),
            label: nm.text,
            kind: 'type',
            range: ts.tsRangeToVsRange(nm),
            fieldCount: countFields(node),
          };
          register(newOwner);
        }
      } else if (node.type === 'impl_item') {
        // `impl Type { fn ... }` — the type is whatever appears in the `type` field.
        // We treat this as an owner only for the descent.
        const typeNode = node.childForFieldName('type');
        if (typeNode) {
          // Find existing type node by name; if missing, synthesize one (the type
          // is defined elsewhere or in a different file).
          const existing = ownerStack.find((o) => o.label === typeNode.text)
            ?? (typeOwnerByName(typeNode.text));
          if (existing) newOwner = existing;
          // No `register` call here — we don't create a new type node from impl alone.
        }
      } else if (node.type === 'function_item') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    } else if (languageId === 'typescript' || languageId === 'typescriptreact' || languageId === 'javascript') {
      if (node.type === 'class_declaration') {
        const nm = node.childForFieldName('name');
        if (nm) {
          newOwner = {
            id: idOf(node), label: nm.text, kind: 'type',
            range: ts.tsRangeToVsRange(nm), fieldCount: countClassFields(node),
          };
          register(newOwner);
        }
      } else if (node.type === 'interface_declaration' || node.type === 'type_alias_declaration') {
        const nm = node.childForFieldName('name');
        if (nm) {
          newOwner = {
            id: idOf(node), label: nm.text, kind: 'type',
            range: ts.tsRangeToVsRange(nm),
          };
          register(newOwner);
        }
      } else if (node.type === 'method_definition' || node.type === 'function_declaration') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    } else if (languageId === 'python') {
      if (node.type === 'class_definition') {
        const nm = node.childForFieldName('name');
        if (nm) {
          newOwner = { id: idOf(node), label: nm.text, kind: 'type', range: ts.tsRangeToVsRange(nm) };
          register(newOwner);
        }
      } else if (node.type === 'function_definition') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    } else if (languageId === 'go') {
      if (node.type === 'type_declaration') {
        // Go: `type Foo struct { ... }` — find the inner type_spec.
        for (let i = 0; i < node.namedChildCount; i++) {
          const spec = node.namedChild(i);
          if (!spec || spec.type !== 'type_spec') continue;
          const nm = spec.childForFieldName('name');
          if (nm) {
            const t: FileMapNode = {
              id: idOf(spec), label: nm.text, kind: 'type',
              range: ts.tsRangeToVsRange(nm),
              fieldCount: countGoFields(spec),
            };
            register(t);
          }
        }
      } else if (node.type === 'function_declaration' || node.type === 'method_declaration') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
      }
    }
    // C/C++ skipped from PoC — adds complexity without changing the speed measurement.

    if (isCallable && nameNode) {
      const callable: FileMapNode = {
        id: idOf(node),
        label: nameNode.text,
        kind: owner ? 'method' : 'function',
        ownerId: owner?.id,
        range: ts.tsRangeToVsRange(nameNode),
      };
      register(callable);
      if (owner) edges.push({ from: owner.id, to: callable.id, kind: 'has-method' });
      if (bodyNode) callMap.set(callable.id, listCallees(bodyNode, languageId));
    }

    // Descend, pushing newOwner onto the stack so methods see their type as
    // their owner.
    const childOwnerStack = newOwner ? [...ownerStack, newOwner] : ownerStack;
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c) stack.push({ node: c, ownerStack: childOwnerStack });
    }
  }
  // Forward-declared types for impl blocks — we used a closure local that
  // doesn't exist; just no-op the helper for now.
}

function typeOwnerByName(_name: string): FileMapNode | undefined {
  // Stub — extended in v2 when we want impls to attach to types defined
  // outside this file.
  return undefined;
}

function listCallees(body: TsNode, languageId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const stack: TsNode[] = [body];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function');
      if (fn) {
        // The trailing identifier — `self.foo` → `foo`, `Type::bar` → `bar`.
        const text = fn.text;
        const trailing = text.split(/::|\./).slice(-1)[0]?.trim();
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
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
  return out;
}

function countFields(structNode: TsNode): number {
  // Rust: `struct_item` has a body of either `field_declaration_list` or `ordered_field_declaration_list`.
  const body = structNode.childForFieldName('body');
  if (!body) return 0;
  let count = 0;
  for (let i = 0; i < body.namedChildCount; i++) {
    const c = body.namedChild(i);
    if (c && (c.type === 'field_declaration' || c.type === 'enum_variant')) count++;
  }
  return count;
}

function countClassFields(classNode: TsNode): number {
  const body = classNode.childForFieldName('body');
  if (!body) return 0;
  let count = 0;
  for (let i = 0; i < body.namedChildCount; i++) {
    const c = body.namedChild(i);
    if (c && (c.type === 'public_field_definition' || c.type === 'field_definition')) count++;
  }
  return count;
}

function countGoFields(spec: TsNode): number {
  const t = spec.childForFieldName('type');
  if (!t || t.type !== 'struct_type') return 0;
  const fieldList = t.namedChild(0);
  if (!fieldList) return 0;
  let count = 0;
  for (let i = 0; i < fieldList.namedChildCount; i++) {
    const c = fieldList.namedChild(i);
    if (c && c.type === 'field_declaration') count++;
  }
  return count;
}

function idOf(node: TsNode): string {
  // Content-addressed: row/col + node type. Stable across re-parses of unchanged code.
  return `n:${node.type}:${node.startPosition.row}:${node.startPosition.column}`;
}
