// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { testTmpDir } from '@spider/intercom/test-support';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import type { HcClient } from '../../../herdr/src/contracts.js';
import { invokeCli } from '../../../herdr/src/client/hc.js';
import { createPaneRuntime } from '../herdr/pane-runtime.js';

vi.mock('../../../herdr/src/client/liveness.js', () => ({ isCoreAvailable: async () => true }));
vi.mock('../../../herdr/src/client/hc.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../herdr/src/client/hc.js')>(), invokeCli: vi.fn(),
}));
vi.mock('../herdr/pane-transport.js', () => ({ createPaneRemoteRequest: () => async () => ({
  version: 1, op: 'list', page: { version: 1, rows: [], complete: true, next: null },
}) }));

const good = { name: 'good-box.invalid', state: 'connected', id: 'core-good', machine_id: 'machine-good' };
const bad = { name: 'bad-box.invalid', state: 'connected', id: '../private', machine_id: 'machine-bad' };
const goodChoice = { key: 'good-box.invalid', state: 'connected', coreId: 'core-good', machineId: 'machine-good' };
const unavailable = { key: 'bad-box.invalid', state: 'disconnected', coreId: null, machineId: null };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.mocked(invokeCli).mockReset();
});

async function fixture(rows: unknown[], enabled = true) {
  const root = await mkdtemp(join(testTmpDir(), 'mr-'));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const socket = join(root, 'hc.sock'), sessionNamespace = 'pane-machine-rows-fixture';
  const config = parseHerdrConfig({ mode: 'core-only', core: { binary: '/owned/hc', config: join(root, 'core.toml') }, globalRoot: root,
    agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'), paneSource: false, spaces: [], machines: [
      { name: 'good-box.invalid', paneSource: true, nodePath: process.execPath, runtime: { directory: root, commands: {} } },
      { name: 'bad-box.invalid', aliases: ['bad-route.invalid'], paneSource: enabled, nodePath: process.execPath, runtime: { directory: root, commands: {} } },
    ] });
  vi.mocked(invokeCli).mockImplementation(async (_binary, args) => {
    if (args.join(' ') !== 'machine ls --json') throw new Error('Unexpected terminal command');
    return { machines: rows };
  });
  const hc = { identity: async () => ({ coreId: 'core-local', socket, sessionNamespace }), events: () => ({ subscribe: () => () => {} }) } as unknown as HcClient;
  const runtime = createPaneRuntime({ config, hc, env: { HC_SOCKET: socket, HC_SESSION: sessionNamespace }, packageRoot: process.cwd(), endpointBytes: Buffer.from('synthetic endpoint') });
  cleanup.push(() => runtime.dispose());
  return {
    snapshot: () => runtime.createService().request({ version: 1, op: 'snapshot', operationId: 'read-machine-rows' }),
    async diagnostics() {
      await runtime.dispose();
      return (await readFile(join(root, 'herdr/panes/errors.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as unknown);
    },
  };
}

test('loads the good machine next to a malformed configured row and logs only its error code', async () => {
  const f = await fixture([bad, good]);
  expect(await f.snapshot()).toMatchObject({ kind: 'snapshot', machines: [goodChoice, unavailable] });
  const diagnostics = await f.diagnostics();
  expect(diagnostics.length).toBeGreaterThan(0);
  expect(diagnostics).toEqual(diagnostics.map(() => ({ at: expect.any(String), op: 'machine-list', code: 'invalid-pane-data' })));
});

test.each([
  { ...bad, aliases: [42], state: null },
  { name: null, target: 'bad-route.invalid', aliases: [42], state: null },
  { ...bad, target: 'good-box.invalid', aliases: [42], state: null },
])('drops an opted-out malformed row before parsing', async row => {
  const f = await fixture([row, good], false);
  expect(await f.snapshot()).toMatchObject({ kind: 'snapshot', machines: [goodChoice] });
  await expect(f.diagnostics()).rejects.toMatchObject({ code: 'ENOENT' });
});

test('an unidentified malformed row is logged without hiding good routes', async () => {
  const f = await fixture([null, good]);
  expect(await f.snapshot()).toMatchObject({ kind: 'snapshot', machines: [goodChoice, unavailable] });
  const diagnostics = await f.diagnostics();
  expect(diagnostics.length).toBeGreaterThan(0);
  expect(diagnostics).toEqual(diagnostics.map(() => ({ at: expect.any(String), op: 'machine-list', code: 'invalid-reply' })));
});

test('an invalid alias match blocks a competing valid row for the same key', async () => {
  const valid = { ...bad, id: 'core-bad' };
  const malformed = { name: 'bad-route.invalid', state: 'connected', id: 'core-other', aliases: 'not-an-array' };
  const f = await fixture([good, valid, malformed]);
  expect(await f.snapshot()).toMatchObject({ kind: 'snapshot', machines: [goodChoice, unavailable] });
});

test('two valid rows for one configured key do not select a route', async () => {
  const f = await fixture([good, { ...bad, id: 'core-bad' }, { ...bad, id: 'other-core' }]);
  expect(await f.snapshot()).toMatchObject({ kind: 'snapshot', machines: [goodChoice, unavailable] });
});

test('rejects an oversized raw inventory even if every row is opted out', async () => {
  const optedOut = { name: 'bad-box.invalid', state: 'disconnected', id: null };
  const f = await fixture(Array.from({ length: 257 }, () => optedOut), false);
  await expect(f.snapshot()).rejects.toThrow('Pane list exceeds its bound');
});
