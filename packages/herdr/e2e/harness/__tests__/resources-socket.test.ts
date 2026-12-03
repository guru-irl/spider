// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, it, onTestFinished } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupLedger, identityOf, openLedger } from '../resources.js';

function directory(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'dead-socket-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function killedListener(socket: string) {
  // A real listener killed without graceful close leaves a Unix socket on disk.
  const child = spawn(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1], () => process.stdout.write('ready'))", socket], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  onTestFinished(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } });
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('listener exited before ready'); })]);
  const identity = identityOf(child.pid!);
  child.kill('SIGKILL');
  await exited;
  expect(existsSync(socket)).toBe(true);
  return identity;
}

describe('recorded core sockets', () => {
  it('removes a stale socket only after its recorded process exits', async () => {
    const root = directory(), socket = join(root, 'core.sock');
    const ledger = openLedger(join(root, 'ledgers'), root), unrecorded = join(root, 'unrecorded.sock');
    writeFileSync(unrecorded, 'keep');
    const identity = await killedListener(socket);
    ledger.update(l => { l.cores.push({ side: 'dest', namespace: 'fixture', socket, hcBinary: join(root, 'unused'), env: {}, ...identity }); });
    const proof = await cleanupLedger(ledger.path, 'dead-socket-test');
    expect(proof.clean, JSON.stringify(proof.survivors)).toBe(true);
    expect(existsSync(socket)).toBe(false);
    expect(readFileSync(unrecorded, 'utf8')).toBe('keep');
    expect((await cleanupLedger(ledger.path, 'dead-socket-repeat')).clean).toBe(true);
  });

  it('leaves a socket when the ledger has no recorded process identity', async () => {
    const root = directory(), socket = join(root, 'core.sock');
    const ledger = openLedger(join(root, 'ledgers'), root);
    await killedListener(socket);
    ledger.update(l => { l.cores.push({ side: 'dest', namespace: 'fixture', socket, hcBinary: join(root, 'unused'), env: {} }); });
    const proof = await cleanupLedger(ledger.path, 'unknown-core-test');
    expect(proof.clean).toBe(false);
    expect(existsSync(socket)).toBe(true);
  });

  it('leaves a regular file at the recorded path', async () => {
    const root = directory(), socket = join(root, 'core.sock');
    const ledger = openLedger(join(root, 'ledgers'), root);
    const identity = await killedListener(socket);
    rmSync(socket); writeFileSync(socket, 'keep');
    ledger.update(l => { l.cores.push({ side: 'dest', namespace: 'fixture', socket, hcBinary: join(root, 'unused'), env: {}, ...identity }); });
    const proof = await cleanupLedger(ledger.path, 'non-socket-test');
    expect(proof.clean).toBe(false);
    expect(readFileSync(socket, 'utf8')).toBe('keep');
  });

  for (const route of ['outside', 'symlink'] as const) it(`leaves a socket reached ${route === 'outside' ? 'outside the root' : 'through a symlink'}`, async () => {
    const root = directory(), outside = directory(), target = join(outside, 'core.sock');
    const socket = route === 'outside' ? target : join(root, 'link', 'core.sock');
    if (route === 'symlink') symlinkSync(outside, join(root, 'link'));
    const ledger = openLedger(join(root, 'ledgers'), root);
    const identity = await killedListener(target);
    ledger.update(l => { l.cores.push({ side: 'dest', namespace: 'fixture', socket, hcBinary: join(root, 'unused'), env: {}, ...identity }); });
    const proof = await cleanupLedger(ledger.path, 'unowned-socket-test');
    expect(proof.clean).toBe(false);
    expect(existsSync(target)).toBe(true);
  });
});
