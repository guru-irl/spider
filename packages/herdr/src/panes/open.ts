// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { setTimeout as delay } from 'node:timers/promises';
import { HERDR_LABELS, type AppClient, type AppPaneInspection, type HcClient, type OwnerPlacement, type TerminalAddress } from '../contracts.js';
import { HerdrError } from '../client/parse.js';
import { launchNotStarted } from '../client/launch-outcome.js';
import { samePaneTarget } from './lifecycle.js';
import { paneAddress } from './codec.js';
import type { AppPaneCapabilities, FolderChoice, MachineChoice, PaneActionOutcome, PaneOpenIntent, PanePlacementStore, PanePresentation, PaneSlot, PaneTarget, PaneTargetLaunch } from './types.js';
export interface PaneOpenPorts {
  store: PanePlacementStore; hc: HcClient; app: (AppClient & AppPaneInspection) | null;
  placeholderMod: string;
  launchTarget(input: { machine: MachineChoice; program: PaneOpenIntent['program']; folder: FolderChoice; operationId: string }): Promise<PaneTarget>;
  launchProxy(presentation: PanePresentation): Promise<TerminalAddress>;
  awaitPresented(proxy: TerminalAddress, target: PaneTarget, slot: PaneSlot): Promise<OwnerPlacement>;
  findTargetLaunch(operationId: string, machine: MachineChoice): Promise<PaneTarget | null>;
  /** Null proves no live labelled display; unavailable or ambiguous probes must throw. */
  findProxy(presentation: PanePresentation, match?: 'launch'): Promise<TerminalAddress | null>;
  readNativeTarget(address: TerminalAddress): Promise<PaneTarget>;
  validateTarget(target: PaneTarget, cause: 'open' | 'handoff' | 'close'): Promise<PaneTarget>;
  verifyNativeDisplay?(target: PaneTarget): Promise<void>;
  agentArgv(machine: MachineChoice, key: string): Promise<readonly string[]>;
  verifyPlaceholder(placement: OwnerPlacement, operationId: string): Promise<boolean>;
  findPlaceholder(operationId: string): Promise<OwnerPlacement | null>;
  appCapabilities(): Promise<AppPaneCapabilities>;
  /** Return true only after a non-interactive moved placeholder is behaviorally proved. */
  deferSourceView(source: OwnerPlacement, destination: PaneTarget): Promise<boolean>;
  /** Supplied only for a behaviorally proved explicit-target/no-focus placement path. */
  placeWithoutFocus?(address: TerminalAddress, slot: PaneSlot): Promise<OwnerPlacement>;
}
const outcome = (status: PaneActionOutcome['status'], reason: string, presentation: PanePresentation | null = null): PaneActionOutcome => ({ status, reason, presentation });
async function command(app: AppClient, name: string, args: Record<string, unknown>) {
  const reply = await app.command(name, args); if (reply.error) throw new HerdrError(reply.error.code, reply.error.message); return reply;
}
async function destination(intent: PaneOpenIntent, app: AppClient & AppPaneInspection) {
  const spaces = await app.listSpaces?.();
  const space = spaces?.find(s => s.id === intent.space && s.machine === null);
  if (!space) throw new HerdrError('space-unavailable', 'Captured local space is unavailable');
  if (intent.place !== 'tab') {
    const anchor = intent.anchor;
    if (!anchor || anchor.space !== intent.space || !space.tabs.some(t => t.id === anchor.tab) || !(await app.tabPanes(anchor)).some(p => p.pane === anchor.pane)) throw new HerdrError('anchor-unavailable', 'Captured split anchor is unavailable');
  }
}
async function reservePlaceholder(intent: PaneOpenIntent, ports: PaneOpenPorts): Promise<OwnerPlacement> {
  const app = ports.app!; await destination(intent, app);
  const props = { operationId: intent.operationId, presentationId: `pane-${intent.operationId}` };
  const reply = intent.place === 'tab'
    ? await command(app, 'tab.new', { space: intent.space, mod: ports.placeholderMod, props })
    : await command(app, 'pane.split', { pane: intent.anchor!.pane, direction: intent.place, mod: ports.placeholderMod, props });
  const tab = intent.place === 'tab' ? reply.tab : intent.anchor!.tab;
  try {
    if (!tab || !reply.pane) throw new HerdrError('placement-uncertain', 'Placeholder allocation has no observed placement');
    const p: OwnerPlacement = { space: intent.space, tab, pane: reply.pane };
    if (!await ports.verifyPlaceholder(p, intent.operationId)) throw new HerdrError('placement-uncertain', 'Placeholder identity is unproved');
    return p;
  } catch (error) {
    if (reply.pane) await command(app, 'pane.close', { pane: reply.pane });
    throw error;
  }
}
async function updatePresentation(p: PanePresentation, fields: Partial<PanePresentation>, ports: PaneOpenPorts, verified?: { session: string; space: string; tab: string }): Promise<PanePresentation> {
  let changed: PanePresentation | null = null;
  await ports.store.update(state => {
    const presentations = state.presentations.map(current => {
      if (current.id !== p.id || current.revision !== p.revision || !samePaneTarget(current.target, p.target)) return current;
      changed = { ...current, ...fields, revision: current.revision + 1 }; return changed;
    });
    if (!changed) return state;
    return { ...state, presentations, slots: verified ? [...state.slots.filter(slot => slot.session !== verified.session), verified] : state.slots };
  });
  if (!changed) throw new HerdrError('stale-presentation', 'Presentation changed before acknowledgment'); return changed;
}
const proxyTargetLabels = (target: PaneTarget) => ({ 'spider.target-core': target.coreId, 'spider.target-terminal': target.terminalId, 'spider.owner-generation': target.generation });
async function verifyProxy(address: TerminalAddress, p: PanePresentation, ports: PaneOpenPorts, match: 'target' | 'launch' | 'both' | 'retire' = 'target') {
  const core = await ports.hc.identity();
  if (address.includes('/') && !address.startsWith(`${core.coreId}/`)) throw new HerdrError('proxy-identity', 'Presentation proxy is not on the selected local core');
  const terminal = await ports.hc.get(address); const labels = terminal.labels;
  const targetMatches = labels['spider.target-core'] === p.target.coreId && labels['spider.target-terminal'] === p.target.terminalId;
  const launchMatches = labels['spider.pane-operation'] === (p.proxyOperationId ?? p.id);
  const legacyRetirement = match === 'retire' && p.proxyOperationId === undefined && labels['spider.owner-generation'] === undefined && (labels['spider.pane-operation'] === undefined || launchMatches);
  const matches = match === 'launch' ? launchMatches : targetMatches && (legacyRetirement || (match === 'target' || launchMatches) && (match !== 'retire' || (labels['spider.owner-generation'] ?? null) === p.target.generation));
  const stateMatches = terminal.state === 'live' || match === 'retire' && terminal.state === 'finished';
  if (terminal.address !== address || !stateMatches || labels['spider.kind'] !== 'pane-proxy' || labels['spider.pane-id'] !== p.id || !matches) throw new HerdrError('proxy-identity', 'Presentation proxy identity is unproved');
  return terminal;
}
export async function presentProxy(p: PanePresentation, operationId: string, ports: PaneOpenPorts,
  adopt?: (display: TerminalAddress, placeholder: OwnerPlacement, keep: () => Promise<void>) => Promise<void>): Promise<PanePresentation> {
  const app = ports.app!; const proxy = p.proxy; if (!proxy || !p.slot) throw new HerdrError('unplaced-target', 'Target has no acknowledged presentation claim');
  await verifyProxy(proxy, p, ports);
  let placed: OwnerPlacement | null = null; try { placed = await app.ownerPlacement(proxy); } catch { /* A qualified unplaced proxy can be adopted. */ }
  if (placed && (placed.space !== p.slot.space || placed.tab !== p.slot.tab)) throw new HerdrError('placement-mismatch', 'Proxy is outside its captured tab');
  if (!placed) {
    const { space, tab, pane } = p.slot;
    if (!pane || !await ports.verifyPlaceholder({ space, tab, pane }, operationId)) throw new HerdrError('placeholder-unavailable', 'Captured placeholder is unavailable');
    const keep = async () => {
      await command(app, 'pane.focus', { pane });
      const focus = await app.focusedPane();
      if (focus?.pane !== pane || focus.tab !== tab || focus.space !== space) throw new HerdrError('focus-changed', 'Placeholder focus changed before adoption');
      await command(app, 'terminal.keep', { terminal: proxy, place: 'right' });
    };
    if (adopt) await adopt(proxy, { space, tab, pane }, keep);
    else await keep();
  }
  const actual = await ports.awaitPresented(proxy, p.target, p.slot);
  if (actual.space !== p.slot.space || actual.tab !== p.slot.tab) throw new HerdrError('placement-mismatch', 'Proxy acknowledgment is outside its captured tab');
  if (p.slot.pane && p.slot.pane !== actual.pane && await ports.verifyPlaceholder({ ...p.slot, pane: p.slot.pane }, operationId)) await command(app, 'pane.close', { pane: p.slot.pane });
  return updatePresentation(p, { slot: actual, visibility: 'visible', launch: 'acknowledged' }, ports);
}
type PlacementInspection = AppClient & Pick<AppPaneInspection, 'ownerPlacementWithin'>;
export async function observedPane(app: PlacementInspection, address: TerminalAddress, timeoutMs?: number): Promise<OwnerPlacement | null> {
  try {
    return await (timeoutMs !== undefined && app.ownerPlacementWithin ? app.ownerPlacementWithin(address, timeoutMs) : app.ownerPlacement(address));
  }
  catch (error) {
    if (error instanceof HerdrError && error.code === 'owner-unplaced') return null;
    throw error;
  }
}

