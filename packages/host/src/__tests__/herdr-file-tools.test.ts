import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { resolveMachine } from '../herdr/machine.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { CoreId, HcArgvClient, HerdrConfig, MachineSummary, Owner } from '@spider/herdr';
import { HerdrError } from '@spider/herdr/client/parse';
import { createRemoteFileTool, type RemoteFileRequest, type RemoteFileTool } from '../herdr/file-tools.js';
import { testScratchPath } from './testutil.js';

const destination = 'workbench.invalid';
const alias = 'workbench.test';
const localCore = 'owner-core' as CoreId;
const remoteCore = 'workbench-core' as CoreId;
const machinesFor = (state: MachineSummary['state'] = 'connected', id = remoteCore): MachineSummary[] => [
  { id, name: destination as MachineSummary['name'], aliases: ['other-alias.invalid'], state, sessionNamespace: 'fixture', runtime: null },
];
const argvClient = vi.hoisted(() => ({ exec: vi.fn<HcArgvClient['exec']>() }));
vi.mock('../../../herdr/src/client/argv-client.js', () => ({ createArgvClient: () => argvClient }));

// Emulate fixed ACL checker replies on any CI host. The remote program still
// opens, edits, publishes and checks real files in the isolated fixture.
const fakeAclCheck = (
  state: 'none' | 'existing' | 'inherited' | 'parent-default' | 'unavailable' | 'missing',
  platform = process.platform,
  python: 'missing' | 'available' | 'error' | 'timeout' | 'warning' = 'missing',
  fsType = 0xef53,
) => `
Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
const child = require('node:child_process');
const fixtureFs = require('node:fs');
fixtureFs.statfsSync = () => ({ type: ${fsType} });
child.spawnSync = (file, args) => {
  const mode = ${JSON.stringify(state)};
  const path = args.at(-1);
  const tmp = require('node:path').basename(path).startsWith('.spider-file-');
  const acl = mode === 'existing' && !tmp || mode === 'inherited' && tmp;
  if (file === '/usr/bin/python3') {
    const python = ${JSON.stringify(python)};
    if (python === 'missing') return { status: null, error: { code: 'ENOENT' } };
    if (![6, 7].includes(args.length) || args.slice(0, 4).join(' ') !== '-I -S -B -c' ||
        !path.startsWith('./') || args[4].includes(path)) throw new Error('Invalid Python invocation');
    const stat = fixtureFs.lstatSync(path);
    const parentDefault = args[5] === 'system.posix_acl_default' && stat.isDirectory();
    if (!parentDefault && (!stat.isFile() || tmp && stat.size !== 0)) throw new Error('Probe must check the empty staged file');
    if (python === 'timeout') return { status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' }, stdout: '', stderr: '' };
    return { status: acl || parentDefault && mode === 'parent-default' || python === 'error' ? 1 : 0,
      stdout: '', stderr: python === 'warning' ? 'unexpected diagnostic' : '' };
  }
  if (file === '/usr/bin/getfacl') {
    if (mode === 'missing') return { status: null, error: { code: 'ENOENT' } };
    if (path === '-') return { status: 0, stdout: '', stderr: '' }; // Bare '-' selects stdin.
    const parentDefault = args[0].includes('d') && fixtureFs.lstatSync(path).isDirectory();
    const stdout = parentDefault && mode === 'parent-default' ? 'default:user::rwx\\ndefault:group::---\\ndefault:other::---\\n' : acl ? 'user:123:r--\\n' : '';
    return { status: mode === 'unavailable' ? 1 : 0, stdout, stderr: '' };
  }
  if (file === '/bin/ls') return { status: mode === 'unavailable' ? 1 : 0,
    stdout: acl ? '-rw-r-----@ 1 1 1 4 Dec 15 00:00 sample\\n 0: user:fixture allow read\\n' : '-rw-r----- 1 1 1 4 Dec 15 00:00 sample\\n', stderr: '' };
  throw new Error('Unexpected ACL checker');
};
`;

