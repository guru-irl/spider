import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { hostUnitPorts, withPiEvents } from './fixtures/pi-events.js';
import spiderExtension from '../extension.js';

test.each([false, true])('context reads the calling session without opening an action database (child=%s)', async child => {
  const root = mkdtempSync(join(tmpdir(), 'context-action-'));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  vi.stubEnv('PI_CODING_AGENT_DIR', root);
  vi.stubEnv('PI_SUBAGENT_CHILD', child ? '1' : '0');
  writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { fixture: { models: [{ id: 'active', compactAtPercent: 30 }] } } }), { flag: 'wx' });
  let tool: any;
  spiderExtension(withPiEvents({ on() {}, registerTool(t: any) { if (t.name === 'spider') tool = t; } }) as never, hostUnitPorts);
  expect(tool.parameters.properties.action.enum).toContain('context');
  const ctx = { get cwd(): string { throw Error('context must not resolve a project'); }, model: { provider: 'fixture', id: 'active' },
    getContextUsage: vi.fn().mockReturnValueOnce({ tokens: 350, contextWindow: 1000, percent: 35 })
      .mockReturnValueOnce({ tokens: null, contextWindow: 1000, percent: null }) };
  const args = new Proxy({ action: 'context' }, { get(target, key) {
    if (key !== 'action') throw Error(`unexpected parameter: ${String(key)}`);
    return target.action;
  } });
  const read = async () => JSON.parse((await tool.execute('call', args, undefined, undefined, ctx)).content[0].text);
  expect(await read()).toMatchObject({ tokens: 350, contextWindow: 1000, percent: 35, stage: child ? 'compact' : 'warning',
    thresholds: child ? { compact: 30 } : { idle: 30, checkpoint: 30, warning: 35, compact: 40 } });
  expect(await read()).toMatchObject({ tokens: null, contextWindow: 1000, percent: null, stage: 'unknown' });
  ctx.model.id = 'other';
  expect(await read()).toMatchObject({ tokens: null, percent: null, thresholds: null });
});
