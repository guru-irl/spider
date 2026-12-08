// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { AsyncLocalStorage } from 'node:async_hooks';
import { writePlacementRepair, clearPlacementRepair } from './placement-repairs.js';
import { randomUUID } from 'node:crypto';
import { withProcessLock } from '../sessions/registry.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppClient, AppPaneInspection, AppSpaceInfo, AuxiliaryPanes, HcClient, JobId, Owner, OwnerPlacement, PaneReservation, RunId, ConsoleId, CoreId, PresentedAuxiliaryActor, TerminalHandle, TerminalAddress, ViewerLauncher } from '../contracts.js';
import type { JobSlot } from './monitor.js';
import { HerdrError } from '../client/parse.js';
import { herdrErrorNotice } from '../notices.js';
import { HERDR_LABELS, HERDR_KINDS } from '../contracts.js';
import { moveTerminal, type MoveDestination } from '../../assets/agents/move.js';
import { recoverViewer, sameRun } from '../viewers/identity.js';
import type { TerminalSummary } from '../contracts.js';
const minimumPaneSize = { cols: 60, rows: 8 };
export interface PaneAcquireOptions { signal?: AbortSignal; timeoutMs: number; automatic?: boolean; userInitiated?: boolean; ownerRelative?: boolean; independentTab?: { name: string } }
export interface AuxiliaryPaneOptions {
  hc: HcClient;
  app: AppClient & Partial<AppPaneInspection>;
  appIdentity?: string;
  appForSignal?(signal: AbortSignal): AppClient;
  subagentViewer: ViewerLauncher;
  discardSubagentViewer(runId: RunId, owner: Owner, viewer: TerminalAddress): Promise<void>;
  remoteObserver?(id: JobId, owner: Owner, signal?: AbortSignal): Promise<TerminalAddress>;
  ownerPresentation?(owner: Owner, options?: { allowIndependentTab: boolean }): Promise<TerminalAddress | null>;
  /** Starts only a bindable waiting display on the selected local core. */
  waitingPresentation?(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner, signal?: AbortSignal): Promise<TerminalHandle>;
  /** Read-only recovery: null is unavailable, absent proves a fresh launch is safe. */
  recoverWaitingPresentation?(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner, signal?: AbortSignal): Promise<TerminalHandle | 'absent' | null>;
  releaseWaitingPresentation?(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner, address: TerminalAddress): Promise<void>;
  limit?: number;
  /** Automatic subagent viewers open only when explicitly enabled. */
  automaticSubagentPanes?: boolean;
  /** Shared by session processes, so counting and acknowledging a pane uses one tab lock. */
  placementRoot?: string;
  paneRemovalTimeoutMs?: number;
  clock(): number;
  reportError?(error: unknown): void;
}
export interface AuxiliaryPaneActor extends AuxiliaryPanes, PresentedAuxiliaryActor {
  reconcile(owner: Owner, signal?: AbortSignal): Promise<void>;
  acquire(kind: 'remote' | 'subagent', id: JobId | RunId, owner: Owner, options: PaneAcquireOptions): Promise<PaneReservation | null>;
  moveRun(id: RunId, owner: Owner, destination: MoveDestination, options: PaneAcquireOptions): Promise<PaneReservation | null>;
  moveJob(id: JobId, owner: Owner, viewer: TerminalAddress, destination: MoveDestination, options: PaneAcquireOptions): Promise<PaneReservation | null>;
  reserveRemote(id: JobId, owner: Owner, options: { signal?: AbortSignal; timeoutMs: number }): Promise<JobSlot>;
  display(slot: JobSlot, viewer: TerminalAddress, options: PaneAcquireOptions): Promise<PaneReservation>;
  placement(slot: JobSlot): OwnerPlacement;
  abandon(slot: JobSlot): Promise<void>;
}
interface Slot {
  token: JobSlot;
  id: JobId | RunId | ConsoleId;
  owner: Owner;
  kind: 'remote' | 'subagent' | 'console';
  presentationOwner?: { address: TerminalAddress | null; coreId: CoreId };
  waitingDisplay?: TerminalAddress;
  waitingClaimed?: boolean;
  placement: OwnerPlacement;
  reservation: PaneReservation | null;
  displayedAt: number;
  displaying?: Promise<PaneReservation | null>;
  releasing?: Promise<void>;
  removing?: Promise<void>;
  removedTerminal?: TerminalAddress;
  userInitiated?: boolean;
}
function code(error: unknown): unknown { return error && typeof error === 'object' && 'code' in error ? error.code : null; }
function protectedKind(labels: Readonly<Record<string, string>>): string | null {
  const kind = labels[HERDR_LABELS.kind];
  if (kind === HERDR_KINDS.session) return 'agent-pane-protected';
  if ([HERDR_KINDS.exec, HERDR_KINDS.execFile, HERDR_KINDS.batch].some(value => value === kind)) return 'job-terminal-protected';
  return null;
}
export async function placePaneWithoutFocus(hc: HcClient, app: AppClient, viewer: TerminalAddress, placement: OwnerPlacement, displayOptions: PaneAcquireOptions): Promise<OwnerPlacement['pane']> {
  await hc.setLabels(viewer, { [HERDR_LABELS.space]: placement.space, [HERDR_LABELS.tab]: placement.tab });
  return app.awaitPane(viewer, placement, displayOptions);
}
export function createAuxiliaryPanes(options: AuxiliaryPaneOptions): AuxiliaryPaneActor & {
  forgetPresented(matches: (owner: Owner, reservation: PaneReservation | null) => boolean): void;
} {
  const operation = new AsyncLocalStorage<AbortSignal | undefined>();
  const callerSignals = new WeakMap<AbortSignal, AbortSignal | undefined>();
  const app = new Proxy(options.app, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const signal = operation.getStore(); check(signal);
        // Keep the receipt of a dispatched mutation so cancellation can remove its result.
        const result = Reflect.apply(value, target, args);
        if (key === 'command' || !signal) return result;
        let abort!: () => void;
        const canceled = new Promise<never>((_resolve, reject) => {
          abort = () => reject(new HerdrError('aborted', 'Pane inspection aborted'));
          if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
        });
        return Promise.race([result, canceled]).finally(() => signal.removeEventListener('abort', abort));
      };
    },
  });
  async function budget<T>(request: PaneAcquireOptions, perform: (request: PaneAcquireOptions) => Promise<T>): Promise<T> {
    const active = operation.getStore();
    if (active) return perform({ ...request, signal: active });
    const deadline = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, deadline.signal]) : deadline.signal;
    callerSignals.set(signal, request.signal);
    const timer = setTimeout(() => deadline.abort(), request.timeoutMs);
    try { return await operation.run(signal, () => perform({ ...request, signal })); }
    finally { clearTimeout(timer); }
  }
  async function turn(previous: Promise<unknown>, signal?: AbortSignal): Promise<void> {
    if (!signal) { await previous.catch(() => {}); return; }
    let abort!: () => void;
    const canceled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new HerdrError('aborted', 'Pane acquisition aborted while queued'));
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    });
    try { await Promise.race([previous.catch(() => {}), canceled]); }
    finally { signal.removeEventListener('abort', abort); }
  }
  const focusKey = (owner: Owner, coreId = owner.terminal.coreId) => `${options.appIdentity ?? 'app'}:${coreId}:focus`;
  const ownerAddress = (s: Pick<Slot, 'owner' | 'presentationOwner'>) => s.presentationOwner?.address ?? s.owner.terminal.address;
  const placementCore = (s: Pick<Slot, 'owner' | 'presentationOwner'>) => s.presentationOwner?.coreId ?? s.owner.terminal.coreId;
  const slots = new Map<string, Slot>();
  const displays = new Map<string, Promise<unknown>>();
  const automaticOpens = new Map<string, Promise<PaneReservation | null>>();
  const presentedOpens = new Map<string, Promise<PaneReservation | null>>();
  const explicitRemoteOpens = new Map<string, number>();
  const openKey = (id: JobId | RunId | ConsoleId, owner: Owner) => JSON.stringify([id, owner.sessionId, owner.generation]);
  const userOpens = new Map<string, { active: number; revision: number }>();
  function userOpen<T>(id: RunId, owner: Owner, perform: () => Promise<T>): Promise<T> {
    const key = openKey(id, owner), state = userOpens.get(key) ?? { active: 0, revision: 0 };
    state.active++; state.revision++; userOpens.set(key, state);
    return perform().finally(() => { state.active--; });
  }
  const report = options.reportError ?? ((error: unknown) => { console.error(herdrErrorNotice(error)); });
  let disposed = false, sequence = 0;
  const limit = options.limit ?? 2;
  // Lifecycle ownership only. The launcher is the sole viewer identity cache.
  const viewers = new Map<TerminalAddress, { owner: Owner; runId: RunId }>();
  const terminals = new Map<TerminalAddress, TerminalSummary>();
  const group = (s: Pick<Slot, 'owner' | 'placement' | 'presentationOwner'>) => `${placementCore(s)}:${s.placement.space}:${s.placement.tab}`;
  const displayed = (g: string) => [...slots.values()].filter(s => group(s) === g && s.reservation !== null);
  async function occupied(s: Pick<Slot, 'owner' | 'placement' | 'presentationOwner'>): Promise<number> {
    const addresses = await app.tabTerminals(s.placement);
    // Native closes and manual moves may arrive before the core event stream.
    for (const local of displayed(group(s))) if (local.reservation && !addresses.includes(local.reservation.viewer)) local.reservation = null;
    let count = 0;
    for (const address of addresses) {
      if (address === ownerAddress(s)) continue;
      if ([...slots.values()].some(slot => slot.reservation?.viewer === address)) { count++; continue; }
      const terminal = await options.hc.get(address).catch(error => { if (code(error) === 'not_found') return null; throw error; });
      // A pane can briefly outlive its core terminal. Reserve its capacity until the app removes it.
      if (!terminal || [HERDR_KINDS.subagentViewer, HERDR_KINDS.remoteObserver, HERDR_KINDS.remoteConsole].some(kind => kind === terminal.labels[HERDR_LABELS.kind])
        || terminal.labels[HERDR_LABELS.kind] === HERDR_KINDS.paneProxy && ['subagent', 'console'].includes(terminal.labels['spider.pane-role'])) count++;
    }
    return count;
  }
  const check = (signal?: AbortSignal) => {
    if (disposed) throw new HerdrError('disposed', 'Placement actor is closed');
    if (signal?.aborted) throw new HerdrError('aborted', 'Pane acquisition aborted');
  };
  async function reserve(id: JobId | RunId | ConsoleId, owner: Owner, kind: Slot['kind'], signal?: AbortSignal, observed?: OwnerPlacement): Promise<Slot> {
    check(signal);
    const find = () => [...slots.values()].find(s => s.id === id && s.owner.sessionId === owner.sessionId && !(s.kind === 'subagent' && s.removedTerminal));
    const existing = find();
    if (existing?.removedTerminal) await removeSlot(existing);
    else if (existing) {
      if (!existing.reservation && !existing.displaying) {
        const placement = observed ?? await app.ownerPlacement(owner.terminal.address);
        if (!existing.reservation && !existing.displaying) existing.placement = placement;
      }
      if (explicitRemoteOpens.has(openKey(id, owner))) existing.userInitiated = true;
      return existing;
    }
    const placement = observed ?? await app.ownerPlacement(owner.terminal.address);
    check(signal);
    const raced = find(); if (raced) return raced.removedTerminal ? reserve(id, owner, kind, signal, observed) : raced;
    const value: Slot = { token: { id: randomUUID() }, id, owner, kind, placement, reservation: null, displayedAt: 0, userInitiated: explicitRemoteOpens.has(openKey(id, owner)) };
    slots.set(value.token.id, value); return value;
  }
  function slot(token: JobSlot): Slot {
    const s = slots.get(token.id); if (!s) throw new HerdrError('pane-not-owned', 'Reservation does not belong to this placement actor'); return s;
  }
  async function focus(viewer: TerminalAddress): Promise<void> {
    const reply = await app.command('pane.focus', { terminal: viewer });
    if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
  }
  function acknowledged(s: Slot, viewer: TerminalAddress, placement: OwnerPlacement): PaneReservation {
    s.placement = placement;
    if (s.reservation?.viewer === viewer && s.reservation.pane === placement.pane) return s.reservation;
    const reservation: PaneReservation = { id: s.id, owner: s.owner, kind: s.kind, viewer, pane: placement.pane };
    s.reservation = reservation; s.displayedAt = ++sequence; return reservation;
  }
  async function keepInTab(s: Slot, viewer: TerminalAddress, displayOptions: PaneAcquireOptions, displayName: string | undefined, changed: (value: boolean) => void): Promise<PaneReservation> {
    check(displayOptions.signal); changed(true);
    const reply = await app.command('terminal.keep', { terminal: viewer, place: 'tab' });
    if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
    const deadline = options.clock() + displayOptions.timeoutMs;
    while (true) {
      check(displayOptions.signal);
      try {
        const placement = await app.ownerPlacement(viewer);
        if (reply.tab && (placement.tab !== reply.tab || reply.pane && placement.pane !== reply.pane)) throw new HerdrError('owner-unplaced', 'New tab placement is still pending');
        if (displayName && reply.pending && reply.tab && (placement.space !== s.placement.space || placement.tab !== s.placement.tab)) {
          const renamed = await app.command('tab.rename', { id: reply.tab, name: displayName });
          if (renamed.error) throw new HerdrError(renamed.error.code, renamed.error.message);
        }
        await focus(viewer); return acknowledged(s, viewer, placement);
      } catch (error) { if (code(error) !== 'owner-unplaced') throw error; }
      if (options.clock() >= deadline) throw new HerdrError('pane-timeout', 'New terminal tab was not acknowledged');
      await delay(50, undefined, { signal: displayOptions.signal });
    }
  }
  async function ownerTabFallback(s: Slot, viewer: TerminalAddress, displayOptions: PaneAcquireOptions, displayName: string | undefined, changed: (value: boolean) => void): Promise<PaneReservation> {
    if (!app.tabIndex) throw new HerdrError('unavailable', 'Tab position is unavailable');
    const owner = await app.ownerPlacement(ownerAddress(s));
    if (owner.space !== s.placement.space || owner.tab !== s.placement.tab) throw new HerdrError('owner-tab-changed', 'Owner moved before pane acknowledgement');
    const reply = await app.command('tab.new', { space: owner.space, mod: 'pane', ...(displayName ? { name: displayName } : {}) });
    if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
    if (!reply.tab || !reply.pane || reply.space && reply.space !== owner.space) throw new HerdrError('invalid-reply', 'New tab has no pane in the owner space');
    const target = { space: owner.space, tab: reply.tab, pane: reply.pane };
    let placeholderClosed = false, adopted = false;
    try {
      const machine = viewer.includes('/') ? viewer.slice(0, viewer.indexOf('/')) : null;
      const local = (id: string) => machine && id.startsWith(`${machine}/`) ? id.slice(machine.length + 1) : id;
      check(displayOptions.signal); changed(true); adopted = true;
      await options.hc.setLabels(viewer, { [HERDR_LABELS.space]: local(target.space), [HERDR_LABELS.tab]: local(target.tab) });
      const pane = await app.awaitPane(viewer, target, displayOptions);
      const close = pane === target.pane ? {} : await app.command('pane.close', { pane: target.pane });
      if (close.error) throw new HerdrError(close.error.code, close.error.message);
      placeholderClosed = true;
      const ownerIndex = await app.tabIndex(owner);
      const targetIndex = await app.tabIndex(target);
      const moved = await app.command('tab.move', { id: target.tab, index: ownerIndex + (targetIndex > ownerIndex ? 1 : 0) });
      if (moved.error) throw new HerdrError(moved.error.code, moved.error.message);
      if (await app.tabIndex(target) !== await app.tabIndex(owner) + 1) throw new HerdrError('owner-tab-changed', 'New tab was not placed after its owner');
      await focus(viewer);
      return acknowledged(s, viewer, { ...target, pane });
    } catch (error) {
      if (adopted) await repair(viewer, target, placementCore(s)).catch(report);
      changed(false);
      if (!placeholderClosed) await operation.run(undefined, async () => {
        const cleanup = await options.app.command('pane.close', { pane: target.pane });
        if (cleanup.error && code(cleanup.error) !== 'not_found') report(cleanup.error);
      });
      throw error;
    }
  }
  async function showBelowOwner(s: Slot, viewer: TerminalAddress, displayOptions: PaneAcquireOptions, displayName: string | undefined, changed: (value: boolean) => void): Promise<PaneReservation> {
    if (!app.focusedPane || !app.tabPanes || !app.tabIndex) return ownerTabFallback(s, viewer, displayOptions, displayName, changed);
    const owner = await app.ownerPlacement(ownerAddress(s));
    if (owner.space !== s.placement.space || owner.tab !== s.placement.tab) throw new HerdrError('owner-tab-changed', 'Owner moved before pane acknowledgement');
    const same = (a: OwnerPlacement | null, b: OwnerPlacement) => a?.space === b.space && a.tab === b.tab && a.pane === b.pane;
    const select = async (target: OwnerPlacement) => {
      const result = await app.command('pane.focus', { pane: target.pane });
      if (result.error) return false;
      return same(await app.focusedPane!(), target);
    };
    const neighbor = async (target: OwnerPlacement, direction: 'down' | 'right') => {
      if (!await select(target)) return { safe: false, pane: null };
      const result = await app.command('pane.go', { direction });
      if (result.error) return { safe: true, pane: null };
      const current = await app.focusedPane!();
      if (!current || current.space !== owner.space || current.tab !== owner.tab) return { safe: false, pane: null };
      return { safe: true, pane: current.pane === target.pane ? null : current.pane };
    };
    let anchor = owner, direction: 'down' | 'right' = 'down';
    const ownViewer = async (pane: OwnerPlacement['pane']) => {
      const row = (await app.tabPanes!(owner)).find(item => item.pane === pane);
      if (!row) return null;
      const terminal = await options.hc.get(row.terminal).catch(error => { if (code(error) === 'not_found') return null; throw error; });
      const labels = terminal?.labels;
      const reservedViewer = labels?.[HERDR_LABELS.kind] !== HERDR_KINDS.paneProxy && [...slots.values()].some(slot => slot.kind === 'subagent' && slot.reservation?.viewer === row.terminal
        && slot.owner.sessionId === s.owner.sessionId && slot.owner.generation === s.owner.generation);
      const presentedViewer = labels?.[HERDR_LABELS.kind] === HERDR_KINDS.paneProxy && labels['spider.pane-role'] === 'subagent'
        && labels['spider.owner-generation'] === s.owner.generation;
      return (labels?.[HERDR_LABELS.kind] === HERDR_KINDS.subagentViewer || presentedViewer || reservedViewer) && labels?.[HERDR_LABELS.session] === s.owner.sessionId
        && labels[HERDR_LABELS.ownerCore] === s.owner.terminal.coreId && labels[HERDR_LABELS.ownerTerminal] === s.owner.terminal.terminalId ? row.terminal : null;
    };
    let anchorTerminal = ownerAddress(s);
    const panes = await app.tabPanes(owner);
    const existing = new Set<TerminalAddress>([ownerAddress(s)]);
    let pastOwner = false;
    for (const row of panes) {
      if (row.pane === owner.pane) pastOwner = true;
      const terminal = await ownViewer(row.pane);
      if (terminal) {
        existing.add(terminal);
        if (pastOwner) { anchor = { ...owner, pane: row.pane }; anchorTerminal = terminal; direction = 'right'; }
      }
    }
    for (const address of existing) {
      const terminal = await options.hc.get(address, { signal: displayOptions.signal }).catch(error => { if (code(error) === 'not_found') return null; throw error; });
      if (!terminal || (terminal.cols ?? 0) < minimumPaneSize.cols || (terminal.rows ?? 0) < minimumPaneSize.rows) return ownerTabFallback(s, viewer, displayOptions, displayName, changed);
    }
    const size = await options.hc.get(anchorTerminal, { signal: displayOptions.signal }).catch(error => { if (code(error) === 'not_found') return null; throw error; });
    if (!size) return ownerTabFallback(s, viewer, displayOptions, displayName, changed);
    await delay(50, undefined, { signal: displayOptions.signal });
    const settled = await options.hc.get(anchorTerminal, { signal: displayOptions.signal }).catch(error => { if (code(error) === 'not_found') return null; throw error; });
    if (!settled) return ownerTabFallback(s, viewer, displayOptions, displayName, changed);
    const cols = Math.min(size.cols ?? 0, settled.cols ?? 0), rows = Math.min(size.rows ?? 0, settled.rows ?? 0);
    // A lone pane gains two frames plus a gap. An existing frame needs three rows.
    const lone = panes.length === 1;
    if (direction === 'down' ? cols < minimumPaneSize.cols + (lone ? 1 : 0) || Math.floor((rows - (lone ? 5 : 3)) / 2) < minimumPaneSize.rows : Math.floor((cols - 1) / 2) < minimumPaneSize.cols || rows < minimumPaneSize.rows)
      return ownerTabFallback(s, viewer, displayOptions, displayName, changed);
    const selected = await app.command('pane.focus', { pane: anchor.pane });
    if (selected.error) throw new HerdrError(selected.error.code, selected.error.message);
    check(displayOptions.signal); changed(true);
    const result = await app.command('terminal.keep', { terminal: viewer, place: direction });
    if (result.error) throw new HerdrError(result.error.code, result.error.message);
    const deadline = options.clock() + displayOptions.timeoutMs;
    let placed: OwnerPlacement | null = null;
    while (!placed) {
      check(displayOptions.signal);
      placed = await app.ownerPlacement(viewer).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; });
      if (placed && result.pane && placed.pane !== result.pane) placed = null;
      if (!placed && options.clock() >= deadline) throw new HerdrError('pane-timeout', 'Viewer pane was not acknowledged');
      if (!placed) await delay(50, undefined, { signal: displayOptions.signal });
    }
    await delay(50, undefined, { signal: displayOptions.signal });
    let fits = true;
    for (const address of new Set([...existing, viewer])) {
      const size = await options.hc.get(address, { signal: displayOptions.signal }).catch(error => { if (code(error) === 'not_found') return null; throw error; });
      if (!size || (size.cols ?? 0) < minimumPaneSize.cols || (size.rows ?? 0) < minimumPaneSize.rows) fits = false;
    }
    const adjacent = placed.space === owner.space && placed.tab === owner.tab ? await neighbor(anchor, direction) : { safe: false, pane: null };
    if (!fits || !adjacent.safe || adjacent.pane !== placed.pane) {
      await repair(viewer, anchor, placementCore(s), placed); changed(false);
      return ownerTabFallback(s, viewer, displayOptions, displayName, changed);
    }
    await focus(viewer);
    return acknowledged(s, viewer, placed);
  }
  function localTab(spaces: readonly AppSpaceInfo[], placement: Pick<OwnerPlacement, 'space' | 'tab'>): boolean {
    const matches = spaces.filter(space => space.id === placement.space);
    return !placement.space.includes('/') && !placement.tab.includes('/') && matches.length === 1
      && matches[0].machine === null && matches[0].tabs.filter(tab => tab.id === placement.tab).length === 1;
  }
  async function focusedLocalPlacement(): Promise<OwnerPlacement> {
    const focused = await app.focusedPane?.();
    if (!focused || !app.listSpaces || !localTab(await app.listSpaces(), focused))
      throw new HerdrError('destination-missing', 'Select a local space and try again');
    return focused;
  }
  async function showIndependentTab(s: Slot, viewer: TerminalAddress, displayOptions: PaneAcquireOptions, changed: (value: boolean) => void): Promise<PaneReservation> {
    const name = displayOptions.independentTab?.name;
    if (!name || !app.listSpaces || !app.tabPanes || !app.focusedPane)
      throw new HerdrError('destination-missing', 'Select a local space and try again');
    const before = await app.listSpaces();
    const { space } = await focusedLocalPlacement();
    if (space !== s.placement.space) throw new HerdrError('destination-missing', 'Select a local space and try again');
    const reply = await app.command('tab.new', { space, mod: 'pane', name });
    if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
    if (!reply.tab || !reply.pane || reply.space && reply.space !== space || reply.terminal || reply.pending
      || before.some(row => row.tabs.some(tab => tab.id === reply.tab)))
      throw new HerdrError('invalid-reply', 'New local tab receipt is unproved');
    const target = { space, tab: reply.tab, pane: reply.pane };
    const placeholder = await app.focusedPane();
    if (!localTab(await app.listSpaces(), target) || placeholder?.space !== space || placeholder.tab !== target.tab || placeholder.pane !== target.pane
      || (await app.tabPanes(target)).length !== 0)
      throw new HerdrError('invalid-reply', 'New local tab placeholder is unproved');
    let placeholderClosed = false;
    const closePlaceholder = async () => {
      if (placeholderClosed || !localTab(await app.listSpaces!(), target) || (await app.tabPanes!(target)).some(row => row.pane === target.pane)) return;
      const close = await app.command('pane.close', { pane: target.pane });
      if (close.error && code(close.error) !== 'not_found') throw new HerdrError(close.error.code, close.error.message);
      placeholderClosed = true;
    };
    try {
      check(displayOptions.signal); changed(true);
      const pane = await placePaneWithoutFocus(options.hc, app, viewer, target, displayOptions);
      const placed = await app.ownerPlacement(viewer);
      if (placed.space !== space || placed.tab !== target.tab || placed.pane !== pane)
        throw new HerdrError('pane-timeout', 'Viewer was not acknowledged in the new local tab');
      if (pane !== target.pane) await closePlaceholder();
      await focus(viewer);
      return acknowledged(s, viewer, placed);
    } catch (error) {
      // Check the placeholder before parking; a partly adopted viewer may occupy it.
      await operation.run(undefined, closePlaceholder).catch(report);
      await repair(viewer, target, placementCore(s)).catch(report);
      changed(false);
      throw error;
    }
  }
  async function show(token: JobSlot, viewer: TerminalAddress, displayOptions: PaneAcquireOptions, onRetained?: () => void): Promise<PaneReservation | null> {
    const s = slot(token);
    if (viewer === s.owner.terminal.address || viewer === ownerAddress(s)) throw new HerdrError('agent-pane-protected', 'An agent terminal cannot be an auxiliary pane');
    const viewerLabels = (await options.hc.get(viewer)).labels;
    const protection = protectedKind(viewerLabels);
    if (protection) throw new HerdrError(protection, 'Session and payload terminals cannot be auxiliary panes');
    const explicit = displayOptions.userInitiated ?? s.userInitiated ?? false;
    if (s.displaying) { const pending = s.displaying; onRetained?.(); await turn(pending, displayOptions.signal); return pending; }
    if (s.reservation && !explicit) { onRetained?.(); return s.reservation; }
    const g = group(s);
    const key = focusKey(s.owner, placementCore(s));
    const previous = displays.get(key) ?? Promise.resolve();
    const display = async () => {
      let placementChanged = false;
      const changed = (value: boolean) => { placementChanged = value; };
      const perform = async () => {
        check(displayOptions.signal);
        if (!slots.has(token.id)) throw new HerdrError('pane-not-owned', 'Reservation ended before display');
        if (explicit || displayOptions.automatic) {
          const placed = await app.ownerPlacement(viewer).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; });
          if (placed) {
            if (s.presentationOwner && (s.presentationOwner.address === null || displayOptions.independentTab)
              && (!app.listSpaces || !localTab(await app.listSpaces(), placed)))
              throw new HerdrError('destination-missing', 'Viewer is not in a local tab');
            onRetained?.(); if (explicit) await focus(viewer); return acknowledged(s, viewer, placed);
          }
          if (options.placementRoot) await clearPlacementRepair(options.placementRoot, { viewer, coreId: placementCore(s), app: options.appIdentity ?? 'app' });
        }
        if (s.kind === 'subagent' && displayOptions.automatic && !options.automaticSubagentPanes) {
          await abandon(token); return null;
        }
        if (s.presentationOwner?.address === null) return showIndependentTab(s, viewer, displayOptions, changed);
        const current = await app.ownerPlacement(ownerAddress(s));
        if (current.space !== s.placement.space || current.tab !== s.placement.tab) throw new HerdrError('owner-tab-changed', 'Owner moved before pane acknowledgement');
        for (const ended of displayed(g)) if (ended.removedTerminal) await removeSlot(ended);
        const ownerRelative = explicit && (s.kind === 'subagent' || s.kind === 'console') && displayOptions.ownerRelative;
        let occupancy = await occupied(s);
        if (ownerRelative) {
          return occupancy >= limit ? await ownerTabFallback(s, viewer, displayOptions, viewerLabels[HERDR_LABELS.displayName], changed)
            : await showBelowOwner(s, viewer, displayOptions, viewerLabels[HERDR_LABELS.displayName], changed);
        }
        if (displayOptions.automatic && occupancy >= limit) {
          await awaitAbsent(viewer, true);
          await abandon(token); return null;
        }
        if (explicit && displayed(g).length >= limit) return await keepInTab(s, viewer, displayOptions, viewerLabels[HERDR_LABELS.displayName], changed);
        // Capacity used by another session process has no local reservation to release.
        if (explicit && occupancy >= limit && displayed(g).length < limit) return await keepInTab(s, viewer, displayOptions, viewerLabels[HERDR_LABELS.displayName], changed);
        while (occupancy >= limit) {
          // Slots contain auxiliary panes only. Job observers and consoles rank below viewers.
          const victim = displayed(g).sort((a, b) => Number(a.kind === 'subagent') - Number(b.kind === 'subagent') || a.displayedAt - b.displayedAt)[0];
          if (!victim?.reservation) { await awaitAbsent(viewer, true); await abandon(token); return null; }
          if (victim.removing) await victim.removing;
          else await release(victim.reservation);
          occupancy = await occupied(s);
        }
        check(displayOptions.signal); changed(true);
        const pane = await placePaneWithoutFocus(options.hc, app, viewer, s.placement, displayOptions);
        if (disposed || !slots.has(token.id)) throw new HerdrError('disposed', 'Reservation ended before its pane was acknowledged');
        if (explicit) await focus(viewer);
        return acknowledged(s, viewer, { ...s.placement, pane });
      };
      try { const result = await perform(); check(displayOptions.signal); return result; }
      catch (error) {
        if (placementChanged && (disposed || displayOptions.signal?.aborted)) {
          await repair(viewer, s.placement, placementCore(s)).catch(report); s.reservation = null;
        }
        throw error;
      }
    };
    const operation = turn(previous, displayOptions.signal).then(() => options.placementRoot
      ? withProcessLock(options.placementRoot, key, display, { timeoutMs: displayOptions.timeoutMs, signal: displayOptions.signal })
      : display());
    s.displaying = operation; displays.set(key, operation);
    try { return await operation; }
    finally { s.displaying = undefined; if (displays.get(key) === operation) displays.delete(key); }
  }
  async function awaitAbsent(viewer: TerminalAddress, requestPark = false, removalTimeoutMs?: number): Promise<void> {
    const timeoutMs = removalTimeoutMs ?? options.paneRemovalTimeoutMs ?? 10000, deadline = options.clock() + timeoutMs;
    const controller = new AbortController(), app = options.appForSignal?.(controller.signal) ?? options.app;
    const failure = new HerdrError('pane-removal-timeout', `terminal.park did not remove ${viewer} from the app layout within ${timeoutMs}ms`, { terminal: viewer, timeoutMs });
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(failure); }, timeoutMs); });
    const observe = async () => {
      if (requestPark) {
        const terminal = await options.hc.get(viewer).catch(async error => {
          if (code(error) !== 'not_found') throw error;
          try { await app.ownerPlacement(viewer); }
          catch (layoutError) { if (code(layoutError) === 'owner-unplaced') return null; throw layoutError; }
          throw error;
        });
        if (controller.signal.aborted) throw failure;
        if (!terminal) return;
        const protection = protectedKind(terminal.labels);
        if (protection) throw new HerdrError(protection, 'Session and payload terminals cannot be parked by the auxiliary actor');
        const result = await app.command('terminal.park', { terminal: viewer });
        if (result.error) throw new HerdrError(result.error.code, result.error.message);
      }
      // Native pending is not removal, and parking does not remove the core terminal.
      // Completion is its absence from the app's actual tab layout.
      while (!controller.signal.aborted) {
        try { await app.ownerPlacement(viewer); }
        catch (error) { if (code(error) === 'owner-unplaced') return; throw error; }
        if (options.clock() >= deadline) throw failure;
        await delay(50, undefined, { signal: controller.signal });
      }
      throw failure;
    };
    try { await Promise.race([observe(), timeout]); }
    catch (error) { throw controller.signal.aborted ? failure : error; }
    finally { clearTimeout(timer); controller.abort(); }
  }
  async function repair(viewer: TerminalAddress, anchor: OwnerPlacement, coreId: string, observed?: OwnerPlacement): Promise<void> {
    return operation.run(undefined, async () => {
      let failure: unknown;
      const placed = observed;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await awaitAbsent(viewer, true);
          if (options.placementRoot) await clearPlacementRepair(options.placementRoot, { viewer, coreId, app: options.appIdentity ?? 'app' });
          return;
        } catch (error) { failure = error; }
      }
      if (options.placementRoot) await writePlacementRepair(options.placementRoot, { viewer, coreId, anchor, ...(placed ? { placed } : {}), app: options.appIdentity ?? 'app', error: String(code(failure) ?? 'park-failed') });
      throw new HerdrError('pane-repair-pending', 'Viewer repair failed after three park attempts', { viewer, anchor, cause: String(code(failure)) });
    });
  }
  async function releaseWaiting(s: Slot, address: TerminalAddress) {
    if (s.kind !== 'remote') await options.releaseWaitingPresentation?.(s.kind, s.id as RunId | ConsoleId, s.owner, address);
  }
  async function release(reservation: PaneReservation): Promise<void> {
    const s = [...slots.values()].find(s => s.reservation === reservation); if (!s) return;
    return s.releasing ??= (async () => {
      await awaitAbsent(reservation.viewer, true);
      if (s.waitingDisplay === reservation.viewer) {
        await options.hc.kill(reservation.viewer);
        await options.hc.rm(reservation.viewer);
        await releaseWaiting(s, reservation.viewer);
      } else if (s.kind === 'subagent') await stopViewer(reservation.viewer, s.owner, s.id as RunId);
      slots.delete(s.token.id);
    })().catch(error => { s.releasing = undefined; throw error; });
  }
  async function abandon(token: JobSlot): Promise<void> {
    const s = slots.get(token.id); if (!s) return;
    if (s.reservation) await release(s.reservation);
    else slots.delete(token.id);
  }
  async function stopViewer(address: TerminalAddress, owner: Owner, runId: RunId, signal?: AbortSignal, mayStop?: () => boolean): Promise<void> {
    const absent = (error: unknown) => { if (code(error) !== 'not_found') throw error; };
    const terminal = await options.hc.get(address).catch(error => { absent(error); return null; });
    if (terminal && await recoverViewer(terminal, owner, runId, options.hc, () => check(signal))) {
      const placed = await app.ownerPlacement(address).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; });
      check(signal);
      if (placed || mayStop && !mayStop()) return;
      await options.hc.kill(address).catch(absent);
      await options.hc.rm(address).catch(absent);
    }
    viewers.delete(address);
  }
  async function removeViewer(address: TerminalAddress): Promise<void> {
    const owned = viewers.get(address); if (!owned) return;
    const terminal = await options.hc.get(address).catch(error => { if (code(error) === 'not_found') return null; throw error; });
    if (terminal?.state === 'finished' && terminal.labels[HERDR_LABELS.kind] === HERDR_KINDS.subagentViewer
      && terminal.labels[HERDR_LABELS.session] === owned.owner.sessionId && terminal.labels[HERDR_LABELS.run] === owned.runId
      && terminal.labels[HERDR_LABELS.ownerCore] === owned.owner.terminal.coreId && terminal.labels[HERDR_LABELS.ownerTerminal] === owned.owner.terminal.terminalId) {
      await options.hc.rm(address).catch(error => { if (code(error) !== 'not_found') throw error; });
    }
    viewers.delete(address);
  }
  async function removeSlot(s: Slot): Promise<void> {
    const terminal = s.removedTerminal; if (!terminal) return;
    return s.removing ??= (async () => {
      if (s.waitingDisplay === terminal) {
        try { await app.ownerPlacement(terminal); return; }
        catch (error) { if (code(error) !== 'owner-unplaced') throw error; }
        const ended = await options.hc.get(terminal).catch(error => { if (code(error) === 'not_found') return null; throw error; });
        if (ended?.state === 'finished' && !protectedKind(ended.labels)) await options.hc.rm(terminal);
        if (!ended || ended.state === 'finished' && !protectedKind(ended.labels)) await releaseWaiting(s, terminal);
      } else if (s.kind === 'subagent') {
        // Native pane removal can lag the viewer's exit. Count its occupancy
        // without making new viewers wait for that acknowledgement.
        try { await app.ownerPlacement(terminal); return; }
        catch (error) { if (code(error) !== 'owner-unplaced') throw error; }
        await removeViewer(terminal);
      } else {
        await awaitAbsent(terminal);
        const ended = await options.hc.get(terminal).catch(error => { if (code(error) === 'not_found') return null; throw error; });
        if (ended?.state === 'finished' && [HERDR_KINDS.remoteObserver, HERDR_KINDS.remoteConsole].some(kind => ended.labels[HERDR_LABELS.kind] === kind)
          && ended.labels[HERDR_LABELS.session] === s.owner.sessionId && ended.labels[HERDR_LABELS.ownerCore] === s.owner.terminal.coreId
          && ended.labels[HERDR_LABELS.ownerTerminal] === s.owner.terminal.terminalId) {
          await options.hc.rm(terminal).catch(error => { if (code(error) !== 'not_found') throw error; });
        }
      }
      slots.delete(s.token.id);
    })().finally(() => { s.removing = undefined; });
  }
  // This actor owns only its event view, never the shared events process.
  const stream = options.hc.events();
  const unsubscribe = stream.subscribe(event => {
    if (disposed) return;
    if (event.type === 'snapshot' || event.type === 'missed') {
      terminals.clear(); for (const terminal of event.terminals) terminals.set(terminal.address, terminal);
    } else if (event.type === 'created' || event.type === 'restarted') terminals.set(event.terminal, event.data);
    else if (event.type === 'removed' || event.type === 'finished' || event.type === 'lost') terminals.delete(event.terminal);
    if (!('terminal' in event)) return;
    const s = [...slots.values()].find(s => s.reservation?.viewer === event.terminal);
    if (event.type === 'removed') viewers.delete(event.terminal);
    if (event.type === 'removed' || event.type === 'finished' && (s || viewers.has(event.terminal))) {
      if (s) { s.removedTerminal = event.terminal; void removeSlot(s).catch(report); }
      else if (event.type === 'finished') void removeViewer(event.terminal).catch(report);
    } else if (s && (event.type === 'lost' || event.type === 'restarted')) {
      viewers.delete(event.terminal);
      void (async () => { if (s.reservation) await release(s.reservation); await options.hc.kill(event.terminal); await options.hc.rm(event.terminal); })().catch(report);
    }
  });
  async function moveViewer(kind: Slot['kind'], id: JobId | RunId, owner: Owner, destination: MoveDestination, moveOptions: PaneAcquireOptions, claimed?: TerminalAddress): Promise<PaneReservation | null> {
    check(moveOptions.signal);
    const existing = [...slots.values()].find(s => s.id === id && s.kind === kind && s.owner.sessionId === owner.sessionId && !s.removedTerminal);
    let viewer: TerminalAddress;
    if (kind === 'remote') {
      if (!claimed || existing?.reservation && existing.reservation.viewer !== claimed) throw new HerdrError('pane-not-owned', 'Observer does not belong to this job');
      const terminal = await options.hc.get(claimed);
      const labels = terminal.labels;
      if (terminal.state !== 'live' || labels[HERDR_LABELS.kind] !== HERDR_KINDS.remoteObserver || labels[HERDR_LABELS.job] !== id
        || labels[HERDR_LABELS.session] !== owner.sessionId || labels[HERDR_LABELS.ownerCore] !== owner.terminal.coreId
        || labels[HERDR_LABELS.ownerTerminal] !== owner.terminal.terminalId) throw new HerdrError('pane-not-owned', 'Observer does not belong to this job');
      viewer = claimed;
    } else {
      const tracked = [...viewers].find(([, v]) => v.runId === id && v.owner.sessionId === owner.sessionId
        && v.owner.terminal.coreId === owner.terminal.coreId && v.owner.terminal.terminalId === owner.terminal.terminalId)?.[0];
      let visible = existing?.reservation?.viewer ?? (destination.kind === 'hide' ? tracked : undefined);
      if (destination.kind === 'hide' && !visible) {
        await stream.ready; check(moveOptions.signal);
        for (const candidate of [...terminals.values()]) {
          if (!sameRun(candidate, owner, id as RunId)) continue;
          const terminal = await options.hc.get(candidate.address).catch(error => { if (code(error) === 'not_found') return null; throw error; });
          if (terminal && await recoverViewer(terminal, owner, id as RunId, options.hc, () => check(moveOptions.signal))) { visible = terminal.address; break; }
        }
        if (!visible) return null;
      }
      viewer = visible ?? await options.subagentViewer(id as RunId, owner, moveOptions.signal, 'explicit');
      viewers.set(viewer, { owner, runId: id as RunId });
    }
    const s = existing ?? await reserve(id, owner, kind, moveOptions.signal);
    if (s.displaying) await s.displaying;
    const groupKey = focusKey(owner), previous = displays.get(groupKey) ?? Promise.resolve();
    const operation = turn(previous, moveOptions.signal).then(async () => {
      check(moveOptions.signal);
      if (!app.tabSpace) throw new HerdrError('unavailable', 'Tab lookup is unavailable');
      let target = destination;
      if (destination.kind === 'tab') {
        const space = await app.tabSpace(destination.tab as OwnerPlacement['tab']);
        if (!space || destination.space && destination.space !== space) throw new HerdrError('not-found', 'Target tab is unavailable');
        const viewerMachine = viewer.includes('/') ? viewer.slice(0, viewer.indexOf('/')) : null;
        const targetMachine = space.includes('/') ? space.slice(0, space.indexOf('/')) : null;
        if (viewerMachine !== targetMachine) throw new HerdrError('unavailable', 'A terminal cannot move to another machine');
        target = { ...destination, space };
      } else if (destination.kind === 'new') {
        const placed = await app.ownerPlacement(viewer).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; });
        target = { ...destination, space: placed?.space ?? (await app.ownerPlacement(owner.terminal.address)).space };
      }
      const perform = async () => {
      await moveTerminal(viewer, target, {
        now: options.clock, timeoutMs: moveOptions.timeoutMs,
        sleep: async ms => { check(moveOptions.signal); await delay(ms, undefined, { signal: moveOptions.signal }); },
        placement: async address => app.ownerPlacement(address as TerminalAddress).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; }),
        targetPane: async () => null,
        tabExists: async tab => Boolean(await app.tabSpace!(tab as OwnerPlacement['tab'])),
        run: (name, args) => app.command(name, args),
        createTab: async space => {
          const reply = await app.command('tab.new', { space, mod: 'pane' });
          if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
          if (!reply.tab || !reply.pane) throw new HerdrError('invalid-reply', 'New tab has no pane');
          return { space: reply.space ?? space, tab: reply.tab, pane: reply.pane };
        },
        adopt: async (address, placement) => {
          if (!placement.space) throw new HerdrError('not-found', 'Target space is unavailable');
          const machine = address.includes('/') ? address.slice(0, address.indexOf('/')) : null;
          const local = (id: string) => machine && id.startsWith(`${machine}/`) ? id.slice(machine.length + 1) : id;
          await options.hc.setLabels(address as TerminalAddress, { [HERDR_LABELS.space]: local(placement.space), [HERDR_LABELS.tab]: local(placement.tab) });
        },
        changed: async placement => { if (placement) acknowledged(s, viewer, placement as OwnerPlacement); else s.reservation = null; },
      });
      if (kind === 'subagent' && destination.kind === 'hide') {
        await stopViewer(viewer, owner, id as RunId);
        slots.delete(s.token.id);
      }
      return s.reservation;
      };
      if (!options.placementRoot) return perform();
      return withProcessLock(options.placementRoot, focusKey(owner), perform, { timeoutMs: moveOptions.timeoutMs, signal: moveOptions.signal });
    });
    s.displaying = operation; displays.set(groupKey, operation);
    try { return await operation; }
    finally { s.displaying = undefined; if (displays.get(groupKey) === operation) displays.delete(groupKey); }
  }
  async function reservePresented(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner, request: PaneAcquireOptions): Promise<PaneReservation | null> {
    const key = JSON.stringify([kind, id, owner.sessionId, owner.generation, owner.terminal.coreId, owner.terminal.terminalId]);
    const pending = presentedOpens.get(key);
    if (pending) { await turn(pending, request.signal); return pending; }
    const opening = budget(request, async displayOptions => {
      check(displayOptions.signal);
      if (limit < 1 || !options.ownerPresentation || !options.waitingPresentation) return null;
      const independentTab = kind === 'subagent' && !displayOptions.automatic && displayOptions.userInitiated !== false ? displayOptions.independentTab : undefined;
      const ownerDisplay = await options.ownerPresentation(owner, independentTab && { allowIndependentTab: true });
      let address = ownerDisplay;
      check(displayOptions.signal);
      let placement = address ? await app.ownerPlacement(address).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; }) : null;
      if (!placement && !independentTab) return null;
      const core = await options.hc.identity();
      const fits = (terminal: TerminalSummary | null) => terminal?.state === 'live' && (terminal.cols ?? 0) >= minimumPaneSize.cols && (terminal.rows ?? 0) >= minimumPaneSize.rows;
      if (address && placement) {
        const ownerSize = await options.hc.get(address, { signal: displayOptions.signal }).catch(error => { if (code(error) === 'not_found') return null; throw error; });
        if (!fits(ownerSize)) placement = null;
      }
      let s = [...slots.values()].find(slot => slot.kind === kind && slot.id === id && slot.owner.sessionId === owner.sessionId
        && slot.owner.generation === owner.generation && slot.owner.terminal.coreId === owner.terminal.coreId
        && slot.owner.terminal.terminalId === owner.terminal.terminalId && slot.presentationOwner && !slot.removedTerminal);
      const localPrefix = `${core.coreId}/`;
      const unqualified = (address: TerminalAddress | null) => address?.startsWith(localPrefix) ? address.slice(localPrefix.length) : address;
      const waitingAddress = (waiting: TerminalHandle): TerminalAddress => {
        const id = unqualified(waiting.address);
        if (waiting.coreId !== core.coreId || !id || id.includes('/')
          || id === unqualified(owner.terminal.address) || id === unqualified(ownerDisplay))
          throw new HerdrError('pane-not-owned', 'Waiting display must belong to the local presentation core');
        return waiting.address;
      };
      let recoveredDisplay: TerminalAddress | undefined;
      let newTab = independentTab;
      if (!placement) {
        if (!independentTab) return null;
        address = null;
        try { placement = await focusedLocalPlacement(); }
        catch (error) {
          if (code(error) !== 'destination-missing') throw error;
          // Without a local focus, only a claimed and already placed display can open.
          recoveredDisplay = s?.waitingDisplay;
          if (!recoveredDisplay) {
            const recovered = await options.recoverWaitingPresentation?.(kind, id, owner, displayOptions.signal);
            if (!recovered || recovered === 'absent') throw error;
            recoveredDisplay = waitingAddress(recovered);
          }
          placement = await app.ownerPlacement(recoveredDisplay).catch(cause => { if (code(cause) === 'owner-unplaced') return null; throw cause; });
          if (!placement || !app.listSpaces || !localTab(await app.listSpaces(), placement)) throw error;
          newTab = undefined;
        }
      }
      if (!s) {
        s = { token: { id: randomUUID() }, id, kind, owner, placement, reservation: null, displayedAt: 0,
          presentationOwner: { address, coreId: core.coreId } };
        slots.set(s.token.id, s);
      } else if (!s.reservation && !s.displaying) {
        s.placement = placement;
        s.presentationOwner = { address, coreId: core.coreId };
      }
      if (recoveredDisplay) { s.waitingDisplay = recoveredDisplay; s.waitingClaimed = true; }
      try {
        if (!s.waitingDisplay) {
          const recovered = s.waitingClaimed ? await options.recoverWaitingPresentation?.(kind, id, owner, displayOptions.signal) : 'absent';
          if (!recovered) throw new HerdrError('presentation-uncertain', 'Waiting display launch is still unacknowledged');
          if (recovered === 'absent' && displayOptions.automatic && await occupied({ owner, placement, presentationOwner: { address, coreId: core.coreId } }) >= limit) {
            slots.delete(s.token.id); return null;
          }
          check(displayOptions.signal);
          s.waitingClaimed = true;
          const waiting = recovered === 'absent' ? await options.waitingPresentation(kind, id, owner, displayOptions.signal) : recovered;
          s.waitingDisplay = waitingAddress(waiting);
        }
        if (independentTab) {
          const terminal = await options.hc.get(s.waitingDisplay, { signal: displayOptions.signal });
          const protection = protectedKind(terminal.labels);
          if (protection) throw new HerdrError(protection, 'Session and payload terminals cannot be auxiliary panes');
          if (terminal.address !== s.waitingDisplay || terminal.state !== 'live' || terminal.labels[HERDR_LABELS.kind] !== HERDR_KINDS.paneProxy)
            throw new HerdrError('pane-not-owned', 'Waiting display is not a live local terminal');
        }
        await options.hc.setLabels(s.waitingDisplay, { 'spider.pane-role': kind, [HERDR_LABELS.session]: owner.sessionId, 'spider.owner-generation': owner.generation,
          [HERDR_LABELS.ownerCore]: owner.terminal.coreId, [HERDR_LABELS.ownerTerminal]: owner.terminal.terminalId });
        check(displayOptions.signal);
        const reservation = await show(s.token, s.waitingDisplay, { ...displayOptions,
          independentTab: newTab, userInitiated: displayOptions.userInitiated ?? !displayOptions.automatic });
        if (!reservation) {
          await options.hc.kill(s.waitingDisplay); await options.hc.rm(s.waitingDisplay);
          await releaseWaiting(s, s.waitingDisplay);
          slots.delete(s.token.id); return null;
        }
        const size = await options.hc.get(reservation.viewer, { signal: displayOptions.signal });
        if ((size.cols ?? 0) < minimumPaneSize.cols || (size.rows ?? 0) < minimumPaneSize.rows || independentTab && size.state !== 'live') {
          await release(reservation); return null;
        }
        return reservation;
      } catch (error) {
        // A dispatched display remains claimed until its placement is repaired.
        if (!s.waitingClaimed) slots.delete(s.token.id);
        throw error;
      }
    });
    presentedOpens.set(key, opening);
    try { return await opening; }
    finally { if (presentedOpens.get(key) === opening) presentedOpens.delete(key); }
  }
  return {
    reservePresented,
    forgetPresented(matches) {
      for (const [id, slot] of slots) if (slot.presentationOwner && matches(slot.owner, slot.reservation)) slots.delete(id);
    },
    reconcile: async (owner, signal) => {
      await stream.ready; check(signal);
      for (const candidate of [...terminals.values()]) {
        const runId = candidate.labels[HERDR_LABELS.run] as RunId;
        if (!runId || candidate.labels['spider.display-lease'] || !sameRun(candidate, owner, runId)) continue;
        const key = openKey(runId, owner), revision = userOpens.get(key)?.revision ?? 0;
        // A completed open also invalidates a layout reply already in flight.
        const mayStop = () => !userOpens.get(key)?.active && (userOpens.get(key)?.revision ?? 0) === revision;
        if (!mayStop()) continue;
        try {
          const terminal = await options.hc.get(candidate.address).catch(error => { if (code(error) === 'not_found') return null; throw error; });
          if (!terminal || !await recoverViewer(terminal, owner, runId, options.hc, () => check(signal))) continue;
          const placed = await app.ownerPlacement(terminal.address).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; });
          check(signal);
          if (placed) viewers.set(terminal.address, { owner, runId });
          else await stopViewer(terminal.address, owner, runId, signal, mayStop);
        } catch (error) { check(signal); report(error); }
      }
    },
    acquire: (kind, id, owner, request) => budget(request, requestOptions => {
      let replacedEndedViewer = false;
      const acquire = async (acquireOptions: PaneAcquireOptions): Promise<PaneReservation | null> => {
      check(acquireOptions.signal);
      let viewer: TerminalAddress;
      const explicit = acquireOptions.userInitiated ?? !acquireOptions.automatic;
      if (kind === 'remote') {
        const existing = [...slots.values()].find(s => s.id === id && s.owner.sessionId === owner.sessionId);
        if (existing?.reservation) return show(existing.token, existing.reservation.viewer, { ...acquireOptions, userInitiated: explicit });
        if (!options.remoteObserver) throw new HerdrError('remote-observer-unavailable', 'No explicit job observer launcher is bound');
        const key = openKey(id, owner); if (explicit) explicitRemoteOpens.set(key, (explicitRemoteOpens.get(key) ?? 0) + 1);
        try { viewer = await options.remoteObserver(id as JobId, owner, acquireOptions.signal); }
        finally { if (explicit) { const count = explicitRemoteOpens.get(key)! - 1; if (count) explicitRemoteOpens.set(key, count); else explicitRemoteOpens.delete(key); } }
      } else {
        const existing = !explicit ? [...viewers].find(([, v]) => v.runId === id && v.owner.sessionId === owner.sessionId
          && v.owner.terminal.coreId === owner.terminal.coreId && v.owner.terminal.terminalId === owner.terminal.terminalId) : undefined;
        if (existing) viewer = existing[0];
        else {
          if (!explicit && !options.automaticSubagentPanes) return null;
          if (!explicit) {
            const placement = await app.ownerPlacement(owner.terminal.address);
            if (await occupied({ owner, placement }) >= limit) return null;
            check(acquireOptions.signal);
          }
          try { viewer = await options.subagentViewer(id as RunId, owner, acquireOptions.signal, explicit ? 'explicit' : 'automatic'); }
          catch (error) { if (!explicit && code(error) === 'run-finished') return null; throw error; }
        }
        viewers.set(viewer, { owner, runId: id as RunId });
      }
      let s: Slot | undefined, observed: OwnerPlacement | undefined, retainedDisplay = false;
      try {
        if (kind === 'subagent' && !explicit && !options.automaticSubagentPanes) {
          const placed = await app.ownerPlacement(viewer).catch(error => { if (code(error) === 'owner-unplaced') return null; throw error; });
          check(acquireOptions.signal);
          if (!placed) return null;
          observed = placed;
        }
        const previous = [...slots.values()].find(s => s.id === id && s.owner.sessionId === owner.sessionId && !(s.kind === 'subagent' && s.removedTerminal));
        if (previous?.reservation && previous.reservation.viewer !== viewer) {
          const oldViewer = previous.reservation.viewer;
          const terminal = kind === 'subagent' ? await options.hc.get(oldViewer).catch(error => { if (code(error) === 'not_found') return null; throw error; }) : undefined;
          if (kind === 'subagent' && (!terminal || terminal.state === 'finished')) {
            previous.removedTerminal = oldViewer;
            void removeSlot(previous).catch(report);
          } else await release(previous.reservation);
        }
        s = await reserve(id, owner, kind, acquireOptions.signal, observed);
        check(acquireOptions.signal);
        const reservation = await show(s.token, viewer, { ...acquireOptions, userInitiated: explicit }, () => { retainedDisplay = true; });
        check(acquireOptions.signal);
        // A concurrent automatic opener can park and abandon this slot.
        // Retry the user request with a fresh slot, reusing the same live viewer.
        return explicit && reservation === null ? acquire(acquireOptions) : reservation;
      } catch (error) {
        if (kind === 'subagent' && !explicit && !options.automaticSubagentPanes) {
          if (s && !s.reservation) slots.delete(s.token.id);
          if (disposed || acquireOptions.signal && callerSignals.get(acquireOptions.signal)?.aborted) {
            viewers.delete(viewer);
            await options.discardSubagentViewer(id as RunId, owner, viewer);
          }
          throw error;
        }
        // Only the shared launcher knows whether another opener has claimed
        // this viewer. A canceled placement cannot decide its process lifetime.
        if (kind === 'subagent' && (disposed || acquireOptions.signal?.aborted)) {
          if (retainedDisplay) throw error;
          if (s && !s.reservation) slots.delete(s.token.id);
          if (disposed || acquireOptions.signal && callerSignals.get(acquireOptions.signal)?.aborted) await options.discardSubagentViewer(id as RunId, owner, viewer);
          throw error;
        }
        if (explicit && kind === 'subagent' && !disposed && !acquireOptions.signal?.aborted && code(error) === 'pane-not-owned' && s && !slots.has(s.token.id)) {
          // Slot retirement does not always mean the viewer exited.
          const terminal = await options.hc.get(viewer).catch(cause => { if (code(cause) === 'not_found') return null; throw cause; });
          if (!terminal || terminal.state === 'finished') {
            if (replacedEndedViewer) throw new HerdrError('viewer-exited', 'The viewer exited before its pane could open', { terminal: viewer, exitCode: terminal?.exitCode ?? null });
            replacedEndedViewer = true;
          }
          return acquire(acquireOptions);
        }
        if (explicit && kind === 'subagent' && !disposed && !acquireOptions.signal?.aborted && (code(error) === 'app-error' || code(error) === 'not_found' || code(error) === 'cli-exit')) {
          const terminal = await options.hc.get(viewer).catch(cause => { if (code(cause) === 'not_found') return null; throw cause; });
          if (!terminal || terminal.state === 'finished') {
            if (s) { s.removedTerminal = viewer; await removeSlot(s); }
            if (replacedEndedViewer) throw new HerdrError('viewer-exited', 'The viewer exited before its pane could open', { terminal: viewer, exitCode: terminal?.exitCode ?? null });
            replacedEndedViewer = true;
            return acquire(acquireOptions);
          }
        }
        if (kind === 'subagent' && retainedDisplay) throw error;
        // Repair a failed placement before retiring its unplaced viewer.
        // A failed repair can still have a visible pane, which must stay alive.
        const preserveViewer = kind === 'subagent' && !disposed && !acquireOptions.signal?.aborted;
        if (!preserveViewer) viewers.delete(viewer);
        if (s) await abandon(s.token);
        if (viewer !== owner.terminal.address) {
          const current = await options.hc.get(viewer).catch(error => { if (code(error) === 'not_found') return null; throw error; });
          if (current && !protectedKind(current.labels)) {
            if (preserveViewer) {
              if (code(error) !== 'pane-repair-pending') await repair(viewer, s?.placement ?? { space: 'unknown', tab: 'unknown', pane: 'unknown' } as OwnerPlacement, owner.terminal.coreId).catch(error => { if (explicit) report(error); });
              const placed = await app.ownerPlacement(viewer).catch(cause => { if (code(cause) === 'owner-unplaced') return null; throw cause; });
              if (!placed) await stopViewer(viewer, owner, id as RunId);
            } else { await options.hc.kill(viewer); await options.hc.rm(viewer); }
          }
        }
        throw error;
      }
      };
      if (kind === 'subagent' && (requestOptions.userInitiated ?? !requestOptions.automatic)) return userOpen(id as RunId, owner, () => acquire(requestOptions));
      if (kind !== 'subagent' || !requestOptions.automatic) return acquire(requestOptions);
      const key = focusKey(owner), previous = automaticOpens.get(key) ?? Promise.resolve();
      const pending = turn(previous, requestOptions.signal).then(() => acquire(requestOptions)).finally(() => { if (automaticOpens.get(key) === pending) automaticOpens.delete(key); });
      automaticOpens.set(key, pending); return pending;
    }),
    moveRun: (id, owner, destination, moveOptions) => userOpen(id, owner, () => budget(moveOptions, request => moveViewer('subagent', id, owner, destination, request))),
    moveJob: (id, owner, viewer, destination, moveOptions) => budget(moveOptions, request => moveViewer('remote', id, owner, destination, request, viewer)),
    reserveRemote: async (id, owner, reserveOptions) => (await reserve(id, owner, 'remote', reserveOptions.signal)).token,
    display: async (token, viewer, displayOptions) => {
      const reservation = await show(token, viewer, { ...displayOptions, automatic: false });
      if (!reservation) throw new HerdrError('auxiliary-disabled', 'No auxiliary pane slots are configured');
      return reservation;
    },
    placement: token => slot(token).placement,
    release,
    abandon,
    park: async runId => { const s = [...slots.values()].find(s => s.id === runId && s.kind === 'subagent' && !s.removedTerminal); if (s?.reservation) await release(s.reservation); },
    dispose: async () => {
      if (disposed) return;
      disposed = true; unsubscribe();
      try { for (const s of [...slots.values()]) if (s.kind !== 'subagent' || s.waitingDisplay) await abandon(s.token); }
      finally { slots.clear(); viewers.clear(); userOpens.clear(); await stream.dispose(); }
    },
  };
}
