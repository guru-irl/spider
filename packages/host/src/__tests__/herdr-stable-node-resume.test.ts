// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { Generation, Owner, SessionId, TerminalIdentity } from '../../../herdr/src/contracts.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { createTerminalRegistry } from '../../../herdr/src/sessions/registry.js';
import { usePlatform } from '../../../herdr/src/__tests__/fake-platform.js';
import { createProductionHerdrCliPorts } from '../herdr/ports.js';
import { createProcessInventory } from '../herdr/process-inventory.js';

const core = vi.hoisted(() => ({ terminal: null as TerminalIdentity | null }));
vi.mock('@spider/herdr/client/hc', async original => {
  const actual = await original<typeof import('@spider/herdr/client/hc')>();
  return { ...actual, createHcClient: () => ({ caller: async () => core.terminal, dispose: async () => {} }), invokeCli: async () => ({ pid: process.pid }) };
});

test.each([['broken', 'offer'], ['broken', 'auto'], ['other', 'offer']] as const)('resume %s link in %s mode offers the saved session with a working Node path', async (kind, mode) => {
  usePlatform('darwin');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'node-offer-'));
  onTestFinished(() => rm(root, { recursive: true, force: true })); await chmod(root, 0o700);
  const terminal = { coreId: 'core', terminalId: 't1', address: 't1', socket: join(root, 'socket'), sessionNamespace: 'test' } as TerminalIdentity;
  core.terminal = terminal;
  const file = join(root, 'session.jsonl'); await writeFile(file, JSON.stringify({ type: 'session', id: 's1', cwd: root }) + '\n');
  const owner: Owner = { terminal, sessionId: 's1' as SessionId, generation: 'g1' as Generation, sessionFile: file, cwd: root, name: 'Saved' };
  await createTerminalRegistry(join(root, 'herdr')).record({ owner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: join(root, 'agent'), extensionArguments: [] }, activityId: '0123456789abcdef0123456789abcdef' }, { pid: 2147483647, startIdentity: 'old' });
  const bin = join(root, 'bin'); await mkdir(bin);
  if (kind === 'other') await writeFile(join(bin, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o700 });
  await symlink(bin, join(root, 'node-bin'));
  const config = parseHerdrConfig({ app: { binary: '/app', home: root }, core: { binary: '/hc', config: join(root, 'core') }, agentDirectory: join(root, 'agent'), globalRoot: root, shellRc: join(root, 'rc'), spaces: [], machines: [], resume: mode });
  const ports = createProductionHerdrCliPorts(root, { ...process.env, SPIDER_GLOBAL_ROOT: root });
  const errors = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const output = await ports.resumeOffer!({ config, configPath: join(root, 'config.json'), packageRoot: root, journalRoot: join(root, 'journal') });
    expect(output).toContain(mode === 'auto' ? 'Resuming Saved' : 'Resume Saved');
    expect(output).toContain(`command '${kind === 'other' ? join(root, 'node-bin/node') : process.execPath}'`);
    expect(errors).not.toHaveBeenCalled();
  } finally { errors.mockRestore(); await ports.dispose(); }
}, 30_000);

test('resume starts a Pi on PATH when the Node link is broken', async () => {
  usePlatform('darwin');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'node-resume-'));
  onTestFinished(() => rm(root, { recursive: true, force: true })); await chmod(root, 0o700);
  const bin = join(root, 'bin'), agent = join(root, 'agent'); await mkdir(bin); await mkdir(agent);
  const file = join(root, 'session.jsonl'), receipt = join(root, 'started'), script = join(root, 'pi.mjs'), socketPath = join(root, 'ready.sock');
  await writeFile(file, JSON.stringify({ type: 'session', id: 's1', cwd: root }) + '\n');
  await writeFile(script, `import {writeFileSync} from 'node:fs'; import {connect} from 'node:net'; writeFileSync(${JSON.stringify(receipt)}, 'started'); const s = connect(${JSON.stringify(socketPath)}); s.on('end', () => process.exit(0));\n`);
  await writeFile(join(bin, 'pi'), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o700 });
  await symlink(join(root, 'missing-bin'), join(root, 'node-bin'));
  const config = parseHerdrConfig({ app: { binary: '/app', home: root }, core: { binary: '/hc', config: join(root, 'core') }, agentDirectory: agent, globalRoot: root, shellRc: join(root, 'rc'), spaces: [], machines: [] });
  const env: NodeJS.ProcessEnv = { ...process.env, SPIDER_GLOBAL_ROOT: root, PATH: `${bin}:/usr/bin:/bin` }; delete env.HC_TERMINAL_ID; delete env.HC_TERMINAL_SOCKET;
  let accepted!: (socket: Socket) => void, transferred!: () => void, connection: Socket | undefined;
  const connected = new Promise<Socket>(resolve => { accepted = resolve; });
  const transfer = new Promise<void>(resolve => { transferred = resolve; });
  const server = createServer(socket => accepted(socket));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  const inventory: typeof createProcessInventory = (...args) => {
    const real = createProcessInventory(...args);
    return { ...real, processes: async () => [], leases: { ...real.leases, transfer: async (...values) => { await real.leases.transfer(...values); transferred(); } } };
  };
  const ports = createProductionHerdrCliPorts(root, env, {}, { processInventory: inventory });
  try {
    const running = ports.resume!({ config, configPath: join(root, 'config.json'), packageRoot: root, journalRoot: join(root, 'journal') }, { file, sessionId: 's1', cwd: root });
    const outcome = await Promise.race([connected.then(socket => ({ socket })), running.then(() => ({ exited: true }))]);
    if ('exited' in outcome) throw new Error('Pi exited before the fixture handshake');
    connection = outcome.socket;
    expect(await Promise.race([transfer.then(() => true), running.then(() => false)])).toBe(true);
    connection.end(); await running;
    expect(await readFile(receipt, 'utf8')).toBe('started');
  } finally {
    connection?.destroy(); await ports.dispose();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);
