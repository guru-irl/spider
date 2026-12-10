// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test } from 'vitest';
import { chmodSync, closeSync, fstatSync, openSync, readFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ensureRemoteRuntime } from '../remote/transfer.js';
import { installRuntimeDirectory, parseRuntimePublication, probeRuntimeDirectory } from '../remote/runtime.js';
import { isRuntimeRootProbe } from '../remote/node-version.js';
import { runExec, type ExecCtx } from '../../../context/src/actions/exec.js';
import { ensureAgentConsole } from '../remote/console.js';
import { createHostHerdrPorts, installRemoteRuntime } from '../../../host/src/herdr/ports.js';
import { runtimeInstallPath, setupHerdr, type SetupParts, type SetupRequest } from '../setup/installer.js';
import { parseHerdrConfig } from '../config.js';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { assertRemoteRuntimeLocation, ensureRemotePrivateDirectory, remoteRuntimeProbe, RUNTIME_LOCATION_CHECK } from '../remote/runtime-location.js';
import { withRuntimeLocationProbe } from './runtime-location-fixture.js';
import { HERDR_KINDS, HERDR_LABELS, type CoreId, type JobHandle, type JobRecord, type Owner, type HcClient, type MachineName, type MachineSummary, type TerminalAddress, type TerminalSummary } from '../contracts.js';

const require = createRequire(import.meta.url);

