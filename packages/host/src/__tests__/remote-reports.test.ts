// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { migrate, openDb, paths, readRoamMachineRole, writeRoamMachineRole } from '@spider/db-core';
import { clearActions, getAction } from '../dispatch.js';
import spiderExtension from '../extension.js';
import { createHostSessionFixture, hostUnitPorts } from './fixtures/pi-events.js';
import { createReportOutbox, executeReportPost, postReport, postStatusFile, reportCatalog } from '../reports.js';

// Supply only the mounted owner, not a terminal or a placement lookup.
vi.mock('../herdr/mount.js', async importOriginal => ({
  ...await importOriginal<typeof import('../herdr/mount.js')>(),
  mountHerdr: () => ({ owner: () => ({ sessionId: 'session', generation: 'a'.repeat(32) }), enabled: () => false, execution: () => ({}), ownerSpace: async () => null }),
}));
vi.mock('../control.js', async importOriginal => ({
  ...await importOriginal<typeof import('../control.js')>(),
  controlConfig: (op: string, _cwd: unknown, key: string) => {
    if (op === 'get' && (key === 'decisions.openKey' || key === 'decisions.statusKey')) return undefined;
    throw new Error('Unexpected config query in report fixture');
  },
}));

function fixture() {
  const home = mkdtempSync(join(paths.globalRoot, 'report-outbox-'));
  const cleanup: Array<() => void | Promise<void>> = [];
  onTestFinished(async () => {
    const errors: unknown[] = [];
    for (const fn of cleanup.reverse()) {
      try { await fn(); } catch (error) { errors.push(error); }
    }
    try { rmSync(home, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
  });
  const defer = (fn: () => void | Promise<void>) => { cleanup.push(fn); };
  const share = join(home, 'spider-share');
  const outbox = join(share, 'reports');
  const source = join(home, 'input.md');
  writeFileSync(source, 'snapshot');
  const args = { action: 'report', op: 'post', title: 'Notes', path: source } as const;
  const session = { root: join(home, 'local'), cwd: home, sessionId: 'session', toolCallId: 'call', agent: 'Writer', remote: true,
    space: async (): Promise<string | null> => null };
  const adapter = createReportOutbox(home);
  const { deliver } = adapter;
  const post = () => postReport(args, session, adapter);
  const provision = () => mkdirSync(outbox, { recursive: true, mode: 0o700 });
  return { home, share, outbox, source, args, session, adapter, deliver, post, provision, defer };
}

function replaceSource(file: string, value: string | Buffer) {
  const temp = `${file}.next`;
  writeFileSync(temp, value, { mode: 0o600 });
  renameSync(temp, file);
}

function acknowledge(dir: string, value: unknown) {
  const temp = join(dir, '.ack');
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, join(dir, 'PUBLISHED.json'));
}

it('binds only a valid calling owner and preserves the first generation on retry', async () => {
  const f = fixture(); f.provision();
  const sessionId = 'Pi.agent_1:two-three', generation = 'b'.repeat(32);
  const post = (caller: string, owner: { sessionId: string; generation: string }, toolCallId: string) =>
    postReport(f.args, { ...f.session, sessionId: caller, owner, toolCallId }, f.adapter);
  const first = await post(sessionId, { sessionId, generation }, 'first');
  await post(sessionId, { sessionId, generation: 'c'.repeat(32) }, 'first');
  const metadata = (id: string) => JSON.parse(readFileSync(join(f.outbox, id, 'metadata.json'), 'utf8'));
  expect(metadata(first.id)).toMatchObject({ sessionId, generation, spaceId: null });
  for (const [caller, owner, call] of [
    ['other', { sessionId, generation }, 'mismatch'],
    ['bad/id', { sessionId: 'bad/id', generation }, 'bad-id'],
    [sessionId, { sessionId, generation: generation.toUpperCase() }, 'bad-generation'],
  ] as const) {
    const data = metadata((await post(caller, owner, call)).id);
    expect(data).not.toHaveProperty('sessionId');
    expect(data).not.toHaveProperty('generation');
  }
});

it('keeps local placement without copying an owner into local metadata', async () => {
  const f = fixture();
  const owner = { sessionId: f.session.sessionId, generation: 'a'.repeat(32) };
  const { id } = await postReport(f.args, { ...f.session, owner, remote: false, space: async () => 'local' });
  const data = JSON.parse(readFileSync(join(f.session.root, 'reports', id, 'metadata.json'), 'utf8'));
  expect(data).not.toHaveProperty('sessionId');
  expect(data).not.toHaveProperty('generation');
  expect(await reportCatalog(f.session.root, async () => {}).list()).toMatchObject([{ id, spaceId: 'local' }]);
});

it('requires a preprovisioned private outbox and never creates one or falls back locally', async () => {
  const f = fixture();
  const copy = () => postStatusFile({ sessionId: 'session', publicationId: 'first', version: 1,
    publishedAt: '2026-01-01T00:00:00Z', text: 'Ready' }, f.session, f.adapter);
  await expect(f.post()).rejects.toThrow(/unavailable/i);
  await expect(copy()).resolves.toBeUndefined();
  expect(existsSync(f.share)).toBe(false);
  expect(existsSync(join(f.session.root, 'reports'))).toBe(false);
  f.provision();
  chmodSync(f.outbox, 0o755);
  await expect(copy()).rejects.toThrow(/unavailable/i);
  await expect(f.post()).rejects.toThrow(/unavailable/i);
  expect(readdirSync(f.outbox)).toEqual([]);
});

it('rejects invalid snapshots without writing inside or outside the outbox', async () => {
  const f = fixture(); f.provision();
  const bytes = Buffer.from('snapshot');
  const valid = { id: 'a'.repeat(64), title: 'Notes', agent: 'Writer', spaceId: null,
    createdAt: 1, extension: '.md', sha256: createHash('sha256').update(bytes).digest('hex'), bytes } as const;
  for (const extra of [{ spaceId: 'remote' }, { sessionId: 's' }, { generation: 'a'.repeat(32) },
    { sessionId: 's', generation: 'a'.repeat(31) }, { sessionId: 's'.repeat(257), generation: 'a'.repeat(32) }]) {
    expect(await f.deliver({ ...valid, ...extra } as never)).toBe('conflict');
  }
  for (const patch of [{ id: '../escape' }, { extension: '/invalid' }, { sha256: '0'.repeat(64) }]) {
    expect(await f.deliver({ ...valid, ...patch } as never)).toBe('conflict');
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    expect(await f.deliver({ ...valid, extension: '.html', bytes, sha256 })).toBe('conflict');
  }
  expect(readdirSync(f.share)).toEqual(['reports']);
  expect(readdirSync(f.outbox)).toEqual([]);
});

it.each(['.html', '.htm'] as const)('keeps %s validation on queued retries without the source', async extension => {
  const f = fixture(); f.provision();
  const path = join(f.home, `page${extension}`);
  const args = { ...f.args, path };
  writeFileSync(path, '<p>Résumé</p>');
  const first = await postReport(args, f.session, f.adapter);
  expect(first.status).toBe('queued');
  rmSync(path);
  expect(await postReport(args, f.session, f.adapter)).toEqual(first);

  // A snapshot from an older writer may have a matching digest but invalid HTML.
  const dir = join(f.outbox, first.id);
  const metadata = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'));
  const bytes = Buffer.from([0xff]);
  metadata.sha256 = createHash('sha256').update(bytes).digest('hex');
  replaceSource(join(dir, `report${extension}`), bytes);
  replaceSource(join(dir, 'metadata.json'), JSON.stringify(metadata));
  await expect(postReport(args, f.session, f.adapter)).rejects.toThrow(/HTML.*UTF-8/i);
});

it('rejects symlinked or writable outbox ancestors', async () => {
  const f = fixture();
  const elsewhere = join(f.home, 'elsewhere');
  mkdirSync(elsewhere, { mode: 0o700 });
  mkdirSync(f.share, { mode: 0o700 });
  symlinkSync(elsewhere, f.outbox);
  await expect(f.post()).rejects.toThrow(/unavailable/i);
  expect(readdirSync(elsewhere)).toEqual([]);
  rmSync(f.outbox);
  mkdirSync(f.outbox, { mode: 0o700 });
  chmodSync(f.share, 0o777);
  await expect(f.post()).rejects.toThrow(/unavailable/i);
  expect(readdirSync(f.outbox)).toEqual([]);
  chmodSync(f.share, 0o700);
  chmodSync(f.home, 0o777);
  await expect(f.post()).rejects.toThrow(/unavailable/i);
  expect(readdirSync(f.outbox)).toEqual([]);
});

it('publishes a private atomic snapshot, retries it unchanged, and waits for a matching acknowledgment', async () => {
  const f = fixture(); f.provision();
  const first = await f.post();
  expect(first).toMatchObject({ status: 'queued' });
  const dir = join(f.outbox, first.id);
  expect(readdirSync(dir).sort()).toEqual(['metadata.json', 'report.md']);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, 'metadata.json')).mode & 0o077).toBe(0);
  expect(statSync(join(dir, 'report.md')).mode & 0o077).toBe(0);
  const metadata = readFileSync(join(dir, 'metadata.json'), 'utf8');
  const sha256 = createHash('sha256').update('snapshot').digest('hex');
  expect(JSON.parse(metadata)).toEqual({ id: first.id, title: 'Notes', agent: 'Writer', spaceId: null,
    createdAt: expect.any(Number), extension: '.md', sha256 });
  expect(readFileSync(join(dir, 'report.md'), 'utf8')).toBe('snapshot');
  expect(await f.post()).toEqual(first);
  expect(readFileSync(join(dir, 'metadata.json'), 'utf8')).toBe(metadata);

  // Simulate a separate receiver copying an entire completed record to its catalog.
  const receiver = join(f.home, 'receiver');
  const stage = join(receiver, 'reports', '.pending');
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  cpSync(join(dir, 'metadata.json'), join(stage, 'metadata.json'));
  cpSync(join(dir, 'report.md'), join(stage, 'report.md'));
  renameSync(stage, join(receiver, 'reports', first.id));
  const rows = await reportCatalog(receiver, async () => {}).list();
  expect(rows).toEqual([expect.objectContaining({ id: first.id, title: 'Notes', spaceId: null, unread: true })]);

  acknowledge(dir, { id: first.id, sha256, status: 'published' });
  expect(await f.post()).toEqual({ id: first.id, status: 'published' });
  expect(readFileSync(join(dir, 'metadata.json'), 'utf8')).toBe(metadata);
  expect(readFileSync(join(dir, 'report.md'), 'utf8')).toBe('snapshot');
});

