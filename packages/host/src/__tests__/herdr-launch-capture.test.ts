// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendRunEvent, openDbAt } from '@spider/db-core';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Owner, RunId, TerminalAddress } from '../../../herdr/src/contracts.js';
import type { SessionRegistrationPorts } from '../../../herdr/src/sessions/register.js';
import * as viewers from '@spider/herdr/viewers/register';
import { RunStore } from '../../../subagents/src/run-store.js';
import { mountHerdr } from '../herdr/mount.js';

const registration = vi.hoisted(() => ({ ports: undefined as SessionRegistrationPorts | undefined }));
vi.mock('@spider/herdr/sessions/register', async original => ({
  ...await original<typeof import('@spider/herdr/sessions/register')>(),
  registerHerdrSessions: (_pi: ExtensionAPI, ports: SessionRegistrationPorts) => {
    registration.ports = ports;
    return { dispose: async () => {} };
  },
}));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); registration.ports = undefined; });

it('production mount capture records the script, pi arguments, Node flags, cwd and environment', async () => {
  const realProcess = process;
  const cwd = realProcess.cwd(), script = cwd + '/synthetic-cli.mjs';
  const secret = 'ghp' + '_' + 'synthetic'.padEnd(39, '0');
  vi.stubGlobal('process', { ...realProcess, argv: [realProcess.execPath, script, '--tools', 'read', 'initial message'], execArgv: ['--max-old-space-size=8192'], cwd: () => cwd,
    env: { ...realProcess.env, PI_SUBAGENT_CHILD: undefined, HC_TERMINAL_ID: undefined, API_TOKEN: secret } });
  const pi = { on: () => () => {}, registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
  const mount = mountHerdr(pi, { packageRoot: cwd, actionContext: () => ({}) as never,
    views: { agents: { open: async () => {} }, ledger: { handler: async () => {} }, usage: { handler: async () => {} }, memory: async () => {}, loop: { handler: async () => {} } },
  });
  try {
    const launch = registration.ports!.captureLaunch!();
    expect(launch.program).toBe(script);
    expect(launch.argv).toEqual(['--tools', 'read', 'initial message']);
    expect(launch.cwd).toBe(cwd);
    expect(launch.variables.API_TOKEN === secret).toBe(true);
    expect(launch.node).toEqual({ execPath: realProcess.execPath, execArgv: ['--max-old-space-size=8192'] });
  } finally { await mount.dispose(); }
});

it('launches an unnamed session’s viewer with the owner folder as its parent label', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'viewer-label-'));
  let mount: ReturnType<typeof mountHerdr> | undefined;
  onTestFinished(async () => { try { await mount?.dispose(); } finally { rmSync(root, { force: true, recursive: true }); } });
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  vi.stubEnv('SPIDER_GLOBAL_ROOT', root);
  const cwd = join(root, 'Build Tools'), dbPath = join(root, 'runs.db');
  mkdirSync(cwd);
  const owner = { sessionId: 'owner-session', generation: 'owner-generation', cwd, name: null, sessionFile: null,
    terminal: { coreId: 'core', terminalId: 'owner', address: 'owner', socket: join(root, 'core.sock'), sessionNamespace: 'fixture' } } as Owner;
  const db = openDbAt(dbPath, 'worktree');
  let id: RunId;
  try {
    id = new RunStore(db).create({ sessionId: owner.sessionId, agent: 'worker', name: 'Review changes' }).id as RunId;
    appendRunEvent(db, { runId: id, sessionId: owner.sessionId, ts: Date.now(), type: 'child_transcript', payload: { version: 1, directory: join(root, 'subagent-sessions', id) } });
  } finally { db.close(); }
  const address = 'viewer' as TerminalAddress;
  const run = vi.fn(async () => ({ address, coreId: owner.terminal.coreId }));
  const createLauncher = viewers.createViewerLauncher;
  let launcher: ReturnType<typeof createLauncher> | undefined;
  vi.spyOn(viewers, 'createViewerLauncher').mockImplementation(ports => launcher = createLauncher({
    // Keep mount's runInfo and the real launcher; replace only the live core and session ports.
    hc: { ...ports.hc, run, events: () => ({ ready: Promise.resolve(), subscribe: () => () => {}, lookup: async () => null, dispose() {} }) },
    owner: () => owner, ipcDescriptor: () => ({ version: 1, sessionId: owner.sessionId, generation: owner.generation,
      address: join(root, 'ipc.sock'), capabilityFile: join(root, 'capability') }),
    viewerExecutable: ports.viewerExecutable, feedRoot: root, runInfo: ports.runInfo,
  }));
  const pi = { on: () => () => {}, registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
  mount = mountHerdr(pi, { packageRoot: root, actionContext: () => ({}) as never,
    views: { agents: { open: async () => {} }, ledger: { handler: async () => {} }, usage: { handler: async () => {} }, memory: async () => {}, loop: { handler: async () => {} } },
    dataSource: { resolveRunDb: () => ({ db: openDbAt(dbPath, 'worktree'), dbPath }),
      openApprovalDbs: () => { throw new Error('Unexpected approvals read'); }, readUsage: async () => { throw new Error('Unexpected usage read'); },
      scheduler: { listTriggers: () => [], subscribe: () => () => {} } },
  });
  await expect(launcher!(id, owner)).resolves.toBe(address);
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ labels: expect.objectContaining({
    'spider.run': id, 'spider.display-name': 'Review changes', 'spider.parent-name': 'Build Tools',
  }) }));
});
