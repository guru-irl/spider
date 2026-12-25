// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { paneId } from '@spider/herdr/panes/codec';
import type { HerdrCliPorts, ReportSummary } from '@spider/herdr/setup/cli';
import type { SpiderArgs } from './dispatch.js';

type Extension = '.md' | '.txt' | '.html' | '.htm';
type ReportOwner = { sessionId: string; generation: string };
export type RemoteReport = ReportOwner & { id: string; coreId: string };
// A top-level sessionId is remote owner evidence in older readers. Keep local authors separate.
type RecordData = Omit<ReportSummary, 'app' | 'unread' | 'sessionId' | 'accent'> & { extension: Extension; sha256: string } &
  (ReportOwner | { sessionId?: never; generation?: never; localAuthor?: { sessionId: string; accent?: string } });
type Snapshot = RecordData & { bytes: Buffer };
export interface ReportAdapters {
  /** Local observations only. Return report ID to current space ID for this list. */
  resolveSpaces?(reports: readonly RemoteReport[]): Promise<ReadonlyMap<string, string>>;
  /** Published means the receiving host acknowledged this exact snapshot. */
  deliver?(snapshot: Snapshot): Promise<'published' | 'queued' | 'unconfirmed' | 'conflict' | 'unavailable' | 'disabled'>;
  /** Load an existing private snapshot for a retry whose source was removed. */
  readQueued?(id: string): Promise<Snapshot | undefined>;
  /** Local only. Verify the binding and expiry, then launch Firefox. Never return an address. */
  openPreview?(key: { id: string; sha256: string }): Promise<'opened' | 'unavailable'>;
}

interface ReportSession {
  root: string;
  sessionId: string;
  toolCallId?: string;
  cwd: string;
  agent?: string;
  accent?: string;
  remote: boolean;
  owner?: ReportOwner | null;
  space(): Promise<string | null>;
}

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const validToken = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
function reportOwner(value: Partial<ReportOwner>): ReportOwner | undefined {
  if (!validToken(value.generation)) return;
  try { return { sessionId: paneId(value.sessionId), generation: value.generation }; }
  catch { return; }
}
const supported = (ext: unknown): ext is Extension => ext === '.md' || ext === '.txt' || ext === '.html' || ext === '.htm';
const label = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 200 &&
  !/[\x00-\x1f\x7f-\x9f\u2028\u2029]|:\/\//.test(value);

const isHtml = (extension: Extension) => extension === '.html' || extension === '.htm';
const byteLimit = (extension: Extension) => isHtml(extension) ? MAX_HTML_BYTES : MAX_BYTES;
const fileError = (extension: Extension) => isHtml(extension)
  ? 'Choose a regular, readable HTML report file of at most 2 MiB.'
  : 'Choose a regular, readable report file of at most 8 MiB.';

function contentError(extension: Extension, bytes: Buffer): string | undefined {
  if (bytes.length > byteLimit(extension)) return fileError(extension);
  if (isHtml(extension) && !isUtf8(bytes)) return 'HTML reports must be encoded as valid UTF-8.';
}

async function readRegular(file: string, limit: number, privateFile = false, singleLink = false): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit || (singleLink && stat.nlink !== 1) ||
      (privateFile && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) {
      throw new Error('Invalid report file');
    }
    // Bound the actual read even if the source grows after stat.
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await handle.read(bytes, n, bytes.length - n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n !== stat.size) throw new Error('Report changed during publication');
    return bytes.subarray(0, n);
  } finally { await handle.close(); }
}

async function directory(path: string): Promise<boolean> {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat) return false;
  if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error('Expected a private report directory');
  return true;
}

async function record(root: string, id: string, privateFile = false): Promise<RecordData | undefined> {
  if (!validId(id) || !await directory(root) || !await directory(join(root, id))) return;
  const data = JSON.parse((await readRegular(join(root, id, 'metadata.json'), 8192, privateFile)).toString('utf8'));
  if (data?.id !== id || !validId(data.sha256) || !supported(data.extension) || !label(data.title) ||
    !label(data.agent) || !(data.spaceId === null || label(data.spaceId)) || !Number.isSafeInteger(data.createdAt)) {
    throw new Error('Invalid report metadata');
  }
  return data;
}

