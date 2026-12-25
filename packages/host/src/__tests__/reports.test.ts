// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { dispatch, type ActionCtx, type ActionHandler } from '../dispatch.js';
import { SPIDER_PARAMETERS } from '../extension.js';
import { runHerdrCli } from '@spider/herdr/setup/cli';
import { createProductionHerdrCliPorts } from '../herdr/ports.js';
import { postReport, postStatusFile, reportCatalog, type ReportAdapters } from '../reports.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'reports-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'notes.md');
  writeFileSync(source, 'private text');
  const args = { action: 'report', op: 'post', title: 'Build notes', path: 'notes.md' } as const;
  const session = { root, cwd: root, sessionId: 'session', toolCallId: 'call', agent: 'Writer', remote: false,
    space: async (): Promise<string | null> => 'space-id' };
  const launch = vi.fn(async (_file: string) => {});
  async function cli(argv: string[], adapters: ReportAdapters = {}) {
    let out = '', err = '';
    const unused = async (): Promise<never> => { throw new Error('unexpected setup'); };
    const code = await runHerdrCli(['reports', ...argv], {
      reports: reportCatalog(root, launch, adapters), request: unused, doctorParts: unused, setupParts: unused,
      stdout: text => { out += text; }, stderr: text => { err += text; },
    });
    return { code, out, err };
  }
  return { root, source, args, session, launch, cli };
}

it('lists only session metadata and opens the original private snapshot after restart', async () => {
  const { args, session, source, launch, cli } = fixture();
  expect(await cli(['list'])).toEqual({ code: 0, out: '[]\n', err: '' });
  const { id } = await postReport({ ...args, agent: 'Other', spaceId: 'fake' }, session);
  unlinkSync(source);
  expect(await postReport(args, session)).toMatchObject({ id });
  const [row] = JSON.parse((await cli(['list'])).out);
  expect(row).toEqual({ id, title: args.title, agent: 'Writer', sessionId: 'session', spaceId: 'space-id', createdAt: expect.any(Number), unread: true, app: 'Zed' });
  expect(row.createdAt).toBeGreaterThan(1_000_000_000_000);
  expect(launch).not.toHaveBeenCalled();
  launch.mockRejectedValueOnce(new Error('private failure'));
  const failed = await cli(['open', id]);
  expect(failed.code).not.toBe(0);
  expect(failed.err).not.toContain('private');
  expect(JSON.parse((await cli(['list'])).out)).toEqual([row]);
  expect(await cli(['open', id])).toEqual({ code: 0, out: '', err: '' });
  const snapshot = launch.mock.calls[1]![0];
  expect(readFileSync(snapshot, 'utf8')).toBe('private text');
  expect(statSync(snapshot).mode & 0o077).toBe(0);
  expect(JSON.parse((await cli(['list'])).out)).toEqual([{ ...row, unread: false }]);
});

it('lists the original local accent after file and status report retries', async () => {
  const { args, session, cli } = fixture();
  const author = { ...session, accent: '#8b2020' };
  const file = { sessionId: session.sessionId, publicationId: 'publication', version: 1, publishedAt: '2026-01-02T00:00:00Z', text: 'Status' };
  const { id } = await postReport(args, author);
  await postStatusFile(file, author, {});
  await postReport(args, { ...author, accent: '#bd93f9' });
  await postStatusFile(file, { ...author, accent: '#bd93f9' }, {});
  const result = await cli(['list']);
  expect(result.code).toBe(0);
  const rows = JSON.parse(result.out);
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, sessionId: session.sessionId, accent: '#8b2020' }),
    expect.objectContaining({ title: 'Ledger status v1', sessionId: session.sessionId, accent: '#8b2020' }),
  ]));
});

it('keeps the catalog available when one report has an invalid read marker', async () => {
  const { args, session, cli, root } = fixture();
  const { id } = await postReport(args, session);
  const other = await postReport(args, { ...session, toolCallId: 'other' });
  expect((await cli(['open', other.id])).code).toBe(0);
  writeFileSync(join(root, 'reports', id, 'read'), 'invalid');
  const result = await cli(['list']);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, unread: true }),
    expect.objectContaining({ id: other.id, unread: false }),
  ]));
});

it('deduplicates racing calls without conflating sessions and falls back to All', async () => {
  const { args, session, cli } = fixture();
  session.space = async () => { throw new Error('unplaced'); };
  const [a, b, c] = await Promise.all([postReport(args, session), postReport(args, session),
    postReport(args, { ...session, sessionId: 'another' })]);
  expect(a.id).toBe(b.id);
  expect(a.id).not.toBe(c.id);
  expect(JSON.parse((await cli(['list'])).out)).toEqual([expect.objectContaining({ spaceId: null }), expect.objectContaining({ spaceId: null })]);
});

