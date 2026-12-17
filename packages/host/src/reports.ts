// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import type { HerdrCliPorts, ReportSummary } from '@spider/herdr/setup/cli';
import type { SpiderArgs } from './dispatch.js';

type Extension = '.md' | '.txt' | '.html' | '.htm';
type RecordData = Omit<ReportSummary, 'app' | 'unread'> & { extension: Extension; sha256: string };
export interface ReportAdapters {
  /** Acknowledge only after durable, idempotent publication on the receiving host. */
  deliver?(snapshot: RecordData & { bytes: Buffer }): Promise<'published' | 'unavailable'>;
  /** Local only. Verify the binding and expiry, then launch Firefox. Never return an address. */
  openPreview?(key: { id: string; sha256: string }): Promise<'opened' | 'unavailable'>;
}

interface ReportSession {
  root: string;
  sessionId: string;
  toolCallId?: string;
  cwd: string;
  agent?: string;
  remote: boolean;
  space(): Promise<string | null>;
}

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const supported = (ext: unknown): ext is Extension => ext === '.md' || ext === '.txt' || ext === '.html' || ext === '.htm';
const label = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 200 &&
  !/[\x00-\x1f\x7f-\x9f\u2028\u2029]|:\/\//.test(value);

async function readRegular(file: string, limit: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid report file');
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

async function record(root: string, id: string): Promise<RecordData | undefined> {
  if (!validId(id) || !await directory(root) || !await directory(join(root, id))) return;
  const data = JSON.parse((await readRegular(join(root, id, 'metadata.json'), 8192)).toString('utf8'));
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

export async function postReport(args: SpiderArgs, session: ReportSession, adapters: ReportAdapters = {}): Promise<{ id: string }> {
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
  const html = extension === '.html' || extension === '.htm';
  const bytes = await readRegular(file, html ? MAX_HTML_BYTES : MAX_BYTES).catch(() => {
    throw new Error(html ? 'Choose a regular, readable HTML report file of at most 2 MiB.'
      : 'Choose a regular, readable report file of at most 8 MiB.');
  });
  if (html && !isUtf8(bytes)) throw new Error('HTML reports must be encoded as valid UTF-8.');
  let space: string | null = null;
  try { space = await session.space(); } catch { /* No placement: show only under All. */ }
  const data: RecordData = { id, title: args.title.trim(), agent: label(session.agent) ? session.agent.trim() : 'Pi',
    spaceId: label(space) ? space : null, createdAt: Date.now(), extension, sha256: digest(bytes) };
  if (session.remote) {
    try {
      if (await adapters.deliver?.({ ...data, bytes }) === 'published') return { id };
    } catch { /* Adapter errors can contain private addresses. */ }
    throw new Error('Remote report delivery unavailable. Check the delivery adapter and try again.');
  }
  try { await publish(root, data, bytes); }
  catch { throw new Error('Could not save the report snapshot. Check the private catalog permissions.'); }
  return { id };
}

export function reportCatalog(globalRoot: string, openText: (file: string) => Promise<void>, adapters: ReportAdapters = {}): NonNullable<HerdrCliPorts['reports']> {
  const root = join(globalRoot, 'reports');
  return {
    async list() {
      if (!await directory(root)) return [];
      const rows: ReportSummary[] = [];
      for (const id of await readdir(root)) {
        const data = await record(root, id).catch(() => undefined);
        if (!data) continue;
        const { title, agent, spaceId, createdAt, extension } = data;
        const unread = !await directory(join(root, id, 'read'));
        rows.push({ id, title, agent, spaceId, createdAt, unread, app: extension === '.md' || extension === '.txt' ? 'Zed' : 'Firefox' });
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
