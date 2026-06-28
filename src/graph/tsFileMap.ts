// Per-file semantic graph extractor for the code-map.
//
// Schema (v2):
//   - one node per type (struct/enum/trait/class)
//   - one node per method or free function, with rich metadata:
//       loc          lines of code in the body
//       signature    parameter list + return type as a string
//       bodyRange    the full body range (used for cursor-in-body matching)
//       locals       list of local variable declarations
//       externals    calls to functions defined OUTSIDE this file, grouped
//                    by receiver (the variable / type the call hangs off of)
//   - edges for has-method (type → method) and in-file calls (caller → callee).
//
// External call grouping examples:
//   `self.db.query()`   → receiver "self.db", kind "self-field"
//   `self.foo()`        → receiver "self", kind "self"
//   `Foo::bar()`        → receiver "Foo", kind "type"
//   `Foo.bar()`  (TS)   → receiver "Foo", kind "type" if Foo is capitalized; else "variable"
//   `bar()`             → receiver "", kind "free"
//
// HARD RULE: every node and edge carries a verifiable source range. We do not
// invent receivers; if the LHS of a chained access is too complex, we report
// the literal text and label kind 'unknown'.

import * as vscode from 'vscode';
import * as ts from './treeSitterRuntime.js';
import type { TsNode } from './treeSitterRuntime.js';

export interface FileMapNode {
  id: string;
  label: string;
  kind: 'type' | 'method' | 'function';
  /** For methods: the type they hang off (id of the type node). */
  ownerId?: string;
  /** Range of the name identifier — used for click-to-reveal. */
  range: vscode.Range;
  /** For types: how many fields they have (shown as a badge). */
  fieldCount?: number;

  // Function-specific metadata (kind === 'method' or 'function').
  /** Whole function range — for cursor-in-body sync. */
  bodyRange?: vscode.Range;
  /** Lines of code in the body (excludes the header). */
  loc?: number;
  /** Parameter list + return type as a readable string. */
  signature?: string;
  /** Local variables declared at the top of the body. */
  locals?: LocalVar[];
  /** Calls to functions defined outside this file, grouped by receiver. */
  externals?: ExternalGroup[];
}

export interface LocalVar {
  name: string;
  /** Optional inferred or declared type text. */
  typeHint?: string;
  /** Range of the declaration (the `let name = ...` site). */
  range: { sl: number; sc: number; el: number; ec: number };
}

export interface ExternalCall {
  /** Method name being called (just the trailing identifier). */
  name: string;
  /** Range of the call expression — for editor highlight sync. */
  range: { sl: number; sc: number; el: number; ec: number };
}

export interface ExternalGroup {
  /** What we resolve calls in this group against. Empty for free calls. */
  receiver: string;
  receiverKind: 'self' | 'self-field' | 'this' | 'this-field' | 'type' | 'variable' | 'free' | 'unknown';
  calls: ExternalCall[];
}

