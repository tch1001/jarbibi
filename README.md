# jarbibi

**Read codebases. Don't guess.**

A comprehension-first VS Code extension. Generate verifiable class and sequence diagrams from real source. AI narrates, but never invents structure.

> Agentic AI now writes code faster than humans can read it. Existing tools
> (control-click nav, LSP go-to-def, ad-hoc AI chat) give no structural
> picture. The point of this extension is *understanding*, not generation.

## The differentiator: two layers

1. **Ground-truth graph.** Deterministically extracted from source + LSP +
   (later) runtime traces. Every node and edge carries a `file URI + range`.
   If it's on the diagram, you can click it and the editor jumps to the line
   that produced it.

2. **AI narration on top.** The AI names subsystems, summarizes responsibilities,
   picks suggested entry points, writes walkthroughs — but it operates *over*
   the ground-truth graph. Anything the AI proposes as a relationship is
   cross-checked against the real graph; unbacked claims render as dashed
   edges with an "unverified" badge.

This is the inversion of the current default: instead of "AI generates a
diagram and we hope it's right," it's "the language server generates the
diagram, and the AI is constrained to talk about what's actually there."

## What you get (today)

The MVP slice — no AI yet:

- **Function under cursor → outgoing call hierarchy → Mermaid diagram (clickable)**.
  Walks the LSP `prepareCallHierarchy` + `provideOutgoingCalls` calls to a configurable
  depth (default 3). Click any node in the diagram, the editor reveals the
  defining source range.
- **Incoming variant** (who calls this?) via the same primitive in reverse.
- **Class hierarchy** (class under cursor → supertypes + subtypes, recursively)
  via `prepareTypeHierarchy`.

All three commands work because LSP servers (clangd, rust-analyzer, gopls,
pyright, the TS server, etc.) already implement these. They're standardized.

## What's coming

| Phase | Feature | Status |
|---|---|---|
| 1 | LSP call graph + class hierarchy → Mermaid | **MVP, this commit** |
| 2 | MCP server exposing the ground-truth graph as tools any AI client (Claude Code, Cursor, raw Claude API) can call | next |
| 2 | AI narration overlay with unverified-edge flagging | next |
| 3 | Cytoscape.js + elkjs renderer for expand/collapse + larger graphs | later |
| 3 | clang-uml integration for C++ class diagrams (richer than LSP) | later |
| 4 | Runtime trace integration: AppMap for Ruby/Python/Java/JS/TS; uftrace for C/C++ | later |
| 4 | True sequence diagrams from runtime traces (the static "sequence" we render today is an over-approximated call tree — labelled as such) | later |

## Remote VS Code (SSH / Codespaces / Dev Containers)

Jarbibi's `extensionKind` is set to `"workspace"`. This is the right thing for
this extension because:

- The LSP server runs **on the workspace machine** (the remote / container).
  Call hierarchy results only exist there.
- Source file URIs and ranges are workspace-side too.
- The UI host is local; webview HTML/JS streams from the workspace side via
  VS Code's already-established channel.

You do not need to install anything on the local machine if you're using
Remote-SSH or a devcontainer. Install Jarbibi from the remote VS Code's
extensions panel — it executes there and shows the webview locally.

See [`docs/remote-vscode.md`](docs/remote-vscode.md) for the full mechanics
and what to watch out for.

## Develop / run

```sh
cd ~/jarbibi
npm install
npm run build
# In VS Code: open this folder, press F5 → opens an Extension Development Host
# Open any project with an LSP-enabled language, put cursor in a function,
# Cmd/Ctrl+Shift+P → "Jarbibi: Show Outgoing Call Graph"
```

For continuous rebuild during development: `npm run watch`.

## Architecture

See [`docs/architecture.md`](docs/architecture.md) for the module layout and
the two-layer principle in detail.

Key directories:

```
src/
├── extension.ts            entry point
├── commands/               command handlers
├── graph/                  ground-truth graph extraction (LSP today, more later)
├── render/                 Mermaid → string conversion
├── webview/                webview panel + HTML template
└── mcp/                    MCP server (Phase 2)
```

## Prior art we explicitly do not reinvent

- **[AppMap](https://github.com/getappmap/appmap-js)** — open-source runtime-trace
  diagrams (Ruby/Python/Java/JS/TS). When we add runtime traces in Phase 4 we
  plan to consume the AppMap format directly rather than build our own
  recorder, at least for languages they cover.
- **[clang-uml](https://github.com/bkryza/clang-uml)** — C++ AST → Mermaid /
  PlantUML class/sequence/package diagrams. We'll shell out to it for C++
  class diagrams in Phase 3.

## License

Apache-2.0.