function fixture(acl: Parameters<typeof fakeAclCheck>[0] | 'real' = 'none', platform?: NodeJS.Platform,
  python?: Parameters<typeof fakeAclCheck>[2], fsType?: number) {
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
  const send = vi.fn();
  argvClient.exec.mockImplementation(async (on, argv, options) => {
    expect(on).toBe(remoteCore);
    // No ambient executable, credential, socket, or path can be used by this fake transport.
    expect(argv).toHaveLength(3);
    expect(argv.slice(0, 2)).toEqual([process.execPath, '-e']);
    const stdin = options.stdinForTimeout?.(10_000) ?? options.stdin!;
    const input = JSON.parse(stdin.toString()) as RemoteFileRequest;
    const childPath = relative(root, input.path);
    expect(childPath).not.toMatch(/^\.\.(?:\/|$)/);
    expect(argv[2]).not.toContain(root);
    send();
    const script = acl === 'real' ? argv[2] : fakeAclCheck(acl, platform, python, fsType) + argv[2];
    const reply = spawnSync(argv[0], ['-e', script], { input: stdin, cwd: root, env: {}, maxBuffer: options.maxBytes, timeout: options.timeoutMs });
    expect(reply.error).toBeUndefined();
    expect(reply.stderr.toString()).toBe('');
    expect(reply.status).toBe(0);
    options.onStdinHandoff?.();
    if (dropReply) throw new HerdrError('cli-aborted', 'Cancelled after the request was sent');
    return reply.stdout;
  });
  const invoke = createRemoteFileTool(() => active ? { hc: { machines }, config, owner, env } : undefined, async () => undefined);
  return { root, path, invoke, machines, config, send, retire: () => { active = false; }, dropReply: () => { dropReply = true; }, exec: argvClient.exec };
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
  expect(JSON.parse((f.exec.mock.calls[0][2].stdinForTimeout?.(10_000) ?? f.exec.mock.calls[0][2].stdin!).toString())).toEqual({ op: 'write', path, content });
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
  expect(JSON.parse((f.exec.mock.calls[0][2].stdinForTimeout?.(10_000) ?? f.exec.mock.calls[0][2].stdin!).toString())).toEqual({ op: 'edit', path: f.path, edits });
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


it.each([destination, alias, 'other-alias.invalid'])('refuses %s when it also identifies an unconfigured core', async on => {
  const f = fixture();
  const [selected] = machinesFor();
  f.machines.mockResolvedValue([selected, { ...selected, id: 'foreign-core' as CoreId,
    name: 'foreign.invalid' as MachineSummary['name'], aliases: [on.toUpperCase()], state: 'disconnected' }]);
  const result = await f.invoke(on, { op: 'write', path: f.path, content: 'must not run' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/ambiguous/i);
  expect(f.exec).not.toHaveBeenCalled();
  // Copy and exec still use the configured machine and name.
  expect(await resolveMachine({ machines: f.machines }, f.config.machines, on)).toMatchObject({
    machine: { name: destination }, on: destination,
  });
});

it('checks admission again when the last probe completes, before sending stdin', async () => {
  const f = fixture();
  const dispatch = f.exec.getMockImplementation()!;
  f.exec.mockImplementationOnce(async (...args) => {
    // The argv client awaits its liveness probe, then prepares stdin and sends.
    await Promise.resolve().then(f.retire);
    return dispatch(...args);
  });
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'must not run' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/session changed before/i);
  expect(result.details.outcome).toBeUndefined();
  expect(f.send).not.toHaveBeenCalled();
  expect(existsSync(f.path)).toBe(false);
});

it('reports a non-directory path component as a confirmed refusal', async () => {
  const f = fixture();
  writeFileSync(f.path, 'unchanged');
  const result = await f.invoke(alias, { op: 'write', path: join(f.path, 'child.txt'), content: 'not written' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/not a directory/i);
  expect(result.details.outcome).toBeUndefined();
  expect(readFileSync(f.path, 'utf8')).toBe('unchanged');
});

it.each([['ENOSPC', /no space/i], ['EDQUOT', /quota/i]])('reports a valid %s reply as a confirmed refusal', async (code, message) => {
  const f = fixture();
  f.exec.mockResolvedValueOnce(Buffer.from(JSON.stringify({ kind: 'error', code })));
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'not written' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(message);
  expect(result.details.outcome).toBeUndefined();
  expect(f.exec).toHaveBeenCalledTimes(1);
});

it('does not treat a malformed refusal as proof that no mutation happened', async () => {
  const f = fixture();
  f.exec.mockResolvedValueOnce(Buffer.from('{"kind":"error","code":"missing"}'));
  const result = await f.invoke(alias, { op: 'edit', path: f.path, edits: [{ oldText: 'old', newText: 'new' }] });
  expect(result.isError).toBe(true);
  expect(result.details.outcome).toBe('unknown');
  expect(text(result)).toMatch(/invalid file response.*read/i);
  expect(f.exec).toHaveBeenCalledTimes(1);
});

it.each([['short', 'unchanged next line'], ['long', 'x'.repeat(16 * 1024)]])('omits a %s unchanged following line from the preview', async (_label, tail) => {
  const f = fixture();
  const original = `prefix\nold\n${tail}\n`;
  writeFileSync(f.path, original);
  const result = await f.invoke(alias, { op: 'edit', path: f.path, edits: [{ oldText: 'old\n', newText: 'new\n' }] });
  expect(result.isError).not.toBe(true);
  expect(result.details.diff).toMatch(/-2 old\n\+2 new/);
  expect(result.details.diff).not.toContain(tail);
  expect(readFileSync(f.path, 'utf8')).toBe(`prefix\nnew\n${tail}\n`);
});

it('includes the following line in the diff when an edit joins it to the changed line', async () => {
  const f = fixture();
  writeFileSync(f.path, 'prefix\nold\nnext\n');
  const result = await f.invoke(alias, { op: 'edit', path: f.path, edits: [{ oldText: 'old\n', newText: 'new ' }] });
  expect(result.isError).not.toBe(true);
  expect(result.details.diff).toMatch(/-2 old\n-3 next\n\+2 new next/);
  expect(readFileSync(f.path, 'utf8')).toBe('prefix\nnew next\n');
});

it('refuses private launch records by absolute or canonical path without touching them', async () => {
  const f = fixture();
  const dir = join(f.root, 'spider', 'herdr', 'launch-environments');
  mkdirSync(dir, { recursive: true });
  const original = 'synthetic original';
  const file = join(dir, 'terminal.json');
  writeFileSync(file, original);
  const indirect = join(f.root, 'indirect');
  symlinkSync(dir, indirect);
  const finalLink = join(f.root, 'file-link');
  symlinkSync(file, finalLink);
  const linked = join(indirect, 'terminal.json');
  const missing = join(indirect, 'not-created', 'other.json');
  const requests: RemoteFileRequest[] = [
    { op: 'read', path: file }, { op: 'read', path: linked }, { op: 'read', path: finalLink },
    { op: 'edit', path: linked, edits: [{ oldText: original, newText: 'replacement' }] },
    { op: 'write', path: missing, content: 'must not create a directory' },
  ];
  for (const request of requests) {
    const result = await f.invoke(alias, request);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/private launch/i);
    expect(text(result)).not.toContain(original);
    expect(result.details.outcome).toBeUndefined();
  }
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(existsSync(dirname(missing))).toBe(false);
});


it.each([
  ['darwin', 'existing'], ['linux', 'existing'], ['darwin', 'inherited'],
  ['linux', 'inherited'], ['darwin', 'unavailable'], ['linux', 'unavailable'],
] as const)('%s leaves the original alone when ACL safety is %s', async (platform, mode) => {
  const f = fixture(mode, platform);
  const path = join(f.root, '-');
  writeFileSync(path, 'original', { mode: 0o640 });
  const result = await f.invoke(alias, { op: 'edit', path, edits: [{ oldText: 'original', newText: 'replacement' }] });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/access control/i);
  expect(result.details.outcome).toBeUndefined();
  expect(readFileSync(path, 'utf8')).toBe('original');
  expect(statSync(path).mode & 0o777).toBe(0o640);
});


