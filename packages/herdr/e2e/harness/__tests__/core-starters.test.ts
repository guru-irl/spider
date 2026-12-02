// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { scratchRoot } from '../environment.js';
import { spawnOwned } from '../processes.js';
import { cleanupLedger, openLedger } from '../resources.js';

describe('core starter teardown', () => {
  it('stops processes with HC_SOCKET and explicit starters before other owned processes', async () => {
    const directory = mkdtempSync(join(scratchRoot(), 'core-starter-'));
    const root = join(directory, 'root'), ledgers = join(directory, 'ledgers');
    mkdirSync(root); mkdirSync(ledgers);
    const ledger = openLedger(ledgers, root);
    onTestFinished(async () => {
      if (ledger.read().state !== 'closed') await cleanupLedger(ledger.path, 'test cleanup');
      rmSync(directory, { recursive: true, force: true });
    });
    const start = async (label: string, env: Record<string, string>, startsCores?: boolean) => {
      const actor = spawnOwned(ledger, { label, command: process.execPath,
        args: ['-e', "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"],
        env, cwd: root, stdio: 'pipe', startsCores });
      await Promise.race([
        once(actor.child.stdout!, 'data'),
        actor.exited.then(exit => { throw new Error(`${label} exited before readiness: ${JSON.stringify(exit)}`); }),
      ]);
    };
    const env = { PATH: '/usr/bin:/bin' };
    await start('ordinary', env);
    await start('socket-client', { ...env, HC_SOCKET: join(root, 'owned.sock') });
    await start('explicit-starter', env, true);
    const proof = await cleanupLedger(ledger.path, 'test');
    expect(proof.clean, JSON.stringify(proof.survivors)).toBe(true);
    expect(proof.signalled.map(item => item.label)).toEqual(['socket-client', 'explicit-starter', 'ordinary']);
    expect(proof.phases.slice(0, 2)).toEqual([{ phase: 'app-stopped', ok: true }, { phase: 'local-stopped', ok: true }]);
  });
});
