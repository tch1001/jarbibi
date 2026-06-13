// Graph → Mermaid diagram string.
//
// Two output flavors:
//   - flowchart (for call graphs)
//   - classDiagram (for type hierarchies)
//
// Mermaid's `click NODE call _onNodeClick("nodeId")` syntax lets the rendered
// SVG send a postMessage back to the extension host via a tiny shim in the
// webview HTML.

import type { Graph } from '../graph/types.js';

export function renderCallGraphMermaid(g: Graph): string {
  const lines: string[] = [];
  lines.push('flowchart LR');

  // classDef declarations once at the top, applied per-node below
  lines.push(`  classDef root fill:#3b82f6,stroke:#1e40af,color:#ffffff;`);
  lines.push(`  classDef external fill:#1c2128,stroke:#484f58,color:#8b949e;`);

  for (const node of g.nodes) {
    const id = safeId(node.id);
    const label = sanitizeLabel(node.label);
    // Round shape for external symbols, rectangular for workspace symbols.
    // External-ness is conveyed by the rounded shape + grey class — no inline HTML.
    const shape = node.flags?.external ? `(["${label}"])` : `["${label}"]`;
    lines.push(`  ${id}${shape}`);
    if (node.id === g.rootId) lines.push(`  class ${id} root;`);
    if (node.flags?.external) lines.push(`  class ${id} external;`);
  }

  for (const edge of g.edges) {
    const from = safeId(edge.from);
    const to = safeId(edge.to);
    lines.push(`  ${from} --> ${to}`);
  }

  // Click bindings. Mermaid sends the bareword to the callback function we
  // define in the webview shim; we map safeId → original node.id there.
  for (const node of g.nodes) {
    lines.push(`  click ${safeId(node.id)} call jarbibiOnNodeClick("${escape(node.id)}")`);
  }

  return lines.join('\n');
}

/**
 * Render the type-relations graph used by the "Show Type Relations" command.
 *
 * Differs from the plain class-hierarchy renderer because the graph mixes
 * inheritance edges (implements / inherits) with usage edges (functions that
 * use a type). We use Mermaid's classDiagram + `<<trait>>` stereotype for
 * trait nodes; non-class nodes (function callers) render as boxes too,
 * connected via dashed `..>` "uses" arrows.
 */
export function renderTypeRelationsMermaid(g: Graph): string {
  const lines: string[] = [];
  lines.push('classDiagram');
  lines.push('  direction TB');

  for (const node of g.nodes) {
    const id = safeId(node.id);
    const label = sanitizeLabel(node.label);
    lines.push(`  class ${id}["${label}"]`);
    if (node.flags?.trait) lines.push(`  <<trait>> ${id}`);
    else if (node.kind === 'interface') lines.push(`  <<interface>> ${id}`);
    else if (node.flags?.user) lines.push(`  <<uses>> ${id}`);
    if (node.flags?.external) lines.push(`  ${id} : external`);
  }

  for (const edge of g.edges) {
    const from = safeId(edge.from);
    const to = safeId(edge.to);
    let arrow: string;
    switch (edge.kind) {
      case 'implements':
      case 'inherits':
        arrow = '--|>';
        break;
      case 'uses':
        arrow = '..>';
        break;
      default:
        arrow = '-->';
    }
    lines.push(`  ${from} ${arrow} ${to}`);
  }

  for (const node of g.nodes) {
    lines.push(`  click ${safeId(node.id)} call jarbibiOnNodeClick("${escape(node.id)}")`);
  }

  return lines.join('\n');
}

export function renderClassHierarchyMermaid(g: Graph): string {
  const lines: string[] = [];
  lines.push('classDiagram');
  lines.push('  direction TB');
  for (const node of g.nodes) {
    const id = safeId(node.id);
    const label = sanitizeLabel(node.label);
    lines.push(`  class ${id}["${label}"]`);
    if (node.flags?.external) lines.push(`  ${id} : (external)`);
  }
  for (const edge of g.edges) {
    const from = safeId(edge.from);
    const to = safeId(edge.to);
    // Mermaid class-diagram arrow: child --|> parent for inheritance
    lines.push(`  ${from} --|> ${to}`);
  }
  for (const node of g.nodes) {
    lines.push(`  click ${safeId(node.id)} call jarbibiOnNodeClick("${escape(node.id)}")`);
  }
  return lines.join('\n');
}

// Mermaid node ids must be unique identifiers (alphanumeric + underscore). Real
// node ids contain URI characters. Hash to a short bareword and map at click time.
const idMap = new Map<string, string>();
let counter = 0;
function safeId(rawId: string): string {
  let v = idMap.get(rawId);
  if (v) return v;
  v = `n${counter++}`;
  idMap.set(rawId, v);
  return v;
}

export function clearIdMap(): void {
  idMap.clear();
  counter = 0;
}

/**
 * Strip every Mermaid-hostile character from a label and cap its length.
 *
 * Mermaid's flowchart parser is picky inside `["..."]` node labels. The
 * following characters are unsafe even when quoted because they collide with
 * edge / shape syntax: `<`, `>`, `(`, `)`, `[`, `]`, `{`, `}`, `->`, `=>`,
 * backticks. Pipe (`|`) is also reserved for edge labels. Newlines must be
 * collapsed because Mermaid sees them as statement separators.
 *
 * We additionally drop rust-analyzer's internal generic-parameter placeholder
 * `<ra@gennew>N` which shows up in function `detail` strings.
 */
function sanitizeLabel(label: string): string {
  let s = label;
  // 1. rust-analyzer-specific noise
  s = s.replace(/<ra@\w+>\d*/g, '');
  // 2. Collapse arrows so neither `->` nor `=>` appears
  s = s.replace(/->/g, ' to ').replace(/=>/g, ' to ');
  // 3. Strip every grouping/punctuation char Mermaid dislikes
  s = s.replace(/[<>(){}\[\]|"`]/g, ' ');
  // 4. Collapse whitespace (incl. newlines / tabs) to single spaces
  s = s.replace(/\s+/g, ' ').trim();
  // 5. Cap length
  if (s.length > 60) s = s.slice(0, 58) + '…';
  return s;
}

function escape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
