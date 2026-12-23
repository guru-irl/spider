// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { SessionFeed } from '../contracts.js';
import { FEED_DISCONNECT_MS, applyFeedHeartbeat, parseFeed, runForFeedWire, type FeedMoves } from '../../assets/shared/feed.js';
import { createProcessPresence } from '../sessions/presence.js';
import { createTerminalRegistry, withProcessLock, writePrivateJson } from '../sessions/registry.js';
import type { ProcessProbe } from '../sessions/lease.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import { observeFeedWriter, writerOwnsFeed } from './writer.js';
import { liveOwnerPresence, ownerPresence, probeOwnerProcess, processTree } from './owner-liveness.js';

const MAX_FILE = 1024 * 1024, MAX_REPLY = 6 * 1024 * 1024, MAX_SESSIONS = 4096;
const CLIENT_IDLE_MS = 30_000, MAX_CLIENTS = 64;
declare const __SPIDER_FEED_READER_BUILD__: string | undefined;

async function readerBuildStamp(): Promise<string> {
  // Use the marker compiled into this process, not the file an upgrade may have replaced.
  if (typeof __SPIDER_FEED_READER_BUILD__ !== 'undefined') return __SPIDER_FEED_READER_BUILD__;
  const entry = await realpath(process.argv[1]);
  const { ino, mtimeNs } = await lstat(entry, { bigint: true });
  return JSON.stringify([entry, String(ino), String(mtimeNs)]);
}
interface CachedFeed { stamp: string; feed: SessionFeed; size: number; heartbeatAt?: number }
interface Entry { source: string; stamp: string; updatedAt: number; ownerLive?: boolean }
interface Snapshot { version: 1; entries: Entry[]; changes: { source: string; stamp: string; feed: SessionFeed }[]; errors: { source: string; message: string }[]; moves?: FeedMoves }
export interface MovePoller { attach(): void; close(): void; snapshot(): FeedMoves }
export interface FeedReaderConnection { version: 1; port: number; token: string; pid: number }
const signature = (s: Awaited<ReturnType<typeof lstat>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const unsafe = () => Object.assign(new Error('unsafe-feed-path'), { code: 'unsafe-feed-path' });
async function safe(path: string): Promise<void> { if (await realpath(path) !== resolve(path)) throw unsafe(); }
async function safeAncestors(path: string): Promise<void> {
  try { await safe(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; const parent = dirname(path); if (parent !== path) await safeAncestors(parent); }
}
async function privateReaderDirectory(path: string): Promise<void> {
  await safeAncestors(path); await mkdir(path, { recursive: true, mode: 0o700 }); await safe(path);
  const info = await lstat(path);
  if (!info.isDirectory() || process.getuid && info.uid !== process.getuid()) throw unsafe();
  await chmod(path, 0o700);
}
async function readBounded(path: string, limit: number, privateFile = false): Promise<{ text: string; stamp: string; size: number; mtime: number }> {
  await safe(path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw unsafe();
    if (privateFile && (info.nlink !== 1 || process.platform !== 'win32' && (info.mode & 0o077) !== 0 || process.getuid && info.uid !== process.getuid())) throw unsafe();
    if (info.size > limit) throw Object.assign(new Error('feed-too-large'), { code: 'feed-too-large' });
    const buffer = Buffer.alloc(limit + 1); let offset = 0;
    for (;;) { const read = await handle.read(buffer, offset, buffer.length - offset, null); offset += read.bytesRead; if (!read.bytesRead || offset === buffer.length) break; }
    if (offset > limit) throw Object.assign(new Error('feed-too-large'), { code: 'feed-too-large' });
    await safe(path);
    if (privateFile) {
      const after = await handle.stat();
      if (info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) throw unsafe();
    }
    const bytes = buffer.subarray(0, offset);
    const text = privateFile ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8');
    return { text, stamp: signature(info), size: offset, mtime: info.mtimeMs };
  } finally { await handle.close(); }
}
async function heartbeat(root: string, feed: SessionFeed, lastGood?: number): Promise<number> {
  if (feed.lifecycle !== 'live') return feed.updatedAt;
  try {
    const { text } = await readBounded(join(root, 'sessions', feed.sessionId, 'heartbeat.json'), 1024, true);
    return applyFeedHeartbeat(feed, text).updatedAt;
  } catch { /* Missing sidecars are normal for sessions using the older writer. */ }
  return Math.max(feed.updatedAt, lastGood ?? feed.updatedAt);
}
/** The cache belongs to one reader, and retains no more than the reply byte budget. */
export function createSnapshots(root: string, moves?: () => FeedMoves) {
  let cache = new Map<string, CachedFeed>();
  return async (known: Record<string, unknown>, ownerTerminals?: readonly string[], ownerPids: Readonly<Record<string, number>> = {}): Promise<Snapshot> => {
    const errors: Snapshot['errors'] = [], candidates: { source: string; file: string; stamp: string; mtime: number }[] = [];
    let truncated = false;
    const fail = (source: string, error: unknown) => {
      const e = error as NodeJS.ErrnoException;
      if (e.code === 'ENOENT') return;
      if (errors.length < 255) errors.push({ source, message: e.code === 'invalid-feed' ? 'Unavailable: invalid feed' : ['ELOOP', 'unsafe-feed-path'].includes(e.code ?? '') ? 'unsafe-feed-path' : e.code || e.message });
      else truncated = true;
    };
    try {
      await safe(root); const directory = join(root, 'sessions'); await safe(directory);
      const directories = await readdir(directory, { withFileTypes: true });
      if (directories.length > MAX_SESSIONS) truncated = true;
      for (const entry of directories.slice(0, MAX_SESSIONS)) {
        if (entry.isSymbolicLink()) { fail(entry.name, unsafe()); continue; }
        if (!entry.isDirectory()) continue;
        if (!/^[A-Za-z0-9_-]{1,160}$/.test(entry.name)) { fail(entry.name, unsafe()); continue; }
        const file = join(directory, entry.name, 'session.json');
        try {
          await safe(file); const info = await lstat(file);
          if (!info.isFile()) throw unsafe();
          if (info.size > MAX_FILE) throw Object.assign(new Error('feed-too-large'), { code: 'feed-too-large' });
          candidates.push({ source: entry.name, file, stamp: signature(info), mtime: info.mtimeMs });
        } catch (error) { fail(entry.name, error); }
      }
    } catch (error) { fail('sessions', error); }
    candidates.sort((a, b) => b.mtime - a.mtime || a.source.localeCompare(b.source));
    const selected: { source: string; value: CachedFeed; updatedAt: number; rank: number; mtime: number }[] = [];
    let bytes = 0; const now = Date.now();
    for (const candidate of candidates) {
      try {
        let value = cache.get(candidate.source);
        if (!value || value.stamp !== candidate.stamp) {
          const read = await readBounded(candidate.file, MAX_FILE), feed = parseFeed(read.text);
          if (!feed) {
            let retained = false;
            try { retained = JSON.parse(read.text)?.version === 1; } catch { /* Invalid current data remains an error. */ }
            if (retained) continue;
          }
          if (!feed || feed.sessionId !== candidate.source) throw Object.assign(new Error('invalid-feed'), { code: 'invalid-feed' });
          // Retired notices are excluded; job results remain available to existing consumers.
          value = { stamp: read.stamp, size: read.size,
            heartbeatAt: feed.lifecycle === 'live' && value?.feed.lifecycle === 'live' && value.feed.generation === feed.generation ? value.heartbeatAt : undefined,
            feed: { ...feed,
            runs: { ...feed.runs, rows: feed.runs.rows.map(runForFeedWire) },
            notifications: feed.notifications.filter(n => n.kind === 'job-result' || n.kind === 'intentional') } };
        }
        const updatedAt = await heartbeat(root, value.feed, value.heartbeatAt);
        if (value.feed.lifecycle === 'live' && updatedAt > value.feed.updatedAt) value.heartbeatAt = updatedAt;
        const rank = value.feed.lifecycle === 'live' && now - updatedAt <= FEED_DISCONNECT_MS ? 0 : now - candidate.mtime <= 7 * 86400000 ? 1 : 2;
        selected.push({ source: candidate.source, value, updatedAt, rank, mtime: candidate.mtime }); bytes += value.size;
        selected.sort((a, b) => a.rank - b.rank || b.mtime - a.mtime || a.source.localeCompare(b.source));
        while (bytes > MAX_REPLY || selected.length > MAX_SESSIONS) { bytes -= selected.pop()!.value.size; truncated = true; }
      } catch (error) { fail(candidate.source, error); }
    }
    cache = new Map(selected.map(row => [row.source, row.value]));
    const requestedTerminals = new Set(ownerTerminals ?? []), liveOwners = new Set<string>();
    if (requestedTerminals.size) {
      const records = await createProcessPresence(root).list().catch(() => []), registry = createTerminalRegistry(root);
      let tree: ReturnType<typeof processTree> | undefined;
      const processes = () => { if (tree === undefined) tree = processTree(); return tree; };
      await Promise.all(selected.map(async ({ source, value: { feed } }) => {
        const terminal = feed.owner.terminal, local = String(terminal.address) === terminal.terminalId || terminal.address === `${terminal.coreId}/${terminal.terminalId}`;
        const addressed = requestedTerminals.has(terminal.address) || local && requestedTerminals.has(terminal.terminalId);
        if (!addressed || feed.lifecycle !== 'live') return;
        const mapped = (await registry.get(terminal).catch(() => null))?.owner, registered = mapped?.terminal;
        if (!mapped || mapped.sessionId !== feed.sessionId || mapped.generation !== feed.generation || mapped.sessionFile !== feed.owner.sessionFile ||
            !registered || registered.coreId !== terminal.coreId || registered.terminalId !== terminal.terminalId || registered.address !== terminal.address ||
            registered.socket !== terminal.socket || registered.sessionNamespace !== terminal.sessionNamespace) return;
        const owned = ownerPresence(feed.owner, records), writer = await observeFeedWriter(root, source);
        const pid = local ? ownerPids[terminal.address] ?? ownerPids[terminal.terminalId] : undefined;
        if (writerOwnsFeed(feed.owner, writer, owned) || typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && await liveOwnerPresence(pid, owned, probeOwnerProcess, processes)) liveOwners.add(source);
      }));
    }
    if (truncated) errors.push({ source: 'sessions', message: 'Snapshot truncated: feed total exceeds reply limit' });
    return { version: 1, entries: selected.map(row => ({ source: row.source, stamp: row.value.stamp, updatedAt: row.updatedAt, ...(ownerTerminals ? { ownerLive: liveOwners.has(row.source) } : {}) })),
      changes: selected.filter(row => known[row.source] !== row.value.stamp).map(row => ({ source: row.source, stamp: row.value.stamp, feed: row.value.feed })),
      errors, ...(moves ? { moves: moves() } : {}) };
  };
}
function reply(response: ServerResponse, code: number, value: unknown): void { response.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)); }
async function serve(root: string, buildStamp: string, moves?: MovePoller): Promise<void> {
  await privateReaderDirectory(root); const registrations = join(root, 'readers'); await privateReaderDirectory(registrations);
  const discoveryToken = randomBytes(32).toString('hex'), secret = Buffer.from(`Bearer ${discoveryToken}`);
  const registration = join(registrations, `shared-${randomUUID()}.json`), snapshot = createSnapshots(root, moves?.snapshot);
  const leases = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined, stopping = false;
  let finished!: () => void; const closed = new Promise<void>(resolveClosed => { finished = resolveClosed; });
  const shutdown = () => { server.closeAllConnections(); server.close(() => finished()); };
  const retire = async () => {
    stopping = true; clearTimeout(timer); moves?.close();
    await rm(registration, { force: true });
  };
  const stop = async () => {
    if (stopping) return;
    try { await retire(); } finally { shutdown(); }
  };
  const discardExpired = () => {
    const now = Date.now();
    for (const [lease, expires] of leases) if (expires <= now) leases.delete(lease);
  };
  const armExpiry = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      discardExpired();
      if (leases.size) armExpiry(); else void stop();
    }, Math.max(0, Math.min(...leases.values()) - Date.now()));
    timer.unref();
  };
  const renew = (lease: string) => { leases.set(lease, Date.now() + CLIENT_IDLE_MS); armExpiry(); };
  const connection = (token: string): FeedReaderConnection => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Reader did not get a loopback port');
    return { version: 1, port: address.port, token, pid: process.pid };
  };
  const issueLease = () => {
    const token = randomBytes(32).toString('hex');
    renew(`Bearer ${token}`);
    return connection(token);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const lease = request.headers.authorization ?? '';
      if (request.method !== 'POST' || stopping) { reply(response, 401, { error: 'unauthorized' }); return; }
      if (request.url === '/attach') {
        const auth = Buffer.from(lease);
        if (auth.length !== secret.length || !timingSafeEqual(auth, secret)) { reply(response, 401, { error: 'unauthorized' }); return; }
        discardExpired();
        if (leases.size >= MAX_CLIENTS) { reply(response, 503, { error: 'too-many-readers' }); return; }
        reply(response, 200, issueLease()); return;
      }
      if ((leases.get(lease) ?? 0) <= Date.now()) { reply(response, 401, { error: 'unauthorized' }); return; }
      if (request.url === '/close') {
        leases.delete(lease); discardExpired();
        const last = leases.size === 0;
        if (last) await retire(); else armExpiry();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}', last ? shutdown : undefined); return;
      }
      if (request.url !== '/snapshot') { reply(response, 404, { error: 'unknown-operation' }); return; }
      renew(lease);
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of request) { const data = Buffer.from(chunk); bytes += data.length; if (bytes > MAX_FILE) { reply(response, 413, { error: 'too-large' }); return; } chunks.push(data); }
      let body: unknown;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { reply(response, 400, { error: 'invalid-request' }); return; }
      const { known, ownerTerminals, ownerPids } = (body ?? {}) as { known?: unknown; ownerTerminals?: unknown; ownerPids?: unknown };
      if (!known || typeof known !== 'object' || Array.isArray(known) || Object.keys(known).length > MAX_SESSIONS ||
          ownerTerminals !== undefined && (!Array.isArray(ownerTerminals) || ownerTerminals.length > MAX_SESSIONS || ownerTerminals.some(value => typeof value !== 'string' || value.length > 1024)) ||
          ownerPids !== undefined && (!ownerPids || typeof ownerPids !== 'object' || Array.isArray(ownerPids) || Object.keys(ownerPids).length > MAX_SESSIONS || Object.entries(ownerPids).some(([address, pid]) => address.length > 1024 || !Number.isSafeInteger(pid) || (pid as number) <= 0))) { reply(response, 400, { error: 'invalid-request' }); return; }
      moves?.attach();
      reply(response, 200, await snapshot(known as Record<string, unknown>, ownerTerminals as string[] | undefined, ownerPids as Record<string, number> | undefined));
    })().catch(() => { if (!response.headersSent) reply(response, 500, { error: 'reader-unavailable' }); else response.destroy(); });
  });
  await new Promise<void>((ready, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', ready); });
  const first = issueLease();
  try {
    const startIdentity = processStartTime(process.pid);
    if (!startIdentity) throw new Error('Cannot verify reader process identity');
    await writePrivateJson(registration, { ...connection(discoveryToken), startIdentity, buildStamp });
    process.stdout.write(JSON.stringify(first) + '\n');
    process.once('SIGTERM', () => { void stop(); }); process.once('SIGINT', () => { void stop(); });
    await closed;
  } finally { moves?.close(); clearTimeout(timer); await rm(registration, { force: true }); server.closeAllConnections(); server.close(); }
}

function isConnection(value: unknown): value is FeedReaderConnection {
  const row = value as Partial<FeedReaderConnection> | null;
  return row?.version === 1 && Number.isSafeInteger(row.pid) && row.pid! > 0 && Number.isSafeInteger(row.port) &&
    row.port! >= 1 && row.port! <= 65535 && typeof row.token === 'string' && /^[a-f0-9]{64}$/.test(row.token);
}
function probeReaderProcess(pid: number): ProcessProbe {
  // Read the identity before probing absence. A launcher may exit between
  // the two calls, so failing to read the identity is not proof of liveness.
  const startIdentity = processStartTime(pid);
  if (startIdentity) return { kind: 'live', startIdentity };
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { kind: 'absent' }; }
  return { kind: 'unknown' };
}
async function attach(registrations: string, buildStamp: string): Promise<FeedReaderConnection | null> {
  for (const file of await readdir(registrations)) {
    if (!/^shared-[0-9a-f-]{36}\.json$/.test(file)) continue;
    const path = join(registrations, file);
    const entry = await readBounded(path, 4096, true).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) continue;
    const current = JSON.parse(entry.text) as FeedReaderConnection & { startIdentity?: unknown; buildStamp?: unknown };
    if (!isConnection(current) || typeof current.startIdentity !== 'string' || !current.startIdentity || current.startIdentity.length > 160)
      throw new Error('Invalid shared reader registration');
    const owner = probeReaderProcess(current.pid);
    if (owner.kind === 'absent' || owner.kind === 'live' && owner.startIdentity !== current.startIdentity) {
      await rm(path, { force: true }); continue;
    }
    if (current.buildStamp !== buildStamp) continue; // Existing leases can expire on the old helper.
    if (owner.kind !== 'live') throw new Error('Cannot verify shared reader identity');
    try {
      const response = await fetch(`http://127.0.0.1:${current.port}/attach`, {
        method: 'POST', headers: { authorization: `Bearer ${current.token}` }, redirect: 'error', signal: AbortSignal.timeout(1_000),
      });
      if (!response.ok || !response.body) throw new Error('Shared feed reader refused attachment');
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4096) throw new Error('Invalid reader acknowledgement');
          chunks.push(value);
        }
      } finally { await reader.cancel(); }
      const attached: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (isConnection(attached) && attached.pid === current.pid && attached.port === current.port) return attached;
      throw new Error('Invalid reader acknowledgement');
    } catch (error) {
      // A closing helper removes its registration after stopping its poller.
      // Otherwise leave a live or uncertain helper as the only reader.
      if (await lstat(path).then(() => true, err => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      })) throw error;
    }
  }
  return null;
}

