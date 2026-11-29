// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, it, vi } from 'vitest';
import { runRoamSetupCommands, type FixtureCommand, type RoamSetupInputs } from '../../fixtures/roam-setup.js';

const hubId = '00000000-0000-4000-8000-000000000001';
const boxId = '00000000-0000-4000-8000-000000000002';
const installed = '/fixture/box/runtime/installed/dist/roam/cli.mjs';
const hub: FixtureCommand = { side: 'local', node: '/fixture/node', cli: '/fixture/dist/roam/cli.mjs', env: { HC_SESSION: 'hub' } };
const input: RoamSetupInputs = { hub, hubCore: '/fixture/hc', alias: 'build-box', release: '/fixture/release.tgz', operationId: 'setup-provision',
  repoKey: 'fixture-repo', source: '/fixture/source', destination: '/fixture/box/clone',
  box: { node: '/fixture/box/node', core: '/fixture/box/hc', coreUnit: 'herdr-core.service', root: '/fixture/box/spider',
    prefix: '/fixture/box/runtime', agent: '/fixture/box/agent', env: { HC_SESSION: 'box' } } };

describe('relocation fixture setup', () => {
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
