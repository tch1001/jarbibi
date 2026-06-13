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

  for (const node of g.nodes) {
    const id = safeId(node.id);
    const label = sanitizeLabel(node.label);
    const shape = node.flags?.external ? `(["${label}<br/><i>(external)</i>"])` : `["${label}"]`;
    lines.push(`  ${id}${shape}`);
    if (node.id === g.rootId) {
      lines.push(`  classDef root fill:#3b82f6,stroke:#1e40af,color:#ffffff;`);
      lines.push(`  class ${id} root;`);
    }
    if (node.flags?.external) {
      lines.push(`  classDef external fill:#1c2128,stroke:#484f58,color:#8b949e;`);
      lines.push(`  class ${id} external;`);
    }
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

/** Cap label length + strip Mermaid-confusing chars. */
function sanitizeLabel(label: string): string {
  let s = label.replace(/"/g, "'").replace(/[<>]/g, ' ');
  if (s.length > 64) s = s.slice(0, 62) + '…';
  return s;
}

function escape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