it.each(['write', 'edit'] as const)('can %s on Linux with Python and no getfacl', async op => {
  const f = fixture('missing', 'linux', 'available');
  const path = join(f.root, "-quote's\né.txt");
  writeFileSync(path, 'original', { mode: 0o640 });
  const result = await f.invoke(alias, op === 'write' ? { op, path, content: 'replacement' } :
    { op, path, edits: [{ oldText: 'original', newText: 'replacement' }] });
  expect(result.isError, text(result)).not.toBe(true);
  expect(readFileSync(path, 'utf8')).toBe('replacement');
  expect(statSync(path).mode & 0o777).toBe(0o640);
});

it.each(['available', 'missing'] as const)('refuses new Linux files under a default ACL (Python %s)', async python => {
  // A base-only default ACL can restrict normal creation without leaving an
  // extended access ACL on the 0600 staged inode.
  const f = fixture('parent-default', 'linux', python);
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'not published' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/access control/i);
  expect(result.details.outcome).toBeUndefined();
  expect(readdirSync(f.root)).toEqual([]);
});

it('uses getfacl on Linux when Python is missing', async () => {
  const f = fixture('none', 'linux');
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'new file' });
  expect(result.isError, text(result)).not.toBe(true);
  expect(readFileSync(f.path, 'utf8')).toBe('new file');
});