function fixture(outsideHome = false) {
  const base = resolve('.spider/scratch/runtime-location'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(realpathSync(base), 'case-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'); mkdirSync(home, { mode: 0o700 });
  const parent = join(outsideHome ? root : home, 'runtime'), directory = join(parent, 'programs'), file = join(parent, 'runtime.mjs');
  mkdirSync(parent, { mode: 0o700 });
  const check = (create: boolean | 'dry' | 'private' = true, foreignOwner?: string, ownerUid = process.getuid!() + 1, checkedFile = file) => {
    let output = '';
    runInNewContext(RUNTIME_LOCATION_CHECK, {
      require: (name: string) => name === 'node:fs' && foreignOwner ? {
        ...require('node:fs'),
        // An unprivileged test cannot chown a directory to a different user.
        lstatSync: (path: string) => {
          const stat = lstatSync(path);
          return path === foreignOwner ? Object.assign(stat, { uid: ownerUid }) : stat;
        },
      } : require(name),
      process: { env: { HOME: home }, getuid: process.getuid,
        argv: [process.execPath, checkedFile, directory, create === 'dry' || create === 'private' ? create : create ? 'create' : 'check'],
        stdout: { write: (text: string) => { output += text; } } },
    });
    return JSON.parse(output) as { ok: boolean; message?: string; warnings?: string[] };
  };
  return { root, home, parent, directory, file, check };
}

function probeLocation(on: string, extra: MachineSummary[] = []) {
  const machine: MachineSummary = { id: 'Core-A.invalid' as CoreId, name: 'box.invalid' as MachineName, aliases: [], state: 'connected', sessionNamespace: 'fixture', runtime: null };
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected core operation'); };
  const hc = withRuntimeLocationProbe({ identity: unexpected, caller: unexpected, machines: async () => [machine, ...extra],
    run: unexpected, get: unexpected, read: unexpected, kill: unexpected, rm: unexpected, setLabels: unexpected,
    fileRead: unexpected, fileWrite: unexpected, events: () => { throw new Error('Unexpected core subscription'); } } satisfies HcClient);
  return assertRemoteRuntimeLocation(hc, { on: on as MachineName, nodePath: process.execPath, runtimePath: '/fixture/runtime.mjs', directory: '/fixture/programs' });
}

function probeReply(on: string, address: string, coreId: string) {
  const machine: MachineSummary = { id: 'Core-A' as CoreId, name: 'box.invalid' as MachineName, aliases: ['alias.invalid'], state: 'connected', sessionNamespace: 'fixture', runtime: null };
  const terminal: TerminalSummary = { address: address as TerminalAddress, parent: null, labels: { [HERDR_LABELS.kind]: HERDR_KINDS.setupProbe }, state: 'finished', status: null, exitCode: 0, reason: 'exited', signal: null, finishedAt: 0 };
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected core operation'); };
  const hc: HcClient = { identity: unexpected, caller: unexpected, machines: async () => [machine],
    run: async () => ({ address: terminal.address, coreId: coreId as CoreId }),
    get: async () => terminal, read: async () => 'probe output', kill: unexpected, rm: async () => {},
    setLabels: unexpected, fileRead: unexpected, fileWrite: unexpected,
    events: () => ({ ready: Promise.resolve(), lookup: async () => terminal, subscribe: () => () => {}, dispose: () => {} }) };
  return remoteRuntimeProbe(hc, { on: on as MachineName, nodePath: 'node' }, ['node']);
}

test('accepts a canonical machine address for a core ID destination', async () => {
  await expect(probeReply('Core-A', 'box.invalid/t1', 'Core-A')).resolves.toBe('probe output');
});

test('accepts a canonical machine address for an alias destination', async () => {
  await expect(probeReply('alias.invalid', 'box.invalid/t1', 'Core-A')).resolves.toBe('probe output');
});

test('rejects a canonical machine address with the wrong core ID', async () => {
  await expect(probeReply('Core-A', 'box.invalid/t1', 'other-core')).rejects.toMatchObject({ code: 'runtime-bootstrap-failed', message: expect.stringContaining('different destination') });
});

test('rejects an unrelated address even with the selected core ID', async () => {
  await expect(probeReply('Core-A', 'other.invalid/t1', 'Core-A')).rejects.toMatchObject({ code: 'runtime-bootstrap-failed', message: expect.stringContaining('different destination') });
});

test('probes a destination configured by its exact core ID', async () => {
  await expect(probeLocation('Core-A.invalid')).resolves.toMatchObject({ warnings: [] });
});

test('does not case-fold core IDs', async () => {
  await expect(probeLocation('core-a.invalid')).rejects.toMatchObject({ code: 'runtime-bootstrap-failed' });
});

test('refuses a core ID that also names a different destination', async () => {
  const other: MachineSummary = { id: 'other-core' as CoreId, name: 'other.invalid' as MachineName, aliases: ['core-a.invalid'], state: 'connected', sessionNamespace: 'fixture', runtime: null };
  await expect(probeLocation('Core-A.invalid', [other])).rejects.toMatchObject({ code: 'runtime-bootstrap-failed', message: expect.stringContaining('ambiguous') });
});

test('creates a private runtime root under a safe home', () => {
  const f = fixture();
  expect(f.check()).toMatchObject({ ok: true });
});

test('creates a private runtime root outside HOME', () => {
  const f = fixture(true);
  expect(f.check()).toMatchObject({ ok: true });
  expect(lstatSync(f.directory).mode & 0o777).toBe(0o700);
});

test('rejects a root-owned sticky artifact parent but accepts a higher sticky ancestor', () => {
  const f = fixture(); chmodSync(f.parent, 0o1777);
  expect(f.check(true, f.parent, 0)).toMatchObject({ ok: false, message: expect.stringContaining(f.parent) });
  chmodSync(f.parent, 0o700); chmodSync(f.root, 0o1777);
  expect(f.check(true, f.root, 0)).toMatchObject({ ok: true });
});

test('tightens an owned artifact parent outside HOME', () => {
  const f = fixture(true); chmodSync(f.parent, 0o775);
  expect(f.check()).toMatchObject({ ok: true });
  expect(lstatSync(f.parent).mode & 0o777).toBe(0o755);
});

test('refuses a group-writable ancestor above HOME and names its mode', () => {
  const f = fixture(); chmodSync(f.root, 0o770);
  const result = f.check();
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining(f.root + ' (') });
  expect(result.message).toContain('770');
});

test('refuses an owned writable sticky ancestor outside HOME', () => {
  const f = fixture(); chmodSync(f.root, 0o1777);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining(f.root) });
});

