import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runHerdrCli } from '../../../herdr/src/setup/cli.js';
import { createProductionHerdrCliPorts } from '../herdr/ports.js';
import { createProcessInventory } from '../herdr/process-inventory.js';
import { configFixtureCwd } from './herdr-config-fixture.js';
import { usePlatform } from '../../../herdr/src/__tests__/fake-platform.js';

const launch = vi.hoisted(() => ({ bin: '', agent: '' }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args),
    spawn: (command: string, args: readonly string[], options: import('node:child_process').SpawnOptions) => {
    if (launch.bin && (command !== 'pi' || !args.includes('--session') || options.env?.PATH !== launch.bin || options.env.PI_CODING_AGENT_DIR !== launch.agent)) throw new Error('Unexpected session launcher');
    return actual.spawn(command, args, options);
  } };
});

let root = '';
afterEach(async () => { launch.bin = ''; vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });

it.each([undefined, 'different-agent'])('resume pins the configured pi directory when the shell has %s', async shellDirectory => {
  const scratch = resolve('.spider/scratch/tmp'); await mkdir(scratch, { recursive: true });
  root = await mkdtemp(join(scratch, 'resume-agent-'));
  execFileSync('git', ['init', '-q', root]);
  const home = join(root, 'home'), bin = join(root, 'bin'), configured = join(root, "configured agent's directory");
  for (const directory of [home, bin, configured]) await mkdir(directory);
  const file = join(root, 'saved.jsonl'), receipt = join(root, 'launched.json'), configPath = join(root, 'config.json');
  await writeFile(file, JSON.stringify({ type: 'session', version: 3, id: 'saved', cwd: root }) + '\n');
  await writeFile(configPath, JSON.stringify({ enabled: true,
    app: { binary: join(root, 'unused-app'), home: join(root, 'app') },
    core: { binary: join(root, 'unused-hc'), config: join(root, 'core.toml') },
    agentDirectory: configured, globalRoot: root, shellRc: join(root, 'rc'), spaces: [], machines: [] }));
  const pi = join(bin, 'pi.mjs');
  await writeFile(pi, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(receipt)}, JSON.stringify({ agentDirectory: process.env.PI_CODING_AGENT_DIR, argv: process.argv.slice(2), cwd: process.cwd() }));\nsetTimeout(() => process.exit(0), 500);\n`);
  await writeFile(join(bin, 'pi'), `#!/bin/sh\nexec '${process.execPath}' '${pi}' "$@"\n`, { mode: 0o700 });
  launch.bin = bin; launch.agent = configured;
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, SPIDER_GLOBAL_ROOT: root,
    PATH: bin };
  delete env.PI_CODING_AGENT_DIR;
  if (shellDirectory !== undefined) env.PI_CODING_AGENT_DIR = join(root, shellDirectory);
  const cli = configFixtureCwd(createProductionHerdrCliPorts(root, env), root), errors: string[] = [];
  cli.stderr = message => errors.push(message);
  try {
    expect(env.PI_CODING_AGENT_DIR).not.toBe(configured);
    const code = await runHerdrCli(['resume', '--config', configPath, '--file', file, '--session-id', 'saved', '--cwd', root], cli);
    expect(code, errors.join('\n')).toBe(0);
    expect(errors).toEqual([]);
    expect(JSON.parse(await readFile(receipt, 'utf8'))).toEqual({ agentDirectory: configured, argv: ['--session', file], cwd: root });
  } finally { await cli.dispose(); }
});

it('resume starts the selected Pi after the previous bin disappears', async () => {
  root = await mkdtemp(join(tmpdir(), 'resume-path-'));
  execFileSync('git', ['init', '-q', root]);
  const first = join(root, 'first'), second = join(root, 'second'), link = join(root, 'node-bin');
  const home = join(root, 'home'), agent = join(root, 'agent'), file = join(root, 'saved.jsonl');
  for (const dir of [first, second, home, agent]) await mkdir(dir);
  for (const dir of [first, second]) await symlink(process.execPath, join(dir, 'node'));
  const receipt = join(root, 'receipt'), socketPath = join(root, 'ready.sock');
  await writeFile(join(second, 'pi'), `#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs'; import {connect} from 'node:net';\nwriteFileSync(${JSON.stringify(receipt)}, 'selected'); const s = connect(${JSON.stringify(socketPath)}); s.on('end', () => process.exit(0));\n`, { mode: 0o700 });
  await symlink(first, link); await symlink(second, join(root, 'next')); await rename(join(root, 'next'), link); await rm(first, { recursive: true });
  await writeFile(file, JSON.stringify({ type: 'session', version: 3, id: 'saved', cwd: root }) + '\n');
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ enabled: true, app: { binary: join(root, 'app-bin'), home: join(root, 'app') },
    core: { binary: join(root, 'hc'), config: join(root, 'core.toml') }, agentDirectory: agent, globalRoot: root, shellRc: join(root, 'rc'), spaces: [], machines: [] }));
  let accepted!: (socket: Socket) => void, transferred!: () => void, connection: Socket | undefined;
  const connected = new Promise<Socket>(resolve => { accepted = resolve; });
  const transfer = new Promise<void>(resolve => { transferred = resolve; });
  const server = createServer(socket => accepted(socket));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  const inventory: typeof createProcessInventory = (...args) => {
    const real = createProcessInventory(...args);
    return { ...real, processes: async () => [], leases: { ...real.leases, transfer: async (...values) => { await real.leases.transfer(...values); transferred(); } } };
  };
  const env = { ...process.env, HOME: home, SPIDER_GLOBAL_ROOT: root, PATH: `${first}:/usr/bin:/bin` };
  const cli = configFixtureCwd(createProductionHerdrCliPorts(root, env, {}, { processInventory: inventory }), root), errors: string[] = [];
  cli.stderr = message => errors.push(message);
  usePlatform('darwin');
  try {
    const running = runHerdrCli(['resume', '--config', configPath, '--file', file, '--session-id', 'saved', '--cwd', root], cli);
    const outcome = await Promise.race([connected.then(socket => ({ socket })), running.then(code => ({ code }))]);
    if ('code' in outcome) {
      expect(outcome.code, errors.join('\n')).toBe(0);
      throw new Error('Pi exited before the fixture handshake');
    }
    connection = outcome.socket;
    expect(await Promise.race([transfer.then(() => true), running.then(() => false)])).toBe(true);
    connection.end();
    expect(await running, errors.join('\n')).toBe(0);
    expect(await readFile(receipt, 'utf8')).toBe('selected');
  } finally {
    connection?.destroy(); await cli.dispose();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
