// SequenceTrace → Mermaid `sequenceDiagram` source.
//
// Mermaid 11's sequenceDiagram supports:
//   - `participant ID as "Display Name"`
//   - `A->>B: message text`
//   - `Note over X: ...`
//
// Per-element clicks (`click X call fn()`) are NOT supported in
// sequenceDiagram in Mermaid 11 — that's flowchart-only syntax. Including
// them produces "Parse error ... Expecting arrow, got NEWLINE" because the
// parser treats `click` as a participant name and expects a message after.
//
// Per-message AND per-participant reveal both happen via the SequencePanel's
// sidebar list — the Mermaid SVG itself is rendered click-only-for-zoom.

import type { SequenceTrace } from '../graph/sequenceBuilder.js';

export interface MermaidSequenceOutput {
  /** Full Mermaid source string for the sequence diagram. */
  source: string;
}

export function renderSequenceTraceMermaid(trace: SequenceTrace): MermaidSequenceOutput {
  const lines: string[] = [];
  lines.push('sequenceDiagram');
  lines.push('  autonumber');

  for (const p of trace.participants) {
    lines.push(`  participant ${p.id} as ${quoteLabel(p.label)}`);
  }

  for (const msg of trace.messages) {
    // Use `->>` (solid arrow) for forward calls. Indent visually by depth via
    // a small bullet prefix so deeply-nested calls are scannable. Mermaid
    // doesn't actually indent messages, but the label prefix helps readers.
    const indent = msg.depth > 0 ? `${'  '.repeat(Math.min(msg.depth, 4))}` : '';
    const label = sanitizeMessage(`${indent}${msg.label}`);
    lines.push(`  ${msg.fromParticipantId}->>+${msg.toParticipantId}: ${label}`);
  }

  // NOTE: per-participant/message click bindings are not supported in
  // sequenceDiagram syntax. The sidebar list handles reveal-on-click instead.

  return { source: lines.join('\n') };
}

/** Mermaid participants need a quoted display name when it contains
 *  characters Mermaid would otherwise parse (`::`, spaces, etc). We quote
 *  unconditionally for safety and strip embedded double quotes. */
function quoteLabel(label: string): string {
  const cleaned = label.replace(/"/g, "'");
  return `"${cleaned}"`;
}

/**
 * Strip Mermaid-hostile characters from a message label. The sequence
 * parser is more lenient than the flowchart parser but still chokes on
 * colons (statement separator), semicolons, and HTML brackets.
 */
function sanitizeMessage(label: string): string {
  let s = label;
  // rust-analyzer noise
  s = s.replace(/<ra@\w+>\d*/g, '');
  // Collapse arrows so neither `->` nor `=>` appears as raw text
  s = s.replace(/->/g, ' to ').replace(/=>/g, ' to ');
  // Drop chars that confuse the sequence parser
  s = s.replace(/[<>{}[\]|"`]/g, ' ');
  // Colons end a message label in Mermaid syntax — replace with a midpoint dot
  s = s.replace(/:/g, '·');
  s = s.replace(/;/g, ',');
  // Collapse whitespace
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > 80) s = s.slice(0, 78) + '…';
  return s;
}

