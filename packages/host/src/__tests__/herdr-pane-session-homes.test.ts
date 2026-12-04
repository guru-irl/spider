// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { migrate, openDb, paths } from '@spider/db-core';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { invokeCli } from '../../../herdr/src/client/hc.js';
import type { CoreIdentity, HcClient } from '../../../herdr/src/contracts.js';
import { readLocalRoamIdentity } from '../../../roam/src/local-identity.js';
import { readPaneSessionHomes } from '../herdr/pane-session-homes.js';
import { createPaneRuntime } from '../herdr/pane-runtime.js';

// Keep alias resolution real; only the external CLI is replaced.
vi.mock('../../../herdr/src/client/hc.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../../../herdr/src/client/hc.js')>(), invokeCli: vi.fn(), createHcClient: () => ({}) }));
vi.mock('../../../herdr/src/client/liveness.js', () => ({ isCoreAvailable: async () => true }));

const hub = '11111111-1111-4111-8111-111111111111';
const peer = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const move = 'v0-44444444-4444-4444-8444-444444444444';
const unknown = '55555555-5555-4555-8555-555555555555';
const sid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const remote = { name: 'display.invalid', host: 'enrolled.invalid', target: 'display.invalid', via: false, aliases: ['enrolled.invalid'], id: 'core-display', state: 'connected' };
const expected = { [sid(0)]: { machine: 'display.invalid', coreId: 'core-display' } };

function fixture(onTestFinished: (cleanup: () => void | Promise<void>) => void, options: { dbMachine?: string; storeKey?: string; peerRole?: boolean; configured?: boolean; peerAlias?: string; otherAlias?: string; thirdAlias?: string } = {}) {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-session-homes');
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, 'case-')));
  let runtime: ReturnType<typeof createPaneRuntime> | undefined;
  let db: ReturnType<typeof openDb> | undefined;
  onTestFinished(async () => {
    try { await runtime?.dispose(); } finally {
      db?.close();
      rmSync(root, { force: true, recursive: true });
      vi.resetAllMocks();
    }
  });
  const roam = join(root, 'roam');
  mkdirSync(roam, { mode: 0o700 });
  const publish = (file: string, value: unknown) => {
    writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  };
  const configFile = join(roam, 'config.json'), identityFile = join(roam, 'machine.json');
  const peerConfig = (machineId: string, alias: string) => ({ machineId, alias, node: '/fake/node', pi: '/fake/pi', cli: '/fake/cli', core: '/fake/hc', globalRoot: '/fake/state' });
  const identity = { enabled: true, role: options.peerRole ? 'box' : 'hub', machineId: hub, hubMachineId: options.peerRole ? other : hub, coreUnit: 'herdr.service',
    peers: options.peerRole ? [] : [peerConfig(peer, options.peerAlias ?? 'enrolled.invalid'), peerConfig(other, options.otherAlias ?? 'other.invalid'), ...(options.thirdAlias ? [peerConfig(unknown, options.thirdAlias)] : [])] };
  publish(configFile, identity);
  publish(identityFile, { machineId: hub });
  const file = join(root, 'spider.db');
  const store = db = openDb(file);
  migrate(store, 'global', { machineId: options.dbMachine ?? hub, globalRoot: root });
  if (options.storeKey) store.prepare('UPDATE roam_meta SET store_key = ? WHERE id = 1').run(options.storeKey);
  const insert = store.prepare('INSERT INTO session_homes (session_id, machine_id, epoch, move_id, updated_at, state, destination) VALUES (?, ?, 3, ?, 1, ?, ?)');
  const put = (id: string, machineId: string, state = 'running') => insert.run(id, machineId, move, state, state === 'moving' ? hub : null);
  const config = parseHerdrConfig({ mode: 'core-only', core: { binary: '/fake/hc', config: '/fake/core.toml' },
    globalRoot: root, agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'), paneSource: false, machines: options.configured ? [{ name: 'configured.invalid', aliases: ['display.invalid'], runtime: { directory: root, commands: {} } }] : [] });
  const local: CoreIdentity = { coreId: 'core-local' as CoreIdentity['coreId'], socket: '/fake/core.sock', sessionNamespace: 'fixture' };
  const hc = { identity: async () => local, events: () => ({ subscribe: () => () => {} }),
    machines: async () => { throw new Error('Unexpected extra machine lookup'); } } as unknown as HcClient;
  let rows: readonly Record<string, unknown>[] = [remote];
  vi.mocked(invokeCli).mockImplementation(async (_binary, args) => {
    expect(args).toEqual(['machine', 'ls', '--json']);
    return { machines: rows };
  });
  runtime = createPaneRuntime({ config, hc, env: {}, packageRoot: root, endpointBytes: Buffer.from('synthetic endpoint') });
  const service = runtime.createService();
  return {
    put, store, root,
    corruptStore() {
      store.close();
      db = undefined;
      publish(file, 'not a database');
    },
    setMachines: (value: typeof rows) => { rows = value; },
    changeHostIdentity: () => publish(identityFile, { machineId: unknown }),
    fence(id: string) {
      const directory = join(roam, 'away-homes');
      mkdirSync(directory, { mode: 0o700 });
      const path = join(directory, `${createHash('sha256').update(id).digest('hex')}.json`);
      publish(path, { version: 1, machineId: peer, epoch: 3, moveId: move });
      return path;
    },
    async snapshot(withSessionHomes = true) {
      const reply = await service.request({ version: 1, op: 'snapshot', operationId: 'snapshot', ...(withSessionHomes ? { withSessionHomes: true as const } : {}) });
      if (reply.kind !== 'snapshot') throw new Error('Expected a pane snapshot');
      expect(reply).toMatchObject({ complete: true, omittedRows: 0, rows: [], presentations: [], machines: [] });
      return reply;
    },
  };
}

test('publishes the live name and core for a committed away home without adding a pane source', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
  expect(invokeCli).toHaveBeenCalledTimes(1);
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
});

