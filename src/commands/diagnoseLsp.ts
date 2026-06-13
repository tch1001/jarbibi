// Diagnostic command — answers the question "why didn't Jarbibi find a call hierarchy here?"
//
// Probes the language server with every command we care about at the current
// cursor, plus fallback positions, and dumps the structured results to an
// output channel. Useful for the user to copy-paste into bug reports.

import * as vscode from 'vscode';

const channel = vscode.window.createOutputChannel('Jarbibi: LSP Diagnostics');

interface ProbeResult {
  command: string;
  position: string;
  ok: boolean;
  count?: number;
  sample?: string;
  error?: string;
}

export async function diagnoseLsp(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Jarbibi: open a source file first.');
    return;
  }
  const document = editor.document;
  const cursor = editor.selection.active;

  channel.clear();
  channel.show(true);
  channel.appendLine('───────────────────────────────────────────────────────────────');
  channel.appendLine(`Jarbibi LSP diagnostics — ${new Date().toISOString()}`);
  channel.appendLine('───────────────────────────────────────────────────────────────');
  channel.appendLine(`Document: ${document.uri.toString()}`);
  channel.appendLine(`Language: ${document.languageId}`);
  channel.appendLine(`Cursor:   line ${cursor.line + 1}, char ${cursor.character + 1}`);

  // Gather candidate positions
  const positions: Array<{ label: string; pos: vscode.Position }> = [
    { label: 'cursor', pos: cursor },
  ];
  const wordRange = document.getWordRangeAtPosition(cursor);
  if (wordRange) {
    positions.push({ label: 'word-start', pos: wordRange.start });
    channel.appendLine(`Word at cursor: "${document.getText(wordRange)}"`);
  } else {
    channel.appendLine('Word at cursor: (none — cursor on whitespace/punctuation)');
  }

  // Resolve enclosing function/method
  let symbols: vscode.DocumentSymbol[] | undefined;
  try {
    symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider', document.uri,
    );
  } catch (e) {
    channel.appendLine(`executeDocumentSymbolProvider threw: ${String(e)}`);
  }
  if (!symbols || symbols.length === 0) {
    channel.appendLine('Document symbols: NONE returned. The LSP may not be ready yet.');
  } else {
    channel.appendLine(`Document symbols: ${countSymbols(symbols)} total`);
    const enclosingFn = deepestOfKind(symbols, cursor, [
      vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor,
    ]);
    if (enclosingFn) {
      channel.appendLine(`Enclosing callable: "${enclosingFn.name}" at line ${enclosingFn.selectionRange.start.line + 1}`);
      positions.push({ label: 'enclosing-fn-name', pos: enclosingFn.selectionRange.start });
    } else {
      channel.appendLine('Enclosing callable: (none)');
    }
    const enclosingType = deepestOfKind(symbols, cursor, [
      vscode.SymbolKind.Class, vscode.SymbolKind.Interface,
      vscode.SymbolKind.Struct, vscode.SymbolKind.Enum,
    ]);
    if (enclosingType) {
      channel.appendLine(`Enclosing type:     "${enclosingType.name}" at line ${enclosingType.selectionRange.start.line + 1}`);
    }
  }

  channel.appendLine('');
  channel.appendLine('Probing language server at each candidate position…');
  channel.appendLine('');

  const results: ProbeResult[] = [];
  for (const { label, pos } of positions) {
    results.push(await probe('vscode.prepareCallHierarchy', document.uri, pos, label));
    results.push(await probe('vscode.prepareTypeHierarchy', document.uri, pos, label));
  }
  for (const r of results) {
    const head = `[${r.ok ? 'ok ' : 'FAIL'}] ${r.command} @ ${r.position}`;
    if (r.ok) channel.appendLine(`${head} → count=${r.count}${r.sample ? `, first="${r.sample}"` : ''}`);
    else channel.appendLine(`${head} → ${r.error}`);
  }

  channel.appendLine('');
  channel.appendLine('If every prepareCallHierarchy is FAIL or count=0:');
  channel.appendLine('  - For rust-analyzer: check the bottom status bar for "rust-analyzer indexing".');
  channel.appendLine('    Call hierarchy returns empty until indexing finishes.');
  channel.appendLine('  - Make sure your cursor is on the function NAME, not the body or `fn` keyword.');
  channel.appendLine('  - Verify rust-analyzer is configured: in a Rust file, F12 on a symbol should jump to def.');
  channel.appendLine('  - If go-to-def works but call hierarchy doesn\'t: rust-analyzer config issue, likely');
  channel.appendLine('    rust-analyzer.callInfo.full or rust-analyzer.lens.enable settings.');
}

async function probe(
  command: string, uri: vscode.Uri, pos: vscode.Position, label: string,
): Promise<ProbeResult> {
  try {
    const r = await vscode.commands.executeCommand<Array<{ name?: string }>>(command, uri, pos);
    if (!r) return { command, position: label, ok: true, count: 0 };
    return {
      command, position: label, ok: true, count: r.length,
      sample: r.length > 0 && r[0]?.name ? r[0].name : undefined,
    };
  } catch (e) {
    return { command, position: label, ok: false, error: String(e) };
  }
}

function countSymbols(symbols: vscode.DocumentSymbol[]): number {
  let n = 0;
  const walk = (l: vscode.DocumentSymbol[]): void => { for (const s of l) { n++; walk(s.children ?? []); } };
  walk(symbols);
  return n;
}

function deepestOfKind(
  symbols: vscode.DocumentSymbol[], pos: vscode.Position, kinds: vscode.SymbolKind[],
): vscode.DocumentSymbol | null {
  const allowed = new Set(kinds);
  let best: vscode.DocumentSymbol | null = null;
  const walk = (l: vscode.DocumentSymbol[]): void => {
    for (const s of l) {
      if (!s.range.contains(pos)) continue;
      if (allowed.has(s.kind)) best = s;
      walk(s.children ?? []);
    }
  };
  walk(symbols);
  return best;
}
