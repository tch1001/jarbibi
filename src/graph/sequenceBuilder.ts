// LSP-backed static call-tree → sequence trace.
//
// IMPORTANT: this is a STATIC over-approximation. We walk
// `vscode.provideOutgoingCalls` recursively from the cursor-resolved seed
// and emit one "message" per (caller call-site → callee). The result LOOKS
// like a sequence diagram but does NOT reflect runtime ordering:
//   - Loops/conditionals are flattened (every static callee appears once
//     per call site, regardless of whether it actually executes at runtime).
//   - Recursion is broken by visited-set dedup.
//   - Dynamic dispatch is whatever the LSP server can resolve.
//
// We DO sort calls at each level by their call-site line number so the
// trace at least mirrors source order — usually a good first approximation
// of execution order for straight-line code.
//
// The "participant" attribution heuristic is the one the prompt specifies:
//   - If item.detail is a simple identifier (e.g. clangd container, some
//     gopls receivers), use it directly.
//   - Otherwise fall back to the file basename without extension.

import * as vscode from 'vscode';
import type { SourceLocation } from './types.js';

export interface SequenceBuilderOptions {
  maxDepth: number;
  maxNodes: number;
  includeExternalSymbols: boolean;
}

export interface SequenceParticipant {
  /** Stable id used in the Mermaid diagram (must be a safe bareword). */
  id: string;
  /** Display name (file basename or detail). */
  label: string;
}

export interface SequenceMessage {
  /** Stable id of this message (used for click bindings). */
  id: string;
  /** Source-order index within the whole trace, 0-based. */
  index: number;
  /** Depth at which this call appears (root level = 0). */
  depth: number;
  /** Participant id of the caller. */
  fromParticipantId: string;
  /** Participant id of the callee. */
  toParticipantId: string;
  /** Display label of the message — usually the callee's function name. */
  label: string;
  /** The call site inside the caller (where the call expression appears). */
  callSite?: SourceLocation;
  /** The callee's definition. Used as fallback if no call site is known. */
  calleeLocation: SourceLocation;
}

export interface SequenceTrace {
  participants: SequenceParticipant[];
  messages: SequenceMessage[];
  rootLabel: string;
  rootParticipantId: string;
  truncated: boolean;
  notes: string[];
}

export interface SequenceBuildResult {
  trace: SequenceTrace | null;
  diagnostic?: {
    reason: 'no-editor' | 'no-symbol' | 'no-call-hierarchy' | 'empty-result';
    triedPositions: number;
    nearestSymbol?: string;
    languageId: string;
  };
}

interface CallHierarchyItem {
  name: string;
  kind: vscode.SymbolKind;
  uri: vscode.Uri;
  range: vscode.Range;
  selectionRange: vscode.Range;
  detail?: string;
}

interface OutgoingCall { to: CallHierarchyItem; fromRanges: vscode.Range[]; }

/** Mirrors `findCallHierarchySeed` in lspCallGraph.ts. Kept duplicated so the
 *  two extractors stay independent — they are likely to diverge as each grows
 *  its own preferences. */
