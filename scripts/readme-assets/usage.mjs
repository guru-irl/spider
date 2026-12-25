import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { join } from 'node:path';

// The dev dashboard and its fixture builders never open a usage database.
export async function captureUsage({ page, root, work, styles, output }) {
  const server = await createServer({ configFile: join(root, 'vite.dashboard.config.mjs'),
    cacheDir: join(work, 'dashboard-vite'), server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false } });
  try {
    await server.listen();
    const port = server.httpServer.address().port;
    const base = `http://127.0.0.1:${port}`;
    const fixtures = await server.ssrLoadModule('/@fs/' + join(root, 'packages/host/src/usage/__tests__/fixtures/redesign-contract.ts'));
    const now = Date.UTC(2030, 3, 15);
    const sessions = fixtures.sessionsFixture();
    sessions.rows[0].name = 'atlas';
    sessions.rows[0].project = 'shop-api';
    const balances = { rows: [
      { label: 'Work', used: 25, allowance: 70, readAt: now - 120_000, availability: 'available' },
      { label: 'Personal', used: 15, allowance: 50, readAt: now - 180_000, availability: 'available' },
    ], total: 40, complete: true, asOf: now - 180_000 };
    // A multi-account All view has no single counter or budget. Its pace comes from pi usage.
    const example = fixtures.overviewFixture();
    const pace = { ...example.pace, used: 15, budget: null, allowance: null, scale: null, remaining: null,
      evenPace: null, projected: 15 + 10 / 7 * 16, ratePerDay: 10 / 7, usedSource: 'pi', rateSource: 'pi',
      counterAvailable: false, overPace: false, overBudget: false, overAtPace: null };
    const overview = fixtures.overviewFixture({ sessions, balances, pace });
    const models = value => JSON.parse(JSON.stringify(value).replaceAll('model-cedar', 'gpt-6.1-terra').replaceAll('model-maple', 'gpt-6.2-sol'));
    const responses = {
      '/api/accounts': fixtures.accountsFixture(), '/api/status': fixtures.statusFixture(),
      '/api/overview': models(overview), '/api/sessions': sessions,
      '/api/calibration': models(fixtures.calibrationFixture()),
    };
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort();
      if (Object.hasOwn(responses, url.pathname)) return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify(fixtures.envelope(responses[url.pathname])) });
      if (url.pathname.startsWith('/api/')) return route.abort();
      return route.continue();
    });
    await page.addInitScript(now => { Date.now = () => now; }, now);
    await page.setViewportSize({ width: 1080, height: 1500 });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8">${styles}<style>
      .usage-scene{padding:18px;background:var(--herdr-backdrop) center/cover no-repeat}
      .usage-browser{height:100%;display:flex;flex-direction:column;border:1px solid var(--pane-border);background:#101012}
      .usage-browser .chrome{height:36px}.usage-browser iframe{display:block;width:100%;flex:1;min-height:0;border:0;background:#101012}
      </style></head><body><main class="window usage-scene"><section class="usage-browser"><div class="chrome"><span>Usage · shop-api</span></div><iframe title="Usage dashboard" src="${base}/"></iframe></section></main></body></html>`);
    const dashboard = page.frameLocator('iframe');
    await dashboard.getByText('Account balances', { exact: true }).first().waitFor({ timeout: 20_000 });
    await dashboard.locator('[data-panel="balances"]').getByText('Work', { exact: true }).first().waitFor({ timeout: 20_000 });
    await dashboard.locator('[data-panel="balances"]').getByText('Personal', { exact: true }).first().waitFor({ timeout: 20_000 });
    const frame = page.frames().find(frame => frame.url().startsWith(base));
    await frame.evaluate(() => document.fonts.ready);
    const widths = await frame.evaluate(() => ({ view: document.documentElement.clientWidth, body: document.body.scrollWidth }));
    assert.ok(widths.body <= widths.view, `Dashboard is clipped: ${JSON.stringify(widths)}`);
    const text = await frame.locator('body').innerText();
    for (const value of ['Account balances', 'Work', 'Personal', 'atlas', 'shop-api']) assert.ok(text.includes(value), value);
    assert.ok(await frame.locator('svg').count() > 0, 'Usage chart is missing');
    const grid = await frame.locator('.overview-grid').boundingBox();
    assert.ok(grid, 'Usage chart grid is missing');
    const height = Math.ceil(grid.y + grid.height + 20);
    await page.setViewportSize({ width: 1080, height });
    await frame.locator('[data-panel="daily"] svg').waitFor({ state: 'visible' });
    const png = await page.screenshot({ animations: 'disabled' });
    assert.equal(png.readUInt32BE(16), 2160);
    assert.equal(png.readUInt32BE(20), height * 2);
    await import('node:fs/promises').then(fs => fs.writeFile(output, png));
    return png;
  } finally {
    await page.unroute('**/*');
    await server.close();
  }
}
