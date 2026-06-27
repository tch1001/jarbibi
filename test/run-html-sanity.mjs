// Regression test: every <script> block emitted by our webview HTML
// builders must be syntactically valid JavaScript.
//
// Why: the HTML is built via a TypeScript template literal. Any unescaped
// `\n` or stray quote inside the embedded JS gets eagerly interpolated and
// produces a "SyntaxError: Invalid or unexpected token" only at runtime,
// inside the webview iframe — where it silently leaves the panel blank.
//
// Run: node test/run-html-sanity.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import ts from '/home/degen2/jarbibi/node_modules/typescript/lib/typescript.js';

const TARGETS = [
  // (source path, function name to call, args to pass)
  ['src/webview/CodeMapPanel.ts', 'buildShellHtml', ['TESTCSP', 'NONCETESTABC']],
];

let failures = 0;

for (const [path, fnName, args] of TARGETS) {
  const src = readFileSync(path, 'utf8');
  // Extract the function body's template literal. Crude but works for our
  // current shape: `return /* html */ \`...\`;`.
  const re = new RegExp(
    String.raw`function\s+${fnName}\s*\([^)]*\)[^{]*\{[\s\S]*?return\s+/\*\s*html\s*\*/\s*(\x60[\s\S]*?\x60)\s*;`,
    'm'
  );
  const m = src.match(re);
  if (!m) { console.error(`${path}: could not locate ${fnName}() template literal`); failures++; continue; }
  const tmpl = m[1];
  // Bind args by name. Assumes the template uses bareword interpolation matching
  // our actual parameter names — both TARGETS today use cspSource + nonce.
  const cspSource = args[0];
  const nonce = args[1];
  let html;
  try {
    html = eval(tmpl);
  } catch (e) {
    console.error(`${path}: eval threw: ${e.message}`);
    failures++; continue;
  }
  // Extract every script block and check it parses.
  const reScript = /<script[^>]*>([\s\S]*?)<\/script>/g;
  let i = 0, sm;
  while ((sm = reScript.exec(html)) !== null) {
    i++;
    if (!sm[1].trim()) continue;
    writeFileSync(`/tmp/jarbibi-script-${i}.js`, sm[1]);
    try {
      execSync(`node --check /tmp/jarbibi-script-${i}.js`, { stdio: 'pipe' });
      console.log(`  ${path} script ${i}: OK (${sm[1].length} chars)`);
    } catch (e) {
      console.error(`  ${path} script ${i}: FAIL`);
      console.error(e.stderr?.toString().split('\n').slice(0, 8).join('\n') ?? e.message);
      failures++;
    }
  }
}

if (failures > 0) { console.error(`\n${failures} script block(s) failed to parse`); process.exit(1); }
console.log('\nAll webview script blocks parse cleanly.');