async function findCallHierarchySeed(
  editor: vscode.TextEditor,
): Promise<{ item: CallHierarchyItem; triedPositions: number; nearestSymbol?: string }
  | { failure: NonNullable<SequenceBuildResult['diagnostic']> }> {
  const document = editor.document;
  const tried: vscode.Position[] = [];

  const tryAt = async (pos: vscode.Position): Promise<CallHierarchyItem | null> => {
    tried.push(pos);
    const result = await vscode.commands.executeCommand<CallHierarchyItem[]>(
      'vscode.prepareCallHierarchy', document.uri, pos,
    );
    return result && result.length > 0 ? result[0] : null;
  };

  // 1. exact cursor
  let item = await tryAt(editor.selection.active);
  if (item) return { item, triedPositions: tried.length };

  // 2. start of the word the cursor is in
  const wordRange = document.getWordRangeAtPosition(editor.selection.active);
  if (wordRange) {
    item = await tryAt(wordRange.start);
    if (item) return { item, triedPositions: tried.length };
  }

  // 3. enclosing callable symbol via documentSymbol
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider', document.uri,
  );

  let nearestSymbol: string | undefined;
  if (symbols && symbols.length > 0) {
    const enclosing = findDeepestCallableEnclosing(symbols, editor.selection.active);
    if (enclosing) {
      nearestSymbol = enclosing.name;
      item = await tryAt(enclosing.selectionRange.start);
      if (item) return { item, triedPositions: tried.length, nearestSymbol };
    }
  }

  return {
    failure: {
      reason: nearestSymbol ? 'no-call-hierarchy' : 'no-symbol',
      triedPositions: tried.length,
      nearestSymbol,
      languageId: document.languageId,
    },
  };
}

function findDeepestCallableEnclosing(
  symbols: vscode.DocumentSymbol[],
  position: vscode.Position,
): vscode.DocumentSymbol | null {
  const callableKinds = new Set<vscode.SymbolKind>([
    vscode.SymbolKind.Function,
    vscode.SymbolKind.Method,
    vscode.SymbolKind.Constructor,
  ]);
  let best: vscode.DocumentSymbol | null = null;
  const walk = (list: vscode.DocumentSymbol[]): void => {
    for (const s of list) {
      if (!s.range.contains(position)) continue;
      if (callableKinds.has(s.kind)) best = s;
      if (s.children && s.children.length > 0) walk(s.children);
    }
  };
  walk(symbols);
  return best;
}

/**
 * Participant attribution. Heuristic from the prompt:
 *   - If item.detail matches a "simple identifier" shape (incl. `Foo::bar`
 *     style paths), use detail.
 *   - Otherwise fall back to the file's basename without extension.
 */
const SIMPLE_IDENT_PARTICIPANT = /^[A-Za-z_][\w]*(::[A-Za-z_][\w]*)*$/;

function participantNameOf(item: CallHierarchyItem): string {
  const detail = item.detail?.trim();
  if (detail && SIMPLE_IDENT_PARTICIPANT.test(detail)) {
    return detail;
  }
  const path = item.uri.path;
  const file = path.split('/').slice(-1)[0] ?? path;
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(0, dot) : file;
}

/**
 * Mermaid sequence-diagram participant ids must be a safe bareword. We hash
 * display names to short ids and remember the mapping.
 */
function safeParticipantId(displayName: string, table: Map<string, string>): string {
  const existing = table.get(displayName);
  if (existing) return existing;
  const id = `p${table.size}`;
  table.set(displayName, id);
  return id;
}

function makeSeedItem(item: CallHierarchyItem): CallHierarchyItem {
  return item;
}

