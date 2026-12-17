// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runHerdrCli } from '@spider/herdr/setup/cli';
import { postReport, reportCatalog, type ReportAdapters } from '../reports.js';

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
  expect(row).toEqual({ id, title: args.title, agent: 'Writer', spaceId: 'space-id', createdAt: expect.any(Number), unread: true, app: 'Zed' });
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
  const { id } = await postReport(args, session, { deliver });
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ id, bytes: Buffer.from('private text'), extension: '.md' }));
  expect(JSON.parse((await cli(['list'])).out)).toEqual([]);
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