test('tightens owned runtime directories and reports an exposed file without chmod', () => {
  const f = fixture(); mkdirSync(f.directory); chmodSync(f.parent, 0o775); chmodSync(f.directory, 0o775);
  writeFileSync(f.file, 'runtime'); chmodSync(f.file, 0o664);
  const result = f.check();
  expect(result.ok).toBe(true);
  expect(result.warnings?.join('\n')).toContain(f.parent + ' (775 -> 755)');
  expect(result.warnings?.join('\n')).toContain(f.directory + ' (775 -> 755)');
  expect(result).toMatchObject({ exposed: true });
  expect(lstatSync(f.parent).mode & 0o777).toBe(0o755);
  expect(lstatSync(f.directory).mode & 0o777).toBe(0o755);
  expect(lstatSync(f.file).mode & 0o777).toBe(0o664);
});

test('dry run reports tightening without changing or creating anything', () => {
  const f = fixture(); chmodSync(f.parent, 0o775); writeFileSync(f.file, 'x'); chmodSync(f.file, 0o664);
  const result = f.check('dry');
  expect(result.ok).toBe(true);
  expect(result.warnings?.join('\n')).toContain('Would tighten ' + f.parent + ' (775 -> 755)');
  expect(result.warnings?.join('\n')).toContain('Would replace exposed runtime ' + f.file + ' (664 -> 600)');
  expect(lstatSync(f.parent).mode & 0o777).toBe(0o775);
  expect(lstatSync(f.file).mode & 0o777).toBe(0o664);
  expect(() => lstatSync(f.directory)).toThrow();
});

test('tightens an owned writable HOME ancestor but refuses one outside HOME', () => {
  const f = fixture(); chmodSync(f.home, 0o775); expect(f.check().ok).toBe(true);
  expect(lstatSync(f.home).mode & 0o777).toBe(0o755);
  const g = fixture(); chmodSync(g.root, 0o775); expect(g.check('dry')).toMatchObject({ ok: false, message: expect.stringContaining(g.root) });
  expect(lstatSync(g.root).mode & 0o777).toBe(0o775);
});

test('refuses a runtime directory owned by another user', () => {
  const f = fixture(); mkdirSync(f.directory);
  expect(f.check(true, f.directory)).toMatchObject({ ok: false, message: expect.stringContaining(f.directory) });
});

test('refuses an ancestor owned by another non-root user', () => {
  const f = fixture();
  expect(f.check(true, f.root)).toMatchObject({ ok: false, message: expect.stringContaining(f.root + ' (') });
});

test('refuses a symlink runtime file', () => {
  const f = fixture(); const target = join(f.home, 'other'); writeFileSync(target, 'x'); symlinkSync(target, f.file);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining(f.file) });
});

test('read-only checks do not create missing directories', () => {
  const f = fixture();
  expect(f.check(false).ok).toBe(false);
  expect(f.check().ok).toBe(true);
});


function localDestination(f: ReturnType<typeof fixture>, beforeWrite: (path: string) => void = () => {}) {
  const machine: MachineSummary = { id: 'core' as CoreId, name: 'box.invalid' as MachineName, aliases: [], state: 'connected', sessionNamespace: 'fixture', runtime: null };
  const terminal: TerminalSummary = { address: 'box.invalid/probe' as TerminalAddress, parent: null, labels: { [HERDR_LABELS.kind]: HERDR_KINDS.setupProbe }, state: 'finished', status: null, exitCode: 0, reason: 'exited', signal: null, finishedAt: 0 };
  let output = '';
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected core operation'); };
  const hc: HcClient = { identity: unexpected, caller: unexpected, machines: async () => [machine],
    run: async request => {
      output = '';
      if (request.argv[1] === '-e') runInNewContext(request.argv[2], { require, process: { env: { HOME: f.home }, getuid: process.getuid,
        argv: [process.execPath, ...request.argv.slice(3)], stdout: { write: (text: string) => { output += text; } }, Buffer } });
      else output = JSON.stringify(await probeRuntimeDirectory(f.directory));
      return { address: terminal.address, coreId: machine.id };
    }, get: async () => terminal, read: async () => output, kill: unexpected, rm: async () => {}, setLabels: unexpected,
    fileRead: async (_on, path) => require('node:fs').promises.readFile(path),
    fileWrite: async (_on, path, data) => {
      beforeWrite(path);
      await require('node:fs').promises.mkdir(dirname(path), { recursive: true });
      await require('node:fs').promises.writeFile(path, data);
    },
    events: () => ({ ready: Promise.resolve(), lookup: async () => terminal, subscribe: () => () => {}, dispose: () => {} }) };
  return { hc, machine };
}