it.each(['html', 'htm'])('opens %s only through an explicit confirmed preview', async ext => {
  const { root, args, session, cli, launch } = fixture();
  const path = `page.${ext}`;
  writeFileSync(join(root, path), '<p>test</p>');
  const openPreview = vi.fn<NonNullable<ReportAdapters['openPreview']>>().mockResolvedValueOnce('unavailable')
    .mockRejectedValueOnce(new Error('private address')).mockResolvedValueOnce('opened');
  const { id } = await postReport({ ...args, path }, session, { openPreview });
  const list = async () => JSON.parse((await cli(['list'], { openPreview })).out);
  expect(await list()).toMatchObject([{ app: 'Firefox', unread: true }]);
  expect(openPreview).not.toHaveBeenCalled();
  for (const adapter of [{}, { openPreview }, { openPreview }]) {
    const failed = await cli(['open', id], adapter);
    expect(failed.code).not.toBe(0);
    expect(failed.err).toMatch(/preview unavailable/i);
    expect(failed.err).not.toContain('private');
    expect(await list()).toMatchObject([{ unread: true }]);
  }
  expect((await cli(['open', id], { openPreview })).code).toBe(0);
  expect(openPreview).toHaveBeenCalledWith({ id, sha256: createHash('sha256').update('<p>test</p>').digest('hex') });
  expect(await list()).toMatchObject([{ unread: false }]);
  expect(launch).not.toHaveBeenCalled();
});

it('requires acknowledged remote delivery and never falls back to a local post', async () => {
  const { args, session, cli } = fixture();
  session.remote = true;
  await expect(postReport(args, session)).rejects.toThrow(/remote.*unavailable/i);
  const deliver = vi.fn<NonNullable<ReportAdapters['deliver']>>().mockResolvedValueOnce('unavailable').mockResolvedValueOnce('published');
  await expect(postReport(args, session, { deliver })).rejects.toThrow(/unavailable/i);
  const { id } = await postReport(args, { ...session, accent: '#8b2020' }, { deliver });
  expect(deliver).toHaveBeenCalledWith({ id, title: args.title, agent: 'Writer', spaceId: null, createdAt: expect.any(Number),
    bytes: Buffer.from('private text'), extension: '.md', sha256: createHash('sha256').update('private text').digest('hex') });
  expect(JSON.parse((await cli(['list'])).out)).toEqual([]);
});

it.each(['html', 'HTM'])('accepts UTF-8 %s at the 2 MiB boundary locally and remotely', async extension => {
  const { root, args, session, cli } = fixture();
  const path = `page.${extension}`;
  const bytes = Buffer.concat([Buffer.alloc(2 * 1024 * 1024 - 3, 0x61), Buffer.from('€')]);
  writeFileSync(join(root, path), bytes);
  const { id } = await postReport({ ...args, path }, session);
  expect(JSON.parse((await cli(['list'])).out)).toMatchObject([{ id, app: 'Firefox', unread: true }]);
  expect(readFileSync(join(root, 'reports', id, `report.${extension.toLowerCase()}`)).equals(bytes)).toBe(true);
  const deliver = vi.fn<NonNullable<ReportAdapters['deliver']>>().mockResolvedValue('published');
  await expect(postReport({ ...args, path }, { ...session, remote: true }, { deliver })).resolves.toEqual({ id, status: 'published' });
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(deliver.mock.calls[0]![0].id).toBe(id);
  expect(deliver.mock.calls[0]![0].bytes.equals(bytes)).toBe(true);
});

it.each([
  ['html', 'oversized'], ['HTM', 'oversized'],
  ['html', 'invalid byte'], ['HTM', 'invalid byte'],
  ['html', 'truncated sequence'], ['HTM', 'truncated sequence'],
])('rejects %s with %s before local or remote publication', async (extension, problem) => {
  const { root, args, session, cli } = fixture();
  const path = `page.${extension}`;
  const bytes = problem === 'oversized' ? Buffer.alloc(2 * 1024 * 1024 + 1, 0x61)
    : problem === 'invalid byte' ? Buffer.from([0xff]) : Buffer.from([0x61, 0xc3]);
  writeFileSync(join(root, path), bytes);
  const deliver = vi.fn<NonNullable<ReportAdapters['deliver']>>().mockResolvedValue('published');
  for (const remote of [false, true]) {
    await expect(postReport({ ...args, path }, { ...session, remote, toolCallId: `invalid-${remote}` }, { deliver }))
      .rejects.toThrow(problem === 'oversized' ? /HTML.*2 MiB/i : /HTML.*UTF-8/i);
  }
  expect(deliver).not.toHaveBeenCalled();
  expect(JSON.parse((await cli(['list'])).out)).toEqual([]);
});

