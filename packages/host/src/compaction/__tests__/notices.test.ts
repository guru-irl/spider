import { expect, test } from 'vitest';
import { setup } from './harness.js';

test('auto-compaction starts without a separate notification', async () => {
  const f = setup();
  let started = false;
  f.ctx.compact = (options: any) => { started = true; options.onComplete({ details: { summaryModel: 'fixture-provider/summary-model' } }); };
  await f.handlers.get('agent_end')({}, f.ctx);
  expect(started).toBe(true);
  expect(f.notices).toEqual([]);
});

test('an unmanaged completion emits no success notice', async () => {
  const f = setup();
  const model = f.ctx.model;
  f.registry.find = () => model;
  f.ctx.compact = (options: any) => options.onComplete({ details: {} });
  await f.handlers.get('agent_end')({}, f.ctx);
  expect(f.notices).toEqual([]);
});

test('managed-summary failure names the configured model', async () => {
  const f = setup();
  f.registry.getAvailable = () => [];
  await f.run();
  expect(f.notices[0].text).toContain('Summary summary failed');
});