const appUnavailable = (error: unknown) => error instanceof HerdrError &&
  ['app-disconnected', 'cli-exit', 'cli-timeout', 'missing-hc'].includes(error.code);

/** Supported Herdr App versions adopt a live labelled terminal without focusing it. */
export async function labelPaneForAdoption(hc: Pick<HcClient, 'setLabels'>, address: TerminalAddress,
  terminal: { labels: Readonly<Record<string, string>> }, destination: Pick<OwnerPlacement, 'space'> & { tab: OwnerPlacement['tab'] | null }): Promise<void> {
  const labels = { [HERDR_LABELS.space]: destination.space, [HERDR_LABELS.tab]: destination.tab };
  if (Object.entries(labels).some(([key, value]) => (terminal.labels[key] ?? null) !== value)) await hc.setLabels(address, labels);
}

export async function awaitAdoptedPane(app: PlacementInspection, address: TerminalAddress, clock: () => number = Date.now, signal?: AbortSignal): Promise<OwnerPlacement | null> {
  const deadline = clock() + 2000;
  for (;;) {
    signal?.throwIfAborted();
    const placed = await observedPane(app, address, Math.max(1, deadline - clock())).catch(error => {
      if (appUnavailable(error)) return null;
      throw error;
    });
    if (placed) return placed;
    const remaining = deadline - clock();
    if (remaining <= 0) return null;
    await delay(Math.min(50, remaining), undefined, { signal });
  }
}

