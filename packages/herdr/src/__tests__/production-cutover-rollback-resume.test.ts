// SPDX-License-Identifier: MIT
import { expect, it, onTestFinished } from 'vitest';
import { writeFile, access, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { connect } from 'node:net';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createTerminalRegistry, writePrivateJson } from '../sessions/registry.js';
import { fixture, until, realCoreAvailable } from './production-cutover-fixture.js';

if (process.env.SPIDER_HERDR_E2E === '1' && !realCoreAvailable) console.warn('Skipping isolated core acceptance: hc is not installed');
for (const mode of ['fake', 'hc'] as const) {
  const test = mode === 'hc' ? it.skipIf(process.env.SPIDER_HERDR_E2E !== '1' || !realCoreAvailable) : it;
  test(`production resume never overwrites pi's authoritative mapping (${mode})`, async () => {
    const f = await fixture(mode, true);
    try {
      await writeFile(join(f.root, 'resume-gate-enabled'), 'enabled');
      await writePrivateJson(f.control, { activationDelay: 0 });
      const registry = createTerminalRegistry(join(f.request.config.globalRoot, 'herdr'));
      await registry.record({ owner: { ...f.h.owner!, sessionId: 'selected' as never, generation: 'offered' as never, sessionFile: f.file, cwd: f.root, name: 'Selected' },
        recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: f.request.config.agentDirectory, extensionArguments: [] } });
      expect((await registry.get(f.h.owner!.terminal))?.owner.generation).toBe('offered');
      const command = await f.runInTerminal(['resume', '--config', f.request.configPath, '--file', f.file, '--session-id', 'selected', '--cwd', f.root]);
      let earlyExit: { code: number | null; stderr: string } | undefined;
      void command.result.then(result => { earlyExit = result; });
      await until(async () => {
        if (earlyExit) throw new Error(`Resume exited before readiness (${earlyExit.code}): ${earlyExit.stderr}`);
        try { await access(join(f.root, 'ready')); return true; } catch { return false; }
      });
      await until(async () => existsSync(join(f.root, 'resume-gate-paused')));
      await writeFile(join(f.root, 'resume-gate-release'), 'release');
      await until(async () => existsSync(join(f.root, 'resume-gate-finished')));
      expect((await registry.list())[0].owner).toMatchObject({ generation: 'authoritative', name: 'Selected' });
      await writePrivateJson(f.control, { exit: true }); const result = await command.result; expect(result.code, result.stderr).toBe(0);
    } finally { await writeFile(join(f.root, 'resume-gate-release'), 'release').catch(() => {}); await f.h.close(); }
  }, 60000);
  test(`production resume offer declines without launching and reuses the kept address (${mode})`, async () => {
    const f = await fixture(mode, true);
    try {
      const identity = f.h.owner!.terminal, registry = createTerminalRegistry(join(f.request.config.globalRoot, 'herdr'));
      const { coreStartedAt } = await import('../../../host/src/herdr/ports.js');
      const epoch = await coreStartedAt(f.h.hcBinary, f.h.localEnv);
      await registry.record({ owner: { ...f.h.owner!, sessionId: 'selected' as never, sessionFile: f.file, name: 'Selected' }, recordedAt: epoch + 1, coreStartedAt: epoch, environment: { agentDirectory: f.request.config.agentDirectory, extensionArguments: [] } });
      const before = await (await f.runInTerminal(['resume-offer', '--config', f.request.configPath])).result; expect(before.code, before.stderr).toBe(0);
      const quiet = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', before.stdout], { cwd: f.root, encoding: 'utf8' });
      expect(quiet.status, quiet.stderr).toBe(0); expect(quiet.stdout).toBe(''); expect(quiet.stderr).toBe('');
      expect(await f.launches()).toEqual([]);
      const original = await f.h.cli(['get', identity.address, '--json']) as { pid?: number }, { processStartTime } = await import('../../../subagents/src/process-identity.js');
      const originalStart = original.pid ? processStartTime(original.pid) : null;
      await writeFile(f.request.config.core.config, 'notes = false\nshell = ' + JSON.stringify(f.shellArgv) + '\n');
      // POSIX process birth timestamps have one-second precision. Restart only
      // after the old core's epoch has passed that boundary.
      await until(async () => Date.now() >= epoch + 1000);
      if (mode === 'hc') {
        await f.h.cli(['keep', identity.address, '--json']);
        await f.h.cli(['server', 'restart', '--json']);
        if (original.pid && originalStart && processStartTime(original.pid) === originalStart) process.kill(original.pid, 'SIGKILL');
      } else {
        const { pid } = await f.h.cli(['server', 'status', '--json']) as { pid: number };
        const oldStart = processStartTime(pid);
        expect(oldStart).not.toBeNull();
        // Keep the old core's close callback pending until the replacement binds.
        const held = connect(f.h.localSocket);
        let replacementPid: number;
        try {
          await once(held, 'connect');
          await f.h.cli(['server', 'stop', '--json']);
          if (original.pid && originalStart && processStartTime(original.pid) === originalStart) process.kill(-original.pid, 'SIGKILL');
          await until(async () => !existsSync(f.h.localSocket));
          const replacement = await f.h.cli(['server', 'start', '--json']) as { pid: number };
          replacementPid = replacement.pid;
          f.h.trackProcess(replacementPid, 'replacement');
          expect(replacementPid).not.toBe(pid);
        } finally { held.destroy(); }
        await until(async () => processStartTime(pid) !== oldStart);
        expect(await f.h.cli(['server', 'status', '--json'])).toMatchObject({ pid: replacementPid });
        await f.startTerminalShell(f.h.owner);
      }
      const offer = await (await f.runInTerminal(['resume-offer', '--config', f.request.configPath])).result; expect(offer.code, offer.stderr).toBe(0); expect(offer.stdout).toContain('spider_resume'); expect(offer.stdout).toContain('Selected');
      expect(await f.launches()).toEqual([]);
      const command = await f.runInTerminal(['resume', '--config', f.request.configPath, '--file', f.file, '--session-id', 'selected', '--cwd', f.root]);
      await until(async () => (await registry.list())[0].owner.generation === 'authoritative');
      expect((await registry.list())[0].owner.terminal.address).toBe(identity.address);
      await writePrivateJson(f.control, { exit: true }); const result = await command.result; expect(result.code, result.stderr).toBe(0);
      expect((await f.h.hc.get(identity.address)).state).toBe('live');
    } finally { await f.h.close(); }
    expect(await f.h.remainingOwnedResources()).toEqual([]);
  }, 60000);
}

it('publishes a whole terminal command result', async () => {
  const ready = fixture('fake', true);
  let result: Promise<unknown> | undefined;
  onTestFinished(async () => {
    const f = await ready.catch(() => undefined);
    await f?.h.close();
    await result?.catch(() => {});
  });
  const f = await ready;
  const command = await f.runInTerminal(['--help'], { holdDoneWrite: true });
  result = command.result;
  // The reader can reject during the hold. Observe it below without an unhandled rejection.
  void result.catch(() => {});
  await until(async () => existsSync(command.done + '.held'));
  if (existsSync(command.done)) {
    expect(JSON.parse(await readFile(command.done, 'utf8'))).toMatchObject({ code: 0, signal: null });
  }
  await writeFile(command.done + '.go', '');
  expect(await result).toMatchObject({ code: 0, signal: null, stdout: expect.stringContaining('usage:'), stderr: '' });
});
