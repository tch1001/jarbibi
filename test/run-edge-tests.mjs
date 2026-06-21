// Headless test: load the harness, perform real clicks at known positions,
// assert the post-animation pan placed the "mirror point" at screen centre.
//
// Run: node test/run-edge-tests.mjs

import { chromium } from '/home/degen2/browser-flamegraphing/node_modules/playwright/index.mjs';

const URL = 'http://127.0.0.1:8095/edge-click-harness.html';
const TOL_PX = 2;   // tolerance for animation rounding / sub-pixel

async function main() {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await ctx.newPage();

  page.on('console', (msg) => console.log(`[page] ${msg.type()}: ${msg.text()}`));
  page.on('pageerror', (e) => console.log(`[page error] ${e.message}`));

  await page.goto(URL, { waitUntil: 'networkidle' });
  // Give Cytoscape + dagre layout time
  await page.waitForFunction(() => window.cy && window.cy.elements().length > 0, { timeout: 5000 }).catch(() => {});

  // Expose cy on window for scripted access
  await page.evaluate(() => { window.cy = cy; });
  await page.waitForTimeout(400);

  const results = [];

  // Test 1: FIRST click ever. Pick edge AB, click 25% along it.
  results.push(await runClick(page, 'FIRST click after page load (edge AB at 25%)', 'AB', 0.25));

  // Test 2: same edge again. Should bounce back.
  results.push(await runClick(page, 'SECOND click on AB at 25% (should bounce)', 'AB', 0.25));

  // Test 3: different edge after pan. Stresses the no-zoom math.
  await page.evaluate(() => cy.panBy({ x: 150, y: -80 }));
  await page.waitForTimeout(200);
  results.push(await runClick(page, 'after manual panBy: click BC at 70%', 'BC', 0.70));

  // Test 4: after zoom.
  await page.evaluate(() => cy.zoom(cy.zoom() * 0.6));
  await page.waitForTimeout(200);
  results.push(await runClick(page, 'after zoom 0.6x: click CD at 40%', 'CD', 0.40));

  // Test 5: click 15% along edge AB — outside the node, near source.
  // (5% lands inside the node rectangle, so tap-edge wouldn't fire.)
  results.push(await runClick(page, 'click NEAR source of AB (15%)', 'AB', 0.15));

  // Test 6: click NEAR target end of CD (85%) — also outside the node.
  results.push(await runClick(page, 'click NEAR target of CD (85%)', 'CD', 0.85));

  // Print summary
  console.log('\n=== Test Summary ===\n');
  let pass = 0, fail = 0;
  for (const r of results) {
    const status = r.err <= TOL_PX ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
    console.log(`${status} | err=${r.err.toFixed(2)}px | ${r.label}`);
    console.log(`         click_r=${fmt(r.click)} target_r_at_click=${fmt(r.target_at_click)} target_r_after=${fmt(r.target_after)} expected=${fmt(r.expected)}`);
    if (r.err <= TOL_PX) pass++; else fail++;
  }
  console.log(`\n${pass} passed, ${fail} failed (tolerance ${TOL_PX}px)`);

  await browser.close();
  process.exit(fail > 0 ? 1 : 0);
}

function fmt(p) { return `(${p.x.toFixed(1)}, ${p.y.toFixed(1)})`; }

/**
 * Click at fraction `t` (0..1) along the named edge. Return rich state so
 * we can see exactly what happened.
 */
async function runClick(page, label, edgeId, t) {
  // Compute click position in screen coords from current node renderedPositions.
  const state = await page.evaluate(({ edgeId, t }) => {
    const edge = cy.getElementById(edgeId);
    const s = edge.source().renderedPosition();
    const tg = edge.target().renderedPosition();
    const click = { x: s.x + (tg.x - s.x) * t, y: s.y + (tg.y - s.y) * t };
    // Also report the size of the #cy container so we know screen center.
    const cyRect = document.getElementById('cy').getBoundingClientRect();
    return {
      click_local: click,         // screen coords inside #cy
      click_page: { x: click.x + cyRect.left, y: click.y + cyRect.top },
      cyOffset: { x: cyRect.left, y: cyRect.top },
      cyW: cy.width(), cyH: cy.height(),
      sRendered: s, tRendered: tg,
      panBefore: cy.pan(), zoom: cy.zoom(),
    };
  }, { edgeId, t });

  // Compute expected target_r (mirror point) ahead of time
  const ds = Math.hypot(state.click_local.x - state.sRendered.x, state.click_local.y - state.sRendered.y);
  const dt = Math.hypot(state.click_local.x - state.tRendered.x, state.click_local.y - state.tRendered.y);
  const near = ds < dt ? state.sRendered : state.tRendered;
  const far  = ds < dt ? state.tRendered : state.sRendered;
  const target_at_click = {
    x: far.x - (state.click_local.x - near.x),
    y: far.y - (state.click_local.y - near.y),
  };
  const expected = { x: state.cyW / 2, y: state.cyH / 2 };

  // Actually click via the browser
  await page.mouse.click(state.click_page.x, state.click_page.y);

  // Wait for animation to finish (handler animates 260ms)
  await page.waitForTimeout(400);

  // After pan: where is target_at_click NOW on screen?
  // It moved by panAfter - panBefore.
  const after = await page.evaluate(() => ({ pan: cy.pan() }));
  const dxApplied = after.pan.x - state.panBefore.x;
  const dyApplied = after.pan.y - state.panBefore.y;
  const target_after = {
    x: target_at_click.x + dxApplied,
    y: target_at_click.y + dyApplied,
  };
  const err = Math.hypot(target_after.x - expected.x, target_after.y - expected.y);

  return { label, click: state.click_local, target_at_click, target_after, expected, err };
}

main().catch((e) => { console.error(e); process.exit(2); });