test.each(['job', 'console'] as const)('creates a private %s directory before its first upload', async kind => {
  const f = fixture(); mkdirSync(f.directory, { mode: 0o755 }); chmodSync(f.directory, 0o755);
  const uploads: number[] = [];
  const { hc, machine } = localDestination(f, file => {
    uploads.push(require('node:fs').existsSync(dirname(file)) ? lstatSync(dirname(file)).mode & 0o777 : 0);
  });
  const bytes = Buffer.from('runtime');
  const target = { on: machine.name, nodePath: process.execPath, runtimePath: f.file, directory: f.directory, runtimeSha256: createHash('sha256').update(bytes).digest('hex'), commands: {}, environment: {}, cwd: null };
  if (kind === 'job') {
    const config = parseHerdrConfig({ app: { binary: '/usr/bin/false', home: f.root }, core: { binary: '/usr/bin/false', config: join(f.root, 'core.toml') }, agentDirectory: f.root, globalRoot: f.root, shellRc: join(f.root, 'rc'), spaces: [], machines: [{ name: machine.name, nodePath: process.execPath, runtime: { directory: f.directory, cwd: null, commands: {} } }] });
    const output = createHostHerdrPorts({ hc, config, runtimeBytes: bytes, runtimePath: () => f.file });
    onTestFinished(() => output.dispose());
    const job = { id: 'job', machine: machine.name, remoteDirectory: join(f.directory, 'job'), localDirectory: join(f.root, 'local') } as JobRecord;
    const source = Buffer.from('source');
    await output.outputCollector.prepare({ directory: job.remoteDirectory, cwd: null, argv: ['node'], env: {}, files: [{ path: join(job.remoteDirectory, 'source.cjs'), sha256: createHash('sha256').update(source).digest('hex'), bytes: source }] }, job);
  } else {
    const owner = { sessionId: 'private-console', generation: 'generation', cwd: f.root, sessionFile: null, name: null,
      terminal: { coreId: 'core', terminalId: 'owner', address: 'owner', socket: '/fixture/core.sock', sessionNamespace: 'fixture' } } as Owner;
    expect(await ensureAgentConsole({ owner, on: machine.name, target, source: { kind: 'code', language: 'shell', code: 'true' } }, hc, { HC_TERMINAL_ID: 'owner' })).not.toBeNull();
  }
  expect(uploads).toEqual(Array(kind === 'job' ? 3 : 2).fill(0o700));
  expect(lstatSync(f.directory).mode & 0o777).toBe(0o755);
});

test('tightens a 755 console directory without warning', () => {
  const f = fixture(); const console = join(f.directory, 'console');
  mkdirSync(console, { recursive: true }); chmodSync(console, 0o755);
  const result = f.check('private', undefined, undefined, console);
  expect(result).toMatchObject({ ok: true, warnings: [] });
  expect(lstatSync(console).mode & 0o7777).toBe(0o700);
});

