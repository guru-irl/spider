// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { HERDR_KINDS, HERDR_LABELS, type HcClient, type HcRunRequest, type RuntimeTarget, type TerminalAddress } from '../contracts.js';
import { HerdrError } from '../client/parse.js';

/** Run on the destination before reading, writing, or executing a runtime artifact. */
export const RUNTIME_LOCATION_CHECK: string = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const warnings = [];
try {
  const file = path.resolve(process.argv[1]), directory = path.resolve(process.argv[2]);
  if (!path.isAbsolute(process.argv[1]) || !path.isAbsolute(process.argv[2]) ||
      file !== process.argv[1] || directory !== process.argv[2])
    throw new Error('Runtime paths must be absolute and normalized.');
  if (!process.getuid) throw new Error('Cannot verify runtime path ownership on this platform.');
  const uid = process.getuid(), fileDirectory = path.dirname(file), create = process.argv[3] === 'create', dry = process.argv[3] === 'dry';
  const home = process.env.HOME && path.isAbsolute(process.env.HOME) ? path.resolve(process.env.HOME) : null, checked = new Set();
  const inside = (dir, root) => root && (dir === root || dir.startsWith(root + path.sep));
  const modeString = mode => (mode & 0o7777).toString(8).padStart(3, '0');
  const tighten = (name, st, created = false, explicitMode) => {
    const old = st.mode & 0o7777, next = explicitMode === undefined ? (created ? 0o700 : old & ~0o022) : explicitMode;
    if (!dry && (created || explicitMode !== undefined || next !== old)) {
      const fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const actual = fs.fstatSync(fd);
        if (actual.uid !== uid || actual.dev !== st.dev || actual.ino !== st.ino)
          throw new Error('Runtime path changed during permission check: ' + name);
        fs.fchmodSync(fd, next);
      } finally { fs.closeSync(fd); }
    }
    if (!created && (explicitMode === undefined || (old & 0o022)) && next !== old) warnings.push((dry ? 'Would tighten ' : 'Tightened ') + name + ' (' + modeString(old) + ' -> ' + modeString(next) + ')');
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
    const managed = inside(dir, directory);
    const ancestor = !managed;
    const unsafe = () => { throw new Error('Unsafe runtime directory ' + dir + ' (uid ' + st.uid + ', mode ' + modeString(st.mode) + '); check directory ownership and write permissions.'); };
    if (!st.isDirectory() || st.isSymbolicLink() || !(st.uid === uid || (ancestor && st.uid === 0))) unsafe();
    if (st.mode & 0o022) {
      if (st.uid === uid) {
        if (ancestor && !inside(dir, home)) unsafe();
        tighten(dir, st);
      } else if (!(ancestor && (st.mode & 0o1000))) unsafe();
    } else if (created) tighten(dir, st, true);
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
  checkPath(fileDirectory);
  checkPath(directory);
  try {
    const st = fs.lstatSync(file), mode = modeString(st.mode);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== uid)
      throw new Error('Unsafe runtime file ' + file + ' (mode ' + mode + '); use an owned regular file without group or world write access.');
    if (process.argv[4] === 'installed') tighten(file, st, false, 0o600);
    else if (st.mode & 0o022) tighten(file, st);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  process.stdout.write(JSON.stringify({ ok: true, ...(warnings.length ? { warnings } : {}) }) + '\n');
} catch (error) { process.stdout.write(JSON.stringify({ ok: false, message: error.message, ...(warnings.length ? { warnings } : {}) }) + '\n'); }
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

export async function assertRemoteRuntimeLocation(hc: HcClient, target: Pick<RuntimeTarget, 'on' | 'nodePath' | 'runtimePath' | 'directory'>, allowLocal = false, create = false, options: { dryRun?: boolean; installedFile?: boolean; warn?: (message: string) => void } = {}): Promise<string[]> {
  const output = await remoteRuntimeProbe(hc, target, [target.nodePath, '-e', RUNTIME_LOCATION_CHECK, target.runtimePath, target.directory, options.dryRun ? 'dry' : create ? 'create' : 'check', options.installedFile ? 'installed' : ''], allowLocal);
  let result: unknown;
  try { result = JSON.parse(output); } catch { throw new HerdrError('unsafe-runtime-path', 'Could not verify the destination runtime location'); }
  const warnings = result && typeof result === 'object' && 'warnings' in result && Array.isArray(result.warnings) && result.warnings.every((warning: unknown) => typeof warning === 'string') ? result.warnings as string[] : [];
  for (const warning of warnings) (options.warn ?? (message => process.stderr.write(message + '\n')))(warning);
  if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) {
    const message = result && typeof result === 'object' && 'message' in result && typeof result.message === 'string' ? result.message : 'Could not verify the destination runtime location';
    throw new HerdrError('unsafe-runtime-path', message);
  }
  return warnings;
}
