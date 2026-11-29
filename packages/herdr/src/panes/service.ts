// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { AppClient, HcClient } from '../contracts.js';
import { join } from 'node:path';
import { hash, privateDirectory, readPrivateJson, writePrivateJson } from '../sessions/registry.js';
import { HerdrError } from '../client/parse.js';
import { withHcOperation } from '../client/operation.js';
import { paneSnapshot } from './snapshot.js';
import { prunePaneHistory } from './retention.js';
import { encodePaneServiceRequest, parsePaneServiceRequest, parsePaneServiceReply, parsePanePresentation, PANE_ROAM_ROW_LIMIT } from './codec.js';
import { createPaneInventoryCache, createPaneServiceInventory, filterInventoryConsoles } from './inventory.js';
import { HERDR_LABELS } from '../contracts.js';
import { confirmPresentationClose, parkPresentation, reconcilePendingClose, reconcilePresentationExit, samePaneTarget, staleClose, type PaneLifecyclePorts } from './lifecycle.js';
import type { AppPaneCapabilities, FolderMapPort, MachineChoice, PaneActionOutcome, PaneAgentRow, PaneConsoleRow, PaneInventoryPage, PanePlacementStore, PanePresentation, PaneRoamOutcome, PaneRoamRequest, PaneRoamSessionList, PaneServiceReply, PaneServiceRequest, PaneTerminalFacts } from './types.js';
export interface PaneService {
  request(input: PaneServiceRequest): Promise<PaneServiceReply>;
  reconcile(): Promise<void>;
  stop(): Promise<void>;
}
export type PaneMutation = Exclude<PaneServiceRequest, PaneRoamRequest | { op: 'snapshot' | 'ready-outcome' }>;
type PaneApplyRequest = Exclude<PaneServiceRequest, PaneRoamRequest | { op: 'ready-outcome' }>;
type ConfirmedClose = Extract<PaneMutation, { op: 'close-confirmed' }>;
type OwnerLookupRequest = Extract<PaneMutation, { op: 'open-existing' | 'open-auxiliary'; sessionId: string }>;
export interface PrivatePaneInventory { rows: readonly PaneAgentRow[]; complete: boolean; stale: boolean }
export type PaneSourceExcluded = (route: { coreId: string | null; alias: string | null }) => boolean;
export interface PaneSourceSelection {
  machines: readonly MachineChoice[];
  excluded: PaneSourceExcluded;
}
export interface PaneServicePorts extends Pick<PaneLifecyclePorts, 'validateTarget' | 'closeSession'> {
  root: string; store: PanePlacementStore; hc: HcClient; app: AppClient | null;
  coreOnly?: { classifyHome(sessionId: string): Promise<'managed' | 'unmanaged' | 'unknown'> };
  folderMap?: FolderMapPort;
  coreAvailable(): Promise<boolean>;
  clock(): number;
  machines(): Promise<readonly MachineChoice[]>;
  sourceSelection?(): Promise<PaneSourceSelection>;
  releaseLocalSources?(excluded: PaneSourceExcluded, retired: readonly PanePresentation[]): Promise<void>;
  inventory(machine: MachineChoice, signal: AbortSignal, cursor?: string | null): Promise<PaneInventoryPage>;
  reconcileInventory?(inventory: PrivatePaneInventory): Promise<void>;
  targetFacts(presentations: readonly PanePresentation[], signal: AbortSignal): Promise<Readonly<Record<string, PaneTerminalFacts>>>;
  renewLeases(machine: MachineChoice, signal: AbortSignal): Promise<void>;
  appCapabilities(): Promise<AppPaneCapabilities>;
  subscribe(changed: () => void): () => void;
  schedule(tick: () => void, ms: number): () => void;
  /** Omit these ports only in non-roaming embedders. */
  roamSessionAction?(request: PaneRoamRequest): Promise<PaneRoamOutcome>;
  roamSessions?(limit: number): Promise<PaneRoamSessionList>;
  /** Source-owned operations, including generation and home validation, are injected. */
  dispatch(input: PaneMutation, beforeLaunch: () => Promise<void>, inventory: PrivatePaneInventory): Promise<PaneActionOutcome>;
}
const outcome = (reason: string): PaneServiceReply => ({ version: 1, kind: 'outcome', outcome: { status: 'refused', reason, presentation: null } });
function roamOutcome(request: PaneRoamRequest, outcome: PaneRoamOutcome['outcome'], reason: string): PaneRoamOutcome {
  return { version: 1, kind: 'roam-session-outcome', operationId: request.operationId, sessionId: request.sessionId,
    machineId: null, homeEpoch: null, homeState: null, status: null, observedAt: null, outcome, reason };
}
async function replyWithin<T>(work: Promise<T>, delayMs: number, fallback: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback()), delayMs); })]); }
  finally { clearTimeout(timer); }
}
export function createPaneService(ports: PaneServicePorts): PaneService {
  let stopped = false;
  let machines: readonly MachineChoice[] = [];
  let sourceSelection: PaneSourceSelection | undefined;
  let facts: Readonly<Record<string, PaneTerminalFacts>> = {};
  const inventories = new Map<string, PrivatePaneInventory & Pick<MachineChoice, 'coreId' | 'machineId'>>();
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
  let roamList: Promise<PaneRoamSessionList> | null = null;
  let activeRequests = 0;
  let queuedRequests = 0;
  let initialized = false;
  let refreshRequested = false;
  const leaseTicks = new Map<string, number>();
  const renewing = new Map<string, Promise<void>>();
  let renewalSweep: Promise<void> | null = null;
  const abort = new AbortController();
  const cache = createPaneInventoryCache(ports.root);
  const inventoryOptions = { root: ports.root, readPage: ports.inventory, clock: ports.clock };
  let readInventory = createPaneServiceInventory(inventoryOptions);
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
    if (old) inventories.set(key, { ...old, complete: false, stale: true, rows: old.rows.map(row => ({ ...row, status: 'unreachable' })) });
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
        else inventories.set(machine.key, { rows: snapshot.rows, complete: snapshot.complete, stale: snapshot.stale, coreId: machine.coreId, machineId: machine.machineId });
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
    if (machines.some(machine => !keys.has(machine.key))) readInventory = createPaneServiceInventory(inventoryOptions);
    machines = selection.machines;
    sourceSelection = selection;
    const includesConsole = (console: PaneConsoleRow) => machines.some(machine => console.target
      ? machine.coreId === console.target.coreId : machine.key === console.machineKey || machine.coreId === console.machineKey);
    for (const [key, page] of inventories) {
      if (!keys.has(key)) inventories.delete(key);
      else inventories.set(key, { ...page, rows: filterInventoryConsoles(page.rows, includesConsole) });
    }
    for (const key of retry.keys()) if (!keys.has(key)) retry.delete(key);
    for (const key of leaseTicks.keys()) if (!keys.has(key)) leaseTicks.delete(key);
    await cache.retainSources(keys, includesConsole);
    if (ports.coreOnly) return;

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
          const source = inventories.get(machine.key);
          if (!source?.complete || source.stale) continue;
          if (source.rows.some(row => row.target?.coreId === p.target.coreId && row.target.terminalId === p.target.terminalId && row.target.createdMs !== p.target.createdMs)) { removed.push(p); continue; }
          const key = `${p.target.coreId}/${p.target.terminalId}`;
          try {
            const cached = facts[key];
            const terminal = cached?.createdMs === p.target.createdMs ? cached.terminal : await ports.hc.get(p.target.address, { signal });
            if (terminal.state === 'finished') removed.push(p);
          } catch (error) {
            if (error instanceof HerdrError && error.code === 'not_found') removed.push(p);
          }
        }
      })); } finally { clearTimeout(timer); }
    }
    if (removed.length || state.presentations.some(p => p.visibility === 'ended')) await ports.store.update(current => prunePaneHistory(current, removed));
  }
  function kickRefresh() {
    if (!initialized || stopped || activeRequests || queuedRequests || refreshing || !refreshRequested) return;
    refreshRequested = false;
    void reconcile().catch(() => {});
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
    if (stopped || machine.state !== 'connected' || ports.clock() - (leaseTicks.get(machine.key) ?? -Infinity) < 5000) return Promise.resolve();
    leaseTicks.set(machine.key, ports.clock());
    const work = bounded(signal => ports.renewLeases(machine, signal)).catch(() => {}).finally(() => { renewing.delete(machine.key); });
    renewing.set(machine.key, work);
    return work;
  }
  function reconcile(): Promise<void> {
    if (refreshing) return refreshing;
    initialized = true;
    refreshing = withHcOperation(async () => {
      await live();
      if (!ports.coreOnly) await serialize(() => pruneHistory(false));
      const inventory = loadInventory(), entries = await inventory.ready;
      await Promise.all([inventory.done, ...entries.map(async ({ machine, refreshed }) => {
        await refreshed;
        await renewLease(machine);
      })]);
      await serialize(async () => {
        await ports.reconcileInventory?.(privateInventory());
        try { facts = await ports.targetFacts((await ports.store.read()).presentations.filter(p => p.visibility === 'visible'), abort.signal); } catch { /* Keep the last verified display facts. */ }
        // Watching the core may refresh the snapshot, but cannot replay or update placements.
        if (ports.coreOnly) return;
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
    return refreshing;
  }
  function authoritative(machine: MachineChoice): boolean {
    const source = inventories.get(machine.key);
    return machine.state === 'connected' && source?.complete === true && !source.stale && source.coreId === machine.coreId && source.machineId === machine.machineId;
  }
  const privateInventory = (): PrivatePaneInventory => {
    const active = machines.map(machine => inventories.get(machine.key));
    const complete = (sourceSelection !== undefined || machines.length > 0) && machines.every(authoritative);
    return { rows: active.flatMap(page => page?.rows ?? []), complete, stale: !complete || active.some(page => page?.stale) };
  };
  function ownerLookupReady(request: OwnerLookupRequest, inventory: PrivatePaneInventory): boolean {
    const matches = inventory.rows.filter(row => row.sessionId === request.sessionId && row.generation === request.generation);
    if (matches.some(row => !machines.some(machine => machine.key === row.machineKey && authoritative(machine)))) return false;
    return matches.some(row => row.owner !== null) || inventory.complete;
  }
  function isOwnerLookupRequest(request: PaneApplyRequest): request is OwnerLookupRequest {
    return request.op === 'open-auxiliary' || request.op === 'open-existing' && 'sessionId' in request;
  }
  function needsOwner(request: OwnerLookupRequest, state: Awaited<ReturnType<PanePlacementStore['read']>>): boolean {
    if (request.op === 'open-auxiliary') return true;
    const existing = state.presentations.find(p => p.target.sessionId === request.sessionId && p.target.generation === request.generation);
    return !existing || !(request.slot ?? existing.slot);
  }
  function ownerInBackoff(request: OwnerLookupRequest, inventory: PrivatePaneInventory): boolean {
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
  async function submitRoam(request: PaneRoamRequest): Promise<PaneRoamOutcome> {
    if (stopped) return roamOutcome(request, 'refused', 'service-stopped');
    if (!ports.roamSessionAction) return roamOutcome(request, 'refused', 'hub-unavailable');
    return ports.roamSessionAction(request);
  }
  function applyRoam(request: PaneRoamRequest): Promise<PaneRoamOutcome> {
    if (request.op === 'roam-session-status' || request.presentationId === undefined) return submitRoam(request);
    return serialize(async () => {
      const current = (await ports.store.read()).presentations.find(p => p.id === request.presentationId);
      if (!current || current.revision !== request.expectedRevision || current.target.sessionId !== request.sessionId) {
        return { reply: roamOutcome(request, 'refused', 'stale-presentation') };
      }
      // Submit after the binding check, but release the pane queue before waiting for the hub.
      return { reply: submitRoam(request) };
    }).then(({ reply }) => reply);
  }
  async function readRoamSessions(): Promise<PaneRoamSessionList | undefined> {
    const read = ports.roamSessions;
    if (!read) return undefined;
    if (roamList) return roamList;
    const unavailable: PaneRoamSessionList = { rows: [], truncated: true };
    // Share the bounded view until the underlying read settles, even if it is slow.
    const work = Promise.resolve().then(() => read.call(ports, PANE_ROAM_ROW_LIMIT))
      .catch(() => unavailable).finally(() => { roamList = null; });
    roamList = replyWithin(work, 1000, () => unavailable);
    return roamList;
  }
  async function apply(request: PaneApplyRequest, deadline?: LookupDeadline): Promise<PaneServiceReply> {
    if (deadline && lookupExpired(deadline)) return inventoryUnavailable();
    await live();
    if (request.op === 'snapshot') {
      const roaming = readRoamSessions();
      if (ports.sourceSelection) {
        if (!sourceSelection) await serialize(() => sourceSelection ? Promise.resolve() : synchronizeSources());
      } else if (!machines.length) machines = await ports.machines();
      const state = await ports.store.read();
      // A concurrent refresh may have selected new sources before retiring their bindings.
      const selection = sourceSelection;
      const visible = selection ? { ...state, presentations: state.presentations.filter(p => !excludedPresentation(p, selection.excluded)) } : state;
      requestRefresh();
      return paneSnapshot(visible, machines, privateInventory(), facts, await roaming);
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
    if (isOwnerLookupRequest(request) && needsOwner(request, state) && !ownerLookupReady(request, privateInventory())) return inventoryUnavailable();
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
  function response(request: PaneMutation | PaneRoamRequest, reply: Promise<PaneServiceReply>): Promise<PaneServiceReply> {
    return replyWithin(reply, 4000, () => {
      if (request.op === 'roam-session-action') return roamOutcome(request, 'pending', 'operation-in-progress');
      if (request.op === 'roam-session-status') return roamOutcome(request, 'refused', 'hub-unavailable');
      return { version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-in-progress', presentation: null } };
    });
  }
  const unsubscribe = ports.subscribe(() => {
    if (initialized && (!refreshing || activeRequests)) requestRefresh();
  });
  const cancelTimer = ports.schedule(() => {
    if (initialized && !stopped && !refreshing) requestRefresh();
  }, 5000);
  const cancelLeaseTimer = ports.schedule(() => {
    if (!initialized || stopped || renewalSweep) return;
    renewalSweep = withHcOperation(async () => {
      const current = await bounded(() => ports.machines());
      await Promise.all(current.map(renewLease));
    }).catch(() => {}).finally(() => { renewalSweep = null; });
  }, 5000);
  const applyOperation = async (request: PaneApplyRequest, deadline?: LookupDeadline) => {
    initialized = true; activeRequests++;
    try { return await withHcOperation(() => apply(request, deadline)); }
    finally { activeRequests--; kickRefresh(); }
  };
  async function prepareClose(request: ConfirmedClose): Promise<{ reply: PaneServiceReply | Promise<PaneServiceReply> }> {
    if (stopped) return { reply: outcome('service-stopped') };
    const read = async () => (await ports.store.read()).presentations.find(p => p.id === request.presentationId);
    const { coreOnly } = ports;
    const appRequired = () => outcome('view-on-mac');
    const legacy = async () => coreOnly ? appRequired() : applyOperation(request);
    const captured = await read();
    if (!captured || captured.revision !== request.expectedRevision) return { reply: coreOnly ? appRequired() : outcome('stale-presentation') };
    if (!samePaneTarget(captured.target, request.target)) return { reply: coreOnly ? appRequired() : { version: 1, kind: 'outcome', outcome: staleClose(captured) } };
    const { kind, sessionId, machineId, homeEpoch } = captured.target;
    // Persisted closing rows belong to the legacy reconciler, never the Stop path.
    if (!ports.roamSessionAction || kind !== 'session' || !sessionId || captured.visibility === 'closing' || captured.visibility === 'ended')
      return { reply: await legacy() };

    const statusRequest = { version: 1, op: 'roam-session-status', operationId: request.operationId, sessionId } as const;
    const unavailable = () => roamOutcome(statusRequest, 'refused', 'hub-unavailable');
    const query = async () => {
      if (coreOnly && await coreOnly.classifyHome(sessionId) !== 'managed') return roamOutcome(statusRequest, 'refused', 'view-on-mac');
      return submitRoam(statusRequest);
    };
    const status = replyWithin(query().catch(unavailable), 1000, unavailable);
    return { reply: status.then(cached => serialize(async () => {
      if (stopped) return { reply: outcome('service-stopped') };
      const current = await read();
      if (!current || current.revision !== captured.revision || !samePaneTarget(current.target, captured.target) || current.target.machineId !== machineId ||
          current.visibility === 'closing' || current.visibility === 'ended') return { reply: coreOnly ? appRequired() : outcome('stale-presentation') };
      if (cached.outcome !== 'complete') return { reply: outcome(cached.reason ?? 'home-unverified') };
      if (cached.homeState === null) return cached.reason === 'unmanaged-session'
        ? { reply: await legacy() } : { reply: outcome(cached.reason ?? 'home-unverified') };
      if (machineId === null || homeEpoch === null || homeEpoch < 1) return { reply: coreOnly ? appRequired() : outcome('home-unverified') };

      // The hub fences against what the user saw, not whatever status just read.
      // Wrap the outstanding reply so neither cache nor mutation waits hold the queue.
      const stop = { ...statusRequest, op: 'roam-session-action', action: 'stop', machineId, homeEpoch,
        presentationId: captured.id, expectedRevision: captured.revision } as const;
      return { reply: submitRoam(stop).then(({ outcome: status, reason }) => ({
        version: 1, kind: 'outcome', outcome: { status, reason: reason ?? (status === 'complete' ? 'stopped' : 'stop-' + status), presentation: current },
      } satisfies PaneServiceReply)) };
    })).then(({ reply }) => reply) };
  }
  function enqueue(request: PaneMutation, deadline?: LookupDeadline): Promise<PaneServiceReply> {
    queuedRequests++;
    return serialize(async () => request.op === 'close-confirmed' ? prepareClose(request) : { reply: await applyOperation(request, deadline) })
      .finally(() => { queuedRequests--; kickRefresh(); }).then(({ reply }) => reply);
  }
  function prepareOwner(request: OwnerLookupRequest, arrival: number): Promise<PaneServiceReply> {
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
      if (ports.coreOnly && request.op !== 'snapshot' && request.op !== 'roam-session-action' && request.op !== 'roam-session-status' && request.op !== 'close-confirmed')
        return Promise.resolve(outcome('view-on-mac'));
      if (request.op === 'ready-outcome') return queryReady(request);
      if (request.op === 'snapshot') return applyOperation(request);
      const roaming = request.op === 'roam-session-action' || request.op === 'roam-session-status';
      const refuse = (reason: string) => Promise.resolve(roaming ? roamOutcome(request, 'refused', reason) : outcome(reason));
      pruneReplay();
      const previous = replay.get(request.operationId);
      if (previous) {
        if (previous.bytes !== bytes) return refuse('operation-reused');
        if (request.op !== 'present-ready' || previous.settledAt === null) return response(request, previous.reply);
        replay.delete(request.operationId);
      }
      // In-flight and recent actions must retain their replay evidence.
      if (replay.size >= 4096) return refuse('service-operation-limit');
      const reply = roaming ? Promise.resolve().then(() => applyRoam(request))
        : isOwnerLookupRequest(request) ? prepareOwner(request, arrival) : enqueue(request);
      const entry = { bytes, reply, settledAt: null as number | null };
      replay.set(request.operationId, entry);
      void reply.then(() => { entry.settledAt = ports.clock(); }, () => { entry.settledAt = ports.clock(); });
      return response(request, reply);
    }, reconcile,
    async stop() { if (stopped) return; stopped = true; abort.abort(); unsubscribe(); cancelTimer(); cancelLeaseTimer(); await queue; await refreshing?.catch(() => {}); await loading?.done.catch(() => {}); await renewalSweep; await Promise.all(renewing.values()); },
  };
}
