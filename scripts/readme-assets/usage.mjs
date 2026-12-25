import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { join } from 'node:path';

// The dev dashboard and its fixture builders never open a usage database.
export function buildUsageFixture(fixtures) {
  const day = 86_400_000, now = Date.UTC(2030, 3, 15, 12), start = Date.UTC(2030, 3, 1);
  const daily = [88, 132, 174, 107, 223, 56, 94, 186, 149, 274, 201, 68, 124, 236, 117];
  const modelDefs = [
    { id: 'gpt-6.1-terra', note: 'Mostly worker runs', style: { color: '#f8785c', shape: 'circle' } },
    { id: 'gpt-6.2-sol', note: 'Mostly own calls', style: { color: '#91c7e5', shape: 'square' } },
    { id: 'gpt-6.3-astra', note: 'Mostly planning', style: { color: '#c4a0e8', shape: 'triangle' } },
    { id: 'gpt-6-luna', note: 'Mostly background calls', style: { color: '#94c9ab', shape: 'diamond' } },
  ];
  const value = (credits, calls) => ({ credits, calls, unpricedCalls: 0,
    tokens: { input: credits * 1100, cacheRead: credits * 1500, cacheWrite: credits * 150,
      output: credits * 240, cacheWrite1h: null, reasoning: null, prompt: credits * 2750, total: credits * 2990 } });
  const sums = modelDefs.map(() => ({ credits: 0, calls: 0 }));
  const buckets = daily.map((credits, index) => {
    const parts = [Math.round(credits * (0.41 + (index % 3) * 0.02)), Math.round(credits * 0.29), Math.round(credits * 0.17)];
    parts.push(credits - parts.reduce((sum, part) => sum + part, 0));
    const models = parts.map((part, i) => {
      const calls = Math.max(1, Math.round(part / 3));
      sums[i].credits += part; sums[i].calls += calls;
      return { model: modelDefs[i].id, value: value(part, calls) };
    });
    const key = start + index * day;
    return { key, start: key, end: Math.min(key + day, now), label: `${index + 1} APR`,
      total: value(credits, models.reduce((sum, row) => sum + row.value.calls, 0)), models };
  });
  const credits = daily.reduce((sum, n) => sum + n, 0);
  const calls = sums.reduce((sum, row) => sum + row.calls, 0);
  const total = value(credits, calls);
  const models = modelDefs.map((model, i) => ({ ...model, value: value(sums[i].credits, sums[i].calls), share: sums[i].credits / credits }));
  const others = value(sums[2].credits + sums[3].credits, sums[2].calls + sums[3].calls);
  const sessions = fixtures.sessionsFixture();
  sessions.rows = [{ ...sessions.rows[0], name: 'atlas', project: 'shop-api', lastActive: now - 60_000,
    value: total, roles: [
      { role: 'workers', value: models[0].value, share: models[0].share, runs: 24 },
      { role: 'own', value: models[1].value, share: models[1].share, runs: 0 },
      { role: 'others', value: others, share: others.credits / credits, runs: 4 },
    ], runs: 28 }];
  sessions.summary = { runs: 28, top3Share: 1 };
  const workUsed = Math.round(credits * 0.7), personalUsed = credits - workUsed;
  const balances = { rows: [
    { label: 'Work', used: workUsed, allowance: 3000, readAt: now - 120_000, availability: 'available' },
    { label: 'Personal', used: personalUsed, allowance: 1500, readAt: now - 180_000, availability: 'available' },
  ], total: credits, complete: true, asOf: now - 180_000 };
  // Multi-account overview: pace is from pi usage, not a single account's counter.
  const lastWeek = daily.slice(-7).reduce((sum, n) => sum + n, 0) / 7;
  const pace = { ...fixtures.overviewFixture().pace, used: credits, budget: null, allowance: null, scale: null, remaining: null,
    evenPace: null, projected: credits + lastWeek * 15.5, ratePerDay: lastWeek, usedSource: 'pi', rateSource: 'pi',
    counterAvailable: false, overPace: false, overBudget: false, overAtPace: null };
  const flowRoles = ['workers', 'own', 'other-runs', 'background'];
  const flow = { total, models, edges: models.map((model, i) => ({ role: flowRoles[i], model: model.id, value: model.value, share: model.share })) };
  const overview = fixtures.overviewFixture({ range: { range: 'month', from: start, to: now, tz: 'UTC', unit: 'credits', buckets: [] },
    bucketSize: 'day', pace, total, selectedTotal: total, buckets, models, sessions, balances, flow });
  return { now, overview, sessions };
}

