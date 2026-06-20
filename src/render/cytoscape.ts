// Graph → Cytoscape elements + style sheet.
//
// Why Cytoscape: it has native pan/zoom/drag-to-reposition and lets us
// restore saved layouts trivially via node.position({x, y}). Mermaid produces
// pretty SVGs but is layout-only — no interactivity beyond click bindings.
//
// We ship Cytoscape + cytoscape-dagre from a CDN in the webview. The runtime
// is ~270 KB + ~140 KB dagre + ~10 KB dagre adapter ≈ 420 KB total — fine for
// a webview that's only opened on user demand.

import type { Graph } from '../graph/types.js';

export interface CytoscapeBundle {
  elements: CyElements;
  rootId: string;
}

export interface CyElements {
  nodes: Array<{ data: CyNodeData }>;
  edges: Array<{ data: CyEdgeData }>;
}

interface CyNodeData {
  id: string;        // mirrors GraphNode.id
  label: string;
  kind: string;
  isRoot: boolean;
  isExternal: boolean;
  isTrait: boolean;
  isUser: boolean;
}

interface CyEdgeData {
  id: string;
  source: string;
  target: string;
  kind: string;
}

/**
 * Convert a Graph to Cytoscape's elements format. Node IDs stay as the
 * GraphNode.id strings — Cytoscape accepts arbitrary string IDs, no safe-id
 * mapping needed (unlike Mermaid).
 */
export function toCytoscapeBundle(g: Graph): CytoscapeBundle {
  const elements: CyElements = { nodes: [], edges: [] };

  for (const node of g.nodes) {
    elements.nodes.push({
      data: {
        id: node.id,
        label: clipLabel(node.label),
        kind: node.kind,
        isRoot: node.id === g.rootId,
        isExternal: !!node.flags?.external,
        isTrait: !!node.flags?.trait,
        isUser: !!node.flags?.user,
      },
    });
  }

  for (let i = 0; i < g.edges.length; i++) {
    const e = g.edges[i];
    elements.edges.push({
      data: {
        id: `e${i}`,
        source: e.from,
        target: e.to,
        kind: e.kind,
      },
    });
  }

  return { elements, rootId: g.rootId ?? '' };
}

/**
 * Style sheet emitted into the webview. Themed to match VS Code's editor
 * background; uses --vscode-* CSS variables resolved client-side.
 */
export const CYTOSCAPE_STYLESHEET = `[
  {
    "selector": "node",
    "style": {
      "shape": "round-rectangle",
      "background-color": "#1c2128",
      "border-color": "#484f58",
      "border-width": 1,
      "label": "data(label)",
      "color": "#e6edf3",
      "font-size": 12,
      "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      "text-valign": "center",
      "text-halign": "center",
      "padding": 10,
      "width": "label",
      "height": "label",
      "text-wrap": "wrap",
      "text-max-width": 240
    }
  },
  {
    "selector": "node[?isRoot]",
    "style": {
      "background-color": "#1e40af",
      "border-color": "#3b82f6",
      "border-width": 2,
      "color": "#ffffff"
    }
  },
  {
    "selector": "node[?isExternal]",
    "style": {
      "background-color": "#161b22",
      "color": "#8b949e",
      "border-style": "dashed"
    }
  },
  {
    "selector": "node[?isTrait]",
    "style": {
      "shape": "ellipse",
      "background-color": "#4a1e6b",
      "border-color": "#a371f7",
      "color": "#e6d4ff"
    }
  },
  {
    "selector": "node[?isUser]",
    "style": {
      "background-color": "#262e3a",
      "border-color": "#39c5cf",
      "color": "#bce8eb"
    }
  },
  {
    "selector": "edge",
    "style": {
      "width": 3,
      "line-color": "#6e7681",
      "target-arrow-color": "#6e7681",
      "target-arrow-shape": "triangle",
      "curve-style": "straight",
      "arrow-scale": 1.1
    }
  },
  {
    "selector": "edge.multi",
    "style": {
      "curve-style": "bezier"
    }
  },
  {
    "selector": "edge:active",
    "style": {
      "width": 5,
      "line-color": "#f0883e",
      "target-arrow-color": "#f0883e",
      "overlay-opacity": 0
    }
  },
  {
    "selector": "edge[kind = \\"inherits\\"], edge[kind = \\"implements\\"]",
    "style": {
      "line-color": "#a371f7",
      "target-arrow-color": "#a371f7",
      "target-arrow-shape": "triangle-tee"
    }
  },
  {
    "selector": "edge[kind = \\"uses\\"]",
    "style": {
      "line-style": "dashed",
      "line-color": "#39c5cf",
      "target-arrow-color": "#39c5cf"
    }
  },
  {
    "selector": "node:selected",
    "style": {
      "border-color": "#f0883e",
      "border-width": 3
    }
  }
]`;

function clipLabel(label: string): string {
  // Cytoscape handles arbitrary characters in labels; we just cap length and
  // strip newlines so the box height stays sane.
  let s = label.replace(/\s+/g, ' ').trim();
  if (s.length > 80) s = s.slice(0, 78) + '…';
  return s;
}
