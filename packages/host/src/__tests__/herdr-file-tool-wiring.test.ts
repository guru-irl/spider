import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { HcArgvClient, HcEventStream, HerdrConfig, TerminalSummary } from '@spider/herdr';
import { parseHerdrConfig } from '@spider/herdr/config';
import spiderExtension from '../extension.js';
import * as herdr from '../herdr/mount.js';
import { createHostSessionFixture, hostUnitPorts } from './fixtures/pi-events.js';

const boundary = vi.hoisted(() => ({
  live: true,
  terminal: { coreId: 'fixture-core', socket: '', sessionNamespace: 'fixture', terminalId: 't1', address: 'fixture-core/t1' },
  machines: vi.fn(async () => [{ id: 'workbench-core', name: 'workbench.invalid', aliases: [], state: 'connected', sessionNamespace: 'remote', runtime: null }]),
  exec: vi.fn<HcArgvClient['exec']>(),
}));
vi.mock('@spider/herdr/client/hc', async importOriginal => ({
  ...await importOriginal<typeof import('@spider/herdr/client/hc')>(),
  createHcClient: () => ({
    identity: async () => boundary.terminal, caller: async () => boundary.terminal,
    machines: boundary.machines, onMachineAvailable: () => () => {}, dispose: async () => {},
    events(): HcEventStream {
      const terminal: TerminalSummary = { address: boundary.terminal.address as TerminalSummary['address'], state: 'live',
        parent: null, labels: {}, status: null, exitCode: null, reason: null, signal: null, finishedAt: null, cols: 80, rows: 24 };
      let disposed = false;
      return { ready: Promise.resolve(), lookup: async address => address === terminal.address ? terminal : null,
        subscribe(listener) { let listening = true; queueMicrotask(() => { if (!disposed && listening) listener({ type: 'snapshot', seq: 1, terminals: [terminal] }); }); return () => { listening = false; }; },
        dispose() { disposed = true; },
      };
    },
  }),
  invokeCli: async (_binary: string, args: string[]) => {
    if (args.join(' ') !== 'server status --json') throw new Error('Unexpected fixture CLI request');
    return { pid: process.pid };
  },
}));
vi.mock('@spider/herdr/client/liveness', () => ({ isCoreAvailable: async () => boundary.live }));
vi.mock('../../../herdr/src/client/argv-client.js', () => ({ createArgvClient: () => ({ exec: boundary.exec }) }));
vi.mock('../../../subagents/src/process-identity.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../subagents/src/process-identity.js')>(),
  processStartTime: () => 'posix:Mon May 18 12:00:00 2026',
}));
vi.mock('@spider/herdr/jobs/handoff', async importOriginal => ({
  ...await importOriginal<typeof import('@spider/herdr/jobs/handoff')>(), processStartIdentity: () => 'fixture-process',
}));
vi.mock('@spider/herdr/jobs/monitor', async importOriginal => ({
  ...await importOriginal<typeof import('@spider/herdr/jobs/monitor')>(),
  createJobMonitor: () => ({ async activate() {}, async shutdown() {}, async dispose() {} }),
}));
vi.mock('@spider/herdr/feed/ipc-server', async importOriginal => ({
  ...await importOriginal<typeof import('@spider/herdr/feed/ipc-server')>(),
  startSessionEndpoint: async () => ({ descriptor: null, dispose: async () => {} }),
}));

const activeMount = herdr.mountHerdr;
const on = 'build';
function fixture(child: boolean, enabled: boolean, hasRun = true) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'file-tool-wiring-'));
  let mount: ReturnType<typeof activeMount> | undefined;
  let shutdown: (() => Promise<unknown>) | undefined;
  onTestFinished(async () => {
    try { await shutdown?.(); }
    finally {
      try { await mount?.dispose(); }
      finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
    }
  });
  const globalRoot = join(root, 'global'), cwd = join(root, 'project');
  const bin = join(root, 'bin');
  for (const dir of [globalRoot, cwd, bin]) mkdirSync(dir, { mode: 0o700 });
  vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 }); // Only resolved, never launched.
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('SPIDER_GLOBAL_ROOT', globalRoot);
  vi.stubEnv('PI_SUBAGENT_CHILD', child ? '1' : undefined);
  vi.stubEnv('PI_SUBAGENT_RUN_ID', child && hasRun ? 'fixture-child' : undefined);
  vi.stubEnv('PI_SPIDER_TOP_SESSION_ID', child ? 'fixture-parent' : undefined);
  vi.stubEnv('HC_TERMINAL_ID', 't1');
  vi.stubEnv('HC_SOCKET', join(root, 'fixture.sock'));
  boundary.terminal.socket = process.env.HC_SOCKET!;
  boundary.live = true;
  boundary.exec.mockReset();
  boundary.machines.mockClear();
  const config: HerdrConfig = parseHerdrConfig({ enabled, mode: 'core-only', globalRoot, agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'),
    core: { binary: join(bin, 'hc'), config: join(root, 'core.toml') },
    machines: [{ name: 'workbench.invalid', aliases: [on], nodePath: process.execPath, runtime: { directory: '/workspace/runtime', commands: {} } }],
  });
  // Existing child activation checks a runtime asset for exec. Supply a fixed
  // synthetic file, not a built artifact. The file tool must not execute it.
  const runtimeDir = join(root, 'dist', 'herdr');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, 'remote-runtime.mjs'), 'throw new Error("not the file program");');
  const reports: unknown[] = [];
  const f = createHostSessionFixture({ cwd, sessionId: basename(root), hasUI: false });
  f.ctx.mode = 'rpc';
  vi.spyOn(herdr, 'mountHerdr').mockImplementation((pi, options) => mount = activeMount(pi, {
    ...options, packageRoot: root, readConfig: async () => config, reportError: error => reports.push(error),
    dataSource: options.dataSource && { ...options.dataSource,
      readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    },
  }));
  const emit = async (name: string, event: unknown) => {
    for (const handler of f.hooks.get(name) ?? []) {
      const result = await handler(event, f.ctx);
      if (name === 'tool_call' && result && typeof result === 'object' && 'block' in result && result.block === true &&
          'reason' in result && typeof result.reason === 'string') return { reason: result.reason };
    }
  };
  shutdown = () => emit('session_shutdown', { reason: 'reload' });
  spiderExtension(f.pi as never, hostUnitPorts);
  const path = join(cwd, 'sample.txt');
  writeFileSync(path, 'local twin');
  const invoke = async (name: 'read' | 'write' | 'edit', params: object) => {
    const input = { path, ...params };
    const block = await emit('tool_call', { toolName: name, toolCallId: 'fixture-call', input });
    if (block) return { content: [{ type: 'text', text: block.reason }], details: undefined, isError: true };
    const tool = (f.pi as unknown as { getAllTools(): ToolDefinition[] }).getAllTools().findLast(tool => tool.name === name);
    if (!tool) throw new Error(`Pi did not receive the ${name} override`);
    return await tool.execute('fixture-call', input, undefined, undefined, f.ctx as never);
  };
  return { invoke, path, reports, start: () => emit('session_start', { reason: 'startup' }), mount: () => mount! };
}