async function acknowledgeAdoption(p: PanePresentation, slot: OwnerPlacement, ports: PaneOpenPorts): Promise<PanePresentation> {
  const session = p.role === 'agent' ? p.target.sessionId : null;
  if (!p.adoption && !session && p.visibility !== 'parked' && p.slot?.space === slot.space && p.slot.tab === slot.tab && p.slot.pane === slot.pane) return p;
  return updatePresentation(p, { slot, visibility: 'visible', launch: 'acknowledged', ...(p.adoption ? { adoption: null } : {}) }, ports, session ? { session, space: slot.space, tab: slot.tab } : undefined);
}

/** Restore only changed placement labels that still carry the values we wrote. */
export async function cancelPaneAdoption(p: PanePresentation, ports: PaneOpenPorts): Promise<PanePresentation> {
  const claim = p.adoption;
  if (!claim) return p;
  const current = (await ports.store.read()).presentations.find(item => item.id === p.id);
  if (current?.revision !== p.revision || !samePaneTarget(p.target, current.target)) throw new HerdrError('stale-presentation', 'Presentation changed before cancellation');
  const { hc } = ports;
  const native = p.mode === 'native', display = native ? paneAddress(p.target.terminalId) : p.proxy;
  if (display && (native ? !!ports.verifyNativeDisplay : !!p.proxy)) {
    try {
      if (native) await ports.verifyNativeDisplay!(p.target);
      const terminal = native ? await hc.get(display) : await verifyProxy(display, p, ports, 'retire');
      if (terminal.address === display && terminal.state === 'live') {
        const restore: Record<string, string | null> = {};
        for (const [part, label] of [['space', HERDR_LABELS.space], ['tab', HERDR_LABELS.tab]] as const) {
          const before = claim.before[part], written = claim.destination[part];
          if (before !== written && (terminal.labels[label] ?? null) === written) restore[label] = before;
        }
        if (Object.keys(restore).length) await hc.setLabels(display, restore);
      }
    } catch (error) {
      // A gone or replaced terminal cannot carry labels we wrote to its old incarnation.
      if (!(error instanceof HerdrError) || !['not_found', 'target-mismatch', 'proxy-identity', 'core-mismatch'].includes(error.code)) throw error;
    }
  }
  return updatePresentation(p, { adoption: null }, ports);
}

