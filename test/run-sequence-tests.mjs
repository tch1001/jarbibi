// Headless test: render a few example Mermaid sequenceDiagram sources
// via the actual mermaid lib and check none of them error.
// Also smoke-tests our renderSequenceTraceMermaid function output.

import { chromium } from '/home/degen2/browser-flamegraphing/node_modules/playwright/index.mjs';

const URL = 'http://127.0.0.1:8095/sequence-render-harness.html';

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
const page = await ctx.newPage();
page.on('console', (msg) => msg.type() !== 'log' && console.log(`[page] ${msg.type()}: ${msg.text()}`));

await page.goto(URL, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);

const statusHtml = await page.evaluate(() => document.getElementById('status').innerHTML);
const lines = statusHtml.replace(/<br>/g, '\n').replace(/<[^>]+>/g, '').split('\n').filter(Boolean);
console.log(lines.join('\n'));

const failed = lines.filter((l) => l.startsWith('FAIL')).length;
await browser.close();
process.exit(failed > 0 ? 1 : 0);
