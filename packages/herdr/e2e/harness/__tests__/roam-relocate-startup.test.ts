// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../../../../roam/src/cli.js';
import { enterHostingEnvironment } from '../../fixtures/roam-hosting.js';
import { invokeFixtureEnable, runRoamEnrollmentCommands, runRoamSetupCommands, type FixtureCommand, type RoamSetupInputs } from '../../fixtures/roam-setup.js';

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

  it('enables the hub once and enrolls all four aliases after the first success', async () => {
    const aliases = ['box-a', 'box-b', 'box-c', 'box-d'];
    const boxes = aliases.map((alias, index) => {
      const base = `/fixture/${alias}`;
      return { alias, operationId: `enroll-${alias}`, destination: `${base}/clone`, id: `00000000-0000-4000-8000-00000000000${index + 2}`,
        node: `${base}/node`, core: `${base}/hc`, coreUnit: 'herdr-core.service', root: `${base}/spider`, prefix: `${base}/runtime`,
        agent: `${base}/agent`, env: { HC_SESSION: alias }, cli: `${base}/runtime/cli.mjs` };
    });
    const calls: { host: FixtureCommand; argv: readonly string[] }[] = [];
    const run = async (host: FixtureCommand, argv: readonly string[]) => {
      calls.push({ host, argv });
      switch (argv[1]) {
        case 'setup': return { code: 0, reason: 'setup-complete', value: { machineId: hubId } };
        case 'provision': return { code: 0, reason: 'installed', value: { installedCli: boxes.find(box => box.alias === argv[2])?.cli } };
        case 'enable': return { code: 0, reason: 'roaming-enabled', value: null };
        case 'repo': return { code: 0, reason: 'repository-mapped', value: null };
        default: throw new Error(`unexpected command: ${argv.join(' ')}`);
      }
    };
    const ports = {
      run,
      async beforeProvision() { return null; },
      async afterProvision(_id: string, host: FixtureCommand) { return boxes.find(box => box.cli === host.cli)!.id; },
    };
    const result = await runRoamEnrollmentCommands({ ...input, boxes }, ports);
    expect(calls.filter(({ host, argv }) => host === hub && argv[1] === 'enable')).toHaveLength(1);
    const enrollments = calls.filter(({ host, argv }) => host === hub && argv[1] === 'provision');
    expect(enrollments.map(({ argv }) => [argv[2], argv[3], argv[argv.indexOf('--operation-id') + 1]])).toEqual([
      ['box-a', '--enroll', 'enroll-box-a'], ['box-b', '--enroll', 'enroll-box-b'],
      ['box-c', '--enroll', 'enroll-box-c'], ['box-d', '--enroll', 'enroll-box-d'],
    ]);
    expect(calls.filter(({ host, argv }) => host !== hub && argv[1] === 'enable').map(({ host }) => host.env.HC_SESSION)).toEqual(aliases);
    expect(calls.filter(({ argv }) => argv[1] === 'repo').map(({ argv }) => argv[4])).toEqual([input.source, ...boxes.map(box => box.destination)]);
    expect(result.hubId).toBe(hubId);
    expect([...result.boxes].map(([alias, box]) => [alias, box.id, box.cli, box.root, box.agent])).toEqual(
      boxes.map(box => [box.alias, box.id, box.cli, box.root, box.agent]));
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
