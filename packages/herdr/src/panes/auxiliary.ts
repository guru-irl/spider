// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { createAuxiliaryPanes, type AuxiliaryPaneActor, type AuxiliaryPaneOptions, type PaneAcquireOptions } from '../jobs/placement.js';
import { HerdrError } from '../client/parse.js';
import type { ConsoleId, Generation, Owner, PaneReservation, RunId } from '../contracts.js';
import type { PaneTarget } from './types.js';
export const DISPLAY_RENEWAL_MS = 5000;
export interface PresentedAuxiliaryOptions extends AuxiliaryPaneOptions {
  ownerPresentation: NonNullable<AuxiliaryPaneOptions['ownerPresentation']>;
  /** True is an observed pane, false is a proved hide, null is unavailable. */
  observed(reservation: PaneReservation): Promise<boolean | null>;
  targetIsLive(target: PaneTarget): Promise<boolean | null>;
  /** Retry the same lease to reconcile lost replies; do not launch blindly. */
  launchTarget(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner, leaseId: string): Promise<PaneTarget>;
  bindTarget(reservation: PaneReservation, target: PaneTarget, options: { observe: boolean }): Promise<void>;
  leaseMachine?(owner: Owner, target: PaneTarget | null): string;
  sourceEnabled?(owner: Owner, target: PaneTarget | null): Promise<boolean>;
  renew(machineKey: string, leases: { leaseId: string; generation: Generation }[]): Promise<void>;
  stop(machineKey: string, leaseId: string): Promise<void>;
  /** Console machine can differ from the owner's source machine. */
  viewMachine?(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner): string;
}
export interface PresentedAuxiliaryPanes extends AuxiliaryPaneActor {
  openPresented(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner, request: PaneAcquireOptions): Promise<PaneReservation | null>;
  tick(): Promise<void>;
  hasDisplays(): boolean;
  forgetSources(excluded: (owner: Owner, target: PaneTarget | null) => boolean): void;
}
interface Display {
  reservation: PaneReservation; kind: 'subagent' | 'console'; id: RunId | ConsoleId; owner: Owner;
  machine: string; leaseId: string; target: PaneTarget | null; bound: boolean; binding: Promise<boolean> | null; retiring: boolean;
}
export function createPresentedAuxiliaryPanes(options: PresentedAuxiliaryOptions): PresentedAuxiliaryPanes {
  const actor = createAuxiliaryPanes(options), displays = new Map<string, Display>(), pending = new Map<string, Promise<PaneReservation | null>>();
  let disposed = false, ticking: Promise<void> | null = null;
  const key = (kind: string, id: string, owner: Owner) => JSON.stringify([kind, id, owner.sessionId, owner.generation, owner.terminal.coreId, owner.terminal.terminalId]);
  const machine = (display: Display) => options.leaseMachine?.(display.owner, display.target) ?? display.target?.coreId ?? display.machine;
  const displayKey = (display: Display) => key(display.kind, display.id, display.owner);
  const enabled = (display: Display) => options.sourceEnabled?.(display.owner, display.target) ?? Promise.resolve(true);
  function forgetSources(excluded: (owner: Owner, target: PaneTarget | null) => boolean): void {
    const forgotten = new Set<PaneReservation>();
    for (const [id, display] of displays) if (excluded(display.owner, display.target)) {
      forgotten.add(display.reservation);
      displays.delete(id);
    }
    actor.forgetPresented((owner, reservation) => reservation !== null && forgotten.has(reservation) || excluded(owner, null));
  }
  async function retire(display: Display): Promise<void> {
    display.retiring = true;
    const sourceEnabled = await enabled(display);
    if (displays.get(displayKey(display)) !== display) return;
    if (sourceEnabled) await options.stop(machine(display), display.leaseId);
    await actor.release(display.reservation);
    displays.delete(displayKey(display));
  }
  const current = (display: Display) => !disposed && displays.get(displayKey(display)) === display;
  async function bind(display: Display): Promise<boolean> {
    if (!current(display) || await options.observed(display.reservation) !== true || !await enabled(display) || !current(display)) return false;
    if (display.target) {
      const live = await options.targetIsLive(display.target);
      if (!current(display)) return false;
      if (live === false) {
        if (!await enabled(display) || !current(display)) return false;
        await options.stop(machine(display), display.leaseId);
        if (!current(display)) return false;
        display.target = null; display.bound = false; display.leaseId = randomUUID();
      } else if (display.bound) return current(display) && await options.observed(display.reservation) === true && await enabled(display) && current(display);
      else if (live !== true) return false;
    }
    if (!display.target) {
      if (!current(display) || await options.observed(display.reservation) !== true || !await enabled(display) || !current(display)) return false;
      const target = await options.launchTarget(display.kind, display.id, display.owner, display.leaseId);
      if (target.kind !== display.kind || target.sessionId !== display.owner.sessionId || target.generation !== display.owner.generation
        || display.kind === 'subagent' && target.runId !== display.id || display.kind === 'console' && target.consoleId !== display.id)
        throw new HerdrError('view-target-mismatch', 'Auxiliary view identity changed');
      if (!current(display)) return false;
      display.target = target;
    }
    const observed = await options.observed(display.reservation);
    if (observed === false && current(display)) { await retire(display); return false; }
    if (observed !== true || !current(display) || !await enabled(display) || !current(display)) return false;
    const target = display.target;
    await options.bindTarget(display.reservation, target, { observe: display.kind === 'console' });
    if (!current(display) || display.target !== target || await options.observed(display.reservation) !== true || !await enabled(display) || !current(display)) return false;
    display.bound = true;
    return true;
  }
  function ensureBound(display: Display): Promise<boolean> {
    if (display.binding) return display.binding;
    const binding = bind(display).finally(() => { if (display.binding === binding) display.binding = null; });
    display.binding = binding;
    return binding;
  }
  const openPresented: PresentedAuxiliaryPanes['openPresented'] = (kind, id, owner, request) => {
    if (disposed || request.signal?.aborted || kind === 'subagent' && request.automatic && !options.automaticSubagentPanes) return Promise.resolve(null);
    const idKey = key(kind, id, owner), previous = pending.get(idKey); if (previous) return previous;
    const opening = (async () => {
      let display = displays.get(idKey);
      if (options.sourceEnabled && !await options.sourceEnabled(owner, display?.target ?? null)) return null;
      if (display && await options.observed(display.reservation) === false) { await retire(display); display = undefined; }
      if (!display) {
        const reservation = await actor.reservePresented(kind, id, owner, request); if (!reservation) return null;
        display = { reservation, kind, id, owner, machine: options.viewMachine?.(kind, id, owner) ?? owner.terminal.coreId, leaseId: randomUUID(), target: null, bound: false, binding: null, retiring: false };
        displays.set(idKey, display);
      }
      if (!await ensureBound(display)) return null;
      return disposed || request.signal?.aborted || !current(display) ? null : display.reservation;
    })().finally(() => { if (pending.get(idKey) === opening) pending.delete(idKey); });
    pending.set(idKey, opening); return opening;
  };
  const tick = (): Promise<void> => {
    if (disposed) return Promise.resolve(); if (ticking) return ticking;
    ticking = (async () => {
      const batches = new Map<string, Display[]>();
      for (const display of [...displays.values()]) {
        if (pending.has(displayKey(display))) continue;
        try {
          if (!await enabled(display) || displays.get(displayKey(display)) !== display) continue;
          const observed = await options.observed(display.reservation);
          if (observed === false) { await retire(display); continue; } if (observed !== true) continue;
          if (!await ensureBound(display) || !display.bound || !display.target || !current(display)) continue;
          const name = machine(display), batch = batches.get(name) ?? [];
          batch.push(display); batches.set(name, batch);
        } catch (error) { options.reportError?.(error); }
      }
      await Promise.all([...batches].map(async ([name, batch]) => {
        try {
          const candidates: { display: Display; leaseId: string; target: PaneTarget | null }[] = [];
          const eligible = (display: Display) => display.bound && !display.retiring && !display.binding && current(display);
          for (const display of batch) if (eligible(display) && await options.observed(display.reservation) === true
            && await enabled(display) && eligible(display))
            candidates.push({ display, leaseId: display.leaseId, target: display.target });
          const leases = candidates.filter(({ display, leaseId, target }) => eligible(display) && display.leaseId === leaseId && display.target === target && machine(display) === name)
            .map(({ display, leaseId }) => ({ leaseId, generation: display.owner.generation }));
          if (leases.length) await options.renew(name, leases);
        } catch (error) { options.reportError?.(error); }
      }));
    })().finally(() => { ticking = null; });
    return ticking;
  };
  const timer = setInterval(() => { void tick(); }, DISPLAY_RENEWAL_MS); timer.unref();
  return { ...actor, openPresented, tick, hasDisplays: () => !disposed && displays.size > 0, forgetSources,
    async release(reservation) {
      const display = [...displays.values()].find(display => display.reservation === reservation);
      if (display) await retire(display); else await actor.release(reservation);
    },
    async park(runId) {
      for (const display of [...displays.values()]) if (display.kind === 'subagent' && display.id === runId) await retire(display);
      await actor.park(runId);
    },
    async dispose() {
      disposed = true; clearInterval(timer); await ticking; await Promise.allSettled([...pending.values()]);
      const errors: unknown[] = [];
      for (const display of [...displays.values()]) { try { await retire(display); } catch (error) { errors.push(error); } }
      await actor.dispose(); if (errors.length) throw new AggregateError(errors, 'Some source views could not be stopped; their leases will expire');
    },
  };
}