/** The launcher exits after one bounded ready line. The child expires if its mod stops asking. */
async function launch(root: string): Promise<void> {
  const child = spawn(process.execPath, [process.argv[1], '--serve', '--root', root], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
  try {
    const ready = await new Promise<string>((resolveReady, reject) => {
      let text = '', errors = '';
      const timer = setTimeout(() => reject(new Error('Feed reader did not start')), 10000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(errors || 'Feed reader exited before ready')); });
      child.stderr!.on('data', data => { errors = (errors + String(data)).slice(-4096); });
      child.stdout!.on('data', data => {
        text += String(data);
        if (text.length > 4096) { clearTimeout(timer); reject(new Error('Invalid reader acknowledgement')); }
        else if (text.includes('\n')) { clearTimeout(timer); resolveReady(text.slice(0, text.indexOf('\n'))); }
      });
    });
    const parsed = JSON.parse(ready) as FeedReaderConnection & { error?: string };
    if (parsed.error) throw Object.assign(new Error(parsed.error), { code: parsed.error });
    if (!isConnection(parsed) || parsed.pid !== child.pid) throw new Error('Invalid reader acknowledgement');
    process.stdout.write(ready + '\n'); child.stdout!.destroy(); child.stderr!.destroy(); child.unref();
  } catch (error) { child.kill('SIGTERM'); throw error; }
}
export async function runFeedReaderCli(argv: readonly string[], movePoller?: (root: string) => MovePoller): Promise<number> {
  const serving = argv[0] === '--serve', args = serving ? argv.slice(1) : argv;
  if (args.length !== 2 || args[0] !== '--root' || !isAbsolute(args[1])) { process.stderr.write('Feed reader requires an absolute root.\n'); return 1; }
  try {
    const root = resolve(args[1]);
    await safeAncestors(root);
    const buildStamp = await readerBuildStamp();
    if (serving) await serve(root, buildStamp, movePoller?.(root));
    else {
      await privateReaderDirectory(root);
      const registrations = join(root, 'readers'); await privateReaderDirectory(registrations);
      await withProcessLock(root, 'feed-reader-launch', async () => {
        const existing = await attach(registrations, buildStamp);
        if (existing) process.stdout.write(JSON.stringify(existing) + '\n');
        else await launch(root);
      }, { reclaimReusedOwner: true, probe: async pid => probeReaderProcess(pid) });
    }
    return 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    process.stdout.write(JSON.stringify({ version: 1, error: code === 'symlink-refused' || code === 'unsafe-feed-path' ? 'unsafe-feed-path' : 'reader-unavailable' }) + '\n');
    process.stderr.write(`Feed reader unavailable: ${(error as Error).message}\n`); return 1;
  }
}
