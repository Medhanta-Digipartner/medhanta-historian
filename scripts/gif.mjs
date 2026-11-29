// Dev: frames of the live machine drawings (the animated part) for a GIF.
// Needs Playwright (not a dependency of the product): PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs, PW_CHROMIUM_PATH=/path/to/chrome
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const base = 'http://127.0.0.1:8131';
const out = process.argv[2] ?? 'data/video';
const b = await chromium.launch({ executablePath: process.env.PW_CHROMIUM_PATH });
const p = await (await b.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 })).newPage();
await p.goto(`${base}/login?login_hint=op.demo`);
for (const id of [2, 1, 3]) {
  await p.goto(`${base}/#/machine/${id}`);
  await p.waitForSelector('svg.mimic');
  await p.waitForTimeout(2500);
  const el = await p.$('svg.mimic');
  for (let i = 0; i < 30; i++) { await el.screenshot({ path: `${out}/m${id}_${String(i).padStart(2, '0')}.png` }); await p.waitForTimeout(120); }
}
await b.close();