it.each(['txt', 'md'])('keeps the 8 MiB boundary for %s files', async extension => {
  const { root, args, session, cli } = fixture();
  const path = `large.${extension}`;
  writeFileSync(join(root, path), Buffer.from([0xff]));
  truncateSync(join(root, path), 8 * 1024 * 1024);
  const { id } = await postReport({ ...args, path }, session);
  expect(JSON.parse((await cli(['list'])).out)).toMatchObject([{ id, app: 'Zed' }]);
  const deliver = vi.fn<NonNullable<ReportAdapters['deliver']>>().mockResolvedValue('published');
  await expect(postReport({ ...args, path }, { ...session, remote: true }, { deliver })).resolves.toEqual({ id, status: 'published' });
  expect(deliver.mock.calls[0]![0].bytes).toHaveLength(8 * 1024 * 1024);
  expect(deliver.mock.calls[0]![0].bytes[0]).toBe(0xff);
  truncateSync(join(root, path), 8 * 1024 * 1024 + 1);
  for (const remote of [false, true]) {
    await expect(postReport({ ...args, path }, { ...session, remote, toolCallId: 'over-limit' }, { deliver })).rejects.toThrow(/8 MiB/);
  }
  expect(deliver).toHaveBeenCalledTimes(1);
});

it('rejects invalid inputs, non-regular and oversized files and invalid open requests', async () => {
  const { args, session, source, root, cli, launch } = fixture();
  mkdirSync(join(root, 'folder.txt'));
  symlinkSync(source, join(root, 'link.txt'));
  writeFileSync(join(root, 'large.txt'), '');
  truncateSync(join(root, 'large.txt'), 64 * 1024 * 1024);
  for (const patch of [{ op: 'open' }, { title: ' ' }, { title: 'a\nb' }, { title: 'http://localhost' }, { cwd: root },
    { path: 'folder.txt' }, { path: 'file.js' }, { path: 'link.txt' }, { path: 'large.txt' }]) {
    await expect(postReport({ ...args, ...patch }, session)).rejects.toThrow();
  }
  for (const argv of [['open', '../notes.md'], ['open', 'a'.repeat(64)], ['list', 'extra'], ['open'], ['post']]) {
    expect((await cli(argv)).code).not.toBe(0);
  }
  expect(launch).not.toHaveBeenCalled();
  expect(JSON.parse((await cli(['list'])).out)).toEqual([]);
});

it('binds preview confirmation to the posted bytes in production CLI ports', async () => {
  const { root, args, session } = fixture();
  const path = 'page.html';
  writeFileSync(join(root, path), 'report');
  const openPreview = vi.fn<NonNullable<ReportAdapters['openPreview']>>().mockResolvedValue('opened');
  const ports = createProductionHerdrCliPorts(root, { SPIDER_GLOBAL_ROOT: root }, { openPreview });
  onTestFinished(() => ports.dispose());
  const { id } = await postReport({ ...args, path }, session);
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: true }]);
  expect(openPreview).not.toHaveBeenCalled();
  expect(await runHerdrCli(['reports', 'open', id], ports)).toBe(0);
  expect(openPreview).toHaveBeenCalledWith({ id, sha256: createHash('sha256').update('report').digest('hex') });
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: false }]);
});

it('refuses a changed snapshot and keeps the report unread', async () => {
  const { root, args, session, launch, cli } = fixture();
  writeFileSync(join(root, 'note.txt'), 'original');
  const { id } = await postReport({ ...args, path: 'note.txt' }, session);
  launch.mockRejectedValueOnce(new Error('not launched'));
  expect((await cli(['open', id])).code).not.toBe(0);
  writeFileSync(launch.mock.calls[0]![0], 'changed');
  expect((await cli(['open', id])).code).not.toBe(0);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(JSON.parse((await cli(['list'])).out)).toMatchObject([{ id, app: 'Zed', unread: true }]);
});

it('accepts the report post payload in Pi and dispatches with the native call identity', async () => {
  const { args, session, cli } = fixture();
  const tool = { name: 'spider', description: 'Reports', parameters: SPIDER_PARAMETERS } as unknown as Parameters<typeof validateToolArguments>[0];
  expect(validateToolArguments(tool, { type: 'toolCall', id: 'call', name: 'spider', arguments: args })).toEqual(args);
  const context = { sessionId: session.sessionId, cwd: session.cwd, toolCallId: session.toolCallId } as ActionCtx;
  const result = await dispatch(args, context, new Map<string, ActionHandler>([['report', (input, ctx) => postReport(input, { ...session, ...ctx })]]));
  expect(JSON.parse((await cli(['list'])).out)).toMatchObject([result]);
});

it('distinguishes a missing source from a remote failure without echoing private details', async () => {
  const { args, session, source } = fixture();
  const deliver = vi.fn<NonNullable<ReportAdapters['deliver']>>().mockRejectedValue(new Error('private details'));
  session.remote = true;
  await expect(postReport(args, session, { deliver })).rejects.toThrow(/^Remote report delivery unavailable\./);
  unlinkSync(source);
  await expect(postReport(args, session, { deliver })).rejects.toThrow(/readable/);
  expect(deliver).toHaveBeenCalledTimes(1);
});
