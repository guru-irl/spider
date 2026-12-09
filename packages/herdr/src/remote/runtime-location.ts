// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { HERDR_KINDS, HERDR_LABELS, type HcClient, type HcRunRequest, type RuntimeTarget, type TerminalAddress } from '../contracts.js';
import { HerdrError } from '../client/parse.js';

/** Run on the destination before reading, writing, or executing a runtime artifact. */
export const RUNTIME_LOCATION_CHECK: string = String.raw`
const fs = require('node:fs');
const path = require('node:path');
try {
  const file = path.resolve(process.argv[1]), directory = path.resolve(process.argv[2]);
  const home = process.env.HOME && path.resolve(process.env.HOME), create = process.argv[3] === 'create';
  if (!home || !path.isAbsolute(process.argv[1]) || !path.isAbsolute(process.argv[2]) ||
      !process.getuid || file !== process.argv[1] || directory !== process.argv[2] || !(file.startsWith(home + path.sep) && directory.startsWith(home + path.sep)))
    throw new Error('Runtime paths must be inside the destination user home: ' + file);
  const checkDir = (dir, create) => {
    let st;
    try { st = fs.lstatSync(dir); }
    catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
      try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      st = fs.lstatSync(dir);
    }
    const mode = (st.mode & 0o777).toString(8).padStart(3, '0');
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o022))
      throw new Error('Unsafe runtime directory ' + dir + ' (mode ' + mode + '); use an owned directory without group or world write access.');
  };
  const checkPath = target => {
    checkDir(home, false);
    let current = home;
    for (const part of path.relative(home, target).split(path.sep).filter(Boolean)) {
      current = path.join(current, part); checkDir(current, create);
    }
  };
  checkPath(path.dirname(file));
  checkPath(directory);
  try {
    const st = fs.lstatSync(file), mode = (st.mode & 0o777).toString(8).padStart(3, '0');
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o022))
      throw new Error('Unsafe runtime file ' + file + ' (mode ' + mode + '); use an owned regular file without group or world write access.');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  process.stdout.write(JSON.stringify({ ok: true }) + '\n');
} catch (error) { process.stdout.write(JSON.stringify({ ok: false, message: error.message }) + '\n'); }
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

export async function assertRemoteRuntimeLocation(hc: HcClient, target: Pick<RuntimeTarget, 'on' | 'nodePath' | 'runtimePath' | 'directory'>, allowLocal = false, create = false): Promise<void> {
  const output = await remoteRuntimeProbe(hc, target, [target.nodePath, '-e', RUNTIME_LOCATION_CHECK, target.runtimePath, target.directory, create ? 'create' : 'check'], allowLocal);
  let result: unknown;
  try { result = JSON.parse(output); } catch { throw new HerdrError('unsafe-runtime-path', 'Could not verify the destination runtime location'); }
  if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) {
    const message = result && typeof result === 'object' && 'message' in result && typeof result.message === 'string' ? result.message : 'Could not verify the destination runtime location';
    throw new HerdrError('unsafe-runtime-path', message);
  }
}