export interface FileMapEdge {
  from: string;
  to: string;
  kind: 'calls' | 'has-method' | 'has-field';
  /** For 'calls' edges: the call-site range (where the invocation appears in
   *  the source). Used by the panel to navigate to the invocation rather than
   *  the callee's declaration. */
  site?: vscode.Range;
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

export async function buildFileMap(doc: vscode.TextDocument): Promise<FileMap | null> {
  if (!ts.isSupported(doc.languageId)) return null;
  const t0 = performance.now();
  const tree = await ts.parse(doc);
  if (!tree) return null;
  const t1 = performance.now();

  const nodes: FileMapNode[] = [];
  const edges: FileMapEdge[] = [];
  const nodesByName = new Map<string, FileMapNode[]>();
  /** Names defined in THIS file — anything not here is an "external" callee. */
  const localNames = new Set<string>();

  const register = (n: FileMapNode): void => {
    nodes.push(n);
    if (n.kind === 'type') return;
    const list = nodesByName.get(n.label) ?? [];
    list.push(n);
    nodesByName.set(n.label, list);
    localNames.add(n.label);
  };

  // Side table: caller id → list of in-file callee {name, site}. Sites are
  // preserved so the panel can navigate to the invocation rather than the
  // callee's declaration when a row is clicked.
  const inFileCallMap = new Map<string, Array<{ name: string; site: vscode.Range }>>();
  // Deferred has-method edges for Rust impl blocks (the struct definition is
  // not an AST ancestor of its methods, so ownerStack can't resolve it during
  // the walk). After the walk we look the type up in nodesByName.
  const deferredImplMethods: Array<{ typeName: string; methodId: string }> = [];

  walk(tree.rootNode, doc.languageId, register, edges, inFileCallMap, localNames, deferredImplMethods);

  // Resolve Rust impl-block methods to their owning type → has-method edges.
  for (const { typeName, methodId } of deferredImplMethods) {
    const typeMatches = (nodesByName.get(typeName) ?? []).filter((n) => n.kind === 'type');
    for (const type of typeMatches) {
      edges.push({ from: type.id, to: methodId, kind: 'has-method' });
      const method = nodes.find((n) => n.id === methodId);
      if (method && !method.ownerId) method.ownerId = type.id;
    }
  }

  // Resolve in-file calls → edges (with call-site ranges).
  for (const caller of nodes) {
    if (caller.kind !== 'method' && caller.kind !== 'function') continue;
    const calls = inFileCallMap.get(caller.id) ?? [];
    for (const { name: calleeName, site } of calls) {
      const matches = nodesByName.get(calleeName) ?? [];
      for (const target of matches) {
        if (target.id === caller.id) continue;
        edges.push({ from: caller.id, to: target.id, kind: 'calls', site });
      }
    }
  }

  return {
    uri: doc.uri,
    languageId: doc.languageId,
    nodes,
    edges,
    perf: { parseMs: t1 - t0, extractMs: performance.now() - t1 },
  };
}

function walk(
  root: TsNode,
  languageId: string,
  register: (n: FileMapNode) => void,
  edges: FileMapEdge[],
  inFileCallMap: Map<string, Array<{ name: string; site: vscode.Range }>>,
  localNames: Set<string>,
  deferredImplMethods: Array<{ typeName: string; methodId: string }>,
): void {
  // PASS 1: collect all definition NAMES first so we can classify a call as
  // in-file vs external. Without this, listCallees would have to be re-run
  // after collecting names; one extra walk is cheap and keeps the code clearer.
  collectDefinitionNames(root, languageId, localNames);

  // PASS 2: register nodes + extract metadata.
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
    let paramsNode: TsNode | null = null;
    let returnTypeNode: TsNode | null = null;

    if (languageId === 'rust') {
      if (node.type === 'struct_item' || node.type === 'enum_item' || node.type === 'trait_item') {
        const nm = node.childForFieldName('name');
        if (nm) {
          newOwner = {
            id: idOf(node), label: nm.text, kind: 'type',
            range: ts.tsRangeToVsRange(nm),
            fieldCount: countFields(node),
          };
          register(newOwner);
        }
      } else if (node.type === 'impl_item') {
        const typeNode = node.childForFieldName('type');
        if (typeNode) {
          // In Rust, `struct Foo` and `impl Foo` are siblings, so ownerStack
          // never contains the struct as an ancestor. Mark a placeholder
          // owner; the real has-method edge is resolved post-walk by name in
          // deferredImplMethods.
          newOwner = {
            id: '__impl__/' + typeNode.text,
            label: typeNode.text,
            kind: 'type',
            range: ts.tsRangeToVsRange(typeNode),
          };
        }
      } else if (node.type === 'function_item') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
        paramsNode = node.childForFieldName('parameters');
        returnTypeNode = node.childForFieldName('return_type');
      }
    } else if (languageId === 'typescript' || languageId === 'typescriptreact' || languageId === 'javascript') {
      if (node.type === 'class_declaration') {
        const nm = node.childForFieldName('name');
        if (nm) {
          newOwner = {
            id: idOf(node), label: nm.text, kind: 'type',
            range: ts.tsRangeToVsRange(nm),
            fieldCount: countClassFields(node),
          };
          register(newOwner);
        }
      } else if (node.type === 'interface_declaration' || node.type === 'type_alias_declaration') {
        const nm = node.childForFieldName('name');
        if (nm) {
          newOwner = { id: idOf(node), label: nm.text, kind: 'type', range: ts.tsRangeToVsRange(nm) };
          register(newOwner);
        }
      } else if (node.type === 'method_definition' || node.type === 'function_declaration') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
        paramsNode = node.childForFieldName('parameters');
        returnTypeNode = node.childForFieldName('return_type');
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
        paramsNode = node.childForFieldName('parameters');
        returnTypeNode = node.childForFieldName('return_type');
      }
    } else if (languageId === 'go') {
      if (node.type === 'type_declaration') {
        for (let i = 0; i < node.namedChildCount; i++) {
          const spec = node.namedChild(i);
          if (!spec || spec.type !== 'type_spec') continue;
          const nm = spec.childForFieldName('name');
          if (nm) {
            register({
              id: idOf(spec), label: nm.text, kind: 'type',
              range: ts.tsRangeToVsRange(nm),
              fieldCount: countGoFields(spec),
            });
          }
        }
      } else if (node.type === 'function_declaration' || node.type === 'method_declaration') {
        isCallable = true;
        nameNode = node.childForFieldName('name');
        bodyNode = node.childForFieldName('body');
        paramsNode = node.childForFieldName('parameters');
        returnTypeNode = node.childForFieldName('result');
      }
    }

    if (isCallable && nameNode) {
      const callable: FileMapNode = {
        id: idOf(node),
        label: nameNode.text,
        kind: owner ? 'method' : 'function',
        ownerId: owner?.id,
        range: ts.tsRangeToVsRange(nameNode),
        bodyRange: ts.tsRangeToVsRange(node),
        loc: bodyNode ? (bodyNode.endPosition.row - bodyNode.startPosition.row + 1) : 1,
        signature: buildSignature(paramsNode, returnTypeNode),
      };
      if (bodyNode) {
        callable.locals = extractLocals(bodyNode, languageId);
        const { inFile, externals } = classifyCalls(bodyNode, languageId, localNames);
        callable.externals = externals;
        inFileCallMap.set(callable.id, inFile);
      }
      register(callable);
      if (owner) {
        if (owner.id.startsWith('__impl__/')) {
          // Placeholder owner; resolve post-walk by name to the real type.
          deferredImplMethods.push({ typeName: owner.label, methodId: callable.id });
          callable.ownerId = undefined;
        } else {
          edges.push({ from: owner.id, to: callable.id, kind: 'has-method' });
        }
      }
    }

    const childOwnerStack = newOwner ? [...ownerStack, newOwner] : ownerStack;
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c) stack.push({ node: c, ownerStack: childOwnerStack });
    }
  }
}

