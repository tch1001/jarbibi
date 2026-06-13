// Shared graph shape. Every extractor (LSP today, clang-uml later, runtime later)
// produces nodes and edges in this shape. Renderers consume this shape.
//
// Hard rule: every L1 node and edge carries a `location` referencing a real
// source range. If we can't surface one, we don't surface the node.

import type { Range, Uri } from 'vscode';

export type NodeKind = 'function' | 'method' | 'class' | 'interface' | 'module' | 'file';
export type EdgeKind = 'calls' | 'inherits' | 'implements' | 'uses' | 'returns';

export interface SourceLocation {
  uri: Uri;
  range: Range;
}

export interface GraphNode {
  id: string;
  label: string;
  kind: NodeKind;
  location: SourceLocation;
  /** Which extractor produced this node — useful for badges + debugging. */
  extractor: 'lsp' | 'clang-uml' | 'runtime';
  /** Always true for L1 ground-truth nodes. Reserved for L2 AI proposals later. */
  verified: true;
  /** Optional flags carrying extractor-specific context (external symbol, etc.). */
  flags?: Record<string, boolean>;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  /**
   * The call site / inheritance declaration — usually the *outgoing-call site*
   * inside `from`, not the definition of `to`. LSP `provideOutgoingCalls`
   * returns `fromRanges` which are exactly this.
   */
  location?: SourceLocation;
  extractor: 'lsp' | 'clang-uml' | 'runtime';
  verified: true;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Optional root the graph was constructed around (e.g. the symbol under cursor). */
  rootId?: string;
  /** Human-readable label for the graph header. */
  title: string;
  /** Metadata describing what kind of slice this is. */
  meta: {
    direction?: 'outgoing' | 'incoming' | 'bidirectional';
    depth?: number;
    truncated?: boolean;     // true if we hit the maxNodes cap
    notes?: string[];
  };
}

/**
 * Stable, content-addressed node id derived from (uri, start line/char, name).
 * Two calls to the extractor over the same source MUST produce the same id.
 */
export function makeNodeId(uri: Uri, range: Range, label: string): string {
  return `${uri.toString()}#${range.start.line}:${range.start.character}::${label}`;
}
