// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test, vi } from 'vitest';
import { PANE_ENDPOINT_BOOTSTRAP } from '../herdr/pane-installation.js';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { createPaneRemoteRequest } from '../herdr/pane-transport.js';
import type { PaneFolderMachine } from '../herdr/pane-folders.js';
const machine = { key: 'box-1.invalid', alias: 'box-1.invalid', label: 'box-1.invalid', coreId: 'core-1.invalid' as never, machineId: null, state: 'connected' as const };
const route = { on: 'core-1.invalid', coreId: 'core-1.invalid' as never, nodePath: '/usr/bin/node' };
const digest = 'a'.repeat(64);
test('remote pane effects use configured Node and endpoint with digest handshake', async () => {
  const exec = vi.fn(async (_on: string, argv: readonly string[]) => {
    const request = JSON.parse(argv.at(-1)!); return Buffer.from(JSON.stringify(request.op === 'handshake' ? { version: 1, op: 'handshake', protocol: 1, buildDigest: digest } : { version: 1, op: 'stop-viewer', outcome: { status: 'complete', reason: 'stopped', presentation: null } }));
  });
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route, exec });
  expect(await request(machine, { version: 1, op: 'stop-viewer', leaseId: 'lease-1' })).toMatchObject({ op: 'stop-viewer' });
  expect(exec).toHaveBeenCalledTimes(2);
  expect(exec.mock.calls[0]).toEqual(['core-1.invalid', ['/usr/bin/node', '-e', PANE_ENDPOINT_BOOTSTRAP, digest, '1', JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest })], expect.objectContaining({ timeoutMs: expect.any(Number), maxBytes: 1048576 })]);
});
test('changed routes and incompatible endpoints have no remote mutation', async () => {
  const resolveMachine = vi.fn().mockResolvedValueOnce(route).mockResolvedValue({ ...route, coreId: 'replacement' });
  const exec = vi.fn(async () => Buffer.from(JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest })));
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine, exec });
  await expect(request(machine, { version: 1, op: 'stop-viewer', leaseId: 'lease-1' })).rejects.toMatchObject({ code: 'machine-changed' });
  expect(exec).toHaveBeenCalledTimes(1);
  exec.mockClear(); exec.mockResolvedValue(Buffer.from(JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: 'b'.repeat(64) })));
  const incompatible = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route, exec });
  await expect(incompatible(machine, { version: 1, op: 'stop-viewer', leaseId: 'lease-1' })).rejects.toMatchObject({ code: 'pane-build-mismatch' });
  expect(exec).toHaveBeenCalledTimes(1);
});

test.each([
  ['pane-installation-missing', /rerun .*setup/i],
  ['pane-endpoint-build-mismatch', /rerun .*setup/i],
  ['pane-installation-unsafe', /redeploy/i],
  ['pane-endpoint-protocol-mismatch', /redeploy/i],
])('source refusal %s stays named and never falls back', async (code, guidance) => {
  const exec = vi.fn(async () => { throw new HerdrError('cli-exit', 'Failed', { stderr: JSON.stringify({ code, message: 'private-source-cwd' }) }); });
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route, exec });
  await expect(request(machine, { version: 1, op: 'stop-viewer', leaseId: 'lease-1' })).rejects.toMatchObject({ code, message: expect.stringMatching(guidance) });
  expect(exec).toHaveBeenCalledTimes(1);
});