/** Reuse the execution owner, or launch only its local display, under the app lock. */
export async function openExistingPane(presentation: PanePresentation, destination: PaneSlot | null, ports: PaneOpenPorts,
  options: { automatic?: boolean; observeOnly?: boolean; moveId?: string; overtaken?(p: PanePresentation): Promise<void> } = {}): Promise<PaneActionOutcome> {
  const { app, hc } = ports;
  let p = (await ports.store.read()).presentations.find(item => item.id === presentation.id);
  if (!p || p.revision !== presentation.revision || p.visibility === 'closing' || p.visibility === 'ended') return outcome('refused', 'stale-presentation');
  if (!app) return outcome('pending', 'awaiting-app', p);
  const native = p.mode === 'native';
  if (native && p.target.coreId !== (await hc.identity()).coreId) return outcome('refused', 'core-mismatch', p);
  let display = native ? paneAddress(p.target.terminalId) : p.proxy;
  try {
    if (display && p.visibility !== 'parked') {
      if (!native) await verifyProxy(display, p, ports);
      const existing = await observedPane(app, display, 2000);
      if (existing) {
        const expected = p.adoption?.destination;
        if (options.observeOnly && expected && (expected.space !== existing.space || expected.tab !== null && expected.tab !== existing.tab))
          return outcome('refused', 'overtaken', p);
        if (destination && (destination.space !== existing.space || destination.tab !== existing.tab))
          return outcome('refused', options.automatic ? 'overtaken' : 'This pane is already visible. Moving it to another tab is not supported.', p);
        p = await acknowledgeAdoption(p, existing, ports);
        if (!options.automatic) await command(app, 'pane.focus', { pane: existing.pane });
        return outcome('complete', native ? 'native-presented' : 'proxy-presented', p);
      }
    }
    if (options.observeOnly) return outcome('pending', 'awaiting-app', p);
    const space = destination?.space ?? (app.selectedSpace ? await app.selectedSpace() : (await app.focusedPane())?.space);
    if (!space || space.includes('/')) return outcome('refused', 'No local Herdr space is selected.', p);
    const tab = destination?.tab ?? null;
    if (!options.automatic && !(await app.listSpaces?.())?.some(s => s.id === space && s.machine === null && (tab === null || s.tabs.some(t => t.id === tab))))
      return outcome('refused', 'destination-missing', p);
    if (p.adoption && (p.adoption.destination.space !== space || p.adoption.destination.tab !== tab)) {
      const overtaken = p;
      p = await cancelPaneAdoption(p, ports);
      await options.overtaken?.(overtaken);
    }
    if (!native) {
      if (display && p.visibility === 'parked') {
        const previous = await verifyProxy(display, p, ports, 'retire').catch(error => {
          if (error instanceof HerdrError && error.code === 'not_found') return null;
          throw error;
        });
        if (previous?.state !== 'live') display = null;
      }
      if (!display) {
        display = await ports.findProxy(p);
        if (!display) {
          const claimed = await updatePresentation(p, { proxy: null, visibility: 'visible', launch: 'claimed' }, ports);
          p = claimed;
          try { display = await ports.launchProxy(claimed); await verifyProxy(display, claimed, ports, 'both'); }
          catch {
            p = await updatePresentation(claimed, { launch: 'uncertain' }, ports);
            return outcome('pending', 'proxy-launch-uncertain', p);
          }
        } else await verifyProxy(display, p, ports, p.launch === 'claimed' || p.launch === 'uncertain' ? 'both' : 'target');
        p = await updatePresentation(p, { proxy: display, visibility: 'visible', launch: 'acknowledged' }, ports);
      }
    }
    if (!display) return outcome('refused', 'display-unavailable', p);
    const terminal = native ? await hc.get(display) : await verifyProxy(display, p, ports);
    if (terminal.address !== display || terminal.state !== 'live') return outcome('refused', 'not-live', p);
    if (!p.adoption) p = await updatePresentation(p, { adoption: { moveId: options.moveId ?? null,
      before: { space: terminal.labels[HERDR_LABELS.space] ?? null, tab: terminal.labels[HERDR_LABELS.tab] ?? null }, destination: { space, tab } } }, ports);
    await labelPaneForAdoption(hc, display, terminal, { space, tab });
    const actual = await awaitAdoptedPane(app, display);
    if (!actual) return outcome('pending', 'awaiting-app', p);
    if (actual.space !== space || tab !== null && actual.tab !== tab) return outcome('refused', 'overtaken', p);
    p = await acknowledgeAdoption(p, actual, ports);
    if (!options.automatic) await command(app, 'pane.focus', { pane: actual.pane });
    return outcome('complete', native ? 'native-presented' : 'proxy-presented', p);
  } catch (error) {
    if (appUnavailable(error)) return outcome('pending', 'awaiting-app', p);
    if (error instanceof HerdrError && error.code === 'proxy-launch-uncertain') return outcome('pending', error.code, p);
    throw error;
  }
}