it.each([false, true])('routes registered tools through the active Herdr mount (child=%s)', async child => {
  const f = fixture(child, true);
  await f.start();
  expect(f.reports).toEqual([]);
  expect(f.mount().enabled()).toBe(true);
  expect(f.mount().execution().remote).toBeDefined();
  boundary.machines.mockClear();
  boundary.exec.mockResolvedValueOnce(Buffer.from(JSON.stringify({ kind: 'text', data: Buffer.from('remote twin').toString('base64'),
    fileLines: 1, selected: 1, totalBytes: 11, totalLines: 1, outputLines: 1, firstLineBytes: 0, truncatedBy: null })));
  const result = await f.invoke('read', { on });
  expect(result.isError).not.toBe(true);
  expect(result.details).toMatchObject({ on: 'workbench.invalid' });
  expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('remote twin') });
  expect(boundary.machines).toHaveBeenCalledTimes(1);
  expect(boundary.exec.mock.calls.map(([on]) => on)).toEqual(['workbench-core']);
  boundary.exec.mockResolvedValueOnce(Buffer.from('{"kind":"write","added":1,"removed":1}'));
  const written = await f.invoke('write', { on, description: 'Replace the sample', content: 'remote replacement' });
  expect(written.isError).not.toBe(true);
  expect(written.details).toMatchObject({ on: 'workbench.invalid' });
  boundary.exec.mockResolvedValueOnce(Buffer.from('{"kind":"edit","hunks":[{"before":"remote replacement","after":"remote edited","oldLine":1,"newLine":1}]}'));
  const edited = await f.invoke('edit', { on, description: 'Update the sample', edits: [{ oldText: 'replacement', newText: 'edited' }] });
  expect(edited.isError).not.toBe(true);
  expect(edited.details).toMatchObject({ on: 'workbench.invalid', diff: expect.stringContaining('remote edited') });
  expect(boundary.machines).toHaveBeenCalledTimes(3);
  expect(boundary.exec.mock.calls.map(([target, , opts]) => [target, JSON.parse(opts.stdinForTimeout!(10_000).toString()).op])).toEqual([
    ['workbench-core', 'read'], ['workbench-core', 'write'], ['workbench-core', 'edit'],
  ]);
  expect(readFileSync(f.path, 'utf8')).toBe('local twin');
});

it.each([false, true])('refuses a disabled remote request but preserves default-filled local calls (child=%s)', async child => {
  const f = fixture(child, false);
  await f.start();
  const blocked = await f.invoke('write', { on, description: 'Write synthetic example', content: 'wrong machine' });
  expect(blocked.isError).toBe(true);
  expect(blocked.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(`${on}:`) });
  expect(readFileSync(f.path, 'utf8')).toBe('local twin');
  const local = await f.invoke('read', { on: '' });
  expect(local.isError).not.toBe(true);
  expect(local.content).toEqual([{ type: 'text', text: 'local twin' }]);
  expect(boundary.exec).not.toHaveBeenCalled();
});

it.each([false, true])('refuses remote files while the core is down but keeps local reads (child=%s)', async child => {
  const f = fixture(child, true);
  await f.start();
  expect(f.mount().execution().remote).toBeDefined();
  boundary.live = false;
  const refused = await f.invoke('edit', { on, description: 'Edit synthetic example', edits: [{ oldText: 'local', newText: 'no' }] });
  expect(refused.isError).toBe(true);
  expect(refused.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(`${on}:`) });
  expect(boundary.exec).not.toHaveBeenCalled();
  // A child gives up only after three failed checks (herdr-child-guard).
  expect(f.mount().execution().remote === undefined).toBe(!child);
  expect((await f.invoke('read', { on: '' })).content).toEqual([{ type: 'text', text: 'local twin' }]);
});

it('does not grant remote files to a child without the existing run identity', async () => {
  const f = fixture(true, true, false);
  await f.start();
  expect(f.mount().enabled()).toBe(false);
  expect((await f.invoke('read', { on })).isError).toBe(true);
  expect(boundary.exec).not.toHaveBeenCalled();
});
