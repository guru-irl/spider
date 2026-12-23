// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { AppClient, HcClient, HcEvent } from '../contracts.js';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PANE_SERVICE_BUILD_PROBE } from './types.js';
import { hash, privateDirectory, readPrivateJson, writePrivateJson } from '../sessions/registry.js';
import { HerdrError } from '../client/parse.js';
import { withHcOperation } from '../client/operation.js';
import { paneSnapshot } from './snapshot.js';
import { prunePaneHistory } from './retention.js';
import { createPaneMoveSlots, type PaneMoveArrival, type PaneMoveSlotAccess } from './move-slots.js';
import type { MoveProgress } from '../../assets/shared/feed.js';
import { encodePaneServiceRequest, parsePaneServiceRequest, parsePaneServiceReply, parsePanePresentation } from './codec.js';
import { createPaneInventoryCache, createPaneServiceInventory, filterInventoryConsoles, type RemoteInventorySnapshot } from './inventory.js';
import { HERDR_LABELS } from '../contracts.js';
import { confirmPresentationClose, parkPresentation, reconcilePendingClose, reconcilePresentationExit, samePaneTarget, type PaneLifecyclePorts } from './lifecycle.js';
import type { AppPaneCapabilities, FolderMapPort, MachineChoice, PaneActionOutcome, PaneAgentRow, PaneConsoleRow, PaneInventoryPage, PanePlacementStore, PanePresentation, PaneServiceReply, PaneServiceRequest, PaneSessionHomeHints, PaneTerminalFacts } from './types.js';
export interface PaneService {
  request(input: PaneServiceRequest): Promise<PaneServiceReply>;
  /** Wait for a pass that starts after this call. Concurrent callers can share the next pass. */
  reconcile(): Promise<void>;
  stop(): Promise<void>;
}
export type PaneMutation = Exclude<PaneServiceRequest, { op: 'snapshot' | 'ready-outcome' }>;
export interface PrivatePaneInventory { rows: readonly PaneAgentRow[]; complete: boolean; stale: boolean }
export type PaneSourceExcluded = (route: { coreId: string | null; alias: string | null }) => boolean;
export interface PaneSourceSelection {
  machines: readonly MachineChoice[];
  excluded: PaneSourceExcluded;
  sessionHomes?(): PaneSessionHomeHints | undefined;
}
export interface PaneServicePorts<Arrival extends PaneMoveArrival = PaneMoveArrival> extends Pick<PaneLifecyclePorts, 'validateTarget' | 'closeSession'> {
  root: string; store: PanePlacementStore; hc: HcClient; app: AppClient | null;
  folderMap?: FolderMapPort;
  coreAvailable(): Promise<boolean>;
  clock(): number;
  machines(): Promise<readonly MachineChoice[]>;
  sourceSelection?(): Promise<PaneSourceSelection>;
  releaseLocalSources?(excluded: PaneSourceExcluded, retired: readonly PanePresentation[]): Promise<void>;
  inventory(machine: MachineChoice, signal: AbortSignal, cursor?: string | null): Promise<PaneInventoryPage>;
  reconcileInventory?(inventory: PrivatePaneInventory, moveSlots: PaneMoveSlotAccess, currentSource: (coreId: string, since: number) => boolean,
    arrivals: readonly Arrival[] | null): Promise<void>;
  /** Current hub progress, excluding moves with a final presentation receipt. */
  moveProgress?(signal: AbortSignal): Promise<readonly MoveProgress[]>;
  moveArrivals?(): Promise<readonly Arrival[]>;
  /** Confirm session exit and preserve an in-flight handoff, even if its old terminal ended. */
  agentSessionEnded?(presentation: PanePresentation, terminalEnded: boolean): Promise<boolean>;
  targetFacts(presentations: readonly PanePresentation[], signal: AbortSignal): Promise<Readonly<Record<string, PaneTerminalFacts>>>;
  renewLeases(machine: MachineChoice, signal: AbortSignal): Promise<void>;
  hasLeaseWork?(): boolean;
  appCapabilities(): Promise<AppPaneCapabilities>;
  subscribe(changed: (event: HcEvent) => void): () => void;
  schedule(tick: () => void, ms: number): () => void;
  /** Source-owned operations, including generation and home validation, are injected. */
  dispatch(input: PaneMutation, beforeLaunch: () => Promise<void>, inventory: PrivatePaneInventory): Promise<PaneActionOutcome>;
}
const outcome = (reason: string): PaneServiceReply => ({ version: 1, kind: 'outcome', outcome: { status: 'refused', reason, presentation: null } });
export function createPaneService<Arrival extends PaneMoveArrival>(ports: PaneServicePorts<Arrival>): PaneService {
  const startedAt = new Date().toISOString();
  const serviceBuild = (() => {
    try { return { entrySha256: createHash('sha256').update(readFileSync(process.argv[1])).digest('hex'), startedAt, pid: process.pid }; }
    catch { return undefined; }
  })();
  let stopped = false;
  let stopping: Promise<void> | undefined;
  let machines: readonly MachineChoice[] = [];
  let sourceSelection: PaneSourceSelection | undefined;
  let facts: Readonly<Record<string, PaneTerminalFacts>> = {};
  const inventories = new Map<string, Omit<RemoteInventorySnapshot, 'machineKey'> & Pick<MachineChoice, 'machineId'>>();
  const retry = new Map<string, { after: number; failures: number }>();
  const pending = new Map<string, Promise<void>>();
  const replay = new Map<string, { bytes: string; reply: Promise<PaneServiceReply>; settledAt: number | null }>();
  const pruneReplay = () => {
    const cutoff = ports.clock() - 60000;
    for (const [id, entry] of replay) if (entry.settledAt !== null && entry.settledAt <= cutoff) replay.delete(id);
  };
  let queue = Promise.resolve();
  interface InventoryLoad { ready: Promise<readonly { machine: MachineChoice; refreshed: Promise<void> }[]>; done: Promise<void> }
  let loading: InventoryLoad | null = null;
  let refreshing: Promise<void> | null = null;
  let activeRequests = 0;
  let queuedRequests = 0;
  let initialized = false;
  let reconciliationStarted = false;
  let lastReconciliationAt = Number.NEGATIVE_INFINITY;
  let refreshRequested = false;
  let nextReconcile: { done: Promise<void>; resolve(pass: Promise<void>): void; reject(error: HerdrError): void } | null = null;
  const leaseTicks = new Map<string, number>();
  const renewing = new Map<string, Promise<void>>();
  let renewalSweep: Promise<void> | null = null;
  const abort = new AbortController();
  const cache = createPaneInventoryCache(ports.root);
  const moveSlots = createPaneMoveSlots(ports.root, ports.clock);
  const inventoryOptions = { root: ports.root, readPage: ports.inventory, clock: ports.clock };
  let readInventory = createPaneServiceInventory(inventoryOptions, cache);
  const lifecycle: PaneLifecyclePorts = { store: ports.store, hc: ports.hc, app: ports.app, validateTarget: ports.validateTarget, closeSession: ports.closeSession };
  async function live() {
    if (stopped) throw new HerdrError('service-stopped', 'Presentation service stopped');
    if (!await ports.coreAvailable()) throw new HerdrError('core-unavailable', 'Selected core is unavailable');
    await ports.hc.identity();
  }
  async function bounded<T>(effect: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const cancellation = new AbortController();
    const onAbort = () => cancellation.abort(); abort.signal.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([effect(cancellation.signal), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { cancellation.abort(); reject(new HerdrError('pane-timeout', 'Pane endpoint deadline exceeded')); }, 5000);
        cancellation.signal.addEventListener('abort', () => reject(new HerdrError('aborted', 'Pane endpoint cancelled')), { once: true });
      })]);
    } finally { clearTimeout(timer); abort.signal.removeEventListener('abort', onAbort); }
  }
  function unreachable(key: string) {
    const old = inventories.get(key);
    if (old) inventories.set(key, { ...old, complete: false, stale: true, displayRows: undefined, rows: old.rows.map(row => ({ ...row, status: 'unreachable' })) });
  }
  async function refresh(machine: MachineChoice) {
    const connected = machine.state === 'connected' && !!machine.coreId;
    // Retry throttling applies only to connected machines; a disconnected one still reads its cache.
    if (connected && (retry.get(machine.key)?.after ?? 0) > ports.clock()) return;
    const running = pending.get(machine.key); if (running) return running;
    const operation = (async () => {
      try {
        // The adapter walks every page within its bounds, persists complete snapshots, and returns
        // the cached rows marked unreachable when the machine is disconnected or the read fails.
        const snapshot = await readInventory(machine, abort.signal);
        if (!connected && snapshot.rows.length === 0 && inventories.has(machine.key)) unreachable(machine.key);
        else inventories.set(machine.key, { ...snapshot, machineId: machine.machineId });
        if (connected && snapshot.stale) {
          const failures = (retry.get(machine.key)?.failures ?? 0) + 1;
          retry.set(machine.key, { failures, after: ports.clock() + Math.min(1000 * 2 ** Math.min(failures - 1, 4), 10000) });
        } else retry.delete(machine.key);
      } catch {
        unreachable(machine.key);
      } finally { pending.delete(machine.key); }
    })();
    pending.set(machine.key, operation); return operation;
  }
  const excludedPresentation = (p: PanePresentation, excluded: PaneSourceExcluded): boolean => {
    const ownerCore = p.target.identityLabels[HERDR_LABELS.ownerCore];
    return excluded(p.target) || !!p.conversion?.destination && excluded(p.conversion.destination)
      || (p.role === 'subagent' || p.role === 'console') && !!ownerCore && excluded({ coreId: ownerCore, alias: null });
  };
  async function synchronizeSources() {
    if (!ports.sourceSelection) { machines = await ports.machines(); return; }
    const selection = await ports.sourceSelection();
    const keys = new Set(selection.machines.map(machine => machine.key));
    if (machines.some(machine => !keys.has(machine.key))) readInventory = createPaneServiceInventory(inventoryOptions, cache);
    machines = selection.machines;
    sourceSelection = selection;
    const includesConsole = (console: PaneConsoleRow) => machines.some(machine => console.target
      ? machine.coreId === console.target.coreId : machine.key === console.machineKey || machine.coreId === console.machineKey);
    for (const [key, page] of inventories) {
      if (!keys.has(key)) inventories.delete(key);
      else inventories.set(key, { ...page, rows: filterInventoryConsoles(page.rows, includesConsole),
        displayRows: page.displayRows && filterInventoryConsoles(page.displayRows, includesConsole) });
    }
    for (const key of retry.keys()) if (!keys.has(key)) retry.delete(key);
    for (const key of leaseTicks.keys()) if (!keys.has(key)) leaseTicks.delete(key);
    await cache.retainSources(keys, includesConsole);

    const state = await ports.store.read();
    const keep = (p: PanePresentation) => !excludedPresentation(p, selection.excluded);
    const retired = state.presentations.filter(p => !keep(p));
    await ports.releaseLocalSources?.(selection.excluded, retired);
    if (retired.length) await ports.store.update(current => ({ ...current, presentations: current.presentations.filter(keep) }));
  }
  function loadInventory(): InventoryLoad {
    if (loading) return loading;
    // Lease renewal can follow each machine's refresh without waiting for the others.
    let resolveReady!: (entries: readonly { machine: MachineChoice; refreshed: Promise<void> }[]) => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<readonly { machine: MachineChoice; refreshed: Promise<void> }[]>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const flight: InventoryLoad = { ready, done: Promise.resolve() };
    loading = flight;
    flight.done = withHcOperation(async () => {
      try {
        await serialize(synchronizeSources);
        const entries = machines.map(machine => ({ machine, refreshed: refresh(machine) }));
        resolveReady(entries);
        await Promise.all(entries.map(entry => entry.refreshed));
      } catch (error) { rejectReady(error); throw error; }
    }).finally(() => { loading = null; });
    void ready.catch(() => {}); void flight.done.catch(() => {});
    return flight;
  }
  async function pruneHistory(checkTargets: boolean) {
    const state = await ports.store.read(), removed: PanePresentation[] = [];
    const ended = new Map<string, number>();
    if (checkTargets) {
      let index = 0;
      const cancellation = new AbortController(), timer = setTimeout(() => cancellation.abort(), 5000);
      const signal = AbortSignal.any([abort.signal, cancellation.signal]);
      try { await Promise.all(Array.from({ length: Math.min(4, state.presentations.length) }, async () => {
        while (index < state.presentations.length && !signal.aborted) {
          const p = state.presentations[index++];
          if (p.visibility === 'closing' || p.visibility === 'ended' || p.target.createdMs <= 0 || p.conversion) continue;
          const machine = machines.find(machine => machine.coreId === p.target.coreId);
          if (machine?.state !== 'connected') continue;
          const session = p.role === 'agent' && p.target.kind === 'session' && p.target.generation !== null;
          const source = authoritative(machine) ? inventories.get(machine.key) : undefined;
          // A qualified local terminal lookup does not depend on other sessions' inventory.
          if (!source && !(session && machine.alias === null)) continue;
          let terminalEnded = source?.rows.some(row => row.target?.coreId === p.target.coreId && row.target.terminalId === p.target.terminalId && row.target.createdMs !== p.target.createdMs) ?? false;
          if (!terminalEnded) {
            const key = `${p.target.coreId}/${p.target.terminalId}`;
            try {
              const cached = facts[key];
              const terminal = cached?.createdMs === p.target.createdMs ? cached.terminal : await ports.hc.get(p.target.address, { signal });
              terminalEnded = terminal.state === 'finished';
            } catch (error) {
              terminalEnded = error instanceof HerdrError && error.code === 'not_found';
            }
          }
          if (signal.aborted) return;
          if (session && ports.agentSessionEnded) {
            if (!terminalEnded && source?.rows.some(row => row.sessionId === p.target.sessionId && row.generation === p.target.generation
              && row.target?.address === p.target.address && row.target.createdMs === p.target.createdMs)) continue;
            try { if (!await ports.agentSessionEnded(p, terminalEnded)) continue; }
            catch { continue; /* Unavailable session or home evidence does not prove exit. */ }
          } else if (!terminalEnded) continue;
          if (signal.aborted) return;
          if (p.role === 'agent') ended.set(p.id, p.revision);
          else removed.push(p);
        }
      })); } finally { clearTimeout(timer); }
    }
    const prune = ended.size > 0 || removed.length > 0 || state.presentations.some(p => p.visibility === 'ended');
    if (ended.size) await ports.store.update(current => ({ ...current, presentations: current.presentations.map(p =>
      ended.get(p.id) === p.revision ? { ...p, visibility: 'ended', revision: p.revision + 1 } : p) }));
    if (prune) await ports.store.update(current => prunePaneHistory(current, removed));
  }
  function kickRefresh() {
    if (!initialized || stopped || activeRequests || queuedRequests || refreshing || loading || (!refreshRequested && !nextReconcile)) return;
    void startReconciliation().catch(() => {});
  }
  function requestRefresh() {
    if (!initialized || stopped) return;
    refreshRequested = true;
    kickRefresh();
  }
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.then(() => {}, () => {});
    return result;
  }
  function renewLease(machine: MachineChoice): Promise<void> {
    const running = renewing.get(machine.key);
    if (running) return running;
    if (stopped || ports.hasLeaseWork?.() === false || machine.state !== 'connected' || ports.clock() - (leaseTicks.get(machine.key) ?? -Infinity) < 5000) return Promise.resolve();
    leaseTicks.set(machine.key, ports.clock());
    const work = bounded(signal => ports.renewLeases(machine, signal)).catch(() => {}).finally(() => { renewing.delete(machine.key); });
    renewing.set(machine.key, work);
    return work;
  }
  function reconcile(): Promise<void> {
    if (stopped) return Promise.reject(new HerdrError('service-stopped', 'Presentation service stopped'));
    if (!refreshing && !loading) return startReconciliation();
    // An in-flight pass or inventory load may have already read the old source settings.
    if (!nextReconcile) {
      let resolve!: (pass: Promise<void>) => void, reject!: (error: HerdrError) => void;
      const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
      nextReconcile = { done, resolve, reject };
    }
    return nextReconcile.done;
  }
  function startReconciliation(): Promise<void> {
    const requested = nextReconcile;
    nextReconcile = null;
    refreshRequested = false;
    initialized = true;
    reconciliationStarted = true;
    lastReconciliationAt = ports.clock();
    refreshing = withHcOperation(async () => {
      await live();
      const moves = await ports.moveProgress?.(abort.signal).catch(() => null);
      // An undo reported in progress must already be visible in the later arrival read.
      const arrivals = ports.moveArrivals ? await ports.moveArrivals().catch(() => null) : [];
      await serialize(async () => {
        // Capture before pruning the last source presentation and its saved tab.
        if (moves && !abort.signal.aborted) await moveSlots.sync(await ports.store.read(), moves, arrivals).catch(() => { /* An unsafe hold never authorizes placement. */ });
        await pruneHistory(false);
      });
      const inventory = loadInventory(), entries = await inventory.ready;
      await Promise.all([inventory.done, ...entries.map(async ({ machine, refreshed }) => {
        await refreshed;
        await renewLease(machine);
      })]);
      await serialize(async () => {
        await ports.reconcileInventory?.(privateInventory(), moveSlots, (coreId, since) => machines.some(machine =>
          machine.coreId === coreId && authoritative(machine) && (inventories.get(machine.key)?.updatedAt ?? -Infinity) >= since), arrivals);
        try { facts = await ports.targetFacts((await ports.store.read()).presentations.filter(p => p.visibility === 'visible'), abort.signal); } catch { /* Keep the last verified display facts. */ }
        const before = await ports.store.read();
        for (const p of before.presentations) {
          if (p.visibility === 'closing' || p.visibility === 'ended' || p.target.createdMs > 0 && (p.target.kind === 'terminal' || p.target.generation !== null)) continue;
          try {
            const target = await bounded(() => ports.validateTarget(p.target, 'open'));
            if (target.coreId !== p.target.coreId || target.terminalId !== p.target.terminalId || target.address !== p.target.address || target.sessionId !== p.target.sessionId || target.createdMs <= 0 || target.kind !== p.target.kind || target.kind !== 'terminal' && target.generation === null || p.target.generation !== null && target.generation !== p.target.generation || p.target.homeEpoch !== null && target.homeEpoch !== p.target.homeEpoch || !Object.entries(p.target.identityLabels).every(([key, value]) => target.identityLabels[key] === value)) continue;
            await ports.store.update(state => ({ ...state, presentations: state.presentations.map(current => current.id === p.id && current.revision === p.revision ? { ...current, target, revision: current.revision + 1 } : current) }));
          } catch { /* Legacy facts remain unverified until their exact source confirms them. */ }
        }
        const state = await ports.store.read();
        for (const p of state.presentations) {
          if (p.visibility === 'closing') await reconcilePendingClose(p.id, lifecycle);
          else if (p.mode === 'proxy' && p.visibility === 'visible' && p.proxy) {
            const terminal = await ports.hc.get(p.proxy).catch(() => null);
            await reconcilePresentationExit(p, terminal, lifecycle);
          }
        }
        await pruneHistory(true);
      });
    }).finally(() => { refreshing = null; kickRefresh(); });
    requested?.resolve(refreshing);
    return refreshing;
  }
  function authoritative(machine: MachineChoice): boolean {
    const source = inventories.get(machine.key);
    return machine.state === 'connected' && source?.complete === true && !source.stale && source.coreId === machine.coreId && source.machineId === machine.machineId;
  }
  const privateInventory = (forDisplay = false): PrivatePaneInventory => {
    const active = machines.map(machine => inventories.get(machine.key));
    const complete = (sourceSelection !== undefined || machines.length > 0) && machines.every(authoritative);
    return { rows: active.flatMap(page => (forDisplay ? page?.displayRows : undefined) ?? page?.rows ?? []), complete, stale: !complete || active.some(page => page?.stale) };
  };
  function ownerLookupReady(request: Extract<PaneServiceRequest, { sessionId: unknown }>, inventory: PrivatePaneInventory): boolean {
    const matches = inventory.rows.filter(row => row.sessionId === request.sessionId && row.generation === request.generation);
    if (matches.some(row => !machines.some(machine => machine.key === row.machineKey && authoritative(machine)))) return false;
    return matches.some(row => row.owner !== null) || inventory.complete;
  }
  function needsOwner(request: PaneServiceRequest, state: Awaited<ReturnType<PanePlacementStore['read']>>): boolean {
    return request.op === 'open-auxiliary' || request.op === 'open-existing' && 'sessionId' in request && (() => {
      const existing = state.presentations.find(p => p.role === 'agent' && p.target.sessionId === request.sessionId && p.target.generation === request.generation);
      return !existing || !(request.slot ?? existing.slot);
    })();
  }
  function ownerInBackoff(request: Extract<PaneServiceRequest, { sessionId: unknown }>, inventory: PrivatePaneInventory): boolean {
    const blocked = (machine: MachineChoice) => (retry.get(machine.key)?.after ?? 0) > ports.clock();
    const matches = inventory.rows.filter(row => row.sessionId === request.sessionId && row.generation === request.generation);
    if (matches.some(row => machines.some(machine => machine.key === row.machineKey && !authoritative(machine) && blocked(machine)))) return true;
    const candidates = machines.filter(machine => machine.state === 'connected' && !authoritative(machine));
    return candidates.length > 0 && candidates.every(blocked);
  }
  const inventoryUnavailable = (): PaneServiceReply => ({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'inventory-unavailable', presentation: null } });
  interface LookupDeadline { at: number; expired: boolean; timer?: ReturnType<typeof setTimeout> }
  const lookupExpired = (deadline: LookupDeadline) => deadline.expired || Date.now() >= deadline.at;
  async function queryReady(request: Extract<PaneServiceRequest, { op: 'ready-outcome' }>): Promise<PaneServiceReply> {
    await live();
    const previous = replay.get(request.operationId);
    if (previous) {
      const saved = parsePaneServiceRequest(JSON.parse(previous.bytes));
      if (saved.op !== 'present-ready' || saved.presentationId !== request.presentationId) return outcome('operation-reused');
      if (previous.settledAt === null) return { version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-in-progress', presentation: null } };
      try { return await previous.reply; } catch { /* An interrupted action has no recorded outcome. */ }
    }
    const saved = await readPrivateJson(join(ports.root, 'ready-outcomes', hash(request.presentationId) + '.json'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      const evidence = saved as Record<string, unknown>;
      if (evidence.operationId === request.operationId) {
        const original = parsePaneServiceRequest(evidence.request);
        if (original.op === 'present-ready' && original.operationId === request.operationId && original.presentationId === request.presentationId && evidence.digest === hash(encodePaneServiceRequest(original)))
          return parsePaneServiceReply({ version: 1, kind: 'outcome', outcome: evidence.outcome });
      }
    }
    return { version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-unknown', presentation: null } };
  }
  async function apply(request: Exclude<PaneServiceRequest, { op: 'ready-outcome' }>, deadline?: LookupDeadline): Promise<PaneServiceReply> {
    if (deadline && lookupExpired(deadline)) return inventoryUnavailable();
    await live();
    if (request.op === 'snapshot') {
      if (ports.sourceSelection) {
        if (!sourceSelection) await serialize(() => sourceSelection ? Promise.resolve() : synchronizeSources());
      } else if (!machines.length) machines = await ports.machines();
      const state = await ports.store.read();
      // A concurrent refresh may have selected new sources before retiring their bindings.
      const selection = sourceSelection;
      const visible = selection ? { ...state, presentations: state.presentations.filter(p => !excludedPresentation(p, selection.excluded)) } : state;
      // The first snapshot may bootstrap a service with no explicit startup.
      // Later polls read cached inventory; events and the timer refresh it.
      if (!reconciliationStarted) requestRefresh();
      return paneSnapshot(visible, machines, privateInventory(true), facts, request.withSessionHomes ? selection?.sessionHomes?.() : undefined);
    }
    const state = await ports.store.read();
    if (request.op === 'present-ready') {
      const saved = await readPrivateJson(join(ports.root, 'ready-outcomes', hash(request.presentationId) + '.json'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        const evidence = saved as Record<string, unknown>;
        if (evidence.operationId === request.operationId) {
          const bytes = encodePaneServiceRequest(request);
          if (evidence.digest !== hash(bytes) || evidence.digest !== hash(encodePaneServiceRequest(parsePaneServiceRequest(evidence.request)))) return outcome('operation-reused');
          try {
            const recorded = evidence.outcome as PaneActionOutcome;
            const p = parsePanePresentation(recorded.presentation);
            const current = state.presentations.find(item => item.id === request.presentationId);
            if (recorded.status === 'complete' && typeof recorded.reason === 'string' && current?.revision === p.revision && current.visibility !== 'closing' && current.visibility !== 'ended' && samePaneTarget(current.target, request.target) && samePaneTarget(current.target, p.target)) {
              const verified = await bounded(() => ports.validateTarget(request.target, 'handoff'));
              if (samePaneTarget(verified, request.target)) return { version: 1, kind: 'outcome', outcome: { status: 'complete', reason: recorded.reason, presentation: p } };
            }
          } catch { /* Missing current source authority never authorizes a replay. */ }
        }
      }
    }
    if ('presentationId' in request) {
      const current = state.presentations.find(p => p.id === request.presentationId);
      if (!current || current.revision !== request.expectedRevision) return outcome('stale-presentation');
      if (request.op === 'open-existing' && (current.target.coreId !== request.targetIncarnation.coreId || current.target.terminalId !== request.targetIncarnation.terminalId || current.target.createdMs !== request.targetIncarnation.createdMs || current.target.kind !== 'terminal')) return outcome('stale-presentation');
      if (current.visibility === 'closing' && request.op !== 'close-confirmed') return outcome('Session changed. Close again.');
      if (request.op === 'present-ready') {
        try {
          const verified = await bounded(() => ports.validateTarget(request.target, 'handoff'));
          if (verified.createdMs <= 0 || !samePaneTarget(verified, request.target) || current.target.sessionId !== null && verified.sessionId !== current.target.sessionId) return outcome('readiness-unverified');
        } catch { return { version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'readiness-unavailable', presentation: current } }; }
      }
      if (request.op === 'prepare-handoff') {
        try {
          const verified = await bounded(() => ports.validateTarget(current.target, 'handoff'));
          if (verified.createdMs <= 0 || !samePaneTarget(verified, current.target) || verified.sessionId !== request.sessionId || verified.generation !== request.generation || verified.homeEpoch !== request.homeEpoch) return outcome('handoff-unverified');
        } catch { return { version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'handoff-unavailable', presentation: current } }; }
      }
    }
    if (needsOwner(request, state) && 'sessionId' in request && !ownerLookupReady(request, privateInventory())) return inventoryUnavailable();
    const beforeLaunch = async () => {
      if (request.op !== 'open') return;
      const current = (await ports.machines()).find(machine => machine.key === request.machineKey);
      if (!current || current.state !== 'connected' || current.coreId !== request.coreId || current.machineId !== request.machineId) throw new HerdrError('machine-changed', 'Selected machine changed');
    };
    try { await beforeLaunch(); } catch { return outcome('machine-changed'); }
    if (deadline) {
      if (lookupExpired(deadline)) return inventoryUnavailable();
      clearTimeout(deadline.timer);
    }
    let result: PaneActionOutcome;
    try { result = request.op === 'park' ? await parkPresentation(request.presentationId, request.expectedRevision, lifecycle)
      : request.op === 'close-confirmed' ? await confirmPresentationClose({ id: request.presentationId, expectedRevision: request.expectedRevision, operationId: request.operationId, target: request.target }, lifecycle)
      : await ports.dispatch(request, beforeLaunch, privateInventory());
    } catch (error) {
      if (request.op === 'prepare-handoff') return { version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'handoff-unavailable', presentation: state.presentations.find(p => p.id === request.presentationId) ?? null } };
      if (error instanceof HerdrError) return outcome(error.code);
      throw error;
    }
    if (request.op === 'present-ready' && result.status === 'complete' && result.presentation) {
      const directory = join(ports.root, 'ready-outcomes'); await privateDirectory(directory);
      await writePrivateJson(join(directory, hash(request.presentationId) + '.json'), { operationId: request.operationId, request, digest: hash(encodePaneServiceRequest(request)), outcome: result });
    }
    requestRefresh();
    return { version: 1, kind: 'outcome', outcome: result };
  }
  async function response(reply: Promise<PaneServiceReply>): Promise<PaneServiceReply> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([reply, new Promise<PaneServiceReply>(resolve => {
        timer = setTimeout(() => resolve({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-in-progress', presentation: null } }), 4000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const unsubscribe = ports.subscribe(event => {
    // Repeated statuses can still signal other pane changes, so admit them once per second.
    if (event.type === 'status' && event.unchanged && ports.clock() - lastReconciliationAt < 1000) return;
    if (event.type !== 'heartbeat' && initialized) requestRefresh();
  });
  // Feed writes, app placement and hub move arrivals need not emit a core event.
  const cancelTimer = ports.schedule(() => {
    if (initialized && !stopped) requestRefresh();
  }, 5000);
  const cancelLeaseTimer = ports.schedule(() => {
    if (!initialized || stopped || renewalSweep || ports.hasLeaseWork?.() === false) return;
    renewalSweep = withHcOperation(async () => {
      const current = await bounded(() => ports.machines());
      await Promise.all(current.map(renewLease));
    }).catch(() => {}).finally(() => { renewalSweep = null; });
  }, 5000);
  const applyOperation = async (request: Exclude<PaneServiceRequest, { op: 'ready-outcome' }>, deadline?: LookupDeadline) => {
    initialized = true; activeRequests++;
    try { return await withHcOperation(() => apply(request, deadline)); }
    finally { activeRequests--; kickRefresh(); }
  };
  function enqueue(request: Exclude<PaneServiceRequest, { op: 'ready-outcome' }>, deadline?: LookupDeadline): Promise<PaneServiceReply> {
    queuedRequests++;
    return serialize(() => applyOperation(request, deadline)).finally(() => { queuedRequests--; kickRefresh(); });
  }
  function prepareOwner(request: Extract<PaneServiceRequest, { sessionId: unknown }>, arrival: number): Promise<PaneServiceReply> {
    if (ownerLookupReady(request, privateInventory())) return enqueue(request);
    initialized = true; activeRequests++;
    const deadline: LookupDeadline = { at: arrival + 3500, expired: false };
    const timeout = new Promise<PaneServiceReply>(resolve => {
      deadline.timer = setTimeout(() => { deadline.expired = true; resolve(inventoryUnavailable()); }, Math.max(0, deadline.at - Date.now()));
    });
    const work = (async () => {
      await live();
      if (stopped || lookupExpired(deadline)) return inventoryUnavailable();
      const state = await ports.store.read();
      if (stopped || lookupExpired(deadline)) return inventoryUnavailable();
      if (!needsOwner(request, state)) {
        clearTimeout(deadline.timer);
        return enqueue(request);
      }
      if (ownerLookupReady(request, privateInventory())) return enqueue(request, deadline);
      if (ownerInBackoff(request, privateInventory())) return inventoryUnavailable();
      try { await loadInventory().done; } catch { /* An unavailable source is not proof that the owner is absent. */ }
      if (stopped || lookupExpired(deadline) || !ownerLookupReady(request, privateInventory())) return inventoryUnavailable();
      return enqueue(request, deadline);
    })().finally(() => { clearTimeout(deadline.timer); activeRequests--; kickRefresh(); });
    return Promise.race([work, timeout]);
  }
  return {
    request(input) {
      const arrival = Date.now();
      const request = parsePaneServiceRequest(input); const bytes = encodePaneServiceRequest(request);
      if (request.op === 'ready-outcome' && request.operationId === PANE_SERVICE_BUILD_PROBE && request.presentationId === PANE_SERVICE_BUILD_PROBE)
        return Promise.resolve({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-unknown', presentation: null }, ...(serviceBuild ? { serviceBuild } : {}) });
      if (request.op === 'ready-outcome') return queryReady(request);
      if (request.op === 'snapshot') return applyOperation(request);
      pruneReplay();
      const previous = replay.get(request.operationId);
      if (previous) {
        if (previous.bytes !== bytes) return Promise.resolve(outcome('operation-reused'));
        if (request.op !== 'present-ready' || previous.settledAt === null) return response(previous.reply);
        replay.delete(request.operationId);
      }
      // In-flight and recent actions must retain their replay evidence.
      if (replay.size >= 4096) return Promise.resolve(outcome('service-operation-limit'));
      const reply = request.op === 'open-auxiliary' || request.op === 'open-existing' && 'sessionId' in request
        ? prepareOwner(request, arrival) : enqueue(request);
      const entry = { bytes, reply, settledAt: null as number | null };
      replay.set(request.operationId, entry);
      void reply.then(() => { entry.settledAt = ports.clock(); }, () => { entry.settledAt = ports.clock(); });
      return response(reply);
    }, reconcile,
    stop() {
      if (stopping) return stopping;
      stopped = true;
      return stopping = Promise.resolve().then(async () => {
        nextReconcile?.reject(new HerdrError('service-stopped', 'Presentation service stopped'));
        nextReconcile = null;
        abort.abort(); unsubscribe(); cancelTimer(); cancelLeaseTimer();
        await queue; await refreshing?.catch(() => {}); await loading?.done.catch(() => {}); await renewalSweep; await Promise.all(renewing.values());
      });
    },
  };
}