async function checkedLaunch(target: PaneTarget, operationId: string, machine: MachineChoice, ports: PaneOpenPorts): Promise<PaneTarget> {
  const verified = await ports.validateTarget(target, 'open');
  if (!samePaneTarget(target, verified) || verified.coreId !== machine.coreId || verified.address !== `${verified.coreId}/${verified.terminalId}` || verified.createdMs <= 0 || verified.identityLabels['spider.pane-operation'] !== operationId || verified.kind !== 'terminal' && verified.generation === null) throw new HerdrError('launch-identity', 'Target launch identity is unproved');
  if (machine.alias !== null && ('herdr.space' in verified.identityLabels || 'herdr.tab' in verified.identityLabels)) throw new HerdrError('launch-identity', 'Remote target cannot carry Mac placement labels');
  return verified;
}
async function nativeLaunch(intent: PaneOpenIntent, machine: MachineChoice, folder: FolderChoice, ports: PaneOpenPorts, beforeLaunch?: () => Promise<void>): Promise<PaneTarget> {
  const app = ports.app!;
  const argv = intent.program.kind === 'agent' ? await ports.agentArgv(machine, intent.program.key) : null;
  await destination(intent, app);
  if (intent.place !== 'tab') {
    await command(app, 'pane.focus', { pane: intent.anchor!.pane });
    const focused = await app.focusedPane();
    if (!focused || focused.pane !== intent.anchor!.pane || focused.tab !== intent.anchor!.tab || focused.space !== intent.anchor!.space) throw new HerdrError('anchor-unavailable', 'Captured split anchor lost focus');
  }
  await beforeLaunch?.();
  const reply = intent.place === 'tab'
    ? await command(app, 'tab.new', { space: intent.space, ...(folder.cwd !== null ? { folder: folder.cwd } : {}), ...(argv ? { argv } : {}) })
    : await command(app, 'terminal.open', { place: intent.place, ...(folder.cwd !== null ? { folder: folder.cwd } : {}), ...(argv ? { argv } : {}) });
  if (!reply.terminal) throw new HerdrError('launch-uncertain', 'Native creation has no observed terminal');
  await ports.hc.setLabels(reply.terminal, { 'spider.pane-operation': intent.operationId });
  return checkedLaunch(await ports.readNativeTarget(reply.terminal), intent.operationId, machine, ports);
}
export async function openPane(input: { intent: PaneOpenIntent; machine: MachineChoice; folder: FolderChoice; beforeLaunch?: () => Promise<void> }, ports: PaneOpenPorts): Promise<PaneActionOutcome> {
  const { intent, machine, folder } = input; const operationId = intent.operationId;
  if (machine.state !== 'connected' || !machine.coreId) return outcome('refused', 'machine-unavailable');
  if (!ports.app) return outcome('pending', 'app-unavailable');
  try { await destination(intent, ports.app); } catch { return outcome('refused', 'destination-unavailable'); }
  const local = await ports.hc.identity(); const native = machine.coreId === local.coreId;
  let claimed = false; let launch: PaneTargetLaunch | null = null;
  try {
    await ports.store.update(state => {
      const previous = state.launches.find(l => l.operationId === operationId);
      if (previous) {
        if (previous.coreId !== machine.coreId || previous.machineKey !== machine.key || JSON.stringify(previous.intent) !== JSON.stringify(intent) || JSON.stringify(previous.folder) !== JSON.stringify(folder)) throw new HerdrError('operation-reused', 'Creation operation was reused for different input');
        launch = previous; return state;
      }
      claimed = true;
      launch = { operationId, coreId: machine.coreId!, machineKey: machine.key, intent, folder, state: 'claimed', target: null, failure: null };
      return { ...state, launches: [...state.launches, launch] };
    });
  } catch { return outcome('refused', 'operation-reused'); }
  const existing = (await ports.store.read()).presentations.find(p => p.id === `pane-${operationId}`);
  if (existing && (existing.visibility === 'closing' || existing.visibility === 'ended' || existing.visibility === 'parked')) return outcome('refused', 'presentation-not-visible', existing);
  let p: PanePresentation | null = existing ?? null;
  let slot: OwnerPlacement | null = null;
  try {
    let target = (launch as PaneTargetLaunch | null)?.target ?? null;
    if (!target) {
      if (!claimed) {
        target = await ports.findTargetLaunch(operationId, machine);
        if (!target) return outcome('pending', 'target-launch-uncertain', p);
        target = await checkedLaunch(target, operationId, machine, ports);
        if (!native) slot = await ports.findPlaceholder(operationId);
      } else if (native) target = await nativeLaunch(intent, machine, folder, ports, input.beforeLaunch);
      else { slot = await reservePlaceholder(intent, ports); await input.beforeLaunch?.(); target = await checkedLaunch(await ports.launchTarget({ machine, program: intent.program, folder, operationId }), operationId, machine, ports); }
      await ports.store.update(state => ({ ...state, launches: state.launches.map(l => l.operationId === operationId ? { ...l, state: 'observed', target, failure: null } : l) }));
    }
    if (!p) {
      if (native) slot = await ports.app.ownerPlacement(paneAddress(target.terminalId));
      else slot ??= await ports.findPlaceholder(operationId);
      if (!slot) return outcome('pending', 'unplaced-target');
      p = { id: `pane-${operationId}`, revision: 1, mode: native ? 'native' : 'proxy', role: intent.program.kind === 'agent' ? 'agent' : 'shell', target, proxy: null, slot, visibility: 'visible', launch: native ? 'acknowledged' : 'claimed', closeOperationId: null, conversion: null };
      let inserted = false; const candidate = p;
      const state = await ports.store.update(s => { if (s.presentations.some(item => item.id === candidate.id)) return s; inserted = true; return { ...s, presentations: [...s.presentations, candidate] }; });
      p = state.presentations.find(item => item.id === candidate.id)!;
      if (!native && inserted) {
        try {
          const proxy = await ports.launchProxy(p); await verifyProxy(proxy, p, ports, 'both');
          await ports.hc.setLabels(proxy, { 'herdr.space': slot.space, 'herdr.tab': slot.tab });
          p = await updatePresentation(p, { proxy, launch: 'acknowledged' }, ports);
        } catch { p = await updatePresentation(p, { launch: 'uncertain' }, ports); return outcome('pending', 'proxy-launch-uncertain', p); }
      }
    }
    if (native) {
      const actual = await ports.app.ownerPlacement(paneAddress(p.target.terminalId));
      if (actual.space !== intent.space || intent.anchor && actual.tab !== intent.anchor.tab) return outcome('pending', 'unplaced-target', p);
      return outcome('complete', 'native-presented', p);
    }
    if (!p.proxy) {
      const proxy = await ports.findProxy(p, 'launch'); if (!proxy) return outcome('pending', 'proxy-launch-uncertain', p);
      await verifyProxy(proxy, p, ports, 'both'); p = await updatePresentation(p, { proxy, launch: 'acknowledged' }, ports);
    }
    return outcome('complete', 'proxy-presented', await presentProxy(p, operationId, ports));
  } catch (error) {
    if (error instanceof HerdrError && error.code === 'machine-changed') {
      await ports.store.update(state => ({ ...state, launches: state.launches.map(l => l.operationId === operationId && l.state !== 'observed' ? { ...l, state: 'not-started', failure: 'machine-changed' } : l) }));
      return outcome('refused', 'machine-changed', p);
    }
    if (!p) await ports.store.update(state => ({ ...state, launches: state.launches.map(l => l.operationId === operationId && l.state !== 'observed' ? { ...l, state: 'uncertain', failure: 'target-launch-uncertain' } : l) }));
    return outcome('pending', p ? 'unplaced-target' : 'target-launch-uncertain', p);
  }
}
export interface PaneScreen { text: string; complete: boolean; cols: number; rows: number }
export interface PanePresentedPorts {
  app: AppClient;
  readScreen(address: TerminalAddress, options: { lines: 0 }): Promise<PaneScreen>;
  clock(): number; delay(): Promise<void>; timeoutMs: number;
}
/** Compare complete, stable same-size screens in memory only, never persist their contents. */
export async function awaitPanePresented(proxy: TerminalAddress, target: PaneTarget, slot: PaneSlot, ports: PanePresentedPorts): Promise<OwnerPlacement> {
  const deadline = ports.clock() + ports.timeoutMs;
  for (;;) {
    const placement = await ports.app.ownerPlacement(proxy);
    if (placement.space !== slot.space || placement.tab !== slot.tab) throw new HerdrError('placement-mismatch', 'Presented view is outside its captured tab');
    const before = await ports.readScreen(target.address, { lines: 0 });
    const shown = await ports.readScreen(proxy, { lines: 0 });
    const after = await ports.readScreen(target.address, { lines: 0 });
    if ([before, shown, after].every(s => s.complete && s.cols >= 60 && s.rows >= 8 && s.cols === before.cols && s.rows === before.rows && s.text.trim().length > 0 && s.text === before.text)) return placement;
    if (ports.clock() >= deadline) throw new HerdrError('presentation-timeout', 'Destination screen acknowledgment is pending'); await ports.delay();
  }
}