async function publish(root: string, data: RecordData, bytes: Buffer): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!await directory(root)) throw new Error('Report directory unavailable');
  const stage = await mkdtemp(join(root, '.pending-'));
  try {
    await writeFile(join(stage, `report${data.extension}`), bytes, { mode: 0o600 });
    await writeFile(join(stage, 'metadata.json'), JSON.stringify(data), { mode: 0o600 });
    // A second writer can't replace a populated directory, including its read marker.
    try { await rename(stage, join(root, data.id)); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '') || !await record(root, data.id)) throw error;
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
}

// The dedicated directory must be provisioned outside Spider; its existence is
// the opt-in. Neither the share nor the outbox is created by a report post.
export function createReportOutbox(home: string): Required<Pick<ReportAdapters, 'deliver' | 'readQueued'>> {
  const share = join(home, 'spider-share'), root = join(share, 'reports');
  async function available(): Promise<boolean | 'disabled'> {
    const uid = process.getuid?.();
    const ownerHome = await lstat(home).catch(() => undefined);
    const parent = await lstat(share).catch(() => undefined);
    const outbox = await lstat(root).catch(error => error.code === 'ENOENT' ? null : undefined);
    if (outbox === null) return 'disabled';
    return uid !== undefined && !!ownerHome?.isDirectory() && ownerHome.uid === uid && !(ownerHome.mode & 0o022) &&
      !!parent?.isDirectory() && parent.uid === uid && !(parent.mode & 0o022) &&
      !!outbox?.isDirectory() && outbox.uid === uid && !(outbox.mode & 0o077);
  }
  async function readQueued(id: string): Promise<Snapshot | undefined> {
    if (!validId(id) || await available() !== true) return;
    const data = await record(root, id, true);
    if (!data) return;
    if (data.spaceId !== null || (('sessionId' in data || 'generation' in data) && !reportOwner(data))) throw new Error('Invalid remote report metadata');
    const bytes = await readRegular(join(root, id, `report${data.extension}`), MAX_BYTES, true);
    if (digest(bytes) !== data.sha256) throw new Error('Report snapshot changed');
    return { ...data, bytes };
  }
  const deliver: NonNullable<ReportAdapters['deliver']> = async snapshot => {
    const { id, title, agent, spaceId, createdAt, extension, sha256, bytes } = snapshot;
    if (!validId(id) || !supported(extension) || !validId(sha256) || !label(title) || !label(agent) ||
      spaceId !== null || !Number.isSafeInteger(createdAt) || !Buffer.isBuffer(bytes) || contentError(extension, bytes) ||
      digest(bytes) !== sha256) return 'conflict';
    const owner = reportOwner(snapshot);
    if (('sessionId' in snapshot || 'generation' in snapshot) && !owner) return 'conflict';
    const ready = await available();
    if (ready !== true) return ready === 'disabled' ? 'disabled' : 'unavailable';
    const fields = { id, title, agent, spaceId, createdAt, extension, sha256 };
    const data: RecordData = owner ? { ...fields, ...owner } : fields;
    const target = join(root, data.id);
    if (!await lstat(target).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    })) {
      const stage = await mkdtemp(join(root, '.pending-'));
      try {
        await writeFile(join(stage, `report${data.extension}`), bytes, { mode: 0o600 });
        await writeFile(join(stage, 'metadata.json'), JSON.stringify(data), { mode: 0o600 });
        // Never knowingly replace even an incomplete record. Complete competing
        // records are nonempty, so rename cannot replace a concurrent winner.
        if (!await lstat(target).catch(error => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        })) {
          try { await rename(stage, target); }
          catch (error) {
            if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          }
        }
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    // The session label and timestamp may change on retry. Keep the originals;
    // compare the caller's title, content and placement before acknowledging.
    try {
      const saved = await readQueued(data.id);
      if (!saved || saved.title !== data.title || saved.spaceId !== data.spaceId ||
        saved.extension !== data.extension || saved.sha256 !== data.sha256) return 'conflict';
    } catch { return 'conflict'; }
    const ackPath = join(target, 'PUBLISHED.json');
    try {
      const ack = JSON.parse((await readRegular(ackPath, 8192, true, true)).toString('utf8'));
      if (ack && Object.keys(ack).length === 3 && ack.id === data.id && ack.sha256 === data.sha256 && ack.status === 'published') return 'published';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Confirm absence without following a dangling link or hiding a read error.
        try { await lstat(ackPath); }
        catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return 'queued'; }
      }
    }
    return 'unconfirmed';
  };
  return { deliver, readQueued };
}

