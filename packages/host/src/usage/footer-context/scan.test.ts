// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it, vi } from 'vitest';
import type { Component } from '@earendil-works/pi-tui';
import { paths } from '@spider/db-core';
import { mountUsage } from '../mount.js';

it('does not reproject an unchanged branch on streaming updates but shows saved messages', ({ onTestFinished }) => {
  const projectRoot = vi.spyOn(paths, 'projectRoot').mockReturnValue(paths.globalRoot);
  onTestFinished(() => projectRoot.mockRestore());
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  let count = 1, footer: Component | undefined;
  const manager = { getSessionFile: () => 'fixture', getSessionId: () => 'owner', getEntryCount: () => count,
    getLeafId: () => String(count), getEntries: () => Array.from({ length: count }, (_, i) => ({ id: String(i), type: 'custom' })) };
  const getContextUsage = vi.fn(() => ({ tokens: count * 10000, contextWindow: 100000, percent: count * 10 }));
  const ui = { setFooter: (factory: any) => { footer = factory?.({ requestRender() {} }, { fg: (_name: string, text: string) => text },
    { getGitBranch: () => null, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} }); },
    setWorkingVisible() {} };
  const ctx = { mode: 'tui', hasUI: true, cwd: paths.globalRoot, sessionManager: manager, getContextUsage, ui,
    model: { id: 'fixture', provider: 'fixture', api: 'fixture', contextWindow: 100000, reasoning: false },
    modelRegistry: { isUsingOAuth: () => false, getProvider: () => undefined }, isIdle: () => true };
  const pi = { on: (name: string, handler: (event: unknown, context: unknown) => void) => {
    const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); return () => {};
  }, getSessionName: () => 'fixture', getThinkingLevel: () => 'off' };
  const runtime = { snapshot: () => ({ counter: null }), configure() {} };
  const mounted = mountUsage(pi as never, ctx as never, runtime as never, { footer: true, counterPoll: false, calibration: 'off' });
  onTestFinished(() => mounted.dispose());
  expect(footer!.render(200).join('\n')).toContain('10.0%');
  expect(getContextUsage).toHaveBeenCalledTimes(1);
  for (const handler of handlers.get('message_update') ?? []) handler({}, ctx);
  mounted.refresh();
  expect(getContextUsage).toHaveBeenCalledTimes(1);
  // Pi dispatches message_end before appending the message to the session, so a read here would be stale.
  for (const handler of handlers.get('message_end') ?? []) handler({}, ctx);
  expect(getContextUsage).toHaveBeenCalledTimes(1);
  count = 2; mounted.refresh();
  expect(footer!.render(200).join('\n')).toContain('20.0%');
  expect(getContextUsage).toHaveBeenCalledTimes(2);
});
