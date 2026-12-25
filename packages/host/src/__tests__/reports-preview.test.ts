// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createReportClient } from '../../../herdr/assets/mods/spider-reports/backend.js';
import { runHerdrCli } from '@spider/herdr/setup/cli';
import { createProductionHerdrCliPorts } from '../herdr/ports.js';
import { postReport, reportCatalog, type ReportAdapters } from '../reports.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'rpt-'));
  let server: Server | undefined;
  const sockets = new Set<Socket>();
  onTestFinished(async () => {
    vi.useRealTimers();
    for (const socket of sockets) socket.destroy();
    if (server?.listening) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  const session = { root, cwd: root, sessionId: 'session', toolCallId: 'call', agent: 'Writer', remote: false,
    space: async (): Promise<string | null> => 'studio' };
  async function post(name: string, contents: string, call: string, accent?: string) {
    writeFileSync(join(root, name), contents);
    return postReport({ action: 'report', op: 'post', title: name, path: name }, { ...session, toolCallId: call, accent });
  }
  async function listen(accept: (socket: Socket) => void) {
    server = createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      accept(socket);
    });
    await new Promise<void>((resolve, reject) => server!.once('error', reject).listen(join(root, 'reports-preview.sock'), resolve));
  }
  return { root, post, listen };
}

it('takes the actual Reports client through CLI parsing, catalog and adapters', async () => {
  const { root, post } = fixture();
  const text = await post('notes.md', 'text snapshot', 'text', '#8b2020');
  const html = await post('page.html', '<p>snapshot</p>', 'html');
  const launch = vi.fn(async (_file: string) => {});
  const openPreview = vi.fn<NonNullable<ReportAdapters['openPreview']>>()
    .mockResolvedValueOnce('unavailable').mockResolvedValueOnce('opened');
  const catalog = reportCatalog(root, launch, { openPreview });
  const commands: string[][] = [];
  const outputs: { code: number; stdout: string; stderr: string }[] = [];
  const unused = async (): Promise<never> => { throw new Error('unexpected setup'); };
  async function exec(node: string, argv: string[], options: { timeout: number }) {
    expect(node).toBe('/fixture/node');
    expect(argv[0]).toBe('/fixture/cli.mjs');
    expect(options).toEqual({ timeout: 15000 });
    commands.push(argv);
    let stdout = '', stderr = '';
    const code = await runHerdrCli(argv.slice(1), { reports: catalog, request: unused, doctorParts: unused, setupParts: unused,
      stdout: value => { stdout += value; }, stderr: value => { stderr += value; } });
    const result = { code, stdout, stderr }; outputs.push(result); return result;
  }
  const client = createReportClient({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', exec });
  const rows = await client.list();
  const byId = (id: string) => rows.find(row => row.id === id);
  expect(byId(text.id)).toEqual({ id: text.id, title: 'notes.md', agent: 'Writer', sessionId: 'session', accent: '#8b2020',
    spaceId: 'studio', createdAt: expect.any(Number), unread: true, app: 'Zed' });
  expect(byId(html.id)).toEqual({ id: html.id, title: 'page.html', agent: 'Writer', sessionId: 'session', spaceId: 'studio',
    createdAt: expect.any(Number), unread: true, app: 'Firefox' });
  expect(JSON.parse(outputs[0]!.stdout)).toEqual(rows);
  expect(openPreview).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  await client.open(text.id);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(readFileSync(launch.mock.calls[0]![0], 'utf8')).toBe('text snapshot');
  await expect(client.open(html.id)).rejects.toThrow('Report request failed');
  expect(outputs.at(-1)).toMatchObject({ code: 1, stdout: '', stderr: expect.stringMatching(/preview unavailable/i) });
  expect((await client.list()).find(row => row.id === html.id)?.unread).toBe(true);
  await client.open(html.id);
  expect(openPreview).toHaveBeenCalledWith({ id: html.id, sha256: createHash('sha256').update('<p>snapshot</p>').digest('hex') });
  expect((await client.list()).map(row => [row.id, row.unread])).toEqual(expect.arrayContaining([[text.id, false], [html.id, false]]));
  expect(commands).toContainEqual(['/fixture/cli.mjs', 'reports', 'open', html.id]);
  for (const args of [['reports', 'list', '--json'], ['reports', 'open'], ['reports', 'open', html.id, '--json']]) {
    expect((await exec('/fixture/node', ['/fixture/cli.mjs', ...args], { timeout: 15000 })).code).toBe(2);
  }
});

it('opens an HTML report over the local socket only after an explicit open', async () => {
  const { root, post, listen } = fixture();
  const { id } = await post('page.html', '<p>hello</p>', 'html');
  const requests: string[] = [];
  let connections = 0, closed!: () => void;
  const disconnected = new Promise<void>(resolve => { closed = resolve; });
  await listen(socket => {
    connections++;
    socket.on('close', closed);
    let data = '';
    socket.on('data', chunk => {
      data += chunk.toString('utf8');
      if (!data.includes('\n')) return;
      requests.push(data);
      socket.write('{"status":"ope');
      socket.write('ned"}\n');
    });
  });
  const ports = createProductionHerdrCliPorts(root, { SPIDER_GLOBAL_ROOT: root });
  onTestFinished(() => ports.dispose());
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: true, app: 'Firefox' }]);
  expect(connections).toBe(0);
  expect(requests).toEqual([]);
  expect(await ports.reports!.open(id)).toBe('opened');
  await disconnected;
  expect(connections).toBe(1);
  expect(requests).toEqual([JSON.stringify({ id, sha256: createHash('sha256').update('<p>hello</p>').digest('hex') }) + '\n']);
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: false }]);
});

