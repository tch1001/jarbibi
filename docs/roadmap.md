# Roadmap

## Phase 1 — MVP (this commit)

**Slice**: function under cursor → outgoing call hierarchy → clickable Mermaid diagram.

- [x] LSP call hierarchy extractor (`graph/lspCallGraph.ts`)
- [x] LSP type hierarchy extractor (`graph/lspTypeHierarchy.ts`)
- [x] Mermaid renderer (`render/mermaid.ts`)
- [x] Webview panel + bidirectional click bridge (`webview/DiagramPanel.ts`)
- [x] Commands: outgoing call, incoming call, class hierarchy
- [x] Configuration: depth, max-nodes, include-external
- [x] Remote VS Code: `extensionKind: "workspace"`

Done means: open any LSP-enabled project, F12-equivalent context menu shows
"Jarbibi: Show Outgoing Call Graph from Cursor", you get a Mermaid diagram
to depth 3, clicking any node reveals source.

## Phase 2 — MCP + AI narration

**Goal**: any AI client can query the L1 graph through a clean tool surface;
AI suggestions are verifiable.

- [ ] Bundle MCP server (`mcp/server.ts`) using `@modelcontextprotocol/sdk`
- [ ] Tools: `getCallGraph`, `getClassHierarchy`, `getSymbolAtCursor`,
      `revealSourceLocation`, `proposeSubsystemGrouping`, `verifyEdge`
- [ ] Status bar item shows the MCP server URL (localhost:port) so users can
      plug into Claude Code / Cursor / raw MCP clients
- [ ] Side panel that hosts a chat with the configured AI; AI-proposed
      groupings render as colored regions over the L1 graph
- [ ] **Unverified edge handling**: when AI proposes an edge not in L1,
      the renderer draws it dashed with an "unverified" hover badge.

## Phase 3 — Big-graph UX + C++ class diagrams

- [ ] Replace Mermaid with Cytoscape.js + elkjs layout for diagrams >50 nodes
- [ ] Expand/collapse subgraphs in the renderer
- [ ] Add `graph/clangUml.ts` extractor that shells out to clang-uml for C++
      class diagrams (member fields, template args, inheritance with multiplicity)
- [ ] Diff mode: open two commits/branches, see what changed in the L1 graph

## Phase 4 — Runtime traces (the only honest sequence diagrams)

- [ ] AppMap ingestion: read `.appmap.json` files, build a real sequence
      graph with actual call order, message contents, return values
- [ ] uftrace ingestion for C/C++
- [ ] Static "sequence" diagrams labeled as **"call-tree approximation"** —
      they are not real sequence diagrams; we should never imply otherwise
- [ ] Cross-link: when a runtime trace is loaded, edges in the static
      L1 graph that match are highlighted ("this path actually executed")

## Phase 5+ ideas (not committed)

- "Walk me through this codebase" — AI-driven guided tour over the L1 graph
- Subsystem boundary detection (community detection on the L1 graph)
- Architectural regression detection (PR adds a new cross-subsystem edge)
- Integration with GitHub Code Navigation indexes (SCIP) as a fourth extractor
