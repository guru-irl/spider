// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import type { SetupRequest } from '../../../herdr/src/setup/installer.js';
import { createProductionHerdrCliPorts } from '../herdr/ports.js';

const fake = vi.hoisted(() => ({ exec: vi.fn(), machines: vi.fn() }));
vi.mock('../../../herdr/src/client/argv-client.js', () => ({ createArgvClient: () => ({ exec: fake.exec }) }));
vi.mock('@spider/herdr/client/hc', async importOriginal => ({ ...await importOriginal<typeof import('@spider/herdr/client/hc')>(), createHcClient: () => ({ machines: fake.machines, dispose: () => {} }) }));

test('doctor passes the machine root to the remote endpoint handshake', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pane-root-doctor-'));
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); vi.clearAllMocks(); });
  mkdirSync(join(root, 'dist', 'herdr'), { recursive: true });
  writeFileSync(join(root, 'dist', 'herdr', 'pane-endpoint.mjs'), 'endpoint fixture');
  fake.machines.mockResolvedValue([{ id: 'core-1.invalid', name: 'box-1.invalid', aliases: [], state: 'connected' }]);
  fake.exec.mockImplementation(async (_on: string, argv: string[]) => {
    const request = JSON.parse(argv.at(-1)!);
    return Buffer.from(JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: request.buildDigest }));
  });
  const config = parseHerdrConfig({ app: { binary: '/bin/app', home: '/app' }, core: { binary: '/bin/hc', config: '/core' }, agentDirectory: '/agent', globalRoot: '/global', shellRc: '/shell', spaces: [], paneSource: false, machines: [{ name: 'box-1.invalid', aliases: [], runtime: { cwd: null, directory: '/runtime', commands: {} }, paneSource: true, nodePath: '/usr/bin/node', globalRoot: '/srv/spider/global' }] });
  const request = { config } as SetupRequest;
  const ports = createProductionHerdrCliPorts(root, {});
  onTestFinished(() => ports.dispose());
  const report = await (await ports.doctorParts(request)).inspect('pane-installation', request);
  expect(report.failures).toEqual([]);
  expect(fake.exec).toHaveBeenCalledTimes(2);
  expect(fake.exec.mock.calls.map(([, argv]) => argv.slice(0, 3))).toEqual([['/usr/bin/env', 'SPIDER_GLOBAL_ROOT=/srv/spider/global', '/usr/bin/node'], ['/usr/bin/env', 'SPIDER_GLOBAL_ROOT=/srv/spider/global', '/usr/bin/node']]);
});
