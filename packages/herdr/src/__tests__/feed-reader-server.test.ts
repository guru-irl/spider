// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { SessionFeed, Owner } from '../contracts.js';
import { buildFeedReaderArtifact } from './feed-reader-artifact.js';
let root: string, reader: string;
let connection: { port: number; token: string; pid: number } | undefined;
let feed: SessionFeed;
const privateDaemons: { child: ChildProcess; exited: Promise<unknown> }[] = [];
const invoke = (args: string[], execArgv: string[] = []) => new Promise<{ code: number; stdout: string; stderr: string }>(resolveResult => execFile(process.execPath, [...execArgv, reader, ...args], { env: { ...process.env, TMPDIR: root } }, (error, stdout, stderr) => resolveResult({ code: error ? Number(error.code) || 1 : 0, stdout, stderr })));

const file = (name = 'session.json') => join(root, 'sessions', 'planner', name);
async function request(path: string, value: unknown, token = connection!.token) {
  const reply = await fetch(`http://127.0.0.1:${connection!.port}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(value) });
  return { status: reply.status, data: await reply.json() as any };
}
async function start() {
  const launched = await invoke(['--root', root]);
  expect(launched.code).toBe(0);
  connection = JSON.parse(launched.stdout);
}
async function serveWithClock() {
  const preload = join(root, 'clock.mjs');
  await writeFile(preload, `import { mock } from 'node:test';
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
process.on('message', elapsed => mock.timers.tick(elapsed));
`);
  const child = fork(reader, ['--serve', '--root', root], {
    silent: true, execArgv: ['--import', preload], env: { ...process.env, TMPDIR: root },
  });
  const exited = once(child, 'exit');
  void exited.catch(() => {});
  const daemon = { child, exited };
  privateDaemons.push(daemon);
  const stdout = createInterface({ input: child.stdout! });
  try {
    const [ready] = await Promise.race([once(stdout, 'line'), exited.then(() => { throw new Error('Private reader exited before ready'); })]);
    connection = JSON.parse(ready);
  } finally { stdout.close(); }
  return daemon;
}
beforeEach(async () => {
  const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true }); root = await mkdtemp(join(scratch, 'reader-server-'));
  reader = join(root, 'feed-reader.mjs'); await writeFile(reader, await buildFeedReaderArtifact());
  const owner: Owner = { sessionId: 'planner' as Owner['sessionId'], generation: 'g' as Owner['generation'], terminal: { coreId: 'fixture' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: join(root, 'core.sock'), sessionNamespace: 'fixture' }, cwd: root, sessionFile: null, name: null };
  feed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: 1000, owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' }, approvals: [], notifications: [], ipc: null, errors: [] };
  await mkdir(join(root, 'sessions', 'planner'), { recursive: true }); await writeFile(file(), JSON.stringify(feed), { mode: 0o600 });
});
afterEach(async () => {
  for (const { child } of privateDaemons) child.kill('SIGCONT');
  if (connection) {
    await request('close', {}).catch(() => {});
    for (let i = 0; i < 50; i++) { try { process.kill(connection.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    try { process.kill(connection.pid, 0); process.kill(connection.pid, 'SIGTERM'); } catch { /* already stopped */ }
  }
  connection = undefined;
  for (const { child, exited } of privateDaemons.splice(0)) {
    child.kill();
    await exited;
  }
  await rm(root, { recursive: true, force: true });
});
it('returns only changed feeds, keeps the same reader process, and evicts deleted sessions', async () => {
  await start();
  const first = await request('snapshot', { known: {} });
  expect(first.status).toBe(200);
  expect(first.data).toMatchObject({ version: 1, changes: [{ feed: { version: 2, ledger: { ready: true } } }] });
  expect(first.data.changes.map((entry: any) => entry.feed.sessionId)).toEqual(['planner']);
  const known = Object.fromEntries(first.data.entries.map((entry: any) => [entry.source, entry.stamp]));
  const second = await request('snapshot', { known });
  expect(second.data.changes).toEqual([]);
  expect(second.data.entries.map((entry: any) => entry.source)).toEqual(['planner']);
  await writeFile(file('new.part'), JSON.stringify({ ...feed, revision: 2, status: { ...feed.status, effective: 'working' } }), { mode: 0o600 }); await rename(file('new.part'), file());
  expect((await request('snapshot', { known })).data.changes[0].feed.status.effective).toBe('working');
  await rm(file());
  expect((await request('snapshot', { known })).data.entries).toEqual([]);
  expect((await readdir(join(root, 'readers'))).length).toBe(1);
});
it('rejects unauthenticated requests before returning any feed', async () => {
  await start();
  const denied = await request('snapshot', { known: {} }, '0'.repeat(64));
  expect(denied.status).toBe(401);
  expect(JSON.stringify(denied.data)).not.toContain('planner');
  expect((await request('snapshot', { known: {} })).data.entries).toHaveLength(1);
});
it('reports unsafe or oversized feeds while keeping valid ones', async () => {
  const outside = join(root, 'outside'); await mkdir(outside); await writeFile(join(outside, 'session.json'), JSON.stringify(feed));
  await symlink(outside, join(root, 'sessions', 'linked'));
  await mkdir(join(root, 'sessions', 'oversized')); await writeFile(join(root, 'sessions', 'oversized', 'session.json'), 'x'.repeat(1024 * 1024 + 1));
  await mkdir(join(root, 'sessions', 'special', 'session.json'), { recursive: true });
  await start();
  const snapshot = (await request('snapshot', { known: {} })).data;
  expect(snapshot.entries.map((entry: any) => entry.source)).toEqual(['planner']);
  expect(snapshot.errors).toEqual(expect.arrayContaining([
    { source: 'linked', message: 'unsafe-feed-path' }, { source: 'oversized', message: 'feed-too-large' }, { source: 'special', message: 'unsafe-feed-path' },
  ]));
});
async function writeRetainedFeed() {
  const { ledger: _ledger, ...fields } = feed;
  const retained = { ...fields, version: 1, todos: { rows: [], total: 0, truncated: false } };
  await writeFile(file('old.part'), JSON.stringify(retained), { mode: 0o600 });
  await rename(file('old.part'), file());
}
it('returns old feeds as ended without a reader error', async () => {
  await writeRetainedFeed();
  await start();
  const snapshot = (await request('snapshot', { known: {} })).data;
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.entries.map((entry: any) => entry.source)).toEqual(['planner']);
  expect(snapshot.changes[0].feed).toMatchObject({ version: 2, lifecycle: 'closed', ledger: { ready: false } });
  expect(snapshot.changes[0].feed).not.toHaveProperty('todos');
});
it('only uses a bounded heartbeat for the matching generation', async () => {
  await start();
  const snapshot = (await request('snapshot', { known: {} })).data;
  expect(snapshot.entries[0].updatedAt).toBe(1000);
  expect(snapshot.changes[0].feed).toMatchObject({ version: 2, ledger: { ready: true } });
  for (const [heartbeat, at] of [
    [{ version: 1, sessionId: 'planner', generation: 'g', updatedAt: 9000 }, 9000],
    [{ version: 1, sessionId: 'planner', generation: 'old', updatedAt: 9000 }, 1000],
    [{ version: 1, sessionId: 'foreign', generation: 'g', updatedAt: 9000 }, 1000],
    [{ version: 1, sessionId: 'planner', generation: 'g', updatedAt: -1 }, 1000],
    ['x'.repeat(2048), 9000],
  ] as const) {
    await writeFile(file('heartbeat.json'), typeof heartbeat === 'string' ? heartbeat : JSON.stringify(heartbeat), { mode: 0o600 });
    expect((await request('snapshot', { known: {} })).data.entries[0].updatedAt).toBe(at);
  }
  expect(feed.updatedAt).toBe(1000);
});
it.each(['public-mode', 'hard-link', 'malformed-utf8'] as const)('keeps the previous heartbeat without renewing it from a %s sidecar', async kind => {
  const sidecar = file('heartbeat.json');
  await writeFile(sidecar, JSON.stringify({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: 9000 }), { mode: 0o600 });
  await start();
  expect((await request('snapshot', { known: {} })).data.entries[0].updatedAt).toBe(9000);
  if (kind === 'public-mode') await chmod(sidecar, 0o644);
  else if (kind === 'hard-link') await link(sidecar, file('heartbeat-copy.json'));
  else await writeFile(sidecar, Buffer.concat([
    Buffer.from('{"version":1,"sessionId":"planner","generation":"g","updatedAt":9000,"ignored":"'),
    Buffer.from([0xff]), Buffer.from('"}'),
  ]));
  const snapshot = (await request('snapshot', { known: {} })).data;
  expect(snapshot.entries.map((entry: any) => entry.source)).toEqual(['planner']);
  expect(snapshot.entries[0].updatedAt).toBe(9000);
});

it('retires after 30 seconds without a lease renewal', async () => {
  const { child, exited } = await serveWithClock();
  expect((await request('snapshot', { known: {} })).status).toBe(200);
  child.send(30_001);
  expect(await exited).toEqual([0, null]);
  connection = undefined;
  expect(await readdir(join(root, 'readers'))).toEqual([]);
});

it('reclaims the registration of a crashed reader before starting another', async () => {
  const { child, exited } = await serveWithClock();
  const [crashed] = await readdir(join(root, 'readers'));
  child.kill('SIGKILL');
  expect(await exited).toEqual([null, 'SIGKILL']);
  await start();
  expect((await request('snapshot', { known: {} })).status).toBe(200);
  expect(await readdir(join(root, 'readers'))).not.toContain(crashed);
});

it('attaches to a healthy reader when an earlier verified registration is unresponsive', async () => {
  const first = await serveWithClock(), second = await serveWithClock();
  const registrations = join(root, 'readers');
  const records = await readdir(registrations);
  const { pid } = JSON.parse(await readFile(join(registrations, records[0]), 'utf8'));
  const [unresponsive, healthy] = first.child.pid === pid ? [first, second] : [second, first];
  expect(unresponsive.child.kill('SIGSTOP')).toBe(true);
  await start();
  expect(connection?.pid).toBe(healthy.child.pid);
  expect((await request('snapshot', { known: {} })).status).toBe(200);
  expect(await readdir(registrations)).toEqual(records);
});

it('replaces a hung reader and reuses the replacement on later launches', async () => {
  const preload = join(root, 'short-timeout.mjs');
  await writeFile(preload, `const timeout = AbortSignal.timeout.bind(AbortSignal);\nAbortSignal.timeout = ms => timeout(Math.min(ms, 250));\n`);
  const launch = () => invoke(['--root', root], ['--import', preload]);
  const hung = await serveWithClock(), registrations = join(root, 'readers');
  const [record] = await readdir(registrations);
  await rename(join(registrations, record), join(registrations, 'shared-00000000-0000-0000-0000-000000000000.json'));
  expect(hung.child.kill('SIGSTOP')).toBe(true);
  const clients: NonNullable<typeof connection>[] = [];
  try {
    const first = await launch();
    expect(first.code, first.stderr).toBe(0);
    clients.push(JSON.parse(first.stdout));
    connection = clients[0];
    expect(connection!.pid).not.toBe(hung.child.pid);
    expect((await request('snapshot', { known: {} })).data.entries.map((entry: any) => entry.source)).toEqual(['planner']);
    const launches = await Promise.all([launch(), launch(), launch()]);
    clients.push(...launches.filter(launched => launched.code === 0).map(launched => JSON.parse(launched.stdout)));
    expect(launches.map(launched => launched.code), launches.map(launched => launched.stderr).join('\n')).toEqual([0, 0, 0]);
    expect(new Set(clients.map(client => client.pid)).size).toBe(1);
    expect(await readdir(registrations)).toHaveLength(2);
    hung.child.kill('SIGCONT'); hung.child.kill('SIGTERM');
    await hung.exited;
    expect((await request('snapshot', { known: {} })).data.entries.map((entry: any) => entry.source)).toEqual(['planner']);
  } finally {
    for (const client of clients.slice(0, -1)) { connection = client; await request('close', {}).catch(() => {}); }
    if (clients.length) connection = clients.at(-1);
  }
}, 15000);

it('removes its private registration on authenticated close', async () => {
  await start();
  const records = await readdir(join(root, 'readers'));
  expect(JSON.parse(await readFile(join(root, 'readers', records[0]), 'utf8')).pid).toBe(connection!.pid);
  expect((await request('close', {})).status).toBe(200);
  expect(await readdir(join(root, 'readers'))).toEqual([]);
});


it.each(['different', 'missing'] as const)('starts a new helper when the live registration has a %s build stamp', async change => {
  await start();
  const old = connection!, readers = join(root, 'readers');
  const [record] = await readdir(readers);
  const original = JSON.parse(await readFile(join(readers, record), 'utf8'));
  const stale = { ...original, buildStamp: change === 'different' ? 'older-build' : undefined };
  await writeFile(join(readers, record), JSON.stringify(stale), { mode: 0o600 });
  try {
    await start();
    const current = connection!;
    expect(current.pid).not.toBe(old.pid);
    expect((await request('snapshot', { known: {} })).status).toBe(200);
    const published = await Promise.all((await readdir(readers)).map(async name => JSON.parse(await readFile(join(readers, name), 'utf8'))));
    expect(original.buildStamp).toMatch(/^SPIDER_BUILD_ID=/);
    expect(published).toContainEqual(expect.objectContaining({ pid: current.pid, buildStamp: original.buildStamp }));
    expect(await readdir(readers)).toContain(record);
  } finally {
    const current = connection;
    connection = old;
    await request('close', {}).catch(() => {});
    connection = current;
  }
});

it('shares one helper across attached clients and releases each lease independently', async () => {
  const launched = await Promise.all([invoke(['--root', root]), invoke(['--root', root])]);
  const clients = launched.filter(row => row.code === 0).map(row => JSON.parse(row.stdout) as NonNullable<typeof connection>);
  const [first, second] = clients;
  try {
    expect(launched.map(row => row.code), launched.filter(row => row.code !== 0).map(row => row.stderr).join('\n')).toEqual([0, 0]);
    expect(first.pid).toBe(second.pid);
    expect(first.token).not.toBe(second.token);
    connection = first;
    expect((await request('snapshot', { known: {} })).status).toBe(200);
    expect((await request('close', {})).status).toBe(200);
    connection = second;
    expect((await request('snapshot', { known: {} }, first.token)).status).toBe(401);
    expect((await request('snapshot', { known: {} })).status).toBe(200);
  } finally {
    for (const client of clients.slice(0, -1)) { connection = client; await request('close', {}).catch(() => {}); }
    connection = clients.at(-1);
  }
});