test('remote handshake and request use the configured machine root', async () => {
  const exec = vi.fn(async (_on: string, argv: readonly string[]) => {
    const request = JSON.parse(argv.at(-1)!);
    return Buffer.from(JSON.stringify(request.op === 'handshake' ? { version: 1, op: 'handshake', protocol: 1, buildDigest: digest } : { version: 1, op: 'stop-viewer', outcome: { status: 'complete', reason: 'stopped', presentation: null } }));
  });
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => ({ ...route, globalRoot: '/srv/spider/global' }), exec });
  await request(machine, { version: 1, op: 'stop-viewer', leaseId: 'lease-1' });
  expect(exec.mock.calls.map(([, argv]) => argv.slice(0, 4))).toEqual([
    ['/usr/bin/env', 'SPIDER_GLOBAL_ROOT=/srv/spider/global', '/usr/bin/node', '-e'],
    ['/usr/bin/env', 'SPIDER_GLOBAL_ROOT=/srv/spider/global', '/usr/bin/node', '-e'],
  ]);
});
test('a changed machine root after handshake prevents the request', async () => {
  const resolveMachine = vi.fn().mockResolvedValueOnce({ ...route, globalRoot: '/srv/old' }).mockResolvedValue({ ...route, globalRoot: '/srv/new' });
  const exec = vi.fn(async () => Buffer.from(JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest })));
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine, exec });
  await expect(request(machine, { version: 1, op: 'stop-viewer', leaseId: 'lease-1' })).rejects.toMatchObject({ code: 'machine-changed' });
  expect(exec).toHaveBeenCalledTimes(1);
});


const stopRequest = { version: 1, op: 'stop-viewer', leaseId: 'lease-1' } as const;
const stopReply = { version: 1, op: 'stop-viewer', outcome: { status: 'complete', reason: 'stopped', presentation: null } };
function paneExec() {
  return vi.fn(async (_on: string, argv: readonly string[]) => {
    const value = JSON.parse(argv.at(-1)!);
    return Buffer.from(JSON.stringify(value.op === 'handshake'
      ? { version: 1, op: 'handshake', protocol: 1, buildDigest: value.buildDigest }
      : stopReply));
  });
}
function operations(calls: readonly (readonly [string, readonly string[]])[]) {
  return calls.map(([, argv]) => JSON.parse(argv.at(-1)!).op);
}

test('two requests to one admitted source send one handshake and two requests', async () => {
  const exec = paneExec();
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route, exec });
  expect(await request(machine, stopRequest)).toMatchObject(stopReply);
  expect(await request(machine, stopRequest)).toMatchObject(stopReply);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer']);
});

test('concurrent first requests share one handshake', async () => {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve: () => void) => { release = resolve; });
  const entered = new Promise<void>((resolve: () => void) => { started = resolve; });
  const exec = vi.fn(async (_on: string, argv: readonly string[]) => {
    const value = JSON.parse(argv.at(-1)!);
    if (value.op === 'handshake') { started(); await gate; }
    return Buffer.from(JSON.stringify(value.op === 'handshake'
      ? { version: 1, op: 'handshake', protocol: 1, buildDigest: value.buildDigest }
      : stopReply));
  });
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route, exec });
  const first = request(machine, stopRequest);
  const second = request(machine, stopRequest);
  await entered;
  release();
  expect(await Promise.all([first, second])).toEqual([stopReply, stopReply]);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer']);
});

test.each(['route', 'root', 'node path', 'digest'] as const)('a changed %s makes a new handshake and replaces the old key', async (part: 'route' | 'root' | 'node path' | 'digest') => {
  let current: { on: string; coreId: typeof route.coreId; nodePath: string; globalRoot?: string } = route;
  const exec = paneExec();
  const ports = { buildDigest: digest, resolveMachine: async () => current, exec };
  const request = createPaneRemoteRequest(ports);
  await request(machine, stopRequest);
  await request(machine, stopRequest);
  if (part === 'route') current = { ...route, on: 'new-route.invalid' };
  if (part === 'root') current = { ...route, globalRoot: '/srv/new' };
  if (part === 'node path') current = { ...route, nodePath: '/opt/node' };
  if (part === 'digest') ports.buildDigest = 'b'.repeat(64);
  await request(machine, stopRequest);
  await request(machine, stopRequest);
  current = route;
  ports.buildDigest = digest;
  await request(machine, stopRequest);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer', 'handshake', 'stop-viewer', 'stop-viewer', 'handshake', 'stop-viewer']);
});