test.each([['775', 0o775], ['757', 0o757]] as const)('warns and quarantines a writable console directory with mode %s', (modeText, mode) => {
  const f = fixture(); const console = join(f.directory, 'console');
  mkdirSync(console, { recursive: true }); chmodSync(console, mode);
  writeFileSync(join(console, 'old'), 'retained');
  const result = f.check('private', undefined, undefined, console);
  expect(result.ok).toBe(true);
  expect(result.warnings?.join('\n')).toContain('Quarantined exposed runtime data');
  expect(result.warnings?.join('\n')).toContain(console + ' (' + modeText + ' -> 700)');
  expect(lstatSync(console).mode & 0o7777).toBe(0o700);
  expect(readdirSync(console)).toEqual([]);
  const quarantine = readdirSync(f.directory).find(name => name.startsWith('.runtime-quarantine-'));
  expect(quarantine).toBeDefined();
  expect(readFileSync(join(f.directory, quarantine!, 'console', 'old'), 'utf8')).toBe('retained');
});

test('warns when tightening a private directory restores owner permissions', () => {
  const f = fixture(); const console = join(f.directory, 'console');
  mkdirSync(console, { recursive: true }); chmodSync(console, 0o555);
  const result = f.check('private', undefined, undefined, console);
  expect(result.ok).toBe(true);
  expect(result.warnings?.join('\n')).toContain(console + ' (555 -> 700)');
  expect(lstatSync(console).mode & 0o7777).toBe(0o700);
});

test('warns when tightening removes special permission bits', () => {
  const f = fixture(); const console = join(f.directory, 'console');
  mkdirSync(console, { recursive: true }); chmodSync(console, 0o1755);
  const result = f.check('private', undefined, undefined, console);
  expect(result.ok).toBe(true);
  expect(result.warnings?.join('\n')).toContain(console + ' (1755 -> 700)');
  expect(lstatSync(console).mode & 0o7777).toBe(0o700);
});

test('quarantines writable retained data instead of reusing a directory containing a symlink', async () => {
  const f = fixture(); const { hc, machine } = localDestination(f);
  const directory = join(f.directory, 'retained');
  mkdirSync(directory, { recursive: true }); chmodSync(directory, 0o770);
  symlinkSync(join(f.home, 'missing'), join(directory, 'old-link'));
  const original = lstatSync(directory).ino;
  await ensureRemotePrivateDirectory(hc, { on: machine.name, nodePath: process.execPath, directory: f.directory }, directory);
  expect(lstatSync(directory).ino).not.toBe(original);
  expect(lstatSync(directory).mode & 0o777).toBe(0o700);
  expect(readdirSync(directory)).toEqual([]);
  const quarantines = readdirSync(f.directory).filter(name => name !== 'retained');
  expect(quarantines).toHaveLength(1);
  expect(lstatSync(join(f.directory, quarantines[0])).mode & 0o777).toBe(0o700);
});

test('publishes a console command on a new inode and leaves the old file descriptor unchanged', async () => {
  const f = fixture(); const { hc, machine } = localDestination(f);
  const owner = { sessionId: 'atomic-command', generation: 'generation', cwd: f.root, sessionFile: null, name: null,
    terminal: { coreId: 'core', terminalId: 'owner', address: 'owner', socket: '/fixture/core.sock', sessionNamespace: 'fixture' } } as Owner;
  const target = { on: machine.name, nodePath: process.execPath, runtimePath: f.file, directory: f.directory, runtimeSha256: '', commands: {}, environment: {}, cwd: null };
  const request = { owner, on: machine.name, target, source: { kind: 'code', language: 'shell', code: 'true' } } as const;
  const env = { HC_TERMINAL_ID: 'owner' };
  const store = await ensureAgentConsole(request, hc, env);
  const command = join(store!.directory, 'command-0.json');
  writeFileSync(command, 'previous contents', { mode: 0o600 });
  const previous = openSync(command, 'r');
  onTestFinished(() => closeSync(previous));
  const job = { id: 'job', remoteDirectory: join(f.directory, 'job') } as JobHandle;
  await ensureAgentConsole({ ...request, job }, hc, env);
  expect(lstatSync(command).ino).not.toBe(fstatSync(previous).ino);
  expect(readFileSync(previous, 'utf8')).toBe('previous contents');
  expect(parseRuntimePublication(readFileSync(command))).toMatchObject({ command: 'true', jobId: 'job' });
  expect(parseRuntimePublication(readFileSync(join(store!.directory, 'head.json')))).toMatchObject({ count: 1 });
});