test('shows only running away homes with an enrolled and uniquely resolved machine', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  f.put(sid(1), peer, 'moving');
  f.put(sid(2), peer, 'stopped');
  f.put(sid(3), hub);
  f.put(sid(4), unknown);
  f.put(sid(5), other);
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
});

test.for([
  ['two matching rows', [{ ...remote, host: 'unrelated.invalid', name: 'other.invalid', aliases: [], id: 'core-other' }, { ...remote, host: 'other.invalid', name: 'second.invalid', aliases: ['other.invalid'], id: 'core-second' }]],
  ['local core ID', [{ ...remote, host: 'unrelated.invalid', name: 'other.invalid', aliases: [], id: 'core-local' }]],
  ['a core ID shared by another row', [{ ...remote, host: 'unrelated.invalid', name: 'other.invalid', aliases: [], id: 'core-other' }, { ...remote, host: 'unrelated.invalid', name: 'duplicate.invalid', aliases: [], id: 'core-other' }]],
  ['a missing core ID', [{ ...remote, host: 'unrelated.invalid', name: 'other.invalid', aliases: [], state: 'disconnected', id: null }]],
] as const)('omits a route with %s', async ([_label, rows], { onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.setMachines([remote, ...rows.map(row => ({ ...row, aliases: [...row.aliases] }))]);
  f.put(sid(0), peer);
  f.put(sid(1), other);
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
});

test('resolves an enrolled alias that matches only the raw machine host', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.setMachines([{ name: 'display.invalid', host: 'enrolled.invalid', target: 'display.invalid', via: false, id: 'core-display', state: 'connected' }]);
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toEqual({ [sid(0)]: { machine: 'display.invalid', coreId: 'core-display' } });
});

test('resolves an enrolled alias that matches only an ssh target with via', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.setMachines([{ name: 'display.invalid', host: 'gateway.invalid', target: 'user@enrolled.invalid', via: true, id: 'core-display', state: 'connected' }]);
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toEqual({ [sid(0)]: { machine: 'display.invalid', coreId: 'core-display' } });
});

test('omits a home when one machine name and another host match its alias', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.setMachines([
    { name: 'enrolled.invalid', host: 'first.invalid', target: 'first.invalid', via: false, id: 'core-first', state: 'connected' },
    { name: 'second.invalid', host: 'enrolled.invalid', target: 'second.invalid', via: false, id: 'core-second', state: 'connected' },
  ]);
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toBeUndefined();
});

test('keeps homes when an unrelated machine row has no host or target', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.setMachines([
    { name: 'partial.invalid', id: 'core-partial', state: 'disconnected' },
    { name: 'display.invalid', host: 'enrolled.invalid', target: 'display.invalid', via: false, id: 'core-display', state: 'connected' },
  ]);
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toEqual({ [sid(0)]: { machine: 'display.invalid', coreId: 'core-display' } });
});

test('a machine row with no host still counts by name toward ambiguity', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.setMachines([
    { name: 'enrolled.invalid', id: 'core-partial', state: 'connected' },
    { name: 'display.invalid', host: 'enrolled.invalid', target: 'display.invalid', via: false, id: 'core-display', state: 'connected' },
  ]);
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toBeUndefined();
});

test('normalizes an uppercase enrolled alias with a trailing dot', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, { peerAlias: 'ENROLLED.INVALID.' });
  f.setMachines([{ name: 'enrolled.invalid', host: 'display.invalid', target: 'display.invalid', via: false, id: 'core-display', state: 'connected' }]);
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toEqual({ [sid(0)]: { machine: 'enrolled.invalid', coreId: 'core-display' } });
});