export async function captureUsage({ page, root, work, styles, output }) {
  const server = await createServer({ configFile: join(root, 'vite.dashboard.config.mjs'),
    cacheDir: join(work, 'dashboard-vite'), server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false } });
  try {
    await server.listen();
    const base = `http://127.0.0.1:${server.httpServer.address().port}`;
    const fixtures = await server.ssrLoadModule('/@fs/' + join(root, 'packages/host/src/usage/__tests__/fixtures/redesign-contract.ts'));
    const { now, overview, sessions } = buildUsageFixture(fixtures);
    const responses = {
      '/api/accounts': fixtures.accountsFixture(),
      '/api/status': fixtures.statusFixture({ lastIngestAt: now - 60_000, latestCounterAt: now - 120_000 }),
      '/api/overview': overview, '/api/sessions': sessions, '/api/calibration': fixtures.calibrationFixture(),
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
    await page.setViewportSize({ width: 1080, height: 675 });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8">${styles}<style>
      .usage-scene{padding:18px;background:var(--herdr-backdrop) center/cover no-repeat}
      .usage-browser{height:100%;display:flex;flex-direction:column;border:1px solid var(--pane-border);background:#101012}
      .usage-browser .chrome{height:36px}.usage-screen{position:relative;flex:1;min-height:0;overflow:hidden}
      .usage-screen iframe{position:absolute;inset:0;display:block;border:0;background:#101012;transform-origin:top left}
      </style></head><body><main class="window usage-scene"><section class="usage-browser"><div class="chrome"><span>Usage · shop-api</span></div><div class="usage-screen"><iframe title="Usage dashboard" src="${base}/#/?range=month&tz=UTC"></iframe></div></section></main></body></html>`);
    const dashboard = page.frameLocator('iframe');
    await dashboard.locator('[data-panel="balances"]').getByText('Personal', { exact: true }).first().waitFor({ timeout: 20_000 });
    await dashboard.locator('[data-panel="daily"] svg').waitFor({ state: 'visible' });
    const frame = page.frames().find(frame => frame.url().startsWith(base));
    await frame.evaluate(() => document.fonts.ready);
    // Capture the balances through the bottom of the real chart cards. The page
    // is taller than the frame, so scroll past the pace bar and fit that region.
    let scale = 0.7;
    const screenHeight = (await page.locator('.usage-screen').boundingBox()).height;
    for (let i = 0; i < 4; i++) {
      await page.locator('iframe').evaluate((el, factor) => {
        el.style.width = `${100 / factor}%`; el.style.height = `${100 / factor}%`; el.style.transform = `scale(${factor})`;
      }, scale);
      const region = await frame.evaluate(() => {
        const balances = document.querySelector('[data-panel="balances"]').getBoundingClientRect();
        const daily = document.querySelector('[data-panel="daily"]').getBoundingClientRect();
        return { top: balances.top + scrollY, bottom: daily.bottom + scrollY };
      });
      const next = screenHeight / (region.bottom - region.top + 16);
      await frame.evaluate(top => window.scrollTo(0, top - 8), region.top);
      if (Math.abs(next - scale) < 0.001) break;
      scale = next;
    }
    const widths = await frame.evaluate(() => ({ view: document.documentElement.clientWidth, body: document.body.scrollWidth }));
    assert.ok(widths.body <= widths.view, `Dashboard is clipped: ${JSON.stringify(widths)}`);
    const text = await frame.locator('body').innerText();
    for (const value of ['Account balances', 'Work', 'Personal', 'Daily credits', ...overview.models.map(model => model.id)]) assert.ok(text.includes(value), value);
    assert.equal(await frame.locator('[data-panel="daily"] svg [data-bucket]').count(), 15);
    const bounds = await frame.evaluate(() => {
      const boxes = ['balances', 'daily', 'models'].map(name => {
        const box = document.querySelector(`[data-panel="${name}"]`).getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
      });
      return { boxes, width: innerWidth, height: innerHeight };
    });
    for (const box of bounds.boxes) assert.ok(box.top >= 0 && box.bottom <= bounds.height + 1 && box.left >= 0 && box.right <= bounds.width,
      `Usage card is clipped: ${JSON.stringify(bounds)}`);
    const png = await page.screenshot({ animations: 'disabled' });
    assert.equal(png.readUInt32BE(16), 2160);
    assert.equal(png.readUInt32BE(20), 1350);
    await import('node:fs/promises').then(fs => fs.writeFile(output, png));
    return png;
  } finally {
    await page.unroute('**/*');
    await server.close();
  }
}