test.each([['shared', 'matching'], ['automatic', 'different']] as const)('%s installer replaces an exposed inode containing %s bytes', async (installer, existing) => {
  const f = fixture(); const bytes = Buffer.from('new runtime');
  const { hc, machine } = localDestination(f);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const runtimePath = installer === 'automatic' ? runtimeInstallPath(f.directory, bytes) : f.file;
  const target = { on: machine.name, nodePath: process.execPath, runtimePath, directory: f.directory, runtimeSha256: sha256, cwd: null, commands: {}, environment: {} };
  mkdirSync(f.directory, { mode: 0o700 });
  writeFileSync(runtimePath, existing === 'matching' ? bytes : 'different runtime'); chmodSync(runtimePath, 0o664);
  const priorFile = openSync(runtimePath, 'r+');
  onTestFinished(() => closeSync(priorFile));
  const previous = process.umask(0o002);
  onTestFinished(() => { process.umask(previous); });
  try {
    if (installer === 'automatic') await installRemoteRuntime(hc, target, bytes, () => {});
    else await ensureRemoteRuntime(hc, target, bytes, sha256);
  } finally { process.umask(previous); }
  expect(lstatSync(runtimePath).ino).not.toBe(fstatSync(priorFile).ino);
  expect(lstatSync(runtimePath).mode & 0o777).toBe(0o600);
  expect(readFileSync(runtimePath)).toEqual(bytes);
  expect(lstatSync(f.directory).mode & 0o777).toBe(0o700);
});


test('a tightened 755 runtime root passes the runtime and bootstrap probes', async () => {
  const f = fixture(); mkdirSync(f.directory); chmodSync(f.directory, 0o775);
  expect(f.check().ok).toBe(true);
  const result = await probeRuntimeDirectory(f.directory);
  expect(result.mode).toBe(0o755);
  expect(isRuntimeRootProbe(result, f.directory)).toBe(true);
  expect(isRuntimeRootProbe({ ...result, mode: 0o775 }, f.directory)).toBe(false);
});


test('read-only checks report missing owner rights and setup restores them', async () => {
  const f = fixture(); mkdirSync(f.directory); chmodSync(f.directory, 0o500);
  await expect(probeRuntimeDirectory(f.directory)).rejects.toMatchObject({ message: expect.stringMatching(/owner.*read.*write.*execute/i) });
  expect(isRuntimeRootProbe({ directory: f.directory, mode: 0o500, uid: process.getuid!(), nodePath: process.execPath, nodeVersion: process.version }, f.directory)).toBe(false);
  expect(f.check('dry').warnings?.join('\n')).toContain('Would restore owner read/write/execute on ' + f.directory + ' (500 -> 700)');
  expect(lstatSync(f.directory).mode & 0o777).toBe(0o500);
  expect(f.check().ok).toBe(true);
  await expect(probeRuntimeDirectory(f.directory)).resolves.toMatchObject({ mode: 0o700 });
});

test('remote exec reports runtime permission warnings without changing command output', async () => {
  const owner = { sessionId: 'owner', generation: 'generation', cwd: '/fixture', sessionFile: null, name: null,
    terminal: { coreId: 'core', terminalId: 'owner', address: 'owner', socket: '/fixture/core.sock', sessionNamespace: 'fixture' } } as ExecCtx['owner'];
  const ctx: ExecCtx = { cwd: '/fixture', owner, remote: { execute: async () => ({ stdout: 'payload\n', stderr: '', exitCode: 0,
    outcome: 'exited', timedOut: false, warnings: ['Tightened /home/user/runtime (775 -> 755)'],
    remote: { jobId: 'job' as never, machine: 'box.invalid' as MachineName, address: null } }) } };
  const result = await runExec({ on: 'box.invalid', language: 'javascript', code: '0' }, ctx);
  expect(result.text).toContain('Tightened /home/user/runtime (775 -> 755)');
  expect(result.details.stdout).toBe('payload\n');
});