it('gives the Reports panel the session of a remote report only with a matching origin', async () => {
  const f = fixture(), reports = join(f.home, 'catalog', 'reports');
  const add = (id: string, origin: Record<string, unknown> | null) => {
    const dir = join(reports, id), sha256 = createHash('sha256').update('snapshot').digest('hex');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'report.md'), 'snapshot', { mode: 0o600 });
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ id, title: 'Notes', agent: 'Writer', spaceId: null, createdAt: 1,
      extension: '.md', sha256, sessionId: 'session-r', generation: 'b'.repeat(32) }), { mode: 0o600 });
    if (origin) writeFileSync(join(dir, 'origin.json'), JSON.stringify({ id, sha256, coreId: 'c'.repeat(32), ...origin }), { mode: 0o600 });
  };
  add('1'.repeat(64), {});
  add('2'.repeat(64), { sha256: '0'.repeat(64) });
  add('3'.repeat(64), null);
  const rows = await reportCatalog(join(f.home, 'catalog'), async () => {}).list();
  expect(rows.map(row => [row.id[0], row.spaceId, row.sessionId])).toEqual([['1', null, 'session-r'], ['2', null, undefined], ['3', null, undefined]]);
});

it('retries the original snapshot after its source is removed', async () => {
  const f = fixture(); f.provision();
  const first = await f.post();
  const dir = join(f.outbox, first.id);
  const metadata = readFileSync(join(dir, 'metadata.json'), 'utf8');
  f.session.agent = 'Renamed';
  expect(await f.post()).toEqual(first);
  rmSync(f.source);
  expect(await f.post()).toEqual(first);
  await expect(postReport({ ...f.args, title: 'Other' }, f.session, f.adapter)).rejects.toThrow(/conflict/i);
  acknowledge(dir, { id: first.id, sha256: createHash('sha256').update('snapshot').digest('hex'), status: 'published' });
  expect(await f.post()).toEqual({ id: first.id, status: 'published' });
  expect(readFileSync(join(dir, 'metadata.json'), 'utf8')).toBe(metadata);
});

