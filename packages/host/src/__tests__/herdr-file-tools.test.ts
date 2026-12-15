import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { CoreId, HcArgvClient, HerdrConfig, MachineSummary, Owner } from '@spider/herdr';
import { HerdrError } from '@spider/herdr/client/parse';
import { createRemoteFileTool, type RemoteFileRequest, type RemoteFileTool } from '../herdr/file-tools.js';
import { testScratchPath } from './testutil.js';

const destination = 'workbench.invalid';
const alias = 'workbench';
const localCore = 'owner-core' as CoreId;
const remoteCore = 'workbench-core' as CoreId;
const machinesFor = (state: MachineSummary['state'] = 'connected', id = remoteCore): MachineSummary[] => [
  { id, name: destination as MachineSummary['name'], aliases: ['other-alias'], state, sessionNamespace: 'fixture', runtime: null },
];
const argvClient = vi.hoisted(() => ({ exec: vi.fn<HcArgvClient['exec']>() }));
vi.mock('../../../herdr/src/client/argv-client.js', () => ({ createArgvClient: () => argvClient }));

function fixture() {
  const root = mkdtempSync(testScratchPath('remote-program-'));
  argvClient.exec.mockReset();
  onTestFinished(() => { argvClient.exec.mockReset(); rmSync(root, { recursive: true, force: true }); });
  const path = join(root, 'sample.txt');
  const machines = vi.fn(async () => machinesFor());
  const config = { core: { binary: 'fixture-only' }, machines: [
    { name: destination, aliases: [alias], nodePath: process.execPath, runtime: { cwd: null, directory: root, commands: {} } },
  ] } as unknown as HerdrConfig;
  const owner = { terminal: { coreId: localCore } } as Owner;
  const env = {};
  let active = true, dropReply = false;
  argvClient.exec.mockImplementation(async (on, argv, options) => {
    expect(on).toBe(remoteCore);
    // No ambient executable, credential, socket, or path can be used by this fake transport.
    expect(argv).toHaveLength(3);
    expect(argv.slice(0, 2)).toEqual([process.execPath, '-e']);
    const input = JSON.parse(options.stdin!.toString()) as RemoteFileRequest;
    const childPath = relative(root, input.path);
    expect(childPath).not.toMatch(/^\.\.(?:\/|$)/);
    expect(argv[2]).not.toContain(root);
    const reply = spawnSync(argv[0], argv.slice(1), { input: options.stdin, cwd: root, env: {}, maxBuffer: options.maxBytes, timeout: options.timeoutMs });
    expect(reply.error).toBeUndefined();
    expect(reply.stderr.toString()).toBe('');
    expect(reply.status).toBe(0);
    options.onStdinHandoff?.();
    if (dropReply) throw new HerdrError('cli-aborted', 'Cancelled after the request was sent');
    return reply.stdout;
  });
  const invoke = createRemoteFileTool(() => active ? { hc: { machines }, config, owner, env } : undefined, async () => undefined);
  return { root, path, invoke, machines, retire: () => { active = false; }, dropReply: () => { dropReply = true; }, exec: argvClient.exec };
}

const text = (r: Awaited<ReturnType<RemoteFileTool>>) => r.content.find(block => block.type === 'text')?.text;

it('reads a UTF-8 line range from the selected machine with one file request', async () => {
  const f = fixture();
  writeFileSync(f.path, 'first\nnaïve 🍐\nlast');
  const result = await f.invoke(alias, { op: 'read', path: f.path, offset: 2, limit: 1 });
  expect(result.isError).not.toBe(true);
  expect(result.details.on).toBe(destination);
  expect(text(result)).toContain(`${destination}:${f.path}`);
  expect(text(result)).toContain('naïve 🍐');
  expect(text(result)).not.toContain('first');
  expect(text(result)).not.toContain('last');
  expect(text(result)).toMatch(/offset=3/);
  expect(result.structuredContent).toBe(text(result));
  expect(f.machines).toHaveBeenCalledTimes(1);
  expect(f.exec).toHaveBeenCalledTimes(1);
});

it('truncates a remote read by line count and gives a continuation offset', async () => {
  const f = fixture();
  writeFileSync(f.path, 'row\n'.repeat(2000) + 'last');
  const result = await f.invoke(destination, { op: 'read', path: f.path });
  expect(result.details.truncation).toMatchObject({ truncated: true, truncatedBy: 'lines', outputLines: 2000, totalLines: 2001 });
  expect(text(result)).toMatch(/offset=2001/);
  expect(text(result)).not.toContain('last');
});

