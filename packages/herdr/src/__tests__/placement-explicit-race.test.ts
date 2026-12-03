// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test } from 'vitest';
import { join } from 'node:path';
import { createInProcessViewerHarness } from './viewer-inprocess-harness.js';
import { createViewerLauncher } from '../viewers/register.js';
import { createAuxiliaryPanes, type AuxiliaryPaneActor } from '../jobs/placement.js';
import { HerdrError } from '../client/parse.js';
import type { AppClient, OwnerPlacement, RunId, TerminalAddress } from '../contracts.js';

// A stale automatic lookup must not park a viewer opened by the user.
test('an explicit open racing an unplaced lookup keeps the same viewer in its new tab', async () => {
  const barrier = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
  const lookupStarted = barrier(), finishLookup = barrier();
  const h = await createInProcessViewerHarness(); const owner = h.owner;
  let panes: AuxiliaryPaneActor | undefined;
  let automatic: ReturnType<AuxiliaryPaneActor['acquire']> | undefined;
  let opening: typeof automatic;
  const cancel = new AbortController();
  onTestFinished(async () => {
    finishLookup.resolve(); cancel.abort();
    await Promise.allSettled([automatic, opening]);
    try { await panes?.dispose(); } finally { await h.close(); }
    expect(await h.remainingOwnedResources()).toEqual([]);
  });
  const executable = join(h.root, 'viewer.mjs');
  const placement = { space: 'space', tab: 'owner-tab', pane: 'owner-pane' } as OwnerPlacement;
  const layout = new Map<TerminalAddress, OwnerPlacement>([[owner.terminal.address, placement]]);
  let openingAddress: TerminalAddress | undefined, firstAddress: TerminalAddress | undefined, blockLookup = false;
  const parked: TerminalAddress[] = [];
  const { hc } = h;
  const app: AppClient = {
    tabTerminals: async target => [...layout].filter(([, p]) => p.space === target.space && p.tab === target.tab).map(([address]) => address), ownerPlacement: async address => {
      const p = layout.get(address);
      if (blockLookup && address !== owner.terminal.address && address !== firstAddress) {
        blockLookup = false; openingAddress = address; lookupStarted.resolve(); await finishLookup.promise;
      }
      if (!p) throw new HerdrError('owner-unplaced', 'Pane absent'); return p;
    },
    awaitPane: async (address, p) => { const pane = `pane-${address}` as OwnerPlacement['pane']; layout.set(address, { ...p, pane }); return pane; },
    command: async (name, args) => {
      const address = args.terminal as TerminalAddress;
      if (name === 'terminal.park') { parked.push(address); layout.delete(address); return { pending: true, terminal: address }; }
      if (name === 'terminal.keep') { const p = { ...placement, tab: 'saved-tab' as OwnerPlacement['tab'], pane: 'saved-pane' as OwnerPlacement['pane'] }; layout.set(address, p); return { pending: true, terminal: address, tab: p.tab, pane: p.pane }; }
      return {};
    },
  };
  const launcher = createViewerLauncher({ hc, owner: () => owner, viewerExecutable: executable, feedRoot: h.root,
    ipcDescriptor: () => ({ version: 1, sessionId: owner.sessionId, generation: owner.generation, address: join(h.root, 'ipc.sock'), capabilityFile: join(h.root, 'ipc.cap') }) });
  panes = createAuxiliaryPanes({ hc, app, subagentViewer: launcher, discardSubagentViewer: launcher.discard, limit: 1, clock: Date.now });
  const firstId = '10000000-0000-4000-8000-000000000001' as RunId, nextId = '10000000-0000-4000-8000-000000000002' as RunId;
  const request = { timeoutMs: 1000, signal: cancel.signal };
  opening = panes.acquire('subagent', firstId, owner, request);
  const first = (await opening)!;
  layout.delete(first.viewer);
  opening = panes.acquire('subagent', nextId, owner, request);
  const occupied = (await opening)!;
  firstAddress = occupied.viewer; blockLookup = true;
  automatic = panes.acquire('subagent', firstId, owner, { ...request, automatic: true });
  await Promise.race([lookupStarted.promise, automatic.then(() => { throw new Error('Automatic open settled before the stale lookup'); })]);
  opening = panes.acquire('subagent', firstId, owner, request);
  const opened = await opening;
  finishLookup.resolve();
  expect(await automatic).toBeNull();
  expect(opened).not.toBeNull();
  expect(opened?.viewer).toBe(openingAddress);
  expect(opened?.viewer).toBe(first.viewer);
  expect(parked).toEqual([]);
  expect(layout.get(opened!.viewer)?.tab).toBe('saved-tab');
  expect((await h.hc.get(opened!.viewer)).state).toBe('live');
  expect(layout.get(occupied.viewer)?.tab).toBe('owner-tab');
  expect((await h.hc.get(occupied.viewer)).state).toBe('live');
}, 15000);