it.each([
  ['existing ACL', 'existing', 'available', 0xef53],
  ['inherited ACL', 'inherited', 'available', 0xef53],
  ['xattr lookup error', 'none', 'error', 0xef53],
  ['checker timeout', 'none', 'timeout', 0xef53],
  ['checker diagnostic', 'none', 'warning', 0xef53],
  ['missing checkers', 'missing', 'missing', 0xef53],
  ['unsupported filesystem', 'none', 'available', 0x6969],
] as const)('refuses to publish on Linux with %s', async (_label, acl, python, fsType) => {
  const f = fixture(acl, 'linux', python, fsType);
  writeFileSync(f.path, 'original', { mode: 0o640 });
  const result = await f.invoke(alias, { op: 'write', path: f.path, content: 'replacement' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/access control/i);
  expect(result.details.outcome).toBeUndefined();
  expect(readFileSync(f.path, 'utf8')).toBe('original');
  expect(readdirSync(f.root)).toEqual(['sample.txt']);
});

it('refuses an ACL even on a filename with an embedded newline', async () => {
  // Use real Darwin ACLs where available. Other hosts exercise the same
  // destination program with a fixed Darwin ACL listing.
  const native = process.platform === 'darwin';
  const f = fixture(native ? 'real' : 'existing', 'darwin');
  const path = join(f.root, 'sample\nname.txt');
  writeFileSync(path, 'original', { mode: 0o600 });
  if (native) {
    const simple = await f.invoke(alias, { op: 'write', path, content: 'original' });
    expect(simple.isError).not.toBe(true);
    expect(spawnSync('/bin/chmod', ['+a', 'everyone allow read', path], { env: {}, timeout: 5000 }).status).toBe(0);
  }
  const result = await f.invoke(alias, { op: 'write', path, content: 'replacement' });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/access control/i);
  expect(result.details.outcome).toBeUndefined();
  expect(readFileSync(path, 'utf8')).toBe('original');
});