it('does not split a UTF-8 line at the remote byte limit', async () => {
  const f = fixture();
  writeFileSync(f.path, 'start\n' + 'é'.repeat(25_600) + '\nend');
  const result = await f.invoke(destination, { op: 'read', path: f.path });
  expect(result.details.truncation).toMatchObject({ truncated: true, truncatedBy: 'bytes', outputLines: 1 });
  expect(text(result)).toMatch(/start[\s\S]*offset=2/);
  expect(text(result)).not.toContain('é');
  const longLine = await f.invoke(destination, { op: 'read', path: f.path, offset: 2 });
  expect(longLine.details.truncation).toMatchObject({ firstLineExceedsLimit: false, outputLines: 1 });
  expect(text(longLine)).toMatch(/é+\n\n\[[^\n]+offset=3/);
  expect(text(longLine)).not.toContain('�');
  writeFileSync(f.path, 'é'.repeat(25_601) + '\nend');
  const oversizedLine = await f.invoke(destination, { op: 'read', path: f.path });
  expect(oversizedLine.details.truncation).toMatchObject({ firstLineExceedsLimit: true, outputLines: 0 });
  expect(text(oversizedLine)).toMatch(/Line 1 .* exceeds .* limit.*offset=2/);
});

it('returns small supported images as attachments and not decoded text', async () => {
  const f = fixture();
  const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  writeFileSync(f.path, Buffer.from(gif, 'base64'));
  const result = await f.invoke(destination, { op: 'read', path: f.path });
  expect(text(result)).toContain(destination);
  expect(result.content).toContainEqual({ type: 'image', data: gif, mimeType: 'image/gif' });
});

it('creates directories and overwrites a regular file without changing its mode', async () => {
  const f = fixture();
  const path = join(f.root, 'nested', 'space and quote\'s.txt');
  const content = '“opaque data”\n$price & value';
  const created = await f.invoke(alias, { op: 'write', path, content });
  expect(created.isError).not.toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(content);
  expect(created.details.lines).toEqual({ added: 2, removed: 0 });
  chmodSync(path, 0o640);
  const overwritten = await f.invoke(alias, { op: 'write', path, content: 'replacement' });
  expect(overwritten.details.lines).toEqual({ added: 1, removed: 2 });
  expect(readFileSync(path, 'utf8')).toBe('replacement');
  expect(statSync(path).mode & 0o777).toBe(0o640);
  expect(f.exec).toHaveBeenCalledTimes(2);
  expect(f.exec.mock.calls[0][1]).toEqual(f.exec.mock.calls[1][1]);
  expect(JSON.parse(f.exec.mock.calls[0][2].stdin!.toString())).toEqual({ op: 'write', path, content });
  expect(f.exec.mock.calls[0][1][2]).not.toContain(content);
});

it('sends exact edit blocks once and returns only a localized diff', async () => {
  const f = fixture();
  writeFileSync(f.path, '\uFEFFunchanged-preamble\r\nmore original context\r\nword: old\r\nrepeat? no\r\n\nword: blue\nunchanged-tail');
  const edits = [{ oldText: 'old', newText: 'new' }, { oldText: 'blue', newText: 'green' }];
  const result = await f.invoke(alias, { op: 'edit', path: f.path, edits });
  expect(result.isError).not.toBe(true);
  expect(result.details.diff).toMatch(/-\s*3 word: old\n\+\s*3 word: new/);
  expect(result.details.diff).toMatch(/-\s*6 word: blue\n\+\s*6 word: green/);
  expect(result.details.diff).not.toContain('unchanged-preamble');
  expect(result.details.diff).not.toContain('unchanged-tail');
  expect(readFileSync(f.path, 'utf8')).toBe('\uFEFFunchanged-preamble\r\nmore original context\r\nword: new\r\nrepeat? no\r\n\nword: green\nunchanged-tail');
  expect(f.exec).toHaveBeenCalledTimes(1);
  expect(JSON.parse(f.exec.mock.calls[0][2].stdin!.toString())).toEqual({ op: 'edit', path: f.path, edits });
});

it.each([
  ['missing', 'not present'], ['ambiguous', 'repeated'], ['overlap', 'start and end'],
])('rejects %s matches without saving earlier replacements', async (reason, oldText) => {
  const f = fixture();
  const original = 'start and end\nrepeated\nrepeated';
  writeFileSync(f.path, original);
  const result = await f.invoke(alias, { op: 'edit', path: f.path, edits: [{ oldText: 'start', newText: 'first' }, { oldText, newText: 'second' }] });
  expect(result.isError).toBe(true);
  expect(text(result)).toContain(reason);
  expect(readFileSync(f.path, 'utf8')).toBe(original);
});

it('accepts a small exact edit of a long line without sending the line back for a preview', async () => {
  const f = fixture();
  const line = 'a'.repeat(16 * 1024) + 'old';
  writeFileSync(f.path, line);
  const result = await f.invoke(alias, { op: 'edit', path: f.path, edits: [{ oldText: 'old', newText: 'new' }] });
  expect(result.isError).not.toBe(true);
  expect(result.details.diff).toBeUndefined();
  expect(text(result)).toMatch(/diff exceeds the preview limit/i);
  expect(text(result)).not.toContain(line);
  expect(readFileSync(f.path, 'utf8')).toBe(line.replace('old', 'new'));
  expect(f.exec).toHaveBeenCalledTimes(1);
});

it('fails closed on invalid, unknown, disconnected or local targets, and on pre-cancellation', async () => {
  const f = fixture();
  const request = { op: 'write', path: f.path, content: 'no' } as const;
  const invalid: [unknown, RemoteFileRequest, RegExp][] = [
    [' workbench ', request, /valid.*machine/i],
    [42, request, /valid.*machine/i],
    [alias, { ...request, path: 'relative.txt' }, /absolute/i],
    ['other.invalid', request, /not configured/i],
  ];
  for (const [on, args, message] of invalid) expect(text(await f.invoke(on, args))).toMatch(message);
  f.machines.mockResolvedValueOnce(machinesFor('disconnected'));
  expect(text(await f.invoke(alias, request))).toMatch(/not connected/i);
  f.machines.mockResolvedValueOnce(machinesFor('connected', localCore));
  expect(text(await f.invoke(alias, request))).toMatch(/local core/i);
  const [selected] = machinesFor();
  f.machines.mockResolvedValueOnce([selected, { ...selected, id: 'other-core' as CoreId, name: 'workbench-core' as MachineSummary['name'] }]);
  expect(text(await f.invoke(alias, request))).toMatch(/ambiguous/i);
  expect(text(await f.invoke(alias, request, AbortSignal.abort()))).toMatch(/cancelled before/i);
  expect(f.exec).not.toHaveBeenCalled();
  expect(existsSync(f.path)).toBe(false);
});

it('refuses dispatch when the session is retired during machine resolution', async () => {
  const f = fixture();
  f.machines.mockImplementationOnce(async () => { f.retire(); return machinesFor(); });
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'must not run' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/session changed before/i);
  expect(f.exec).not.toHaveBeenCalled();
  expect(existsSync(f.path)).toBe(false);
});

