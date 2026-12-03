// SPDX-License-Identifier: MIT
import { expect, onTestFinished, test } from 'vitest';
import { createInProcessViewerHarness } from './viewer-inprocess-harness.js';
import { createAuxiliaryPanes } from '../jobs/placement.js';
import { HerdrError } from '../client/parse.js';
import { HERDR_KINDS, HERDR_LABELS } from '../contracts.js';
import type { AppClient, OwnerPlacement, RunId, TerminalAddress } from '../contracts.js';

const id = '10000000-0000-4000-8000-000000000001' as RunId;

async function fixture() {
  const h = await createInProcessViewerHarness();
  const owner = h.owner;
  const placement = { space: 'space', tab: 'tab', pane: 'owner-pane' } as OwnerPlacement;
  const layout = new Map<TerminalAddress, OwnerPlacement>([[owner.terminal.address, placement]]);
  const ended = new Set<TerminalAddress>();
  const launches: TerminalAddress[] = [];
  let beforeGetReturns: { address: TerminalAddress; run: () => Promise<void> } | undefined;
  let removed: (() => void) | undefined;
  let removedPromise: Promise<void> = Promise.resolve();
  const hc = { ...h.hc,
    get: async (address: TerminalAddress) => {
      const terminal = await h.hc.get(address);
      if (beforeGetReturns?.address === address) {
        const { run } = beforeGetReturns;
        beforeGetReturns = undefined;
        await run();
      }
      return ended.has(address) ? { ...terminal, state: 'finished' as const, exitCode: 17 } : terminal;
    },
    rm: async (address: TerminalAddress) => { await h.hc.rm(address); ended.delete(address); removed?.(); },
  };
  let current: TerminalAddress | undefined;
  let afterSecondLaunch: ((address: TerminalAddress) => Promise<void>) | undefined;
  const launcher = async () => {
    if (current && !ended.has(current)) {
      const live = await h.hc.get(current).then(() => true, () => false);
      if (live) return current;
    }
    // Stop the unfixed recursion without advancing the open's deadline.
    if (launches.length === 2) throw new HerdrError('fixture-launch-limit', 'Unexpected third launch');
    current = (await h.hc.run({ argv: ['viewer'], cwd: null, outliveParent: false, background: true, noNotify: true, parent: owner.terminal.address,
      labels: { [HERDR_LABELS.kind]: HERDR_KINDS.subagentViewer, [HERDR_LABELS.session]: owner.sessionId, [HERDR_LABELS.run]: id,
        [HERDR_LABELS.ownerCore]: owner.terminal.coreId, [HERDR_LABELS.ownerTerminal]: owner.terminal.terminalId } })).address;
    launches.push(current);
    if (launches.length === 2 && afterSecondLaunch) {
      const after = afterSecondLaunch; afterSecondLaunch = undefined; await after(current);
    }
    return current;
  };
  let failPlacement: { code: string; gone: boolean; viewer?: TerminalAddress } | undefined, failFocus = false;
  let reattachAfterAbsent: { address: TerminalAddress; placement: OwnerPlacement } | undefined;
  const app: AppClient = {
    ownerPlacement: async address => {
      const p = layout.get(address);
      if (p) return p;
      if (reattachAfterAbsent?.address === address) {
        layout.set(address, reattachAfterAbsent.placement);
        reattachAfterAbsent = undefined;
      }
      throw new HerdrError('owner-unplaced', 'Pane absent');
    },
    tabTerminals: async target => [...layout].filter(([, p]) => p.space === target.space && p.tab === target.tab).map(([address]) => address),
    awaitPane: async (address, p) => {
      if (failPlacement && (!failPlacement.viewer || failPlacement.viewer === address)) {
        if (failPlacement.gone) await h.hc.rm(address); else ended.add(address);
        throw new HerdrError(failPlacement.code, 'Viewer exited');
      }
      const pane = `pane-${address}` as OwnerPlacement['pane']; layout.set(address, { ...p, pane }); return pane;
    },
    command: async (name, args) => {
      const address = args.terminal as TerminalAddress;
      if (name === 'pane.focus' && failFocus) { failFocus = false; layout.delete(address); ended.add(address); throw new HerdrError('app-error', 'Viewer exited'); }
      if (name === 'terminal.park') layout.delete(address);
      return {};
    },
  };
  const panes = createAuxiliaryPanes({ hc, app, subagentViewer: launcher, discardSubagentViewer: async () => {}, clock: () => 0 });
  onTestFinished(async () => {
    try { await panes.dispose(); } finally { await h.close(); }
    expect(await h.remainingOwnedResources()).toEqual([]);
  });
  return { h, owner, panes, launches, layout,
    failPlacements(code = 'app-error', gone = false, viewer?: TerminalAddress) { failPlacement = { code, gone, viewer }; },
    failNextFocus() { failFocus = true; },
    retireNextGet(address: TerminalAddress) {
      removedPromise = new Promise<void>(resolve => { removed = resolve; });
      beforeGetReturns = { address, run: async () => {
        layout.delete(address);
        await h.hc.kill(address);
        await removedPromise;
      } };
    },
    parkDuringNextGet(address: TerminalAddress) {
      beforeGetReturns = { address, run: async () => {
        // Reattach after the app acknowledges the park, before release checks
        // whether it can stop the viewer. The slot retires but the viewer lives.
        reattachAfterAbsent = { address, placement: layout.get(address)! };
        await panes.park(id);
        expect(await h.hc.get(address)).toMatchObject({ state: 'live' });
        layout.delete(address);
      } };
    },
    onSecondLaunch(callback: (address: TerminalAddress) => Promise<void>) { afterSecondLaunch = callback; },
  };
}