function deliverReport(snapshot: Snapshot, adapters: ReportAdapters): Promise<'queued' | 'published'>;
function deliverReport(snapshot: Snapshot, adapters: ReportAdapters, automatic: true): Promise<'queued' | 'published' | undefined>;
async function deliverReport(snapshot: Snapshot, adapters: ReportAdapters, automatic = false) {
  let result: Awaited<ReturnType<NonNullable<ReportAdapters['deliver']>>> = 'unavailable';
  try { result = await adapters.deliver!(snapshot); }
  catch { /* Adapter errors can contain private addresses. */ }
  if (automatic && result === 'disabled') return;
  if (result === 'published' || result === 'queued') return result;
  if (result === 'conflict') throw new Error('Remote report ID conflict. The existing snapshot was not replaced.');
  if (result === 'unconfirmed') throw new Error(`Remote report ${snapshot.id} delivery unconfirmed. Check PUBLISHED.json and the receiver; no files were replaced.`);
  throw new Error('Remote report delivery unavailable. Check the delivery adapter and try again.');
}

export interface StatusFile {
  sessionId: string;
  publicationId: string;
  version: number;
  publishedAt: string;
  text: string;
}

/** Retry by publication, not by the call which asked for a refresh. */
export async function postStatusFile(file: StatusFile, session: Pick<ReportSession, 'root' | 'remote' | 'agent' | 'accent' | 'owner' | 'space'>,
  adapters: ReportAdapters): Promise<void> {
  const bytes = Buffer.from(file.text);
  if (bytes.length > MAX_BYTES) throw new Error(fileError('.txt'));
  const id = digest(JSON.stringify(['ledger-status', file.sessionId, file.publicationId]));
  const data: RecordData = { id, title: `Ledger status v${file.version}`, extension: '.txt',
    agent: label(session.agent) ? session.agent.trim() : 'Pi', createdAt: Date.parse(file.publishedAt),
    sha256: digest(bytes), spaceId: null };
  if (session.remote) {
    const owner = session.owner?.sessionId === file.sessionId ? reportOwner(session.owner) : undefined;
    await deliverReport(owner ? { ...data, ...owner, bytes } : { ...data, bytes }, adapters, true);
    return;
  }
  const root = join(session.root, 'reports');
  if (await record(root, id)) return;
  const space = await session.space().catch(() => null);
  await publish(root, { ...data, spaceId: label(space) ? space : null,
    localAuthor: { sessionId: file.sessionId, accent: session.accent } }, bytes);
}

export async function postReport(args: SpiderArgs, session: ReportSession, adapters: ReportAdapters = {}): Promise<{ id: string; status?: 'queued' | 'published' }> {
  if (args.op !== 'post' || !label(args.title) || typeof args.path !== 'string' || args.cwd !== undefined || args.on !== undefined) {
    throw new Error('Use report post with a one-line title and a path in the current session.');
  }
  if (!session.sessionId || !session.toolCallId || !isAbsolute(session.cwd)) throw new Error('Report publishing requires a native session and tool call.');
  const file = resolve(session.cwd, args.path.replace(/^@/, ''));
  const extension = extname(file).toLowerCase();
  if (!supported(extension)) throw new Error('Reports support .md, .txt, .html and .htm files.');
  const id = digest(JSON.stringify([session.sessionId, session.toolCallId]));
  const root = join(session.root, 'reports');
  if (session.remote && !adapters.deliver) throw new Error('Remote report delivery unavailable. Install a report delivery adapter.');
  if (!session.remote) {
    try { if (await record(root, id)) return { id }; }
    catch { throw new Error('Could not read the report catalog.'); }
  }
  const agent = label(session.agent) ? session.agent.trim() : 'Pi';
  let saved: Snapshot | undefined;
  let bytes: Buffer;
  try { bytes = await readRegular(file, byteLimit(extension)); }
  catch (error) {
    // An already queued snapshot outlives its source. Other read failures are
    // not retries: they could hide an altered or unsafe source file.
    if (session.remote && (error as NodeJS.ErrnoException).code === 'ENOENT' && adapters.readQueued) {
      try { saved = await adapters.readQueued(id); } catch { /* Keep paths private. */ }
    }
    if (!saved) throw new Error(fileError(extension));
    if (saved.title !== args.title.trim() || saved.extension !== extension || saved.spaceId !== null) {
      throw new Error('Remote report ID conflict. The existing snapshot was not replaced.');
    }
    bytes = saved.bytes;
  }
  const invalid = contentError(extension, bytes);
  if (invalid) throw new Error(invalid);
  if (saved) return { id, status: await deliverReport(saved, adapters) };
  let space: string | null = null;
  // Remote Herdr spaces are not hub spaces; a lookup could also contact a peer.
  if (!session.remote) {
    try { space = await session.space(); } catch { /* No placement: show only under All. */ }
  }
  const data: RecordData = { id, title: args.title.trim(), agent,
    spaceId: label(space) ? space : null, createdAt: Date.now(), extension, sha256: digest(bytes) };
  if (session.remote) {
    const owner = session.owner?.sessionId === session.sessionId ? reportOwner(session.owner) : undefined;
    const snapshot: Snapshot = owner ? { ...data, ...owner, bytes } : { ...data, bytes };
    return { id, status: await deliverReport(snapshot, adapters) };
  }
  try { await publish(root, { ...data, localAuthor: { sessionId: session.sessionId, accent: session.accent } }, bytes); }
  catch { throw new Error('Could not save the report snapshot. Check the private catalog permissions.'); }
  return { id };
}