/** PASS 1 helper: collect every function/method NAME so we can later
 *  distinguish in-file from external callees in PASS 2. */
function collectDefinitionNames(root: TsNode, languageId: string, names: Set<string>): void {
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    let nm: TsNode | null = null;
    if (languageId === 'rust' && n.type === 'function_item') nm = n.childForFieldName('name');
    else if ((languageId === 'typescript' || languageId === 'typescriptreact' || languageId === 'javascript')
      && (n.type === 'function_declaration' || n.type === 'method_definition')) {
      nm = n.childForFieldName('name');
    }
    else if (languageId === 'python' && n.type === 'function_definition') nm = n.childForFieldName('name');
    else if (languageId === 'go' && (n.type === 'function_declaration' || n.type === 'method_declaration')) {
      nm = n.childForFieldName('name');
    }
    if (nm) names.add(nm.text);
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
}

/** Build a compact signature string from the params and return type CST nodes. */
function buildSignature(params: TsNode | null, ret: TsNode | null): string {
  let s = '';
  if (params) {
    // Strip leading/trailing whitespace, collapse runs.
    s += params.text.replace(/\s+/g, ' ').trim();
  } else {
    s += '()';
  }
  if (ret) {
    const rt = ret.text.replace(/\s+/g, ' ').trim();
    // Rust returns `-> Foo`; TS returns `: Foo`. Use the literal source.
    if (rt) s += ' ' + rt;
  }
  // Cap at a reasonable length so very long generic params don't bloat the node.
  if (s.length > 120) s = s.slice(0, 117) + '…';
  return s;
}

/**
 * Extract local variable declarations. We surface the variables at the TOP
 * level of the function body (depth 1) — going deeper would clutter the UI
 * with loop counters and the like.
 */