test.for(['ENROLLED.INVALID', 'enrolled.invalid.', 'ENROLLED.INVALID.'] as const)('omits both peers whose aliases collide after normalization: %s', async (otherAlias, { onTestFinished }) => {
  const f = fixture(onTestFinished, { otherAlias, thirdAlias: 'distinct.invalid' });
  f.setMachines([remote, { name: 'distinct.invalid', host: 'distinct.invalid', target: 'distinct.invalid', via: false, id: 'core-distinct', state: 'connected' }]);
  f.put(sid(0), peer);
  f.put(sid(1), other);
  f.put(sid(2), unknown);
  expect((await f.snapshot()).sessionHomes).toEqual({ [sid(2)]: { machine: 'distinct.invalid', coreId: 'core-distinct' } });
});

test('omits a home when a colliding enrolled peer has no sessions', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, { otherAlias: 'ENROLLED.INVALID' });
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toBeUndefined();
});

test('ignores a stale fence and removes a home override after a committed return', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  f.fence(sid(1));
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
  f.store.prepare('UPDATE session_homes SET machine_id = ? WHERE session_id = ?').run(hub, sid(0));
  expect(await f.snapshot()).not.toHaveProperty('sessionHomes');
});

test('returns 128 qualifying sessions in session ID order regardless of insertion order', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  for (let n = 129; n > 0; n--) f.put(sid(n), peer);
  f.put(sid(0), unknown);
  const wanted = Array.from({ length: 128 }, (_, n) => sid(129 - n));
  for (let n = 0; n < 2; n++) expect(Object.keys((await f.snapshot()).sessionHomes ?? {})).toEqual(wanted);
});

test.for(['unreadable', 'identity mismatch'] as const)('drops the map but keeps the snapshot complete when the store is %s', async (failure, { onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
  if (failure === 'unreadable') f.corruptStore();
  else f.changeHostIdentity();
  expect(await f.snapshot()).not.toHaveProperty('sessionHomes');
});

test.for([{ dbMachine: unknown }, { storeKey: 'not-global' }])('omits a store with the wrong hub or store identity: %j', async (options, { onTestFinished }) => {
  const f = fixture(onTestFinished, options);
  f.put(sid(0), peer);
  expect(await f.snapshot()).not.toHaveProperty('sessionHomes');
});


test('only sends homes when the snapshot request opts in', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  expect(await f.snapshot(false)).not.toHaveProperty('sessionHomes');
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
});

test('scans only the newest 4096 rows', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.store.exec('BEGIN');
  f.put(sid(0), peer);
  for (let n = 1; n <= 4096; n++) f.put(sid(n), peer, 'stopped');
  f.put(sid(4097), peer);
  f.store.exec('COMMIT');
  expect((await f.snapshot()).sessionHomes).toEqual({ [sid(4097)]: expected[sid(0)] });
});

test('omits homes on a peer even when its store identity matches', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, { peerRole: true });
  expect(readLocalRoamIdentity(f.root).role).toBe('box');
  f.put(sid(0), peer);
  expect(await f.snapshot()).not.toHaveProperty('sessionHomes');
});

test.for(['problem', 'roamable', 'importing'] as const)('omits a store refused for %s', async (field, { onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  const values = { problem: 'broken', roamable: 0, importing: 1 };
  f.store.prepare(`UPDATE roam_meta SET ${field} = ? WHERE id = 1`).run(values[field]);
  expect(await f.snapshot()).not.toHaveProperty('sessionHomes');
});

test('a WAL writer leaves the last committed home visible until commit', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  const writer = openDb(f.store.raw.name);
  onTestFinished(() => writer.close());
  expect(writer.raw.pragma('journal_mode', { simple: true })).toBe('wal');
  writer.exec('BEGIN IMMEDIATE');
  writer.prepare('UPDATE session_homes SET machine_id = ? WHERE session_id = ?').run(hub, sid(0));
  expect(await f.snapshot()).toHaveProperty('sessionHomes', expected);
  writer.exec('COMMIT');
  expect(await f.snapshot()).not.toHaveProperty('sessionHomes');
});


test('uses a unique configured machine key for the home display group', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.put(sid(0), peer);
  const choice = { key: 'configured.invalid', alias: 'configured.invalid', label: 'configured.invalid', coreId: 'core-display' as CoreIdentity['coreId'], machineId: null, state: 'connected' as const };
  const read = (choices: readonly typeof choice[]) => readPaneSessionHomes(f.root, 'core-local' as CoreIdentity['coreId'], [remote], choices);
  expect(read([choice])).toEqual({ [sid(0)]: { machine: 'configured.invalid', coreId: 'core-display' } });
  expect(read([])).toEqual(expected);
  expect(read([choice, { ...choice, key: 'second.invalid' }])).toEqual(expected);
});


test('the service groups a home by its configured key even when not a pane source', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, { configured: true });
  f.put(sid(0), peer);
  expect((await f.snapshot()).sessionHomes).toEqual({ [sid(0)]: { machine: 'configured.invalid', coreId: 'core-display' } });
});