export async function executeReportPost(args: SpiderArgs, session: ReportSession, adapters: ReportAdapters = {}): Promise<{
  text: string;
  details: Awaited<ReturnType<typeof postReport>>;
}> {
  const result = await postReport(args, session, adapters);
  return { text: `${result.status === 'queued' ? 'Queued' : 'Published'} report ${result.id}.`, details: result };
}

async function remoteReport(root: string, data: RecordData): Promise<RemoteReport | undefined> {
  const owner = reportOwner(data);
  if (!owner || data.spaceId !== null) return;
  const bytes = await readRegular(join(root, data.id, 'origin.json'), 8192, true);
  const origin = JSON.parse(bytes.toString('utf8'));
  if (origin?.id === data.id && origin.sha256 === data.sha256 && validToken(origin.coreId) && Object.keys(origin).length === 3) {
    return { id: data.id, coreId: origin.coreId, ...owner };
  }
}

export function reportCatalog(globalRoot: string, openText: (file: string) => Promise<void>, adapters: ReportAdapters = {}): NonNullable<HerdrCliPorts['reports']> {
  const root = join(globalRoot, 'reports');
  return {
    async list() {
      if (!await directory(root)) return [];
      const rows: ReportSummary[] = [];
      const remote = new Map<string, RemoteReport>();
      for (const id of await readdir(root)) {
        const data = await record(root, id).catch(() => undefined);
        if (!data) continue;
        const { title, agent, createdAt, extension } = data;
        let spaceId = data.spaceId, sessionId: string | undefined, accent: string | undefined;
        if ('sessionId' in data || 'generation' in data) {
          spaceId = null;
          const report = await remoteReport(root, data).catch(() => undefined);
          if (report) { remote.set(id, report); sessionId = report.sessionId; }
        } else if (spaceId !== null || data.localAuthor) {
          // A collector origin marks a remote snapshot even without owner evidence.
          const local = await lstat(join(root, id, 'origin.json')).then(() => false, error => error.code === 'ENOENT');
          if (!local) spaceId = null;
          else if (label(data.localAuthor?.sessionId)) {
            sessionId = data.localAuthor.sessionId;
            const saved = data.localAuthor.accent;
            if (typeof saved === 'string' && /^#[0-9a-f]{6}$/i.test(saved)) accent = saved;
          }
        }
        const unread = !await directory(join(root, id, 'read')).catch(() => false);
        rows.push({ id, title, agent, spaceId, createdAt, unread, app: extension === '.md' || extension === '.txt' ? 'Zed' : 'Firefox',
          ...(sessionId && { sessionId }), ...(accent && { accent }) });
      }
      if (remote.size && adapters.resolveSpaces) {
        try {
          const spaces = await adapters.resolveSpaces([...remote.values()]);
          for (const row of rows) {
            const space = spaces.get(row.id);
            if (remote.has(row.id) && label(space)) row.spaceId = space;
          }
        } catch { /* Missing local evidence leaves remote reports under All. */ }
      }
      return rows.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    },
    async open(id) {
      const data = await record(root, id);
      if (!data) throw new Error('Unknown report');
      const file = join(root, id, `report${data.extension}`);
      if (digest(await readRegular(file, MAX_BYTES)) !== data.sha256) throw new Error('Report snapshot changed');
      if (data.extension === '.md' || data.extension === '.txt') await openText(file);
      else {
        try {
          if (await adapters.openPreview?.({ id, sha256: data.sha256 }) !== 'opened') return 'preview-unavailable';
        } catch { return 'preview-unavailable'; }
      }
      await mkdir(join(root, id, 'read'), { recursive: true, mode: 0o700 });
      return 'opened';
    },
  };
}
