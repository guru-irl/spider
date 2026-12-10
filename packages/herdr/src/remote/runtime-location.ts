// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { HERDR_KINDS, HERDR_LABELS, type HcClient, type HcRunRequest, type RuntimeTarget, type TerminalAddress } from '../contracts.js';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { RuntimeDirectoryProbe } from './runtime.js';
import { HerdrError } from '../client/parse.js';

/** Run on the destination before reading, writing, or executing a runtime artifact. */
export const RUNTIME_LOCATION_CHECK: string = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const warnings = [];
try {
  const [file, directory, operation, token, digest] = process.argv.slice(1);
  if (![file, directory].every(name => path.isAbsolute(name) && path.resolve(name) === name))
    throw new Error('Runtime paths must be absolute and normalized.');
  if (!process.getuid) throw new Error('Cannot verify runtime path ownership on this platform.');
  const uid = process.getuid(), privateData = operation === 'private', fileDirectory = privateData ? null : path.dirname(file);
  const create = operation === 'create' || privateData, dry = operation === 'dry';
  const home = process.env.HOME && path.isAbsolute(process.env.HOME) ? path.resolve(process.env.HOME) : null, checked = new Set();
  const inside = (dir, root) => root && (dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  if (privateData && (file === directory || !inside(file, directory))) throw new Error('Private runtime data must be beneath the runtime root.');
  const modeString = mode => (mode & 0o7777).toString(8).padStart(3, '0');
  const note = (name, old, next, verb) => warnings.push(verb + ' ' + name + ' (' + modeString(old) + ' -> ' + modeString(next) + ')');
  const openRead = (name, flags = 0) => fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | flags);
  const tighten = (name, st, next, created, ownerRepair = false) => {
    if (!dry && (st.mode & 0o7777) !== next) {
      if (!(st.mode & 0o400) && (ownerRepair || created)) {
        // The checked parent protects this owned entry. Opening it read-only needs the missing owner bit.
        fs.chmodSync(name, next);
      } else {
        const fd = openRead(name, fs.constants.O_DIRECTORY);
        try {
          const actual = fs.fstatSync(fd);
          if (actual.uid !== uid || actual.dev !== st.dev || actual.ino !== st.ino)
            throw new Error('Runtime path changed during permission check: ' + name);
          fs.fchmodSync(fd, next);
        } finally { fs.closeSync(fd); }
      }
    }
    // Routine tightening only removes group and world read/execute bits.
    const routine = !ownerRepair && !(st.mode & 0o022) && !(next & ~st.mode) && !(st.mode & ~next & 0o7777 & ~0o055);
    if (!created && (st.mode & 0o7777) !== next && (dry || !routine)) {
      const action = ownerRepair ? (dry ? 'Would restore owner read/write/execute on' : 'Restored owner read/write/execute on') : (dry ? 'Would tighten' : 'Tightened');
      note(name, st.mode, next, action);
    }
  };
  const checkDir = (dir, mayCreate) => {
    if (checked.has(dir)) return;
    let created = false, st;
    try { st = fs.lstatSync(dir); }
    catch (error) {
      if (error.code !== 'ENOENT' || (!mayCreate && !dry)) throw error;
      if (dry) { checked.add(dir); return; }
      try { fs.mkdirSync(dir, { mode: 0o700 }); created = true; }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
      st = fs.lstatSync(dir);
    }
    const ancestor = dir !== fileDirectory && !inside(dir, directory);
    const unsafe = () => { throw new Error('Unsafe runtime directory ' + dir + ' (uid ' + st.uid + ', mode ' + modeString(st.mode) + '); check directory ownership and write permissions.'); };
    if (!st.isDirectory() || !(st.uid === uid || (ancestor && st.uid === 0))) unsafe();
    if (created) tighten(dir, st, 0o700, true);
    else if (privateData && dir !== directory && inside(dir, directory)) {
      if (st.mode & 0o022) {
        // Preserve old data without trusting any of its entries. Only the fresh directory is used.
        const quarantine = fs.mkdtempSync(path.join(path.dirname(dir), '.runtime-quarantine-'));
        fs.chmodSync(quarantine, 0o700);
        fs.renameSync(dir, path.join(quarantine, path.basename(dir)));
        fs.mkdirSync(dir, { mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        note(dir, st.mode, 0o700, 'Quarantined exposed runtime data at ' + quarantine + '; recreated');
      } else tighten(dir, st, 0o700, false);
    } else if (dir === directory && (st.mode & 0o700) !== 0o700) {
      tighten(dir, st, ((st.mode & 0o7777) | 0o700) & ~0o022, false, true);
    } else if (st.mode & 0o022) {
      if (ancestor && st.uid === 0 && (st.mode & 0o1000)) { /* A higher root-owned sticky ancestor can protect an owned child. */ }
      else if (st.uid === uid && (!ancestor || inside(dir, home))) tighten(dir, st, (st.mode & 0o7777) & ~0o022, false);
      else unsafe();
    }
    checked.add(dir);
  };
  const checkPath = target => {
    const root = path.parse(target).root;
    checkDir(root, false);
    let current = root;
    for (const part of target.slice(root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part); checkDir(current, create);
    }
  };
  const statFile = () => {
    try {
      const st = fs.lstatSync(file, { bigint: true });
      if (!st.isFile() || st.uid !== BigInt(uid)) throw new Error('Unsafe runtime file ' + file + ' (mode ' + modeString(Number(st.mode)) + '); use an owned regular file.');
      return st;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const readTrusted = (name, expected, staged = false) => {
    const fd = openRead(name, fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.uid !== uid || (!staged && (st.mode & 0o022))) throw new Error('Unsafe runtime staging file: ' + name);
      const bytes = fs.readFileSync(fd);
      if (hash(bytes) !== expected) throw new Error('Runtime digest does not match: ' + name);
      return bytes;
    } finally { fs.closeSync(fd); }
  };
  if (privateData) checkPath(file);
  else { checkPath(fileDirectory); checkPath(directory); }
  let artifact = privateData ? null : statFile();
  if (['stage', 'publish', 'cleanup'].includes(operation)) {
    if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('Invalid runtime staging identity.');
    const stage = path.join(fileDirectory, '.runtime-stage-' + token);
    if (operation === 'stage') fs.mkdirSync(stage, { mode: 0o700 });
    else {
      const st = fs.lstatSync(stage);
      if (!st.isDirectory() || st.uid !== uid || st.mode & 0o077) throw new Error('Unsafe runtime staging directory: ' + stage);
      if (operation === 'cleanup') fs.rmSync(stage, { recursive: true });
      else {
        const bytes = readTrusted(path.join(stage, 'artifact'), digest, true), temporary = stage + '.new';
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try {
          try { fs.writeFileSync(fd, bytes); fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd); }
          finally { fs.closeSync(fd); }
          fs.renameSync(temporary, file);
        } finally { fs.rmSync(temporary, { force: true }); }
        readTrusted(file, digest);
        if (artifact && (artifact.mode & 0o022n)) note(file, Number(artifact.mode), 0o600, 'Replaced exposed runtime');
        artifact = statFile();
        const parent = openRead(fileDirectory, fs.constants.O_DIRECTORY);
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
        fs.rmSync(stage, { recursive: true });
      }
    }
  }
  const exposed = !!(artifact && (artifact.mode & 0o022n));
  if (exposed && dry) note(file, Number(artifact.mode), 0o600, 'Would replace exposed runtime');
  const identity = artifact && [artifact.dev, artifact.ino, artifact.ctimeNs, artifact.mtimeNs, artifact.size].join(':');
  const rootStat = dry && fs.existsSync(directory) ? fs.lstatSync(directory) : null;
  const root = rootStat && { directory, uid: rootStat.uid, mode: rootStat.mode & 0o777, nodeVersion: process.version, nodePath: process.execPath };
  process.stdout.write(JSON.stringify({ ok: true, warnings, exposed, identity, root }) + '\n');
} catch (error) { process.stdout.write(JSON.stringify({ ok: false, message: error.message, warnings }) + '\n'); }
`;

export async function remoteRuntimeProbe(hc: HcClient, target: Pick<RuntimeTarget, 'on' | 'nodePath'>, argv: string[], allowLocal = false): Promise<string> {
  const name = target.on.toLowerCase();
  const machines = (await hc.machines()).filter(machine => String(machine.id) === target.on ||
    [machine.name, ...machine.aliases].some(alias => alias.toLowerCase() === name));
  if (machines.length !== 1) throw new HerdrError('runtime-bootstrap-failed', 'Runtime probe destination is missing or ambiguous');
  const expectedCore = machines[0].id, stream = hc.events();
  let address: TerminalAddress | null = null, confirmed = false;
  try {
    await stream.ready;
    const launch: HcRunRequest = { on: target.on, cwd: null, labels: { [HERDR_LABELS.kind]: HERDR_KINDS.setupProbe }, background: true, outliveParent: true, noNotify: true, parent: null, argv };
    const terminal = await hc.run(launch);
    if (terminal.coreId !== expectedCore || !(terminal.address.startsWith(`${target.on}/`) || terminal.address.startsWith(`${expectedCore}/`) || terminal.address.startsWith(`${machines[0].name}/`) || allowLocal && !terminal.address.includes('/')))
      throw new HerdrError('runtime-bootstrap-failed', 'Runtime probe returned a different destination');
    address = terminal.address;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const row = await stream.lookup(address);
      if (row && (row.address !== address || row.labels[HERDR_LABELS.kind] !== HERDR_KINDS.setupProbe))
        throw new HerdrError('runtime-bootstrap-failed', 'Runtime probe identity changed');
      if (row) confirmed = true;
      if (row?.state === 'finished') {
        if (row.exitCode !== 0) throw new HerdrError('runtime-bootstrap-failed', 'Destination runtime bootstrap failed');
        return await hc.read(address, { lines: 100 });
      }
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
    throw new HerdrError('runtime-bootstrap-failed', 'Destination runtime probe timed out');
  } finally {
    if (address && confirmed) try {
      const row = await hc.get(address);
      if (row.address === address && row.labels[HERDR_LABELS.kind] === HERDR_KINDS.setupProbe) {
        if (row.state === 'live') await hc.kill(address);
        await hc.rm(address);
      }
    } catch { /* Leave an uncertain terminal untouched. */ }
    await stream.dispose();
  }
}

type LocationTarget = Pick<RuntimeTarget, 'on' | 'nodePath' | 'runtimePath' | 'directory'>;
interface RuntimeLocation {
  warnings: string[];
  exposed: boolean;
  identity?: string | null;
  root?: RuntimeDirectoryProbe | null;
}
const defaultWarn = (message: string) => process.stderr.write(message + '\n');

async function runtimeLocation(hc: HcClient, target: LocationTarget, operation: string, allowLocal: boolean, warn: (message: string) => void = defaultWarn, token = '', digest = ''): Promise<RuntimeLocation> {
  const output = await remoteRuntimeProbe(hc, target, [target.nodePath, '-e', RUNTIME_LOCATION_CHECK, target.runtimePath, target.directory, operation, token, digest], allowLocal);
  let result: unknown;
  try { result = JSON.parse(output); } catch { throw new HerdrError('unsafe-runtime-path', 'Could not verify the destination runtime location'); }
  const warnings = result && typeof result === 'object' && 'warnings' in result && Array.isArray(result.warnings) && result.warnings.every((warning: unknown) => typeof warning === 'string') ? result.warnings as string[] : [];
  for (const warning of warnings) warn(warning);
  if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) {
    const message = result && typeof result === 'object' && 'message' in result && typeof result.message === 'string' ? result.message : 'Could not verify the destination runtime location';
    throw new HerdrError('unsafe-runtime-path', message);
  }
  const data = result as Partial<RuntimeLocation>;
  return { warnings, exposed: data.exposed === true, identity: data.identity, root: data.root };
}

export async function assertRemoteRuntimeLocation(hc: HcClient, target: LocationTarget, allowLocal = false, create = false, options: { dryRun?: boolean; allowExposed?: boolean; warn?: (message: string) => void } = {}): Promise<RuntimeLocation> {
  const result = await runtimeLocation(hc, target, options.dryRun ? 'dry' : create ? 'create' : 'check', allowLocal, options.warn);
  if (result.exposed && !options.dryRun && !options.allowExposed)
    throw new HerdrError('unsafe-runtime-path', 'Runtime file is exposed to other users; rerun spider herdr setup to replace it.');
  return result;
}

/** Upload only into private staging, then publish a new verified inode without following the destination. */
export async function publishRemoteRuntime(hc: HcClient, target: LocationTarget, bytes: Buffer, sha256: string, warn?: (message: string) => void): Promise<void> {
  const token = randomUUID();
  await runtimeLocation(hc, target, 'stage', false, warn, token);
  try {
    await hc.fileWrite(target.on, join(dirname(target.runtimePath), '.runtime-stage-' + token, 'artifact'), bytes);
    await runtimeLocation(hc, target, 'publish', false, warn, token, sha256);
  } catch (error) {
    await runtimeLocation(hc, target, 'cleanup', false, warn, token).catch(() => {});
    throw error;
  }
}

export async function ensureRemotePrivateDirectory(hc: HcClient, target: Pick<LocationTarget, 'on' | 'nodePath' | 'directory'>, child: string, allowLocal = false): Promise<void> {
  await runtimeLocation(hc, { ...target, runtimePath: child }, 'private', allowLocal);
}