/** The execution home's retirement is external; this operation only replaces its Mac view. */
export async function convertNativePresentation(input: { presentation: PanePresentation; destination: PaneTarget; source: OwnerPlacement | null; sourceFocused: boolean }, ports: PaneOpenPorts): Promise<PaneActionOutcome> {
  let p = (await ports.store.read()).presentations.find(item => item.id === input.presentation.id) ?? null;
  if (!p || p.revision !== input.presentation.revision || !samePaneTarget(p.target, input.presentation.target)) return outcome('refused', 'stale-presentation', p);
  if (p.visibility === 'closing' || p.visibility === 'ended') return outcome('refused', 'Session changed. Close again.', p);
  const destination = input.destination;
  try {
    if (destination.createdMs <= 0 || !Object.keys(destination.identityLabels).length || destination.kind !== 'terminal' && destination.generation === null || !samePaneTarget(destination, await ports.validateTarget(destination, 'handoff'))) return outcome('refused', 'readiness-unverified', p);
  } catch { return outcome('pending', 'readiness-unavailable', p); }
  const local = await ports.hc.identity(); const native = destination.coreId === local.coreId;
  const source = p.conversion?.source ?? input.source;
  if (p.visibility !== 'parked' && p.slot && (!source || p.slot.space !== source.space || p.slot.tab !== source.tab)) return outcome('refused', 'captured-slot-changed', p);
  if (samePaneTarget(p.target, destination) && p.mode === (native ? 'native' : 'proxy') && !p.conversion) return outcome('complete', 'already-presented', p);
  if (!p.slot && !p.proxy) {
    p = await updatePresentation(p, { target: destination, mode: native ? 'native' : 'proxy', launch: 'none', proxyLaunchAttempts: 0, conversion: null }, ports);
    return outcome('complete', 'unplaced-binding-updated', p);
  }
  if (p.mode === 'proxy' && !native) {
    const conversion: PanePresentation['conversion'] = p.visibility !== 'parked' && source ? { state: 'waiting-readiness', source, sourceFocused: input.sourceFocused, destination: null } : null;
    try {
      let removedProxy = false;
      if (p.visibility === 'parked' && p.proxy) {
        if (p.proxy.includes('/') && !p.proxy.startsWith(`${local.coreId}/`)) throw new HerdrError('proxy-identity', 'Presentation proxy is not on the selected local core');
        try {
          const proxy = await ports.hc.get(p.proxy);
          removedProxy = proxy.state === 'finished' && proxy.labels['spider.kind'] === 'pane-proxy' && proxy.labels['spider.pane-id'] === p.id;
        } catch (error) {
          if (!(error instanceof HerdrError) || error.code !== 'not_found') throw error;
          removedProxy = true;
        }
      }
      if (p.proxy && !removedProxy) {
        await verifyProxy(p.proxy, p, ports, 'launch');
        await ports.hc.setLabels(p.proxy, proxyTargetLabels(destination));
      }
      p = await updatePresentation(p, { target: destination, conversion, ...(removedProxy ? { proxy: null, launch: 'none', proxyLaunchAttempts: 0 } : {}) }, ports);
      if (p.visibility === 'parked' || !ports.app || !p.proxy || !p.slot) return outcome(p.visibility === 'parked' ? 'complete' : 'pending', 'proxy-retargeted', p);
      await ports.awaitPresented(p.proxy, destination, p.slot); p = await updatePresentation(p, { conversion: null }, ports); return outcome('complete', 'proxy-retargeted', p);
    } catch { return outcome('pending', p.visibility === 'parked' ? 'proxy-reconcile-pending' : 'destination-screen-pending', p); }
  }
  if (p.visibility === 'parked') {
    p = await updatePresentation(p, { target: destination, mode: native ? 'native' : 'proxy', proxy: null, launch: 'none', proxyLaunchAttempts: 0, conversion: null }, ports);
    return outcome('complete', 'parked-binding-updated', p);
  }
  if (!source) return outcome('pending', 'source-view-unavailable', p);
  let focused = false; let noFocus = false; let appAvailable = !!ports.app;
  if (ports.app) {
    try {
      const current = await ports.app.focusedPane(); focused = current?.space === source.space && current.tab === source.tab && current.pane === source.pane;
      const caps = await ports.appCapabilities(); noFocus = caps.noFocusConversion && caps.explicitTargetSwap && !!ports.placeWithoutFocus;
    } catch { appAvailable = false; }
  }
  const conversion: PanePresentation['conversion'] = { state: 'waiting-focus', source, sourceFocused: focused, destination };
  const nextLaunch = p.launch === 'none' && p.conversion?.state === 'waiting-focus' && !samePaneTarget(p.conversion.destination, destination);
  if (!p.conversion || p.conversion.state !== 'waiting-focus' || !samePaneTarget(p.conversion.destination, destination) || p.conversion.sourceFocused !== focused) p = await updatePresentation(p, { conversion, ...(nextLaunch ? { proxyLaunchAttempts: 0 } : {}) }, ports);
  if (p.proxy && !native) {
    try {
      const proxy = await ports.hc.get(p.proxy);
      if (p.proxy.includes('/') && !p.proxy.startsWith(`${local.coreId}/`) || proxy.address !== p.proxy || proxy.state !== 'live' || proxy.labels['spider.kind'] !== 'pane-proxy' || proxy.labels['spider.pane-id'] !== p.id) return outcome('pending', 'conversion-proxy-unverified', p);
      // The durable binding retargets the attach loop. Keep its discovery facts in step.
      if (proxy.labels['spider.target-core'] !== destination.coreId || proxy.labels['spider.target-terminal'] !== destination.terminalId)
        await ports.hc.setLabels(p.proxy, proxyTargetLabels(destination));
    } catch { return outcome('pending', 'conversion-proxy-unavailable', p); }
  }
  if (!ports.app || !appAvailable) return outcome('pending', 'app-unavailable', p);
  if (!focused && !noFocus) {
    let proved = false;
    try { proved = await ports.deferSourceView(source, destination); } catch { /* Unsupported remains unproved. */ }
    return outcome('pending', proved ? 'waiting-focus' : 'waiting-focus-placeholder-unproved', p);
  }
  const app = ports.app; const original = input.presentation;
  const oldDisplay = original.mode === 'native' ? paneAddress(original.target.terminalId) : original.proxy;
  if (!oldDisplay) return outcome('pending', 'source-view-unavailable', p);
  try {
    if (original.mode === 'proxy') {
      try { await verifyProxy(oldDisplay, original, ports, 'retire'); }
      catch (error) {
        if (error instanceof HerdrError && error.code === 'proxy-identity') return outcome('refused', 'source-retirement-unverified', p);
        throw error;
      }
    }
    const oldPlacement = await app.ownerPlacement(oldDisplay);
    if (oldPlacement.space !== source.space || oldPlacement.tab !== source.tab || oldPlacement.pane !== source.pane) return outcome('pending', 'source-view-unavailable', p);
    let replacement: TerminalAddress;
    if (native) replacement = paneAddress(destination.terminalId);
    else {
      const desired = { ...p, target: destination, mode: 'proxy' as const, conversion: null };
      if (!p.proxy) {
        if (p.launch === 'claimed' || p.launch === 'uncertain') {
          const recovered = await ports.findProxy(desired, 'launch'); if (!recovered) return outcome('pending', 'conversion-proxy-uncertain', p);
          const proxy = await verifyProxy(recovered, desired, ports, 'launch');
          p = await updatePresentation(p, { proxy: recovered, launch: 'acknowledged' }, ports);
          if (proxy.labels['spider.target-core'] !== destination.coreId || proxy.labels['spider.target-terminal'] !== destination.terminalId)
            await ports.hc.setLabels(recovered, proxyTargetLabels(destination));
          await verifyProxy(recovered, desired, ports, 'both');
        } else {
          if ((p.proxyLaunchAttempts ?? 0) >= 2) return outcome('pending', 'conversion-proxy-exhausted', p);
          p = await updatePresentation(p, { launch: 'claimed', proxyLaunchAttempts: (p.proxyLaunchAttempts ?? 0) + 1 }, ports);
          try {
            const proxy = await ports.launchProxy({ ...p, target: destination, mode: 'proxy', conversion: null });
            await verifyProxy(proxy, { ...p, target: destination }, ports, 'both');
            p = await updatePresentation(p, { proxy, launch: 'acknowledged' }, ports);
          } catch (error) {
            const retryable = launchNotStarted(error);
            p = await updatePresentation(p, { launch: retryable ? 'none' : 'uncertain' }, ports);
            return outcome('pending', retryable ? (p.proxyLaunchAttempts! < 2 ? 'conversion-proxy-retryable' : 'conversion-proxy-exhausted') : 'conversion-proxy-uncertain', p);
          }
        }
      }
      replacement = p.proxy!;
    }
    const slot: PaneSlot = { space: source.space, tab: source.tab, pane: source.pane };
    let placed: OwnerPlacement | null = null; try { placed = await app.ownerPlacement(replacement); } catch { /* Adopt the real terminal, never relaunch it. */ }
    if (placed && (placed.space !== slot.space || placed.tab !== slot.tab)) return outcome('pending', 'replacement-outside-captured-tab', p);
    if (!placed) {
      if (noFocus && !focused) await ports.placeWithoutFocus!(replacement, slot);
      else {
        const current = await app.focusedPane();
        if (!current || current.space !== source.space || current.tab !== source.tab || current.pane !== source.pane) return outcome('pending', 'focus-changed', p);
        await command(app, 'terminal.keep', { terminal: replacement, place: 'right' });
      }
    }
    const actual = await ports.awaitPresented(replacement, destination, slot);
    if (actual.space !== source.space || actual.tab !== source.tab) return outcome('pending', 'replacement-outside-captured-tab', p);
    if (original.mode === 'native') {
      const stillSource = await ports.readNativeTarget(oldDisplay);
      if (stillSource.coreId !== original.target.coreId || stillSource.terminalId !== original.target.terminalId || stillSource.address !== original.target.address || stillSource.createdMs !== original.target.createdMs || !Object.entries(original.target.identityLabels).every(([key, value]) => stillSource.identityLabels[key] === value)) return outcome('pending', 'source-retirement-unverified', p);
    } else {
      try { await verifyProxy(oldDisplay, original, ports, 'retire'); }
      catch (error) {
        if (error instanceof HerdrError && error.code === 'proxy-identity') return outcome('refused', 'source-retirement-unverified', p);
        throw error;
      }
    }
    // Prove retirement first, then publish the acknowledged binding so its watcher exits.
    p = await updatePresentation(p, { target: destination, mode: native ? 'native' : 'proxy', proxy: native ? null : replacement, slot: actual, launch: 'acknowledged', proxyLaunchAttempts: 0, conversion: null }, ports);
    if (original.mode === 'native') {
      await command(app, 'terminal.park', { terminal: oldDisplay });
      return outcome('complete', 'native-view-converted', p);
    }
    try {
      const before = await verifyProxy(oldDisplay, original, ports, 'retire');
      await command(app, 'terminal.park', { terminal: oldDisplay });
      if ((await app.tabTerminals(source)).includes(oldDisplay)) return outcome('pending', 'old-proxy-removal-pending', p);
      const current = before.state === 'finished' ? before : await verifyProxy(oldDisplay, original, ports, 'retire');
      if (current.state === 'live') await ports.hc.kill(oldDisplay);
      return outcome('complete', 'native-view-converted', p);
    } catch (error) {
      if (error instanceof HerdrError && error.code === 'proxy-identity') return outcome('pending', 'source-retirement-unverified', p);
      throw error;
    }
  } catch { return outcome('pending', 'conversion-pending', p); }
}