it.each([
  ['unavailable', '{"status":"unavailable"}\n'],
  ['malformed', 'private response\n'],
  ['unknown status', '{"status":"private-url"}\n'],
  ['oversized response', 'x'.repeat(8192) + '\n'],
  ['extra response field', '{"status":"opened","address":"private"}\n'],
  ['end before newline', '{"status":"opened"}'],
])('keeps the report unread on %s without exposing the response', async (_label, reply) => {
  const { root, post, listen } = fixture();
  const { id } = await post('page.htm', 'html', 'html');
  await listen(socket => socket.once('data', () => socket.end(reply)));
  const ports = createProductionHerdrCliPorts(root, { SPIDER_GLOBAL_ROOT: root });
  onTestFinished(() => ports.dispose());
  let stdout = '', stderr = '';
  const code = await runHerdrCli(['reports', 'open', id], { ...ports,
    stdout: value => { stdout += value; }, stderr: value => { stderr += value; } });
  expect(code).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toMatch(/preview unavailable/i);
  expect(stderr).not.toContain('private');
  expect(stderr).not.toContain(root);
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: true }]);
});

it('keeps the report unread when the preview service is absent', async () => {
  const { root, post } = fixture();
  const { id } = await post('page.html', 'html', 'html');
  const ports = createProductionHerdrCliPorts(root, { SPIDER_GLOBAL_ROOT: root });
  onTestFinished(() => ports.dispose());
  expect(await ports.reports!.open(id)).toBe('preview-unavailable');
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: true }]);
});

it('opens a report when the service acknowledges at 10 seconds', async () => {
  const { root, post, listen } = fixture();
  const { id } = await post('page.html', 'html', 'html');
  let accepted!: () => void, closed!: () => void;
  const connected = new Promise<void>(resolve => { accepted = resolve; });
  const disconnected = new Promise<void>(resolve => { closed = resolve; });
  await listen(socket => {
    socket.on('close', closed);
    socket.once('data', () => {
      setTimeout(() => socket.write('{"status":"opened"}\n'), 10_000);
      accepted();
    });
  });
  const ports = createProductionHerdrCliPorts(root, { SPIDER_GLOBAL_ROOT: root });
  onTestFinished(() => ports.dispose());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const opening = ports.reports!.open(id);
  await connected;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await opening).toBe('opened');
  await disconnected;
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: false }]);
});

it('times out a silent service and closes its socket before the mod deadline', async () => {
  const { root, post, listen } = fixture();
  const { id } = await post('page.html', 'html', 'html');
  let accepted!: () => void, closed!: () => void;
  const connected = new Promise<void>(resolve => { accepted = resolve; });
  const disconnected = new Promise<void>(resolve => { closed = resolve; });
  await listen(socket => { socket.on('close', closed); socket.on('data', accepted); });
  const ports = createProductionHerdrCliPorts(root, { SPIDER_GLOBAL_ROOT: root });
  onTestFinished(() => ports.dispose());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let modDeadlineReached = false;
  const modDeadline = setTimeout(() => { modDeadlineReached = true; }, 15_000);
  const opening = ports.reports!.open(id);
  let settled = false;
  void opening.then(() => { settled = true; });
  await connected;
  await vi.advanceTimersByTimeAsync(11_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  expect(await opening).toBe('preview-unavailable');
  await disconnected;
  expect(modDeadlineReached).toBe(false);
  clearTimeout(modDeadline);
  expect(await ports.reports!.list()).toMatchObject([{ id, unread: true }]);
});
