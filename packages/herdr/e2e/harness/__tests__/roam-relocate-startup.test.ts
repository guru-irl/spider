// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../../../../roam/src/cli.js';
import { enterHostingEnvironment } from '../../fixtures/roam-hosting.js';
import { invokeFixtureEnable, runRoamSetupCommands, type FixtureCommand, type RoamSetupInputs } from '../../fixtures/roam-setup.js';

const hubId = '00000000-0000-4000-8000-000000000001';
const boxId = '00000000-0000-4000-8000-000000000002';
const installed = '/fixture/box/runtime/installed/dist/roam/cli.mjs';
const hub: FixtureCommand = { side: 'local', node: '/fixture/node', cli: '/fixture/dist/roam/cli.mjs', env: { HC_SESSION: 'hub' } };
const input: RoamSetupInputs = { hub, hubCore: '/fixture/hc', alias: 'build-box', release: '/fixture/release.tgz', operationId: 'setup-provision',
  repoKey: 'fixture-repo', source: '/fixture/source', destination: '/fixture/box/clone',
  box: { node: '/fixture/box/node', core: '/fixture/box/hc', coreUnit: 'herdr-core.service', root: '/fixture/box/spider',
    prefix: '/fixture/box/runtime', agent: '/fixture/box/agent', env: { HC_SESSION: 'box' } } };

describe('relocation fixture setup', () => {
  it('enables a fresh hub using the build identity in the packed extension', async () => {
    const dir = await mkdtemp(resolve('.spider/scratch/setup-'));
    try {
      const release = join(dir, 'package'), root = join(dir, 'spider'), agent = join(dir, 'agent');
      const dist = join(release, 'dist'), cli = join(dist, 'roam', 'cli.mjs');
      await mkdir(join(dist, 'roam'), { recursive: true });
      await mkdir(agent, { mode: 0o700 });
      await writeFile(join(release, 'package.json'), '{"name":"@guru-irl/spider"}');
      await writeFile(cli, '');
      await writeFile(join(dist, 'roam', 'cli-main.mjs'), '');
      await writeFile(join(dist, 'extension.js'), '// SPIDER_BUILD_ID=01234567@2026-01-01T00:00:00.000Z v0.1.0\n');
      const node = process.execPath;
      const env = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH ?? '', SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: agent,
        SPIDER_ROAM_PI: node, HC_SESSION: 'setup-hub', HC_SOCKET: join(dir, 'hc.sock'), SPIDER_TEST_FIXTURE_CHECKOUT: resolve('.') };
      const restore = enterHostingEnvironment(env);
      try {
        let output = '';
        const code = await main(['roam', 'setup', '--hc', node, '--json'], { out: line => { output += line; }, err: line => { output += line; } });
        expect(code, output).toBe(0);
      } finally { restore(); }
      const calls: string[] = [];
      const result = await invokeFixtureEnable(main, { side: 'local', node, cli, env }, ['roam', 'enable', '--json'], {
        launchd: { plistDir: join(dir, 'LaunchAgents'), serviceHome: dir, async launchctl([action]) { calls.push(action); } },
      });
      expect(result.code, result.diagnostic).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ reason: 'roaming-enabled' });
      expect(JSON.parse(await readFile(join(root, 'roam/config.json'), 'utf8'))).toMatchObject({ enabled: true });
      expect(calls).toEqual(['bootout', 'bootstrap']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('uses the public commands, and both clones are mapped before Pi can start', async () => {
    const calls: unknown[] = [];
    const box: FixtureCommand = { side: 'dest', node: input.box.node, cli: installed, env: input.box.env };
    const before = { pid: 12, start: 'before', inode: '42' };
    const run = vi.fn(async (host: FixtureCommand, argv: readonly string[]) => {
      calls.push([host, argv]);
      if (argv[1] === 'setup') return { code: 0, reason: 'setup-complete', value: { machineId: hubId } };
      if (argv[1] === 'provision') return { code: 0, reason: 'installed-hosting-disabled', value: { installedCli: installed } };
      return { code: 0, reason: argv[1] === 'enable' ? 'roaming-enabled' : 'repository-mapped', value: null };
    });
    const result = await runRoamSetupCommands(input, { run,
      async beforeProvision(id) { calls.push(['before provision', id]); return before; },
      async afterProvision(id, destination, observed) { calls.push(['after provision', id, destination, observed]); return boxId; },
    });
    expect(result).toEqual({ hubId, boxId, box });
    expect(calls).toEqual([
      [hub, ['roam', 'setup', '--hc', '/fixture/hc', '--json']],
      [hub, ['roam', 'enable', '--json']],
      ['before provision', hubId],
      [hub, ['roam', 'provision', 'build-box', '--enroll', '--node', '/fixture/box/node', '--hc', '/fixture/box/hc',
        '--box-root', '/fixture/box/spider', '--npm-prefix', '/fixture/box/runtime', '--agent-dir', '/fixture/box/agent',
        '--core-unit', 'herdr-core.service', '--release', '/fixture/release.tgz', '--operation-id', 'setup-provision',
        '--use-destination-auth', '--yes', '--json']],
      ['after provision', hubId, box, before],
      [box, ['roam', 'enable', '--json']],
      [hub, ['roam', 'repo', 'map', 'fixture-repo', '/fixture/source', '--json']],
      [box, ['roam', 'repo', 'map', 'fixture-repo', '/fixture/box/clone', '--json']],
    ]);
  });

  it('does not provision if hub enable fails or invoke a relative CLI from a receipt', async () => {
    const beforeProvision = vi.fn(async () => null), afterProvision = vi.fn(async () => boxId);
    const setup = { code: 0, reason: 'setup-complete', value: { machineId: hubId } };
    const run = vi.fn<(_host: FixtureCommand, _argv: readonly string[]) => Promise<{ code: number; reason: string; value: unknown; message?: string }>>();
    const explanation = 'Cannot verify the control process identity. ';
    run.mockResolvedValueOnce(setup).mockResolvedValueOnce({ code: 1, reason: 'enable-unavailable', value: null, message: explanation.repeat(100) });
    await expect(runRoamSetupCommands(input, { run, beforeProvision, afterProvision })).rejects.toThrow(
      new Error(`roam enable failed: enable-unavailable: ${explanation.repeat(100).slice(0, 2000)}`),
    );
    expect(beforeProvision).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
    run.mockClear().mockResolvedValueOnce(setup).mockResolvedValueOnce({ code: 0, reason: 'roaming-enabled', value: null })
      .mockResolvedValueOnce({ code: 0, reason: 'installed', value: { installedCli: 'relative/cli.mjs' } });
    await expect(runRoamSetupCommands(input, { run, beforeProvision, afterProvision })).rejects.toThrow('installed CLI');
    expect(afterProvision).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(3);
  });
});
