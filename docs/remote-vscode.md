# Remote VS Code support

> SSH, Codespaces, Dev Containers, WSL — these are most developers' primary
> workflow. The extension must work there. This doc explains how.

## extensionKind: "workspace"

In `package.json`:

```json
"extensionKind": ["workspace"]
```

VS Code uses this hint to decide where to run the extension when the workspace
is on a remote host. For Jarbibi the answer is unambiguously **the workspace
side**, because:

| Capability we need | Lives where |
|---|---|
| LSP servers (clangd, rust-analyzer, …) | Workspace side |
| Source file URIs and content | Workspace side |
| Call hierarchy / type hierarchy results | Workspace side |
| Webview HTML rendering | Local — but VS Code already streams webview content from the workspace-side extension transparently |
| AI MCP server (Phase 2) | Workspace side, so it can access the L1 graph directly |

If `extensionKind` were `"ui"`, the extension would run on the local machine
where the LSP servers don't exist. Calls to `vscode.commands.executeCommand('vscode.prepareCallHierarchy', uri, position)` would either fail or return
empty results, because the LSP server is bridged from the remote and not all
LSP requests forward correctly through that bridge in all configurations.

`"workspace"` puts us next to the language servers. The local VS Code just
shows the webview.

## Things to never do

The following all break remote VS Code. Don't do them:

1. **Don't use `require('fs')` / `require('path')` directly to read project files.**
   Use `vscode.workspace.fs` and `vscode.Uri`. The `fs` module reads the local
   filesystem; in remote scenarios, the workspace isn't local.

2. **Don't hardcode absolute filesystem paths.** Use `vscode.Uri.file(...)` or
   pass URIs through verbatim. URI schemes can be `file:`, `vscode-remote:`,
   `vscode-vfs:` (web), etc. — treat them all the same.

3. **Don't load resources from disk by relative path in the webview.** Use
   `webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'x.js'))`.
   This rewrites the URI so the local webview can fetch it through VS Code's
   content channel.

4. **Don't use `process.cwd()` to figure out the workspace.** The extension
   host's cwd is meaningless. Use `vscode.workspace.workspaceFolders`.

5. **Don't shell out without checking remote-side support.** When we add
   clang-uml integration in Phase 3, the `clang-uml` binary must exist on the
   workspace machine. We'll check first and surface a clear "install on the
   remote" message if not.

## Webview from workspace-side extension

This pattern works in all remote modes:

```ts
const panel = vscode.window.createWebviewPanel(
  'jarbibi.diagram',
  'Jarbibi: Call Graph',
  vscode.ViewColumn.Beside,
  {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources')],
    retainContextWhenHidden: true,
  },
);

const scriptUri = panel.webview.asWebviewUri(
  vscode.Uri.joinPath(extensionUri, 'resources', 'mermaid.min.js'),
);
panel.webview.html = renderHtml(scriptUri, csp);

panel.webview.onDidReceiveMessage((msg) => {
  // Handle clicks from webview → reveal source locations etc.
});
```

VS Code transparently streams the local-resource URIs from the workspace-side
extension to the local webview. Our code looks identical local vs remote.

## Why MCP server (Phase 2) belongs workspace-side

The MCP server we'll bundle exposes the L1 graph. Clients that connect to it
(Claude Code, Cursor, raw API) need the graph data, which lives on the
workspace side. Putting the MCP server in the extension process is the
cleanest way to:

- Avoid network hops between the LSP results and the MCP tool responses
- Share authentication / workspace permissions with the extension itself
- Survive remote bridge restarts cleanly

Local AI clients connect via the URL the extension publishes (a port on
localhost, tunneled through VS Code's port-forwarding mechanism). The user
doesn't need to manage tunnels manually — VS Code's auto-forwarding handles
it.

## What we lose in remote mode (and what to do about it)

- **Local file pickers** — if we ever add "import a diagram template," it'll
  use `vscode.window.showOpenDialog` which is workspace-aware. Good.
- **Webview localStorage persistence** is local per-host, so a diagram opened
  on workspace A and reopened on workspace B won't share state. We'll persist
  the L1 graph snapshot in the workspace (`.jarbibi/graphs/*.json`) instead.

## Test matrix to keep us honest

We test against:

- **Local-only**: VS Code on macOS / Linux / Windows
- **Remote-SSH**: workspace on remote Linux, VS Code on macOS local
- **Dev Containers**: workspace in Docker, VS Code on local
- **GitHub Codespaces**: workspace in cloud, VS Code in browser
- **WSL**: workspace in WSL2, VS Code on Windows host

If a feature works on local-only but breaks on Remote-SSH, that's a release
blocker.