export async function buildSequenceTraceFromCursor(
  editor: vscode.TextEditor,
  options: SequenceBuilderOptions,
): Promise<SequenceBuildResult> {
  const seed = await findCallHierarchySeed(editor);
  if ('failure' in seed) return { trace: null, diagnostic: seed.failure };

  const root = makeSeedItem(seed.item);

  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  const isExternal = (uri: vscode.Uri): boolean => {
    if (workspaceFolders.length === 0) return false;
    const path = uri.toString();
    return !workspaceFolders.some((w) => path.startsWith(w.uri.toString()));
  };

  // participantDisplayName → safeId
  const participantIds = new Map<string, string>();
  const participants: SequenceParticipant[] = [];

  const registerParticipant = (displayName: string): string => {
    if (participantIds.has(displayName)) return participantIds.get(displayName)!;
    const id = safeParticipantId(displayName, participantIds);
    participants.push({ id, label: displayName });
    return id;
  };

  const rootParticipantName = participantNameOf(root);
  const rootParticipantId = registerParticipant(rootParticipantName);

  const messages: SequenceMessage[] = [];
  // Visited dedup. We key by (caller item key, callee item key) so the same
  // callee can appear under different callers, but we don't recurse into a
  // callee we've already expanded.
  const expanded = new Set<string>();
  const itemKey = (it: CallHierarchyItem): string =>
    `${it.uri.toString()}#${it.selectionRange.start.line}:${it.selectionRange.start.character}::${it.name}`;

  let truncated = false;

  /** Depth-first walk so messages appear in natural reading order: the full
   *  chain of A→B then B→C, then back up to A→D, etc. Mirrors how a user
   *  reads a static call tree. */
  const walk = async (caller: CallHierarchyItem, callerParticipantId: string, depth: number): Promise<void> => {
    if (truncated) return;
    if (depth >= options.maxDepth) return;
    const key = itemKey(caller);
    if (expanded.has(key)) return;
    expanded.add(key);

    let calls: OutgoingCall[] = [];
    try {
      calls = (await vscode.commands.executeCommand<OutgoingCall[]>(
        'vscode.provideOutgoingCalls', caller,
      )) ?? [];
    } catch {
      // Some LSP servers throw for certain symbols. Treat as "no outgoing calls".
      return;
    }

    // Filter externals if disabled.
    const filtered = options.includeExternalSymbols
      ? calls
      : calls.filter((c) => !isExternal(c.to.uri));

    // SORT calls at this level by call-site line — the WHOLE POINT of the
    // sequence view vs the call-graph view. If there are no fromRanges
    // (some servers don't return them), fall back to the callee's own range.
    const sorted = filtered.slice().sort((a, b) => {
      const al = a.fromRanges[0]?.start.line ?? a.to.range.start.line;
      const bl = b.fromRanges[0]?.start.line ?? b.to.range.start.line;
      if (al !== bl) return al - bl;
      const ac = a.fromRanges[0]?.start.character ?? a.to.range.start.character;
      const bc = b.fromRanges[0]?.start.character ?? b.to.range.start.character;
      return ac - bc;
    });

    for (const call of sorted) {
      if (messages.length >= options.maxNodes) { truncated = true; return; }
      const calleeParticipantName = participantNameOf(call.to);
      const calleeParticipantId = registerParticipant(calleeParticipantName);

      const callSiteRange = call.fromRanges[0];
      const callSite: SourceLocation | undefined = callSiteRange
        ? { uri: caller.uri, range: callSiteRange }
        : undefined;

      const message: SequenceMessage = {
        id: `m${messages.length}`,
        index: messages.length,
        depth,
        fromParticipantId: callerParticipantId,
        toParticipantId: calleeParticipantId,
        label: call.to.name,
        callSite,
        calleeLocation: { uri: call.to.uri, range: call.to.selectionRange },
      };
      messages.push(message);

      await walk(call.to, calleeParticipantId, depth + 1);
      if (truncated) return;
    }
  };

  await walk(root, rootParticipantId, 0);

  const notes: string[] = [];
  if (seed.triedPositions > 1) {
    notes.push(`Resolved seed via fallback after ${seed.triedPositions - 1} attempt(s).`);
  }
  if (seed.nearestSymbol) {
    notes.push(`Seeded from enclosing symbol "${seed.nearestSymbol}".`);
  }
  if (truncated) {
    notes.push(`Truncated at ${options.maxNodes} messages. Raise jarbibi.callGraph.maxNodes for more.`);
  }
  notes.push('Static call-tree approximation — does not reflect runtime order, loops, or conditionals.');

  if (messages.length === 0) {
    return {
      trace: null,
      diagnostic: {
        reason: 'empty-result',
        triedPositions: seed.triedPositions,
        nearestSymbol: seed.nearestSymbol,
        languageId: editor.document.languageId,
      },
    };
  }

  return {
    trace: {
      participants,
      messages,
      rootLabel: root.name,
      rootParticipantId,
      truncated,
      notes,
    },
  };
}