it('keeps the final id invisible until both staged files are complete', async () => {
  const f = fixture(); f.provision();
  let signal!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { signal = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const write = fsPromises.writeFile.bind(fsPromises);
  const spy = vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (...args) => {
    if (String(args[0]).endsWith('/metadata.json')) { signal(); await gate; }
    return write(...args);
  });
  syncBuiltinESMExports();
  const posting = f.post();
  f.defer(async () => { release(); await posting.catch(() => {}); spy.mockRestore(); syncBuiltinESMExports(); });
  const first = await Promise.race([reached.then(() => 'staged'), posting.then(() => 'finished')]);
  expect(first).toBe('staged');
  expect(readdirSync(f.outbox).filter(name => /^[a-f0-9]{64}$/.test(name))).toEqual([]);
  release();
  const result = await posting;
  expect(readdirSync(join(f.outbox, result.id)).sort()).toEqual(['metadata.json', 'report.md']);
});

it.each([
  'malformed', 'malformed after source removal', 'wrong id', 'wrong hash', 'wrong status', 'extra field', 'oversized',
  'nonprivate', 'symlink', 'dangling symlink', 'hard link', 'directory', 'unreadable', 'open ENOENT',
])('reports unconfirmed delivery for an existing %s acknowledgment without changing artifacts', async kind => {
  const f = fixture(); f.provision();
  const first = await f.post();
  expect(first.status).toBe('queued');
  const dir = join(f.outbox, first.id), ack = join(dir, 'PUBLISHED.json');
  const sha256 = createHash('sha256').update('snapshot').digest('hex');
  const valid = { id: first.id, sha256, status: 'published' };
  const secret = 'private-ack-content';
  const target = join(f.home, 'ack-target');
  if (kind.startsWith('malformed')) replaceSource(ack, `{${secret}`);
  else if (kind === 'wrong id') acknowledge(dir, { ...valid, id: 'a'.repeat(64) });
  else if (kind === 'wrong hash') acknowledge(dir, { ...valid, sha256: '0'.repeat(64) });
  else if (kind === 'wrong status') acknowledge(dir, { ...valid, status: secret });
  else if (kind === 'extra field') acknowledge(dir, { ...valid, extra: secret });
  else if (kind === 'oversized') replaceSource(ack, secret.repeat(700));
  else if (kind === 'directory') mkdirSync(ack, { mode: 0o700 });
  else if (kind === 'symlink' || kind === 'dangling symlink' || kind === 'hard link') {
    if (kind !== 'dangling symlink') replaceSource(target, JSON.stringify(valid));
    if (kind === 'hard link') linkSync(target, ack);
    else symlinkSync(target, ack);
  } else {
    acknowledge(dir, valid);
    if (kind === 'nonprivate') chmodSync(ack, 0o644);
  }
  if (kind === 'malformed after source removal') rmSync(f.source);
  const ackStat = lstatSync(ack);
  const ackBytes = ackStat.isFile() ? readFileSync(ack) : undefined;
  const link = ackStat.isSymbolicLink() ? readlinkSync(ack) : undefined;
  const targetBytes = existsSync(target) ? readFileSync(target) : undefined;
  const metadata = readFileSync(join(dir, 'metadata.json'));
  const report = readFileSync(join(dir, 'report.md'));
  if (kind === 'unreadable' || kind === 'open ENOENT') {
    const open = fsPromises.open.bind(fsPromises);
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === ack) throw Object.assign(new Error(`${secret} ${f.home}`), { code: kind === 'unreadable' ? 'EACCES' : 'ENOENT' });
      return open(...args);
    });
    f.defer(() => { spy.mockRestore(); syncBuiltinESMExports(); });
    syncBuiltinESMExports();
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const error = await executeReportPost(f.args, f.session, f.adapter).then(() => null, error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/unconfirmed/i);
    expect(error.message).toMatch(/check|inspect/i);
    expect(error.message).toContain('PUBLISHED.json');
    expect(error.message).toContain(first.id);
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain(f.home);
  }
  expect(readdirSync(f.outbox)).toEqual([first.id]);
  expect(readdirSync(dir).sort()).toEqual(['PUBLISHED.json', 'metadata.json', 'report.md']);
  expect(readFileSync(join(dir, 'metadata.json'))).toEqual(metadata);
  expect(readFileSync(join(dir, 'report.md'))).toEqual(report);
  expect(lstatSync(ack)).toMatchObject({ ino: ackStat.ino, mode: ackStat.mode, size: ackStat.size, nlink: ackStat.nlink });
  if (ackBytes) expect(readFileSync(ack)).toEqual(ackBytes);
  if (link) expect(readlinkSync(ack)).toBe(link);
  if (targetBytes) expect(readFileSync(target)).toEqual(targetBytes);
});