test('a failed request drops the cache entry so the next request handshakes again', async () => {
  const base = paneExec();
  let fail = false;
  const exec = vi.fn(async (on: string, argv: readonly string[]) => {
    if (fail && JSON.parse(argv.at(-1)!).op !== 'handshake') throw new HerdrError('transport-failed', 'Transport failed');
    return base(on, argv);
  });
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route, exec });
  await request(machine, stopRequest);
  await request(machine, stopRequest);
  fail = true;
  await expect(request(machine, stopRequest)).rejects.toMatchObject({ code: 'transport-failed' });
  fail = false;
  await request(machine, stopRequest);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer', 'stop-viewer', 'handshake', 'stop-viewer']);
});

test('a route resolution failure drops the entry and the next resolved request handshakes again', async () => {
  const exec = paneExec();
  let available = true;
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => {
    if (!available) throw new HerdrError('machine-changed', 'Configured pane endpoint route is unavailable');
    return route;
  }, exec });
  await request(machine, stopRequest);
  await request(machine, stopRequest);
  available = false;
  await expect(request(machine, stopRequest)).rejects.toMatchObject({ code: 'machine-changed' });
  available = true;
  await request(machine, stopRequest);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer', 'handshake', 'stop-viewer']);
});

test('a redeployed source refuses with the named build mismatch and drops the cache entry', async () => {
  const base = paneExec();
  let redeployed = false;
  const exec = vi.fn(async (on: string, argv: readonly string[]) => {
    if (redeployed && JSON.parse(argv.at(-1)!).op !== 'handshake') {
      throw new HerdrError('cli-exit', 'Failed', { stderr: JSON.stringify({ code: 'pane-endpoint-build-mismatch' }) });
    }
    return base(on, argv);
  });
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route, exec });
  await request(machine, stopRequest);
  await request(machine, stopRequest);
  redeployed = true;
  await expect(request(machine, stopRequest)).rejects.toMatchObject({ code: 'pane-endpoint-build-mismatch', message: expect.stringMatching(/rerun .*setup/i) });
  redeployed = false;
  await request(machine, stopRequest);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer', 'stop-viewer', 'handshake', 'stop-viewer']);
});

test('the route is checked before and after every request, with or without the cache', async () => {
  let resolutions = 0;
  const exec = paneExec();
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => { resolutions++; return route; }, exec });
  await request(machine, stopRequest);
  expect(resolutions).toBe(3);
  await request(machine, stopRequest);
  expect(resolutions).toBe(6);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer']);
});


test('different cores have separate cached handshakes', async () => {
  const other = { ...machine, key: 'box-2.invalid', alias: 'box-2.invalid', coreId: 'core-2.invalid' as never };
  const exec = paneExec();
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async (selected: PaneFolderMachine) => ({ ...route, on: selected.coreId, coreId: selected.coreId }), exec });
  await request(machine, stopRequest);
  await request(machine, stopRequest);
  await request(other, stopRequest);
  await request(other, stopRequest);
  await request(machine, stopRequest);
  expect(operations(exec.mock.calls)).toEqual(['handshake', 'stop-viewer', 'stop-viewer', 'handshake', 'stop-viewer', 'stop-viewer', 'stop-viewer']);
});

test.each(['before', 'after'] as const)('a route change %s a cached request is refused and clears admission', async (boundary: 'before' | 'after') => {
  let count = 0;
  let changeAt = 0;
  const exec = paneExec();
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => {
    count++;
    return count === changeAt ? { ...route, on: 'changed-route.invalid' } : route;
  }, exec });
  await request(machine, stopRequest);
  changeAt = count + (boundary === 'before' ? 2 : 3);
  await expect(request(machine, stopRequest)).rejects.toMatchObject({ code: 'machine-changed' });
  changeAt = 0;
  await request(machine, stopRequest);
  expect(operations(exec.mock.calls)).toEqual(boundary === 'before'
    ? ['handshake', 'stop-viewer', 'handshake', 'stop-viewer']
    : ['handshake', 'stop-viewer', 'stop-viewer', 'handshake', 'stop-viewer']);
});