test('setup preview invokes the no-change location check before returning a plan', async () => {
  const f = fixture(); chmodSync(f.parent, 0o775); writeFileSync(f.file, 'x'); chmodSync(f.file, 0o664);
  const globalRoot = join(f.root, 'global'), app = join(f.root, 'app'); mkdirSync(globalRoot); mkdirSync(app);
  const request: SetupRequest = { config: parseHerdrConfig({ app: { binary: '/usr/bin/false', home: app },
    core: { binary: '/usr/bin/false', config: join(f.root, 'core.toml') }, agentDirectory: join(f.root, 'agent'),
    globalRoot, shellRc: join(f.root, 'shellrc'), spaces: [], machines: [] }), configPath: join(globalRoot, 'herdr/config.json'),
    packageRoot: f.root, journalRoot: join(globalRoot, 'herdr/setup'), dryRun: true };
  writeFileSync(request.config.core.config, 'notes = false\n');
  const warnings: string[] = [], bytes = Buffer.from('runtime');
  const parts: SetupParts = {
    preflight: async () => ({ fingerprint: 'fixture', coreIdentity: { coreId: 'core' as CoreId, socket: join(f.root, 'core.sock'), sessionNamespace: 'fixture' }, mods: [], targets: [], retiredTerminals: [], layoutExport: true }),
    stageLook: async () => [], installFiles: async () => [], generateTemplates: async () => [], installResume: async () => [],
    probeMachineNode: async () => { throw new Error('Unexpected node probe'); },
    ensureRuntime: async () => [{ machine: 'box.invalid' as MachineName, path: f.file, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }],
    verifyRuntimeLocation: async req => { expect(req.dryRun).toBe(true); const checked = f.check('dry'); if (!checked.ok) throw new Error(checked.message); warnings.push(...checked.warnings ?? []); },
    bootstrapRuntime: async () => { throw new Error('Unexpected bootstrap'); },
    hc: { fileRead: async () => { throw new Error('Unexpected read'); }, fileWrite: async () => { throw new Error('Unexpected write'); } },
    cutover: async () => { throw new Error('Unexpected cutover'); }, verify: async () => ({ failures: [], warnings: [], probes: [] }), rollback: async () => {}, warn: () => {} };
  expect((await setupHerdr(request, parts)).plan).toBeDefined();
  expect(warnings.join('\n')).toContain(f.parent + ' (775 -> 755)');
  expect(warnings.join('\n')).toContain(f.file + ' (664 -> 600)');
  expect(lstatSync(f.parent).mode & 0o777).toBe(0o775);
  expect(lstatSync(f.file).mode & 0o777).toBe(0o664);
  expect(() => lstatSync(f.directory)).toThrow();
});


test('refuses a symlink runtime directory without changing its target', () => {
  const f = fixture(); const target = join(f.home, 'target'); mkdirSync(target, { mode: 0o700 }); symlinkSync(target, f.directory);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining(f.directory) });
  expect(lstatSync(target).mode & 0o777).toBe(0o700);
});


test('direct runtime root installation makes each new directory private under umask 002', async () => {
  const f = fixture(); const nested = join(f.parent, 'one', 'two');
  const previous = process.umask(0o002); onTestFinished(() => { process.umask(previous); });
  try { await installRuntimeDirectory(nested); } finally { process.umask(previous); }
  expect(lstatSync(join(f.parent, 'one')).mode & 0o777).toBe(0o700);
  expect(lstatSync(nested).mode & 0o777).toBe(0o700);
});





test('accepts a root-owned sticky writable ancestor, but refuses it without sticky protection', () => {
  const f = fixture(); chmodSync(f.root, 0o1777);
  expect(f.check(true, f.root, 0).ok).toBe(true);
  chmodSync(f.root, 0o0777);
  expect(f.check('dry', f.root, 0)).toMatchObject({ ok: false, message: expect.stringContaining(f.root) });
  expect(lstatSync(f.root).mode & 0o7777).toBe(0o0777);
});