test('a reused viewer that exits during focus is replaced once', async () => {
  const f = await fixture();
  const first = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 });
  f.failNextFocus();
  const replacement = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 });
  expect(replacement?.viewer).not.toBe(first?.viewer);
  expect(f.launches).toHaveLength(2);
  expect(f.layout.has(replacement!.viewer)).toBe(true);
});

test.each(['app-error', 'not_found', 'cli-exit'])('two viewers that exit before placement reject without another launch (%s)', async code => {
  const f = await fixture(); f.failPlacements(code);
  const error = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 }).then(() => null, error => error);
  expect(f.launches).toHaveLength(2);
  expect(f.launches[1]).not.toBe(f.launches[0]);
  expect(error).toMatchObject({ code: 'viewer-exited', details: { terminal: f.launches[1], exitCode: 17 } });
  await expect(f.h.hc.get(f.launches[1])).rejects.toMatchObject({ code: 'not_found' });
});

test('an already removed replacement reports an unknown exit code', async () => {
  const f = await fixture(); f.failPlacements('not_found', true);
  const error = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 }).then(() => null, error => error);
  expect(f.launches).toHaveLength(2);
  expect(error).toMatchObject({ code: 'viewer-exited', details: { terminal: f.launches[1], exitCode: null } });
});

test('a second retired slot rejects without another launch', async () => {
  const f = await fixture();
  const first = (await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 }))!;
  f.retireNextGet(first.viewer);
  f.onSecondLaunch(async address => {
    // Another opener places the replacement before this open revalidates it.
    const other = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 });
    expect(other?.viewer).toBe(address);
    f.retireNextGet(address);
  });
  const error = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 }).then(() => null, error => error);
  expect(f.launches).toHaveLength(2);
  expect(error).toMatchObject({ code: 'viewer-exited', details: { terminal: f.launches[1], exitCode: null } });
});

test('a live viewer behind a retired slot can still be replaced after a startup exit', async () => {
  const f = await fixture();
  const first = (await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 }))!;
  f.parkDuringNextGet(first.viewer);
  f.failPlacements('app-error', false, first.viewer);

  const opened = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 });

  expect(f.launches).toHaveLength(2);
  expect(opened?.viewer).toBe(f.launches[1]);
  expect(f.layout.has(f.launches[1])).toBe(true);
});

test('a retired slot and an ended replacement share one allowance', async () => {
  const f = await fixture();
  const first = (await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 }))!;
  f.retireNextGet(first.viewer); f.failPlacements();
  const error = await f.panes.acquire('subagent', id, f.owner, { timeoutMs: 30000 }).then(() => null, error => error);
  expect(f.launches).toHaveLength(2);
  expect(f.launches[1]).not.toBe(first.viewer);
  expect(error).toMatchObject({ code: 'viewer-exited', details: { terminal: f.launches[1], exitCode: 17 } });
});