it('reports queued until the matching receiver acknowledgment and never requests remote placement', async () => {
  const f = fixture(); f.provision();
  let lookups = 0;
  f.session.space = async () => { lookups++; return 'unmapped-remote-space'; };
  const queued = await executeReportPost(f.args, f.session, { deliver: f.deliver });
  expect(queued.text).toBe(`Queued "Notes". It appears in Reports once the Mac has picked it up. Don't post it again. ID: ${queued.details.id}`);
  expect(queued.details.status).toBe('queued');
  expect(lookups).toBe(0);
  const dir = join(f.outbox, queued.details.id);
  expect(JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')).spaceId).toBeNull();
  acknowledge(dir, { id: queued.details.id, sha256: createHash('sha256').update('snapshot').digest('hex'), status: 'published' });
  const published = await executeReportPost(f.args, f.session, { deliver: f.deliver });
  expect(published.text).toBe(`Published "Notes" in Reports. ID: ${published.details.id}`);
  expect(published.details.status).toBe('published');
  expect(lookups).toBe(0);
});

it('routes a roamed box action through the production default outbox', async () => {
  const f = fixture(); f.provision();
  const originalRoot = paths.globalRoot;
  f.defer(() => { paths.globalRoot = originalRoot; vi.unstubAllEnvs(); clearActions(); });
  paths.globalRoot = f.home;
  vi.stubEnv('HOME', f.home);
  const box = '10000000-0000-4000-8000-000000000002';
  const hub = '10000000-0000-4000-8000-000000000001';
  const roam = join(f.home, 'roam');
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, '.identity'), JSON.stringify({ machineId: box }), { mode: 0o600 });
  renameSync(join(roam, '.identity'), join(roam, 'machine.json'));
  const db = openDb(join(paths.globalRoot, 'report-role.db'));
  f.defer(() => db.close());
  migrate(db, 'global', { globalRoot: paths.globalRoot, machineId: box });
  writeRoamMachineRole(db, { version: 1, role: 'box', machineId: box, hubMachineId: hub });
  expect(readRoamMachineRole(db, paths.globalRoot)).toBe('box');
  const { pi } = createHostSessionFixture({ cwd: f.home, sessionId: 'session', sessionName: 'Writer', hasUI: false });
  spiderExtension(pi as never, hostUnitPorts);
  const action = getAction('report');
  expect(action).toBeTypeOf('function');
  const ctx = { cwd: f.home, sessionId: 'session', toolCallId: 'call', globalDb: db };
  const queued = await action!(f.args, ctx as never) as { text: string; details: { id: string; status: string } };
  expect(queued.text).toBe(`Queued "Notes". It appears in Reports once the Mac has picked it up. Don't post it again. ID: ${queued.details.id}`);
  expect(queued.details.status).toBe('queued');
  const dir = join(f.outbox, queued.details.id);
  expect(JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'))).toMatchObject({ agent: 'Writer', spaceId: null, sessionId: 'session', generation: 'a'.repeat(32) });
  rmSync(f.source);
  expect(await action!(f.args, ctx as never)).toEqual(queued);
  acknowledge(dir, { id: queued.details.id, sha256: createHash('sha256').update('snapshot').digest('hex'), status: 'published' });
  const published = await action!(f.args, ctx as never) as { text: string; details: { status: string } };
  expect(published.text).toMatch(/^Published "Notes" in Reports\. ID: [a-f0-9]{64}$/);
  expect(published.details.status).toBe('published');
});

