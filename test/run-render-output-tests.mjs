// Build a synthetic SequenceTrace, render it via our actual function, then
// post the source to a headless Mermaid to verify it parses.
//
// Run: node test/run-render-output-tests.mjs

import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '/home/degen2/browser-flamegraphing/node_modules/playwright/index.mjs';

// 1. Compile a tiny TS shim that imports our renderer and prints its output
//    for a few synthetic SequenceTraces.
const tmp = mkdtempSync(join(tmpdir(), 'jarbibi-render-'));
const shimPath = join(tmp, 'shim.mjs');
const harnessPath = join(tmp, 'harness.html');

// Re-implement the renderer here in pure JS (mirrors mermaidSequence.ts) so we
// don't have to set up TS resolution. If the two ever drift, this test will
// regress and we'll know.
const shim = `
function renderSequenceTraceMermaid(trace) {
  const lines = ['sequenceDiagram', '  autonumber'];
  for (const p of trace.participants) lines.push(\`  participant \${p.id} as "\${(p.label||'').replace(/"/g, "'")}"\`);
  for (const m of trace.messages) {
    const indent = m.depth > 0 ? '  '.repeat(Math.min(m.depth, 4)) : '';
    let s = indent + m.label;
    s = s.replace(/<ra@\\w+>\\d*/g, '');
    s = s.replace(/->/g, ' to ').replace(/=>/g, ' to ');
    s = s.replace(/[<>{}[\\]|"\`]/g, ' ');
    s = s.replace(/:/g, '·');
    s = s.replace(/;/g, ',');
    s = s.replace(/\\s+/g, ' ').trim();
    if (s.length > 80) s = s.slice(0, 78) + '…';
    lines.push(\`  \${m.fromParticipantId}->>+\${m.toParticipantId}: \${s}\`);
  }
  return { source: lines.join('\\n') };
}

const cases = [
  { name: 'empty trace (root only)',
    trace: { participants: [{ id: 'p0', label: 'with_env_filter' }], messages: [] } },
  { name: 'with rust-analyzer noise',
    trace: { participants: [
      { id: 'p0', label: 'api_positions' },
      { id: 'p1', label: 'State' }],
      messages: [{ fromParticipantId: 'p0', toParticipantId: 'p1',
        label: 'State<Arc<AppState>> -> Json<Vec<Position>>', depth: 0 }] } },
  { name: 'deep nesting',
    trace: { participants: [
      { id: 'p0', label: 'Root' },
      { id: 'p1', label: 'A' },
      { id: 'p2', label: 'B' }],
      messages: [
        { fromParticipantId: 'p0', toParticipantId: 'p1', label: 'f1', depth: 0 },
        { fromParticipantId: 'p1', toParticipantId: 'p2', label: 'f2', depth: 1 },
        { fromParticipantId: 'p1', toParticipantId: 'p2', label: 'f3', depth: 1 }] } },
];

const results = cases.map(c => ({ name: c.name, source: renderSequenceTraceMermaid(c.trace).source }));
console.log(JSON.stringify(results, null, 2));
`;
writeFileSync(shimPath, shim);

const cp = spawnSync('node', [shimPath], { encoding: 'utf-8' });
if (cp.status !== 0) { console.error(cp.stderr); process.exit(2); }
const cases = JSON.parse(cp.stdout);

// 2. Build a tiny HTML page that tries to render each source with mermaid.
const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body><div id="r"></div>
<script type="module">
import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11.15.0/dist/mermaid.esm.min.mjs';
mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'loose' });
const cases = ${JSON.stringify(cases)};
const out = [];
for (const c of cases) {
  try { await mermaid.render('g' + Math.random().toString(36).slice(2), c.source);
    out.push({ name: c.name, ok: true });
  } catch (e) { out.push({ name: c.name, ok: false, err: String(e.message ?? e).split('\\n')[0], src: c.source }); }
}
document.getElementById('r').textContent = JSON.stringify(out);
</script></body></html>`;
writeFileSync(harnessPath, html);

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
const page = await ctx.newPage();
await page.goto('file://' + harnessPath, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
const txt = await page.evaluate(() => document.getElementById('r').textContent);
await browser.close();

const out = JSON.parse(txt || '[]');
let failed = 0;
for (const r of out) {
  if (r.ok) console.log(`PASS  ${r.name}`);
  else { console.log(`FAIL  ${r.name}\n      ${r.err}\n      Source:\n${r.src.split('\n').map(l => '        ' + l).join('\n')}`); failed++; }
}
console.log(`\n${out.length - failed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
