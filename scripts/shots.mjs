// Dev: screenshots of every screen (signed in through the dev sign-on stand-in) to check the UI.
// Needs Playwright (not a dependency of the product): PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs, PW_CHROMIUM_PATH=/path/to/chrome
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const base = process.env.APP_URL ?? 'http://127.0.0.1:8131';
const out = process.argv[2] ?? 'data/shots';
const pages = (process.argv[3] ?? '/;/machine/2;/machine/1;/machine/3;/trends?tags=12,13&range=24h;/alarms;/batches;/ml?machine=3;/ml?machine=2;/reports;/setup;/audit').split(';');
const b = await chromium.launch({ executablePath: process.env.PW_CHROMIUM_PATH });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(String(e)));
p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await p.goto(`${base}/login?login_hint=admin.dev`);
for (const path of pages) {
  await p.goto(`${base}/#${path}`);
  await p.waitForTimeout(path.startsWith('/ml') ? 25000 : 3500);
  const name = path.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'plant';
  await p.screenshot({ path: `${out}/${name}.png`, fullPage: true });
}
console.log(errors.length ? errors.join('\n') : 'no console errors');
await b.close();
