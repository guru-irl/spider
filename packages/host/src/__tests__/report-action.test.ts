// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import childProcess from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openDb, paths } from '@spider/db-core';
import { clearActions, getAction } from '../dispatch.js';
import spiderExtension from '../extension.js';
import { createHostSessionFixture, hostUnitPorts } from './fixtures/pi-events.js';

// The action only needs local placement; never connect to a terminal.
vi.mock('../herdr/mount.js', async importOriginal => ({
  ...await importOriginal<typeof import('../herdr/mount.js')>(),
  mountHerdr: () => ({ enabled: () => false, execution: () => ({}), ownerSpace: async () => null }),
}));

it('saves the chosen session color when the registered report action posts a file', async () => {
  const root = mkdtempSync(join(paths.globalRoot, 'report-action-'));
  const previousRoot = paths.globalRoot;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const db = openDb(join(root, 'registry.db'));
  const host = createHostSessionFixture({ cwd: root, sessionId: 'session', sessionName: 'Writer', hasUI: false });
  onTestFinished(async () => {
    try {
      for (const stop of host.hooks.get('session_shutdown') ?? []) await stop({ reason: 'quit' }, host.ctx);
    } finally {
      clearActions(); db.close(); paths.globalRoot = previousRoot;
      Object.defineProperty(process, 'platform', platform);
      vi.restoreAllMocks(); syncBuiltinESMExports();
      vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true });
    }
  });
  paths.globalRoot = root;
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  // Fence discovery at the fixture root and answer its non-Git lookup in process.
  vi.spyOn(childProcess, 'execFileSync').mockImplementation(((command: string, args?: readonly string[], options?: { cwd?: string | URL }) => {
    if (command === 'git' && args?.[0] === 'rev-parse' && options?.cwd === root) {
      throw Object.assign(new Error('not a git repository'), { status: 128, stderr: 'fatal: not a git repository' });
    }
    throw new Error(`Unexpected subprocess: ${command}`);
  }) as unknown as typeof childProcess.execFileSync);
  syncBuiltinESMExports();
  vi.stubEnv('HOME', root);
  vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
  vi.stubEnv('PI_SUBAGENT_CHILD', '1');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  host.ctx.sessionManager.getBranch = (() => [{ type: 'custom', customType: 'spider.accent', data: { accent: 'cyan' } }]) as never;
  writeFileSync(join(root, 'notes.md'), 'report');
  spiderExtension(host.pi as never, hostUnitPorts);
  // Child sessions do not register the interactive intercom tool. Run all startup hooks.
  for (const start of host.hooks.get('session_start') ?? []) await start({ reason: 'startup' }, host.ctx);
  const action = getAction('report');
  expect(action).toBeTypeOf('function');
  const result = await action!({ action: 'report', op: 'post', title: 'Notes', path: 'notes.md' },
    { cwd: root, sessionId: 'session', toolCallId: 'call', globalDb: db } as never) as { details: { id: string } };
  const record = JSON.parse(readFileSync(join(root, 'reports', result.details.id, 'metadata.json'), 'utf8'));
  expect(record.localAuthor).toEqual({ sessionId: 'session', accent: '#8be9fd' });
});