function extractLocals(body: TsNode, languageId: string): LocalVar[] {
  const out: LocalVar[] = [];
  // Iterate immediate children of the function body block.
  for (let i = 0; i < body.namedChildCount; i++) {
    const stmt = body.namedChild(i);
    if (!stmt) continue;

    if (languageId === 'rust' && stmt.type === 'let_declaration') {
      const pattern = stmt.childForFieldName('pattern');
      const ty = stmt.childForFieldName('type');
      if (pattern) {
        // For simple identifier patterns the text IS the name.
        // For destructuring (`let (a, b) = ...`), use the raw text.
        const name = pattern.text.trim();
        out.push({
          name,
          typeHint: ty ? ty.text.trim() : undefined,
          range: nodeRangePlain(stmt),
        });
      }
    } else if ((languageId === 'typescript' || languageId === 'typescriptreact' || languageId === 'javascript')
      && (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration')) {
      // const/let/var → may declare multiple in one statement.
      for (let j = 0; j < stmt.namedChildCount; j++) {
        const decl = stmt.namedChild(j);
        if (!decl || decl.type !== 'variable_declarator') continue;
        const nm = decl.childForFieldName('name');
        const ty = decl.childForFieldName('type');
        if (nm) {
          out.push({
            name: nm.text.trim(),
            typeHint: ty ? ty.text.trim().replace(/^:\s*/, '') : undefined,
            range: nodeRangePlain(decl),
          });
        }
      }
    } else if (languageId === 'python' && stmt.type === 'expression_statement') {
      // Python locals via `name = expr` or `name: T = expr`.
      const expr = stmt.namedChild(0);
      if (!expr) continue;
      if (expr.type === 'assignment') {
        const lhs = expr.childForFieldName('left');
        const ty = expr.childForFieldName('type');
        if (lhs && lhs.type === 'identifier') {
          out.push({ name: lhs.text, typeHint: ty?.text, range: nodeRangePlain(stmt) });
        }
      }
    } else if (languageId === 'go' && (stmt.type === 'short_var_declaration' || stmt.type === 'var_declaration')) {
      // Go: `name := expr` or `var name T`.
      const left = stmt.childForFieldName('left');
      if (left) {
        for (let j = 0; j < left.namedChildCount; j++) {
          const id = left.namedChild(j);
          if (id) out.push({ name: id.text, range: nodeRangePlain(stmt) });
        }
      }
    }
  }
  return out;
}

/**
 * Walk a function body and partition every call into:
 *   - inFile: bare-name calls to functions defined in this file
 *   - externals: everything else, grouped by the receiver expression
 */
function classifyCalls(
  body: TsNode,
  languageId: string,
  localNames: Set<string>,
): { inFile: Array<{ name: string; site: vscode.Range }>; externals: ExternalGroup[] } {
  const inFile: Array<{ name: string; site: vscode.Range }> = [];
  const inFileSeen = new Set<string>();
  // groupKey (receiverKind + receiver) → ExternalGroup
  const groups = new Map<string, ExternalGroup>();
  const getGroup = (receiver: string, receiverKind: ExternalGroup['receiverKind']): ExternalGroup => {
    const key = receiverKind + '::' + receiver;
    let g = groups.get(key);
    if (!g) { g = { receiver, receiverKind, calls: [] }; groups.set(key, g); }
    return g;
  };

  const stack: TsNode[] = [body];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function');
      if (fn) {
        const callRange = ts.tsRangeToVsRange(n);
        const callRangePlain = nodeRangePlain(n);
        const { trailing, receiver, receiverKind } = analyzeCallee(fn);
        if (!trailing) {
          // No name extractable — skip rather than guessing.
        } else if (!receiver && localNames.has(trailing)) {
          // Bare name + defined in this file → record name + first call site.
          if (!inFileSeen.has(trailing)) {
            inFileSeen.add(trailing);
            inFile.push({ name: trailing, site: callRange });
          }
        } else {
          // External — bucket under receiver.
          const g = getGroup(receiver, receiverKind);
          g.calls.push({ name: trailing, range: callRangePlain });
        }
      }
    } else if (n.type === 'macro_invocation' && languageId === 'rust') {
      const m = n.childForFieldName('macro');
      if (m) {
        const text = m.text;
        const parts = text.split('::');
        const trailing = parts.slice(-1)[0]?.trim() ?? text;
        const receiver = parts.length > 1 ? parts.slice(0, -1).join('::') : '';
        const callRange = ts.tsRangeToVsRange(n);
        const callRangePlain = nodeRangePlain(n);
        if (!receiver && localNames.has(trailing)) {
          if (!inFileSeen.has(trailing)) {
            inFileSeen.add(trailing);
            inFile.push({ name: trailing, site: callRange });
          }
        } else {
          const kind: ExternalGroup['receiverKind'] = receiver ? 'type' : 'free';
          const g = getGroup(receiver || '<macro>', kind);
          g.calls.push({ name: trailing + '!', range: callRangePlain });
        }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
  return { inFile, externals: Array.from(groups.values()) };
}

/**
 * From the `function` field of a call_expression, extract:
 *   - the trailing method name
 *   - the receiver expression (everything to the left of the final `.` or `::`)
 *   - the kind of receiver
 *
 * Tree-sitter gives us the parsed structure, so we don't have to do string
 * surgery on `self.db.query` to know that `query` is the method.
 */
function analyzeCallee(fn: TsNode): {
  trailing: string;
  receiver: string;
  receiverKind: ExternalGroup['receiverKind'];
} {
  // Rust field_expression: object.field
  if (fn.type === 'field_expression') {
    const receiverNode = fn.childForFieldName('value');
    const field = fn.childForFieldName('field');
    const receiver = receiverNode?.text.trim() ?? '';
    return {
      trailing: field?.text ?? fn.text,
      receiver,
      receiverKind: classifyReceiver(receiver, receiverNode),
    };
  }
  // Rust scoped_identifier: Foo::bar  (or Foo::Bar::baz)
  if (fn.type === 'scoped_identifier') {
    const lhs = fn.childForFieldName('path');
    const rhs = fn.childForFieldName('name');
    return {
      trailing: rhs?.text ?? '',
      receiver: lhs?.text.trim() ?? '',
      receiverKind: 'type',
    };
  }
  // TS / JS member_expression: object.method
  if (fn.type === 'member_expression') {
    const obj = fn.childForFieldName('object');
    const prop = fn.childForFieldName('property');
    const receiver = obj?.text.trim() ?? '';
    return {
      trailing: prop?.text ?? '',
      receiver,
      receiverKind: classifyReceiver(receiver, obj),
    };
  }
  // Python attribute: obj.method
  if (fn.type === 'attribute') {
    const obj = fn.childForFieldName('object');
    const attr = fn.childForFieldName('attribute');
    const receiver = obj?.text.trim() ?? '';
    return {
      trailing: attr?.text ?? '',
      receiver,
      receiverKind: classifyReceiver(receiver, obj),
    };
  }
  // Go selector_expression
  if (fn.type === 'selector_expression') {
    const operand = fn.childForFieldName('operand');
    const field = fn.childForFieldName('field');
    const receiver = operand?.text.trim() ?? '';
    return {
      trailing: field?.text ?? '',
      receiver,
      receiverKind: classifyReceiver(receiver, operand),
    };
  }
  // Plain identifier → free call
  if (fn.type === 'identifier') {
    return { trailing: fn.text, receiver: '', receiverKind: 'free' };
  }
  // Anything else (calls on call results, etc.): use full text as a fallback.
  const fullText = fn.text;
  const dotIdx = Math.max(fullText.lastIndexOf('.'), fullText.lastIndexOf('::'));
  if (dotIdx > 0) {
    return {
      trailing: fullText.slice(dotIdx + (fullText[dotIdx] === ':' ? 2 : 1)).trim(),
      receiver: fullText.slice(0, dotIdx).trim(),
      receiverKind: 'unknown',
    };
  }
  return { trailing: fullText, receiver: '', receiverKind: 'free' };
}

function classifyReceiver(text: string, node: TsNode | null): ExternalGroup['receiverKind'] {
  if (!text) return 'free';
  if (text === 'self') return 'self';
  if (text === 'this') return 'this';
  if (text.startsWith('self.')) return 'self-field';
  if (text.startsWith('this.')) return 'this-field';
  // Heuristic: TitleCase identifier → likely a type / class / module.
  // `node` is null when we synthesized the receiver from string surgery.
  if (node && (node.type === 'identifier' || node.type === 'scoped_identifier')) {
    if (/^[A-Z]/.test(text)) return 'type';
    return 'variable';
  }
  // Multi-segment paths whose first segment is TitleCase are types
  if (/^[A-Z][A-Za-z0-9_]*(\.|::)/.test(text)) return 'type';
  return 'unknown';
}

function nodeRangePlain(n: TsNode): { sl: number; sc: number; el: number; ec: number } {
  return {
    sl: n.startPosition.row, sc: n.startPosition.column,
    el: n.endPosition.row, ec: n.endPosition.column,
  };
}

function countFields(structNode: TsNode): number {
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
  return `n:${node.type}:${node.startPosition.row}:${node.startPosition.column}`;
}