it('refuses oversized input, oversized files, binary text, directories and final symlinks', async () => {
  const f = fixture();
  expect(text(await f.invoke(alias, { op: 'write', path: f.path, content: 'x'.repeat(256 * 1024) }))).toMatch(/request.*large/i);
  expect(f.exec).not.toHaveBeenCalled();
  writeFileSync(f.path, 'a');
  truncateSync(f.path, 8 * 1024 * 1024 + 1);
  expect(text(await f.invoke(alias, { op: 'read', path: f.path }))).toMatch(/file.*large/i);
  writeFileSync(f.path, Buffer.from([0, 255]));
  expect(text(await f.invoke(alias, { op: 'read', path: f.path }))).toMatch(/UTF-8 text/i);
  expect(text(await f.invoke(alias, { op: 'edit', path: f.path, edits: [{ oldText: 'a', newText: 'b' }] }))).toMatch(/UTF-8 text/i);
  const link = join(f.root, 'link');
  symlinkSync(f.path, link);
  expect(text(await f.invoke(alias, { op: 'write', path: link, content: 'overwrite' }))).toMatch(/regular file/i);
  expect(text(await f.invoke(alias, { op: 'read', path: dirname(link) }))).toMatch(/regular file/i);
  expect(readFileSync(f.path)).toEqual(Buffer.from([0, 255]));
});

it('does not queue a second mutation for the same file addressed by another alias', async () => {
  const f = fixture();
  let started!: () => void, finish!: (bytes: Buffer) => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const reply = new Promise<Buffer>(resolve => { finish = resolve; });
  f.exec.mockImplementationOnce(async (_on, _argv, options) => {
    options.onStdinHandoff?.();
    started();
    return reply;
  });
  const request = { op: 'write', path: f.path, content: 'first' } as const;
  const first = f.invoke(alias, request);
  try {
    await Promise.race([ready, first.then(() => { throw new Error('First request did not reach Herdr'); })]);
    const refused = await f.invoke(destination, { ...request, content: 'second' });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/already in progress/i);
    expect(f.exec).toHaveBeenCalledTimes(1);
  } finally {
    finish(Buffer.from('{"kind":"write","added":1,"removed":0}'));
    await first;
  }
});

it('does not report an unknown mutation when cancelled before the CLI receives stdin', async () => {
  const f = fixture();
  f.exec.mockRejectedValueOnce(new HerdrError('cli-aborted', 'Cancelled during preflight'));
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'not sent' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/cancelled before/i);
  expect(result.details.outcome).toBeUndefined();
  expect(existsSync(f.path)).toBe(false);
  expect(f.exec).toHaveBeenCalledTimes(1);
});

it('reports a lost mutation reply as unknown and never retries it', async () => {
  const f = fixture();
  f.dropReply();
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'sent once' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/cancelled[\s\S]*unknown[\s\S]*read/i);
  expect(result.details).toMatchObject({ on: destination, outcome: 'unknown' });
  expect(readFileSync(f.path, 'utf8')).toBe('sent once');
  expect(f.exec).toHaveBeenCalledTimes(1);
});