it('refuses to reuse an id for changed bytes or metadata and preserves the original', async () => {
  const f = fixture(); f.provision();
  const first = await f.post();
  const dir = join(f.outbox, first.id);
  const metadata = readFileSync(join(dir, 'metadata.json'), 'utf8');
  replaceSource(f.source, 'changed');
  await expect(f.post()).rejects.toThrow(/conflict/i);
  replaceSource(f.source, 'snapshot');
  await expect(postReport({ ...f.args, title: 'Other' }, f.session, { deliver: f.deliver })).rejects.toThrow(/conflict/i);
  expect(readFileSync(join(dir, 'metadata.json'), 'utf8')).toBe(metadata);
  expect(readFileSync(join(dir, 'report.md'), 'utf8')).toBe('snapshot');
});

it('keeps an existing incomplete id untouched and resolves competing publishers without replacement', async () => {
  const f = fixture(); f.provision();
  const id = createHash('sha256').update(JSON.stringify(['session', 'call'])).digest('hex');
  const dir = join(f.outbox, id);
  mkdirSync(dir, { mode: 0o700 });
  await expect(f.post()).rejects.toThrow(/conflict/i);
  expect(readdirSync(dir)).toEqual([]);
  rmSync(dir, { recursive: true });
  const outcomes = await Promise.allSettled([f.post(), postReport({ ...f.args, title: 'Other' }, f.session, { deliver: f.deliver })]);
  expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
  expect(readdirSync(f.outbox)).toEqual([id]);
  expect(readdirSync(dir).sort()).toEqual(['metadata.json', 'report.md']);
});
