# Architecture

## The two-layer principle

```
┌───────────────────────────────────────────────────────┐
│  AI narration layer                                    │
│  (Phase 2+)                                            │
│  - subsystem naming                                    │
│  - entry-point selection                               │
│  - walkthrough generation                              │
│  - cross-checks every proposed edge against L1         │
│  - flags unverified edges as dashed                    │
└──────────────────────────▲────────────────────────────┘
                           │  reads, never writes
┌──────────────────────────┴────────────────────────────┐
│  Ground-truth graph layer                              │
│  (Phase 1, this commit)                                │
│  Nodes: { id, label, sourceLocation: { uri, range } }  │
│  Edges: { from, to, kind, sourceLocation }             │
│  Extractors:                                           │
│   - LSP (call hierarchy, type hierarchy)               │
│   - clang-uml (C++, later)                             │
│   - runtime trace (AppMap / uftrace, later)            │
│  Renderers:                                            │
│   - Mermaid (today)                                    │
│   - Cytoscape + elk (later)                            │
└────────────────────────────────────────────────────────┘
```

Two hard rules:

1. **L1 (ground truth) cannot reference anything that doesn't come from a
   concrete source location.** No probabilistic guessing. If LSP doesn't
   surface a callee (e.g. dynamic dispatch with no analyzable target), we
   surface the *uncertainty* — we don't invent the edge to make the picture
   nicer.

2. **L2 (AI) can only annotate L1.** AI may add labels, group nodes into
   subsystems, propose walkthrough orderings — but the edges and nodes
   themselves are owned by L1. If the AI proposes "function X calls Y via the
   plugin registry," and L1 doesn't have an edge X → Y from any extractor,
   that edge renders dashed with an "unverified" badge in the UI.

## Module boundaries

```
src/
├── extension.ts                  Activation, command registration, container wiring
├── commands/
│   ├── showCallGraph.ts          Outgoing + incoming call graph entry points
│   └── showClassHierarchy.ts     Type hierarchy entry point
├── graph/
│   ├── types.ts                  Node, Edge, Graph definitions (shared shape)
│   ├── lspCallGraph.ts           LSP call hierarchy → graph (Phase 1)
│   ├── lspTypeHierarchy.ts       LSP type hierarchy → graph (Phase 1)
│   ├── clangUml.ts               (Phase 3) Shell-out to clang-uml for C++
│   └── runtimeTrace.ts           (Phase 4) AppMap / uftrace ingestion
├── render/
│   ├── mermaid.ts                Graph → Mermaid string (today)
│   └── cytoscape.ts              (Phase 3) Cytoscape elements + elk layout
├── webview/
│   ├── DiagramPanel.ts           Webview panel lifecycle, postMessage bridge
│   └── html.ts                   HTML template
└── mcp/
    └── server.ts                 (Phase 2) MCP server exposing the L1 graph
```

## Node / edge shape (shared across extractors)

```ts
interface GraphNode {
  id: string;                              // stable, deterministic
  label: string;                           // display name (e.g. "ClassName::method")
  kind: 'function' | 'method' | 'class' | 'interface' | 'module' | 'file';
  location: { uri: string; range: Range }; // where the AST says this lives
  extractor: 'lsp' | 'clang-uml' | 'runtime' | string;
  verified: true;                          // L1 nodes are always verified
}

interface GraphEdge {
  from: string;          // GraphNode.id
  to: string;
  kind: 'calls' | 'inherits' | 'implements' | 'uses' | 'returns' | string;
  location?: { uri: string; range: Range }; // call site, when known (LSP outgoing calls provide this)
  extractor: 'lsp' | 'clang-uml' | 'runtime' | string;
  verified: true;
}
```

`verified: true` exists explicitly so the schema can later accommodate
`verified: false` for AI-proposed edges that the L2 layer might add.

## Why LSP is the right primitive for the MVP

Every modern language server already implements:

- `textDocument/prepareCallHierarchy`
- `callHierarchy/incomingCalls`
- `callHierarchy/outgoingCalls`
- `textDocument/prepareTypeHierarchy`
- `typeHierarchy/supertypes`
- `typeHierarchy/subtypes`

These are LSP-standardized requests. Working against them gives us a free
ride on every existing language's analyzer: clangd, rust-analyzer, gopls,
pyright, the TypeScript server, the Python LSP server, etc. Each returns
results in a uniform shape with `uri` + `range`. That's the ground truth.

The known weak spots:

- **Dynamic dispatch** — virtual calls, interface dispatch, dynamic language
  method resolution. LSP servers vary in how aggressively they over-approximate
  here. We surface this as "0 outgoing calls found" when it happens, not as a
  silent gap.
- **Cross-language calls** — LSP doesn't follow FFI. Mostly fine; we mark
  external symbols and let users decide.
- **Optional details on call sites** — some LSP servers return the *call site*
  (the `from.range`), others only return the *callee location*. We use
  whichever the server provides.

When LSP isn't enough (C++ template metaprogramming, full class diagrams with
field-level detail), Phase 3 adds clang-uml as a second extractor. When static
analysis is structurally incapable (runtime polymorphism, plugin dispatch),
Phase 4 adds runtime traces.

## MCP (Phase 2)

The L1 graph is exposed via an MCP server bundled with the extension. Tools:

- `getCallGraph(symbol, direction, depth)` — returns the L1 outgoing/incoming graph
- `getClassHierarchy(symbol)` — returns supertypes + subtypes
- `getSymbolAtCursor()` — what is the user looking at right now
- `revealSourceLocation(nodeId)` — moves the editor to the node's source
- `proposeSubsystemGrouping(nodes, name)` — AI-proposed L2 grouping, persisted

The extension hosts the MCP server. Any MCP client (Claude Code, Cursor with
MCP support, raw Claude API via the SDK) connects and can query the L1 graph
without going through chat heuristics.

That's the modular AI integration: Jarbibi doesn't depend on a specific AI
provider. The AI of your choice talks to a deterministic API surface. The
extension stays useful even without any AI configured at all.

## Rendering: why start with Mermaid

- Trivial to embed in a VS Code webview (load `mermaid.min.js`, hand it a
  graph spec string)
- Clickable nodes via the `click NODE call callback` Mermaid syntax →
  `postMessage` to extension host
- Works in webview without complex bundling
- Limits: layout heuristics break past ~50-80 nodes; no expand/collapse

For Phase 3, we graduate to Cytoscape.js + elkjs for big-graph interactivity:
collapse subgraphs, drag nodes, level-of-detail. The L1 graph shape doesn't
change; only the rendering swaps.
