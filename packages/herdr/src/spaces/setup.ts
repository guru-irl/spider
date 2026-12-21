// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomBytes } from 'node:crypto';
import { assessSessionLiveness, recordedSessionLiveness } from '../sessions/lease.js';
import type { PresenceRecord } from '../sessions/presence.js';
import { join, isAbsolute } from 'node:path';
import type { AppClient, CoreIdentity, HerdrConfig, SessionFeed, PaneId, SpaceId, TabId, TerminalAddress, TerminalPlacement } from '../contracts.js';
import { HERDR_KINDS, HERDR_LABELS } from '../contracts.js';
import { paneAddress } from '../panes/codec.js';
import { duplicateSessionNotice, foreignPanesNotice, renamedSpaceNotice, runningSessionUnplacedNotice } from '../notices.js';
import { HerdrError } from '../client/parse.js';
import { canonicalSessionFile, readPrivateJson, writePrivateJson, withProcessLock, refuseExplicitExtensions } from '../sessions/registry.js';
import { discoverSessions, selectedProcessInventory, type SessionDiscoveryPorts, type ResolvedSession, type SessionSelection } from './discovery.js';
import { startCutover, type CutoverPorts, type LaunchedSession } from './cutover.js';
export interface LayoutSnapshot { spaces: { id: SpaceId; name: string; tabs: { id: TabId; name: string; ownerSessionId: string | null; terminal: TerminalAddress | null; terminals?: { terminal: TerminalAddress; ownerSessionId?: string | null }[] }[] }[] }
type LayoutTab = LayoutSnapshot['spaces'][number]['tabs'][number];
export function tabTerminals(tab: LayoutTab): readonly { terminal: TerminalAddress; ownerSessionId?: string | null }[] {
  return tab.terminals ?? (tab.terminal ? [{ terminal: tab.terminal, ownerSessionId: tab.ownerSessionId }] : []);
}
function layoutPanes(snapshot: LayoutSnapshot) {
  return snapshot.spaces.flatMap(space => space.tabs.flatMap(tab => tabTerminals(tab).map(row => ({ space, tab, row }))));
}
export interface SessionTab { space: SpaceId; tab: TabId; terminal: TerminalAddress }
export interface LeasedLauncherCommand { nodePath: string; cliPath: string; configPath: string; generation?: number | null }
export interface SpaceSetupPorts extends SessionDiscoveryPorts {
  journalRoot: string; app: AppClient; layoutSnapshot(): Promise<LayoutSnapshot>; coreIdentity(): Promise<CoreIdentity>;
  launcher: LeasedLauncherCommand;
  clock(): number; waitForChange(deadline: number, signal: AbortSignal): Promise<void>;
  reportLive: CutoverPorts['reportLive']; reportBlocked: CutoverPorts['reportBlocked']; notesDisabled(): Promise<boolean>;
  /** Reads the returned terminal's verified owner mapping/feed; does not open a session file. */
  verifyOwner(target: ResolvedSession, placement: SessionTab, signal?: AbortSignal): Promise<LaunchedSession>;
  terminalState?(placement: SessionTab): Promise<TerminalState>;
  terminalLabels?(terminal: TerminalAddress): Promise<Readonly<Record<string, string>>>;
  observedPresentation?(target: ResolvedSession, execution: SessionTab, snapshot: LayoutSnapshot): Promise<TerminalAddress | null>;
  reportLayout?(message: string): void;
  /** Returns only a live feed with a current heartbeat. */
  liveSessionFeed?(target: ResolvedSession): Promise<SessionFeed | null>;
}
interface PaneMove { tab: TabId; anchor?: TerminalAddress; pane?: PaneId; label?: string; direction: 'right' | 'down' }
interface JournalTab { target: ResolvedSession; placement: SessionTab; result: LaunchedSession | null; failure: string | null; label?: string; tabName?: string; pane?: PaneMove; manuallyMoved?: boolean; manuallyClosed?: boolean }
type ClosedEntry = Pick<JournalTab, 'target' | 'placement'> & { result: LaunchedSession };
type SavedTabSession = Omit<JournalTab, 'placement' | 'tabName'> & { terminal: TerminalAddress };
interface TabIntent { target: ResolvedSession; label: string; tabName?: string; space: SpaceId | null; retired: TerminalAddress[]; pane?: PaneMove }
interface SpaceJournal { version: 1; spaces: { name: string; id: SpaceId; adopted: boolean }[]; tabs: JournalTab[]; intents?: TabIntent[]; retired?: SessionTab[]; focused: boolean }
const layoutTerminal = (entry: JournalTab): TerminalAddress => entry.result?.presentationTerminal ?? entry.placement.terminal;
const pendingPresentationMove = (entry: JournalTab): boolean => Boolean(entry.pane && entry.result?.presentationTerminal && entry.result.presentationTerminal !== entry.placement.terminal);
const recordedTabName = (entry: JournalTab): string => entry.tabName ?? entry.target.name ?? entry.target.sessionId;
const recordedNameMatches = (entry: JournalTab, tab: LayoutTab): boolean => tab.name === recordedTabName(entry) || tab.name === entry.label || tab.name === entry.pane?.label;
const hasSettledOwner = (entry: JournalTab): entry is JournalTab & { result: LaunchedSession } => entry.result !== null && entry.failure === null && !entry.pane;
function sameSelection(recorded: ResolvedSession, target: SessionSelection): boolean {
  return recorded.file === target.file && recorded.spaceName === target.spaceName && recorded.spaceOrder === target.spaceOrder && recorded.sessionOrder === target.sessionOrder
    && (target.sessionId === null || recorded.sessionId === target.sessionId) && (target.cwd === null || recorded.cwd === target.cwd);
}
/** Removing closed file selections may compact the remaining slots, but never reorder them. */
async function reconcileClosedSelectionOrder(config: HerdrConfig, journal: SpaceJournal): Promise<boolean> {
  let changed = false;
  for (const [spaceOrder, space] of config.spaces.entries()) {
    const entries = journal.tabs.filter(entry => entry.target.spaceName === space.name && entry.target.spaceOrder === spaceOrder);
    if (!entries.some(entry => entry.manuallyClosed)) continue;
    const files = await Promise.all(space.sessions.map(selector => 'file' in selector ? canonicalSessionFile(selector.file) : null));
    if (files.includes(null)) continue;
    const omitted = entries.filter(entry => entry.manuallyClosed && !files.includes(entry.target.file));
    if (!omitted.length) continue;
    const kept = entries.filter(entry => !omitted.includes(entry)).sort((a, b) => a.target.sessionOrder - b.target.sessionOrder);
    if (new Set(kept.map(entry => entry.target.sessionOrder)).size !== kept.length) continue;
    if (!kept.every(({ target }, index) => {
      const shift = target.sessionOrder - index;
      return files[index] === target.file && shift >= 0 && shift <= omitted.filter(entry => entry.target.sessionOrder < target.sessionOrder).length;
    })) continue;
    for (const [index, { target }] of kept.entries()) if (target.sessionOrder !== index) {
      target.sessionOrder = index; changed = true;
    }
  }
  return changed;
}
export interface SpaceSetupOptions { signal?: AbortSignal; /** Repeatable CLI --adopt-existing-space names; authorizes append-only tabs, never adoption of a terminal. */ adoptExistingSpaces?: readonly string[] }
export interface SpaceSetupResult { launched: LaunchedSession[]; tabs: SessionTab[]; placements?: TerminalPlacement[]; stopped?: TerminalPlacement[]; conflicts?: { sessionId: string; terminals: TerminalAddress[] }[] }
export function leasedLauncherArgv(target: ResolvedSession, options: LeasedLauncherCommand, agentDirectory: string): string[] {
  refuseExplicitExtensions(target.name ?? target.sessionId, target.extensionArguments);
  if (![options.nodePath, options.cliPath, options.configPath, agentDirectory, target.file, target.cwd].every(isAbsolute)) throw new HerdrError('launch-environment-invalid', 'Leased launcher paths must be absolute');
  // Herdr's app may have a different environment from the setup shell. Set pi's
  // directory before loading the CLI so its resume preflight sees the same path.
  const generation = options.generation;
  if (generation !== undefined && (generation === null || !Number.isSafeInteger(generation) || generation < 0))
    throw new HerdrError('maintenance-paused', 'Unavailable resume generation');
  const bootstrap = (generation === undefined ? '' : `process.env.SPIDER_HERDR_RESUME_GENERATION='${generation}';`) +
    'process.env.PI_CODING_AGENT_DIR=process.argv[1].slice("PI_CODING_AGENT_DIR=".length);process.argv.splice(1,2);import(require("node:url").pathToFileURL(process.argv[1]).href)';
  return [options.nodePath, '-e', bootstrap, `PI_CODING_AGENT_DIR=${agentDirectory}`, options.nodePath, options.cliPath, 'resume', '--config', options.configPath, '--file', target.file, '--session-id', target.sessionId, '--cwd', target.cwd, '--cutover'];
}
export async function allocateTab(app: AppClient, space: SpaceId, name: string, cwd: string, argv: readonly string[]): Promise<SessionTab> {
  const reply = await app.command('tab.new', { space, name, folder: cwd, argv });
  if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
  if (!reply.tab || !reply.terminal) throw new HerdrError('tab-allocation-unconfirmed', 'App did not return the new tab and terminal IDs');
  return { space, tab: reply.tab, terminal: reply.terminal };
}
/** Session order maps to stable split anchors. The first four use the familiar reading layout. */
function panePlan(count: number): { anchor: number; direction: 'right' | 'down' }[] {
  if (count <= 4) return [{ anchor: 0, direction: 'right' }, { anchor: 1, direction: 'down' }, { anchor: 0, direction: 'down' }].slice(0, Math.max(0, count - 1)) as { anchor: number; direction: 'right' | 'down' }[];
  const columns = Math.ceil(Math.sqrt(count)), base = Math.floor(count / columns), extra = count % columns;
  const plan: { anchor: number; direction: 'right' | 'down' }[] = [];
  for (let column = 1; column < columns; column++) plan.push({ anchor: column - 1, direction: 'right' });
  for (let column = 0; column < columns; column++) {
    let anchor = column;
    for (let row = 1; row < base + (column >= columns - extra ? 1 : 0); row++) { plan.push({ anchor, direction: 'down' }); anchor = plan.length; }
  }
  return plan;
}
function validateJournal(value: unknown): SpaceJournal {
  const saved = value as { version?: unknown; tabs?: unknown };
  if (saved?.version === 2) {
    const grouped = value as { tabs: { space: SpaceId; tab: TabId; name: string; sessions: SavedTabSession[] }[] };
    if (!Array.isArray(grouped.tabs) || grouped.tabs.some(t => !t || typeof t.space !== 'string' || typeof t.tab !== 'string' || typeof t.name !== 'string' || !Array.isArray(t.sessions) || t.sessions.some(entry => !entry || typeof entry !== 'object'))) throw new HerdrError('invalid-space-journal', 'Setup tab groups are invalid');
    value = { ...saved, version: 1, tabs: grouped.tabs.flatMap(tab => tab.sessions.map(({ terminal, ...entry }) => ({ ...entry, tabName: tab.name, placement: { space: tab.space, tab: tab.tab, terminal } }))) };
  }
  const j = value as SpaceJournal;
  if (!j || j.version !== 1 || !Array.isArray(j.spaces) || !Array.isArray(j.tabs) || typeof j.focused !== 'boolean' || j.spaces.some(s => typeof s.name !== 'string' || typeof s.id !== 'string' || typeof s.adopted !== 'boolean') || j.tabs.some(t => !t.target || !isAbsolute(t.target.file) || !isAbsolute(t.target.cwd) || typeof t.target.sessionId !== 'string' || !Array.isArray(t.target.extensionArguments) || t.target.extensionArguments.length !== 0 || !t.placement || typeof t.placement.space !== 'string' || typeof t.placement.tab !== 'string' || typeof t.placement.terminal !== 'string' || !(t.result === null || t.result.sessionId === t.target.sessionId && typeof t.result.sessionFile === 'string' && isAbsolute(t.result.sessionFile) && typeof t.result.cwd === 'string' && isAbsolute(t.result.cwd)))) throw new HerdrError('invalid-space-journal', 'Setup journal is invalid');
  for (const entry of j.tabs) if (entry.result && Object.hasOwn(entry.result, 'presentationTerminal')) {
    try { paneAddress(entry.result.presentationTerminal); }
    catch { throw new HerdrError('invalid-space-journal', 'Invalid presentation terminal'); }
  }
  if (j.intents !== undefined && (!Array.isArray(j.intents) || j.intents.some(i => !i.target || !isAbsolute(i.target.file) || !isAbsolute(i.target.cwd) || typeof i.target.sessionId !== 'string' || typeof i.label !== 'string' || !(i.space === null || typeof i.space === 'string') || !Array.isArray(i.retired)))) throw new HerdrError('invalid-space-journal', 'Invalid allocation intent');
  if ([...j.tabs, ...(j.intents ?? [])].some(i => i.pane && (typeof i.pane.tab !== 'string' || i.pane.anchor !== undefined && typeof i.pane.anchor !== 'string' || i.pane.pane !== undefined && typeof i.pane.pane !== 'string' || i.pane.label !== undefined && typeof i.pane.label !== 'string' || !['right', 'down'].includes(i.pane.direction)))) throw new HerdrError('invalid-space-journal', 'Invalid pane allocation intent');
  if (j.tabs.some(t => t.manuallyMoved !== undefined && typeof t.manuallyMoved !== 'boolean')) throw new HerdrError('invalid-space-journal', 'Invalid manual move marker');
  if (j.tabs.some(t => t.manuallyClosed !== undefined && (typeof t.manuallyClosed !== 'boolean' || t.manuallyClosed && !hasSettledOwner(t)))) throw new HerdrError('invalid-space-journal', 'Invalid manual closure marker');
  const terminals = j.tabs.filter(t => !t.manuallyClosed).map(t => t.placement.terminal);
  if (new Set(terminals).size !== terminals.length) throw new HerdrError('invalid-space-journal', 'A terminal cannot belong to several journalled sessions');
  j.intents ??= []; j.retired ??= [];
  return j;
}
async function saveJournal(path: string, journal: SpaceJournal): Promise<void> {
  const tabs: { space: SpaceId; tab: TabId; name: string; sessions: SavedTabSession[] }[] = [];
  for (const entry of journal.tabs) {
    let tab = tabs.find(tab => tab.space === entry.placement.space && tab.tab === entry.placement.tab);
    if (!tab) { tab = { space: entry.placement.space, tab: entry.placement.tab, name: recordedTabName(entry), sessions: [] }; tabs.push(tab); }
    tab.sessions.push({ target: entry.target, terminal: entry.placement.terminal, result: entry.result, failure: entry.failure, ...(entry.label ? { label: entry.label } : {}), ...(entry.pane ? { pane: entry.pane } : {}), ...(entry.manuallyMoved ? { manuallyMoved: true } : {}), ...(entry.manuallyClosed ? { manuallyClosed: true } : {}) });
  }
  await writePrivateJson(path, { ...journal, version: 2, tabs });
}
/** A moved terminal was already proved ours by its nonce-labelled allocation. */
function reconcileMoves(journal: SpaceJournal, snapshot: LayoutSnapshot, excluded: ReadonlySet<string> = new Set()): boolean {
  let changed = false;
  for (const entry of journal.tabs) if (!excluded.has(entry.target.sessionId) && entry.pane && !entry.pane.pane && !entry.pane.label) {
    const matches = snapshot.spaces.flatMap(space => space.tabs.filter(tab => tabTerminals(tab).some(row => row.terminal === layoutTerminal(entry))).map(tab => ({ space, tab })));
    if (matches.length > 1) throw new HerdrError('tab-owner-conflict', 'A session terminal appears in several tabs');
    const found = matches[0];
    if (found && found.space.id === entry.placement.space && found.tab.id === entry.pane.tab && found.tab.name === entry.target.spaceName) {
      entry.placement.tab = found.tab.id; delete entry.pane; changed = true;
    }
  }
  return changed;
}
/** Report renamed spaces and panes that are not spider auxiliary terminals. */
async function reportMergedLayout(journal: SpaceJournal, snapshot: LayoutSnapshot, ports: Pick<SpaceSetupPorts, 'terminalLabels' | 'reportLayout'>, previousNames = new Map<SpaceId, string>()): Promise<void> {
  if (!ports.reportLayout) return;
  const kinds: readonly string[] = [HERDR_KINDS.subagentViewer, HERDR_KINDS.remoteObserver, HERDR_KINDS.remoteConsole];
  for (const space of journal.spaces) {
    const entries = journal.tabs.filter(t => t.placement.space === space.id && !t.manuallyMoved);
    const actual = snapshot.spaces.find(s => s.id === space.id);
    if (!entries.length || !actual) continue;
    const previousName = previousNames.get(space.id) ?? space.name;
    if (actual.name !== previousName) ports.reportLayout(renamedSpaceNotice(previousName, actual.name));
    if (actual.tabs.length !== 1) continue;
    const tab = actual.tabs[0], expected = new Set(journal.tabs.filter(entry => entry.placement.space === space.id && !entry.manuallyClosed).map(layoutTerminal));
    const foreign: TerminalAddress[] = [];
    for (const row of tabTerminals(tab).filter(row => !expected.has(row.terminal))) {
      let kind: string | undefined;
      try { kind = (await ports.terminalLabels?.(row.terminal))?.[HERDR_LABELS.kind]; } catch { /* Without labels, leave the pane alone and report it. */ }
      if (!kind || !kinds.includes(kind)) foreign.push(row.terminal);
    }
    if (foreign.length) ports.reportLayout(foreignPanesNotice(actual.name, tab.name, foreign));
  }
}
/** Unlabelled legacy allocations still use single-tab recovery, including during rollback. */
function reconcileLegacyTabs(journal: SpaceJournal, snapshot: LayoutSnapshot, excluded: ReadonlySet<string>): boolean {
  let changed = false;
  for (const space of journal.spaces) {
    const entries = journal.tabs.filter(t => t.placement.space === space.id && t.result === null && !t.label && !t.pane && !t.manuallyMoved);
    const actual = snapshot.spaces.find(s => s.id === space.id);
    if (!entries.length || actual?.tabs.length !== 1) continue;
    const tab = actual.tabs[0], inTab = new Set(tabTerminals(tab).map(row => row.terminal));
    if (!entries.some(entry => inTab.has(entry.placement.terminal))) continue;
    const positions = layoutPanes(snapshot);
    for (const { placement } of entries) {
      const matches = positions.filter(position => position.row.terminal === placement.terminal);
      if (matches.length > 1) throw new HerdrError('tab-owner-conflict', 'A session terminal appears in several panes');
      if (matches.length && !inTab.has(placement.terminal)) throw new HerdrError('tab-owner-conflict', 'A session terminal moved to another tab');
    }
    const shared = new Set(entries.filter(entry => inTab.has(entry.placement.terminal)).map(entry => entry.placement.tab));
    for (const entry of entries) if (!excluded.has(entry.target.sessionId) && (shared.has(entry.placement.tab) || entry.placement.tab === tab.id) && (entry.placement.tab !== tab.id || entry.tabName !== tab.name)) {
      entry.placement = { ...entry.placement, tab: tab.id }; entry.tabName = tab.name; changed = true;
    }
  }
  return changed;
}

type TerminalState = 'live' | 'finished' | 'absent';
type PlacementEvidence = Pick<SpaceSetupPorts, 'processInventory' | 'terminalState'>;

async function recordedOwnerHasStopped(entry: JournalTab & { result: LaunchedSession }, config: HerdrConfig, ports: PlacementEvidence): Promise<boolean> {
  const process = await ports.processInventory.probe(entry.result.pid);
  if (process.kind === 'unknown' || process.kind === 'live' && process.startIdentity === entry.result.startIdentity) return false;
  const readOnly = { ...ports.processInventory, presence: { ...ports.processInventory.presence, remove: async () => {} } };
  const inventory = selectedProcessInventory(config, readOnly, [entry.target]);
  return (await assessSessionLiveness(entry.target.file, inventory, undefined, entry.target.sessionId)).kind === 'free'
    && (await recordedSessionLiveness(entry.target.file, inventory, entry.target.sessionId)).kind === 'free';
}

function closedJournalEntries(journal: SpaceJournal): ClosedEntry[] {
  return journal.tabs.flatMap(entry => entry.manuallyClosed && hasSettledOwner(entry)
    ? [{ target: entry.target, placement: entry.placement, result: entry.result }] : []);
}
function closedSessionNotices(entries: readonly ClosedEntry[], selections: readonly SessionSelection[]): string[] {
  if (!entries.length) return [];
  // An unmatched name-and-ID selector can carry the requested ID without a matched file.
  const selectedIds = new Set(selections.filter(selection => selection.file !== null).map(selection => selection.sessionId));
  return entries.filter(({ target }) => selectedIds.has(target.sessionId)).map(({ target }) =>
    `Session ${JSON.stringify(target.name ?? target.sessionId)} was closed by hand, so setup leaves it closed. Remove it from the spaces config or reopen it yourself.`);
}
function notRunningNotice(entry: JournalTab): string {
  return `Session ${JSON.stringify(entry.target.name ?? entry.target.sessionId)} isn't running in terminal ${entry.placement.terminal}, so setup left it as it is.`;
}
function ownerActivationFailed(error: unknown): boolean {
  return error instanceof HerdrError && (error.code === 'owner-activation-unconfirmed' || error.code === 'owner-terminal-finished');
}
function ownerConflict(): HerdrError {
  return new HerdrError('tab-owner-conflict', 'Journalled tab no longer has its recorded owner identity');
}
async function refuseDifferentOwner(entry: JournalTab, ports?: PlacementEvidence, row?: { ownerSessionId?: string | null }): Promise<void> {
  if (row?.ownerSessionId && row.ownerSessionId !== entry.target.sessionId) throw ownerConflict();
  if (!ports) return;
  for (const record of await ports.processInventory.presence.list()) {
    if (record.kind !== 'top-level' || record.hcAddress !== entry.placement.terminal || !record.sessionId || record.sessionId === entry.target.sessionId) continue;
    const process = await ports.processInventory.probe(record.pid);
    if (process.kind === 'live' && process.startIdentity === record.startIdentity) throw ownerConflict();
  }
}
async function sessionIsNotRunning(entry: JournalTab & { result: LaunchedSession }, state: TerminalState | undefined, config: HerdrConfig, ports: PlacementEvidence): Promise<boolean> {
  if (state === 'finished') return true;
  if (state === 'live') return recordedOwnerHasStopped(entry, config, ports);
  if (state !== 'absent') return false;
  const process = await ports.processInventory.probe(entry.result.pid);
  if (process.kind === 'unknown' || process.kind === 'live' && process.startIdentity === entry.result.startIdentity) return false;
  const readOnly = { ...ports.processInventory, presence: { ...ports.processInventory.presence, remove: async () => {} } };
  const inventory = selectedProcessInventory(config, readOnly, [entry.target]);
  return (await assessSessionLiveness(entry.target.file, inventory, undefined, entry.target.sessionId)).kind === 'live'
    || (await recordedSessionLiveness(entry.target.file, inventory, entry.target.sessionId)).kind === 'live';
}

/** Reconcile only completed placements and only from a unique, proved terminal. */
async function reconcileUserTabs(journal: SpaceJournal, snapshot: LayoutSnapshot, confirmed: ReadonlyMap<string, LaunchedSession>, excluded: ReadonlySet<string>,
  evidence?: { config: HerdrConfig; ports: PlacementEvidence; verifyOwner?: SpaceSetupPorts['verifyOwner']; signal?: AbortSignal }): Promise<{ changed: boolean; notices: string[]; closedEntries: ClosedEntry[]; notRunning: Set<JournalTab> }> {
  const notices: string[] = [];
  const notRunning = new Set<JournalTab>();
  const adopted = new Set<LayoutTab>();
  const positions = layoutPanes(snapshot);
  const allocations = new Set([...journal.tabs.flatMap(entry => [entry.label, entry.pane?.label]), ...(journal.intents ?? []).map(intent => intent.label)]);
  const observed = journal.tabs.flatMap(entry => {
    if (entry.manuallyClosed || excluded.has(entry.target.sessionId) || !hasSettledOwner(entry)) return [];
    const tab = snapshot.spaces.find(s => s.id === entry.placement.space)?.tabs.find(t => t.id === entry.placement.tab);
    const matches = positions.filter(position => position.row.terminal === layoutTerminal(entry));
    if (matches.length > 1) throw new HerdrError('tab-owner-conflict', 'A session terminal appears in several panes');
    const found = matches[0];
    return [{ entry, tab, found, moved: found && (found.tab !== tab || !recordedNameMatches(entry, found.tab)) }];
  });
  const destinations = new Set(observed.flatMap(({ found, moved }) => found && moved && !allocations.has(found.tab.name) ? [found.tab] : []));
  let changed = false;
  for (const { entry, tab, found, moved } of observed) {
    const owner = confirmed.get(entry.target.sessionId);
    const adopt = found && destinations.has(found.tab) && (moved || !entry.manuallyMoved);
    const verifyStopped = async (state: TerminalState | undefined) => {
      if (!evidence || !await sessionIsNotRunning(entry, state, evidence.config, evidence.ports)) return false;
      await refuseDifferentOwner(entry, evidence.ports, found?.row);
      notRunning.add(entry); notices.push(notRunningNotice(entry));
      return true;
    };
    if (!owner && evidence) {
      const state = await evidence.ports.terminalState?.(entry.placement);
      if (!found && (state === 'absent' || state === 'finished') && await recordedOwnerHasStopped(entry, evidence.config, evidence.ports)) {
        await refuseDifferentOwner(entry, evidence.ports);
        entry.manuallyClosed = true; changed = true;
        if (!journal.retired!.some(placement => placement.terminal === entry.placement.terminal)) journal.retired!.push(entry.placement);
        continue;
      }
      await verifyStopped(state);
    }
    if ((adopt || entry.manuallyMoved) && !notRunning.has(entry)) await refuseDifferentOwner(entry, evidence?.ports, found?.row);
    if (!found || !adopt) continue;
    const placement = { ...entry.placement, space: found.space.id, tab: found.tab.id };
    if (!notRunning.has(entry)) {
      let proof = owner;
      try { proof ??= await evidence?.verifyOwner?.(entry.target, placement, evidence.signal); }
      catch (error) {
        if (error instanceof HerdrError && error.code === 'owner-session-switched') throw ownerConflict();
        if (!ownerActivationFailed(error)) throw error;
        if (!await verifyStopped(await evidence?.ports.terminalState?.(entry.placement))) continue;
      }
      if (proof && (proof.sessionId !== entry.target.sessionId || !owner && (proof.sessionFile !== entry.target.file || proof.cwd !== entry.target.cwd))) throw ownerConflict();
      if (!proof && !notRunning.has(entry)) continue;
    }
    entry.placement = placement; entry.tabName = found.tab.name; entry.manuallyMoved = true; changed = true;
    if (!adopted.has(found.tab)) {
      adopted.add(found.tab);
      notices.push(`Tab ${JSON.stringify(found.tab.name)} in space ${JSON.stringify(found.space.name)} was reorganised by hand. Setup kept it as it is.`);
    }
  }
  // A parked session that is still running may need to return to its tab later.
  for (const { entry, tab, found } of observed) if (!found && tab && adopted.has(tab) && !entry.manuallyClosed && !recordedNameMatches(entry, tab)) {
    entry.tabName = tab.name; changed = true;
  }
  return { changed, notices, closedEntries: closedJournalEntries(journal), notRunning };
}
async function reconcileRenamedSpaces(config: HerdrConfig, journal: SpaceJournal, snapshot: LayoutSnapshot): Promise<boolean> {
  let changed = false;
  for (const [spaceOrder, desired] of config.spaces.entries()) {
    if (journal.spaces.some(space => space.name === desired.name)) continue;
    const candidates: { recorded: SpaceJournal['spaces'][number]; ordered: JournalTab[] }[] = [];
    for (const recorded of journal.spaces) {
      if (config.spaces.some(space => space.name === recorded.name) || !snapshot.spaces.some(space => space.id === recorded.id)) continue;
      const entries = journal.tabs.filter(entry => entry.target.spaceName === recorded.name);
      if (entries.length !== desired.sessions.length || !entries.length) continue;
      const ordered: JournalTab[] = [];
      for (const selector of desired.sessions) {
        const file = 'file' in selector ? await canonicalSessionFile(selector.file) : null;
        const matching = entries.filter(entry => file !== null ? entry.target.file === file : 'name' in selector && entry.target.name === selector.name && (!selector.sessionId || entry.target.sessionId === selector.sessionId));
        if (matching.length !== 1 || ordered.includes(matching[0])) break;
        ordered.push(matching[0]);
      }
      if (ordered.length === entries.length) candidates.push({ recorded, ordered });
    }
    if (candidates.length !== 1) continue;
    const { recorded, ordered } = candidates[0], oldName = recorded.name; recorded.name = desired.name;
    for (const [sessionOrder, entry] of ordered.entries()) Object.assign(entry.target, { spaceName: desired.name, spaceOrder, sessionOrder });
    for (const intent of journal.intents ?? []) if (intent.target.spaceName === oldName) intent.target.spaceName = desired.name;
    changed = true;
  }
  return changed;
}
type LiveOwnershipPorts = Pick<SpaceSetupPorts, 'processInventory' | 'terminalState' | 'liveSessionFeed' | 'observedPresentation'> & Partial<Pick<SpaceSetupPorts, 'coreIdentity'>>;
async function reconcilePresentations(journal: SpaceJournal, snapshot: LayoutSnapshot, ports?: Pick<SpaceSetupPorts, 'observedPresentation'>): Promise<{ changed: boolean; observed: Map<string, TerminalAddress> }> {
  const observed = new Map<string, TerminalAddress>();
  let changed = false;
  if (ports?.observedPresentation) for (const entry of journal.tabs) {
    if (!entry.result || entry.manuallyClosed) continue;
    const presentationTerminal = await ports.observedPresentation(entry.target, entry.placement, snapshot);
    if (presentationTerminal) {
      observed.set(entry.target.sessionId, entry.placement.terminal);
      if (presentationTerminal !== entry.result.presentationTerminal) {
        entry.result = { ...entry.result, presentationTerminal }; changed = true;
      }
    }
  }
  return { changed, observed };
}
async function unprovedRemoteSessions(journal: SpaceJournal, observed: ReadonlyMap<string, TerminalAddress>, confirmed: ReadonlyMap<string, LaunchedSession>, ports?: Partial<Pick<SpaceSetupPorts, 'coreIdentity'>>): Promise<string[]> {
  const candidates = journal.tabs.filter(entry => !entry.manuallyClosed && entry.placement.terminal.includes('/'));
  if (!candidates.length || !ports) return [];
  if (!ports.coreIdentity) return candidates.map(entry => entry.target.sessionId);
  const localCore = (await ports.coreIdentity()).coreId;
  return candidates.filter(entry => entry.placement.terminal.split('/')[0] !== localCore && (observed.get(entry.target.sessionId) !== entry.placement.terminal || !confirmed.has(entry.target.sessionId))).map(entry => entry.target.sessionId);
}
async function reconcileLiveOwners(journal: SpaceJournal, snapshot: LayoutSnapshot, ports?: LiveOwnershipPorts): Promise<{ confirmed: Map<string, LaunchedSession>; conflicts: NonNullable<SpaceSetupResult['conflicts']>; unplaced: string[]; changed: boolean }> {
  const confirmed = new Map<string, LaunchedSession>(), conflicts: NonNullable<SpaceSetupResult['conflicts']> = [];
  let changed = false; const unplaced: string[] = [];
  if (!ports?.liveSessionFeed || !ports.terminalState) return { confirmed, conflicts, unplaced, changed };
  const records = await ports.processInventory.presence.list();
  for (const entry of journal.tabs) {
    if (entry.manuallyClosed) continue;
    const live: PresenceRecord[] = [];
    for (const record of records.filter(record => record.kind === 'top-level' && record.sessionId === entry.target.sessionId && record.hcAddress)) {
      const process = await ports.processInventory.probe(record.pid);
      if (process.kind !== 'live' || process.startIdentity !== record.startIdentity) continue;
      if (await ports.terminalState({ ...entry.placement, terminal: record.hcAddress! }) !== 'live') continue;
      if (!live.some(other => other.hcAddress === record.hcAddress)) live.push(record);
    }
    if (live.length > 1) { conflicts.push({ sessionId: entry.target.sessionId, terminals: live.map(record => record.hcAddress!) }); continue; }
    if (!live.length) continue;
    const record = live[0], feed = await ports.liveSessionFeed(entry.target);
    if (!feed || feed.sessionId !== entry.target.sessionId || feed.owner.sessionId !== entry.target.sessionId || !feed.owner.sessionFile || !isAbsolute(feed.owner.sessionFile) || !isAbsolute(feed.owner.cwd) || feed.owner.terminal.address !== record.hcAddress || record.sessionFile !== feed.owner.sessionFile) { unplaced.push(entry.target.sessionId); continue; }
    const presentationTerminal = entry.placement.terminal === record.hcAddress ? entry.result?.presentationTerminal : undefined;
    const display = presentationTerminal ?? record.hcAddress;
    const found = snapshot.spaces.flatMap(space => space.tabs.filter(tab => tabTerminals(tab).some(row => row.terminal === display)).map(tab => ({ space, tab })));
    if (found.length > 1) throw new HerdrError('tab-owner-conflict', 'A session terminal appears in several panes');
    // A different terminal or an in-flight allocation still follows live-owner
    // recovery. For a settled terminal, leave layout edits to reconcileUserTabs.
    const rebind = found[0] && (entry.placement.terminal !== record.hcAddress || !hasSettledOwner(entry)) ? found[0] : undefined;
    const placement = rebind ? { space: rebind.space.id, tab: rebind.tab.id, terminal: record.hcAddress! } : { ...entry.placement, terminal: record.hcAddress! };
    const result: LaunchedSession = { pid: record.pid, startIdentity: record.startIdentity, sessionId: entry.target.sessionId, sessionFile: feed.owner.sessionFile, cwd: feed.owner.cwd, ...(presentationTerminal ? { presentationTerminal } : {}) };
    confirmed.set(entry.target.sessionId, result);
    if (entry.placement.terminal !== placement.terminal || entry.placement.space !== placement.space || entry.placement.tab !== placement.tab || entry.result?.pid !== result.pid || entry.result.startIdentity !== result.startIdentity || entry.result.sessionFile !== result.sessionFile || entry.result.cwd !== result.cwd) {
      if (found[0] && !entry.pane?.label && (entry.placement.terminal !== placement.terminal || entry.pane?.tab === placement.tab)) delete entry.pane;
      entry.placement = placement; entry.result = result; entry.failure = null;
      if (rebind) { if (!entry.pane?.label) entry.tabName = rebind.tab.name; if (rebind.space.id !== journal.spaces.find(space => space.name === entry.target.spaceName)?.id) entry.manuallyMoved = true; }
      changed = true;
    }
  }
  return { confirmed, conflicts, unplaced, changed };
}
function adoptionNames(config: HerdrConfig, options: SpaceSetupOptions): ReadonlySet<string> {
  const requested = options.adoptExistingSpaces ?? [];
  if (!Array.isArray(requested) || requested.some(name => typeof name !== 'string' || !config.spaces.some(s => s.name === name))) throw new HerdrError('invalid-setup-options', 'Every --adopt-existing-space name must be a configured space');
  return new Set(requested);
}
async function readJournal(path: string): Promise<SpaceJournal> {
  const saved = await readPrivateJson(path); return saved === null ? { version: 1, spaces: [], tabs: [], intents: [], retired: [], focused: false } : validateJournal(saved);
}
/** Record an observed move without taking ownership of the destination tab. */
export async function recordSessionMove(journalRoot: string, owner: { sessionId: string; terminal: TerminalAddress }, observed: LayoutSnapshot | (() => Promise<LayoutSnapshot>)): Promise<boolean> {
  return withProcessLock(journalRoot, 'setup', async () => {
    const path = join(journalRoot, 'spaces.json'), journal = await readJournal(path);
    const entry = journal.tabs.find(t => !t.manuallyClosed && t.target.sessionId === owner.sessionId && t.placement.terminal === owner.terminal);
    if (!entry) return false;
    const snapshot = typeof observed === 'function' ? await observed() : observed;
    const matches = snapshot.spaces.flatMap(space => space.tabs.flatMap(tab => tabTerminals(tab).filter(row => row.terminal === layoutTerminal(entry)).map(row => ({ space, tab, row }))));
    if (matches.length !== 1 || matches[0].row.ownerSessionId && matches[0].row.ownerSessionId !== owner.sessionId) throw new HerdrError('tab-owner-conflict', 'Moved session has no unique observed pane');
    const { space, tab } = matches[0];
    if (entry.manuallyMoved && entry.placement.space === space.id && entry.placement.tab === tab.id && entry.tabName === tab.name) return true;
    entry.placement = { space: space.id, tab: tab.id, terminal: owner.terminal };
    entry.tabName = tab.name; entry.manuallyMoved = true; delete entry.pane;
    await saveJournal(path, journal);
    return true;
  });
}

export interface CutoverRecovery { closedEntries?: ClosedEntry[]; layoutNotices?: string[]; unplacedSessions?: string[]; layoutAdoptionNeeded?: boolean; conflicts?: NonNullable<SpaceSetupResult['conflicts']>; createdTabs: SessionTab[]; entries: { target: ResolvedSession; placement: SessionTab; result: LaunchedSession | null; label?: string; tabName?: string; manuallyMoved?: boolean; confirmedLive?: boolean; pendingMove?: boolean; notRunning?: boolean }[]; pendingIntents?: TabIntent[]; recoveredCutover: SpaceSetupResult | null }
/** Read-only ownership evidence for installer reconciliation and tab-only rollback. */
export async function readCutoverRecovery(journalRoot: string, snapshot?: LayoutSnapshot, config?: HerdrConfig, ports?: LiveOwnershipPorts): Promise<CutoverRecovery> {
  return recoverCutover(await readJournal(join(journalRoot, 'spaces.json')), snapshot, config, ports);
}
async function recoverCutover(journal: SpaceJournal, snapshot?: LayoutSnapshot, config?: HerdrConfig, ports?: LiveOwnershipPorts): Promise<CutoverRecovery> {
  let layoutAdoptionNeeded = false; let confirmed = new Map<string, LaunchedSession>(); let conflicts: NonNullable<SpaceSetupResult['conflicts']> = []; let unplaced: string[] = [];
  let manual: Awaited<ReturnType<typeof reconcileUserTabs>> | undefined;
  if (snapshot) {
    const renamed = config ? await reconcileRenamedSpaces(config, journal, snapshot) : false;
    const presented = await reconcilePresentations(journal, snapshot, ports);
    const live = await reconcileLiveOwners(journal, snapshot, ports); confirmed = live.confirmed; conflicts = live.conflicts;
    unplaced = [...new Set([...live.unplaced, ...await unprovedRemoteSessions(journal, presented.observed, confirmed, ports)])];
    const excluded = new Set([...live.conflicts.map(conflict => conflict.sessionId), ...unplaced]);
    const recovered = reconcileIntents(journal, snapshot), moved = reconcileMoves(journal, snapshot, excluded);
    for (const entry of journal.tabs) if (!excluded.has(entry.target.sessionId) && pendingPresentationMove(entry)) { unplaced.push(entry.target.sessionId); excluded.add(entry.target.sessionId); }
    const legacy = reconcileLegacyTabs(journal, snapshot, excluded);
    manual = await reconcileUserTabs(journal, snapshot, confirmed, excluded, config && ports ? { config, ports } : undefined);
    const compacted = config ? await reconcileClosedSelectionOrder(config, journal) : false;
    const { notRunning } = manual;
    const missing = journal.tabs.some(entry => !entry.manuallyClosed && !entry.manuallyMoved && !notRunning.has(entry) && !snapshot.spaces.find(space => space.id === entry.placement.space)?.tabs.find(tab => tab.id === entry.placement.tab && tabTerminals(tab).some(row => row.terminal === layoutTerminal(entry))));
    layoutAdoptionNeeded = renamed || presented.changed || live.changed || live.conflicts.length > 0 || unplaced.length > 0 || recovered || moved || legacy || manual.changed || compacted || missing || journal.tabs.some(entry => Boolean(entry.pane));
  }
  const closedEntries = manual?.closedEntries ?? closedJournalEntries(journal);
  const entries = journal.tabs.filter(entry => !entry.manuallyClosed).map(entry => {
    const { target, placement, result, label, tabName, manuallyMoved, pane } = entry;
    return { target, placement, result, ...(label ? { label } : {}), ...(tabName ? { tabName } : {}), ...(manuallyMoved ? { manuallyMoved: true } : {}), ...(confirmed.has(target.sessionId) && !unplaced.includes(target.sessionId) ? { confirmedLive: true } : {}), ...(pane ? { pendingMove: true } : {}), ...(manual?.notRunning.has(entry) ? { notRunning: true } : {}) };
  });
  const createdTabs = entries.map(entry => entry.placement);
  const placements = entries.flatMap(entry => entry.confirmedLive && !entry.notRunning && entry.result
    ? [{ terminal: entry.placement.terminal, sessionId: entry.result.sessionId }] : []);
  const stopped = entries.flatMap(entry => entry.notRunning ? [{ terminal: entry.placement.terminal, sessionId: entry.target.sessionId }] : []);
  return { ...(closedEntries.length ? { closedEntries } : {}), ...(manual?.notices.length ? { layoutNotices: manual.notices } : {}), ...(unplaced.length ? { unplacedSessions: unplaced } : {}), ...(layoutAdoptionNeeded ? { layoutAdoptionNeeded: true } : {}), ...(conflicts.length ? { conflicts } : {}), createdTabs, entries, ...(journal.intents?.length ? { pendingIntents: journal.intents } : {}), recoveredCutover: journal.tabs.length && entries.every(entry => entry.result !== null) ? { launched: entries.map(entry => entry.result!), tabs: createdTabs, ...(placements.length ? { placements } : {}), ...(stopped.length ? { stopped } : {}) } : null };
}
/** Refresh both installer and space ownership without issuing any app command. */
export async function reconcileSpaceJournal(config: HerdrConfig, ports: SpaceSetupPorts): Promise<SpaceSetupResult | null> {
  return withProcessLock(ports.journalRoot, 'setup', async () => {
    const path = join(ports.journalRoot, 'spaces.json'), journal = await readJournal(path), snapshot = await ports.layoutSnapshot();
    const recovery = await recoverCutover(journal, snapshot, config, ports);
    const { actions, layoutNotices } = await inspectSpaceCutover(config, ports, { snapshot, recovery });
    if (actions.length) throw new HerdrError('cutover-reconciliation-required', 'Session placement changed during setup; run setup again');
    if (recovery.layoutAdoptionNeeded) await saveJournal(path, journal);
    for (const notice of layoutNotices) ports.reportLayout?.(notice);
    return recovery.recoveredCutover;
  });
}
interface CutoverEvidence { snapshot: LayoutSnapshot; recovery: CutoverRecovery }
/** Plan session actions from current ownership without writing either journal or changing the app. */
export async function planSpaceCutover(config: HerdrConfig, ports: SpaceSetupPorts, evidence?: CutoverEvidence): Promise<string[]> {
  return (await inspectSpaceCutover(config, ports, evidence)).actions;
}
/** Use the same read-only selection for the plan and any closure notices shown on apply. */
export async function inspectSpaceCutover(config: HerdrConfig, ports: SpaceSetupPorts, evidence?: CutoverEvidence): Promise<{ actions: string[]; layoutNotices: string[] }> {
  const snapshot = evidence?.snapshot ?? await ports.layoutSnapshot();
  const recovery = evidence?.recovery ?? await readCutoverRecovery(ports.journalRoot, snapshot, config, ports);
  const readOnly = { ...ports, processInventory: { ...ports.processInventory, presence: { ...ports.processInventory.presence, remove: async () => {} } } };
  const manifest = await discoverSessions(config, readOnly);
  const actions: string[] = [];
  for (const target of manifest.sessions) {
    if (recovery.closedEntries?.some(({ target: recorded }) => sameSelection(recorded, target))) continue;
    const matches = recovery.entries.filter(entry => target.sessionId ? entry.target.sessionId === target.sessionId : entry.target.file === target.file);
    const entry = matches.length === 1 ? matches[0] : undefined;
    if (entry?.notRunning && sameSelection(entry.target, target)) continue;
    if (entry?.confirmedLive && !entry.pendingMove) {
      const address = entry.result?.presentationTerminal ?? entry.placement.terminal;
      if (snapshot.spaces.some(space => space.id === entry.placement.space && space.tabs.some(tab => tab.id === entry.placement.tab && tabTerminals(tab).some(row => row.terminal === address && (!row.ownerSessionId || row.ownerSessionId === entry.target.sessionId))))) continue;
      if (entry.manuallyMoved && !snapshot.spaces.some(space => space.tabs.some(tab => tabTerminals(tab).some(row => row.terminal === address)))) continue;
    }
    const id = target.sessionId ?? entry?.target.sessionId ?? target.name ?? target.file;
    if (recovery.conflicts?.some(conflict => conflict.sessionId === id)) actions.push(`Blocked by duplicate live session ${id}`);
    else if (entry && recovery.unplacedSessions?.includes(entry.target.sessionId)) actions.push(runningSessionUnplacedNotice(entry.target.name ?? id ?? 'unnamed session'));
    else if (entry?.result && ports.liveSessionFeed && !entry.confirmedLive && await ports.terminalState?.(entry.placement) === 'live') actions.push(runningSessionUnplacedNotice(entry.target.name ?? entry.target.sessionId));
    else if (entry && await ports.terminalState?.(entry.placement) === 'live' && (entry.pendingMove || !snapshot.spaces.some(space => space.tabs.some(tab => tabTerminals(tab).some(row => row.terminal === entry.placement.terminal))))) actions.push(`Re-place running session ${JSON.stringify(entry.target.name ?? id)} in space ${JSON.stringify(target.spaceName)} without reopening it`);
    else if (entry?.confirmedLive) actions.push(runningSessionUnplacedNotice(entry.target.name ?? id ?? 'unnamed session'));
    else actions.push(`Check session ${id} in space ${JSON.stringify(target.spaceName)} and open it only if closed`);
  }
  for (const intent of recovery.pendingIntents ?? []) actions.push(`Reconcile pending allocation for session ${intent.target.sessionId}`);
  const layoutNotices = [...(recovery.layoutNotices ?? []), ...closedSessionNotices(recovery.closedEntries ?? [], manifest.sessions)];
  return { actions, layoutNotices };
}

/** Recover a lost app reply from the unique allocation label, before considering space collisions. */
function reconcileIntents(journal: SpaceJournal, snapshot: LayoutSnapshot): boolean {
  const spaces = journal.spaces.filter(recorded => snapshot.spaces.some(space => space.id === recorded.id || space.name === recorded.name));
  let changed = spaces.length !== journal.spaces.length;
  // Retain the tab's terminal/process evidence even when its surrounding space is gone.
  journal.spaces = spaces;
  for (const intent of [...(journal.intents ?? [])]) {
    const matches = snapshot.spaces.flatMap(space => space.tabs.filter(tab => tab.name === intent.label).map(tab => ({ space, tab })));
    if (matches.length > 1) throw new HerdrError('tab-owner-conflict', 'Allocation label is not unique');
    if (!matches.length) continue;
    const { space, tab } = matches[0];
    if (space.name !== intent.target.spaceName || intent.space !== null && space.id !== intent.space || !tab.terminal || tab.ownerSessionId !== null && tab.ownerSessionId !== intent.target.sessionId) throw new HerdrError('tab-owner-conflict', 'Allocation label has a different owner');
    const placement = { space: space.id, tab: tab.id, terminal: tab.terminal };
    if (!journal.spaces.some(s => s.id === space.id)) journal.spaces.push({ name: space.name, id: space.id, adopted: false });
    journal.tabs.push({ target: intent.target, placement, result: null, label: intent.label, ...(intent.pane ? { pane: intent.pane } : {}), ...(intent.tabName ? { tabName: intent.tabName } : {}), failure: intent.retired.includes(tab.terminal) ? 'terminal-not-fresh' : null });
    journal.intents = journal.intents!.filter(i => i !== intent); changed = true;
  }
  return changed;
}
/** Called only after the owning rollback has closed the tabs and re-read the layout. */
export async function forgetCutoverTabs(journalRoot: string, placements: readonly SessionTab[], snapshot: LayoutSnapshot, terminalsOnly = false, closedByHand: readonly SessionTab[] = []): Promise<void> {
  await withProcessLock(journalRoot, 'setup', async () => {
    const path = join(journalRoot, 'spaces.json'), journal = await readJournal(path);
    reconcileIntents(journal, snapshot);
    for (const placement of placements) {
      const entry = journal.tabs.find(t => !t.manuallyClosed && t.placement.terminal === placement.terminal);
      const present = terminalsOnly || entry?.manuallyMoved
        ? snapshot.spaces.some(space => space.tabs.some(tab => tabTerminals(tab).some(row => row.terminal === (entry ? layoutTerminal(entry) : placement.terminal))))
        : snapshot.spaces.some(space => space.tabs.some(tab => tab.id === placement.tab));
      if (present) throw new HerdrError('cutover-tab-still-exists', 'A rollback terminal or tab is still present');
    }
    const closedAddresses = new Set(closedByHand.map(placement => placement.terminal));
    const visible = new Set(layoutPanes(snapshot).map(({ row }) => row.terminal));
    if (journal.tabs.some(entry => !entry.manuallyClosed && closedAddresses.has(entry.placement.terminal) && visible.has(layoutTerminal(entry)))) throw new HerdrError('cutover-tab-still-exists', 'A terminal closed by hand is visible again');
    const removed = new Set(journal.tabs.filter(entry => entry.manuallyClosed || closedAddresses.has(entry.placement.terminal)
      ? !terminalsOnly : placements.some(p => p.space === entry.placement.space && p.terminal === entry.placement.terminal)));
    const removedSessions = new Set([...removed].map(entry => entry.target.sessionId));
    journal.tabs = journal.tabs.filter(entry => !removed.has(entry));
    const retired = new Map((journal.retired ?? []).map(placement => [placement.terminal, placement]));
    for (const placement of [...placements, ...closedByHand]) retired.set(placement.terminal, placement);
    journal.retired = [...retired.values()];
    if (terminalsOnly) journal.intents = journal.intents?.filter(intent => !removedSessions.has(intent.target.sessionId));
    else { journal.intents = []; journal.focused = false; }
    // Keep an existing empty space under its recorded ownership; forget only spaces that have disappeared.
    journal.spaces = journal.spaces.filter(space => snapshot.spaces.some(s => s.id === space.id));
    await saveJournal(path, journal);
  });
}
function checkExistingSpaces(config: HerdrConfig, journal: SpaceJournal, snapshot: LayoutSnapshot, adopt: ReadonlySet<string>): SpaceJournal['spaces'] {
  const conflicts: LayoutSnapshot['spaces'] = []; const additions: SpaceJournal['spaces'] = [];
  for (const desired of config.spaces) {
    const recorded = journal.spaces.find(s => s.name === desired.name);
    const matches = recorded ? snapshot.spaces.filter(s => s.id === recorded.id) : snapshot.spaces.filter(s => s.name === desired.name);
    if (recorded && matches.length !== 1) throw new HerdrError('space-owner-conflict', 'Journalled space was replaced');
    if (adopt.has(desired.name) && matches.length === 0) throw new HerdrError('space-adoption-missing', `No existing space matches ${JSON.stringify(desired.name)}`);
    if (!recorded && matches.length && (!adopt.has(desired.name) || matches.length !== 1)) { conflicts.push(...matches); continue; }
    if (adopt.has(desired.name) && !recorded) additions.push({ name: desired.name, id: matches[0].id, adopted: true });
  }
  if (conflicts.length) throw new HerdrError('space-name-conflict', `Unowned same-name spaces conflict: ${JSON.stringify(conflicts)}. Opt in with --adopt-existing-space <name> to only add new tabs; duplicate space names must first be resolved by hand.`, { conflicts });
  return additions;
}
async function preflightState(config: HerdrConfig, ports: Pick<SpaceSetupPorts, 'journalRoot' | 'layoutSnapshot'>, adopt: ReadonlySet<string>): Promise<void> {
  const journal = await readJournal(join(ports.journalRoot, 'spaces.json')), snapshot = await ports.layoutSnapshot();
  await reconcileRenamedSpaces(config, journal, snapshot);
  reconcileIntents(journal, snapshot); checkExistingSpaces(config, journal, snapshot, adopt);
}
/** Read-only: call before the installer writes backups, configuration, assets, or lock files. */
export async function preflightSpaces(config: HerdrConfig, ports: Pick<SpaceSetupPorts, 'journalRoot' | 'layoutSnapshot'>, options: SpaceSetupOptions = {}): Promise<void> {
  await preflightState(config, ports, adoptionNames(config, options));
}
export async function setupSpaces(config: HerdrConfig, ports: SpaceSetupPorts, options: SpaceSetupOptions = {}): Promise<SpaceSetupResult> {
  const adopt = adoptionNames(config, options); await preflightState(config, ports, adopt);
  return withProcessLock(ports.journalRoot, 'setup', async () => {
    const path = join(ports.journalRoot, 'spaces.json');
    const journal = await readJournal(path);
    const save = () => saveJournal(path, journal);
    const initialSnapshot = await ports.layoutSnapshot();
    const previousNames = new Map(journal.spaces.map(space => [space.id, space.name]));
    const renamed = await reconcileRenamedSpaces(config, journal, initialSnapshot);
    const presentations = await reconcilePresentations(journal, initialSnapshot, ports);
    const live = await reconcileLiveOwners(journal, initialSnapshot, ports);
    const { confirmed, conflicts, changed: ownersChanged } = live;
    const unproved = [...new Set([...live.unplaced, ...await unprovedRemoteSessions(journal, presentations.observed, confirmed, ports)])];
    const replacementAnchors = new Map<string, { space: SpaceId; tab: TabId; terminal: TerminalAddress; name: string }>();
    for (const conflict of conflicts) ports.reportBlocked(duplicateSessionNotice(conflict.sessionId, conflict.terminals));
    await reportMergedLayout(journal, initialSnapshot, ports, previousNames);
    const excluded = new Set([...conflicts.map(conflict => conflict.sessionId), ...unproved]);
    const excludedFiles = new Set(journal.tabs.filter(entry => excluded.has(entry.target.sessionId)).map(entry => entry.target.file));
    const unplaced = journal.tabs.filter(entry => unproved.includes(entry.target.sessionId)).map(entry => entry.target.name ?? entry.target.sessionId);
    const recoveredIntents = reconcileIntents(journal, initialSnapshot), moved = reconcileMoves(journal, initialSnapshot, excluded);
    for (const entry of journal.tabs) if (!excluded.has(entry.target.sessionId) && pendingPresentationMove(entry)) {
      excluded.add(entry.target.sessionId); excludedFiles.add(entry.target.file); unplaced.push(entry.target.name ?? entry.target.sessionId);
    }
    for (const name of unplaced) ports.reportBlocked(runningSessionUnplacedNotice(name));
    const legacy = reconcileLegacyTabs(journal, initialSnapshot, excluded);
    const manual = await reconcileUserTabs(journal, initialSnapshot, confirmed, excluded, { config, ports, verifyOwner: (target, placement, signal) => ports.verifyOwner(target, placement, signal), signal: options.signal });
    const compacted = await reconcileClosedSelectionOrder(config, journal);
    if (renamed || presentations.changed || ownersChanged || recoveredIntents || moved || legacy || manual.changed || compacted) await save();
    for (const notice of manual.notices) ports.reportLayout?.(notice);
    async function preflight(recordAdoption: boolean): Promise<void> {
      const additions = checkExistingSpaces(config, journal, await ports.layoutSnapshot(), adopt);
      if (recordAdoption) {
        let changed = additions.length > 0; journal.spaces.push(...additions);
        for (const space of journal.spaces) if (adopt.has(space.name) && !space.adopted) { space.adopted = true; changed = true; }
        if (changed) await save();
      }
    }
    await preflight(false);
    async function finishMove(entry: JournalTab): Promise<void> {
      let move = entry.pane; if (!move) return;
      const snapshot = await ports.layoutSnapshot();
      const paneMode = (config.spaces[entry.target.spaceOrder].layout ?? config.layout ?? 'panes') === 'panes';
      const previousTab = move.tab;
      if (!move.anchor || !paneMode || !snapshot.spaces.some(space => space.id === entry.placement.space && space.tabs.some(tab => tab.id === move!.tab && tabTerminals(tab).some(row => row.terminal === move!.anchor)))) {
        const placeholderExists = move.pane && snapshot.spaces.some(space => space.id === entry.placement.space && space.tabs.some(tab => tab.id === move!.tab));
        const candidate = !move.label && !placeholderExists && paneMode && journal.tabs.find(other => other !== entry && other.placement.space === entry.placement.space && (other.placement.tab === move!.tab || other.placement.tab === entry.placement.tab) && snapshot.spaces.some(space => space.id === other.placement.space && space.tabs.some(tab => tab.id === other.placement.tab && tabTerminals(tab).some(row => row.terminal === other.placement.terminal && (!row.ownerSessionId || row.ownerSessionId === other.target.sessionId)))));
        if (candidate) move = { tab: candidate.placement.tab, anchor: candidate.placement.terminal, direction: 'down' };
        else if (!placeholderExists) {
          move = { tab: move.tab, direction: 'down', label: move.label ?? `[spider:${randomBytes(16).toString('hex')}]` };
          entry.pane = move; await save();
          const reply = await ports.app.command('tab.new', { space: entry.placement.space, mod: 'pane', name: move.label });
          if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
          if (!reply.tab || !reply.pane) throw new HerdrError('invalid-reply', 'New tab has no pane');
          move = { ...move, tab: reply.tab, pane: reply.pane };
        }
        entry.pane = move; await save();
      }
      const anchor = move.anchor ? await ports.app.ownerPlacement(move.anchor) : { space: entry.placement.space, tab: move.tab, pane: move.pane! };
      if (anchor.tab !== move.tab || anchor.space !== entry.placement.space) throw new HerdrError('tab-owner-conflict', 'Pane destination moved');
      const current = async () => ports.app.ownerPlacement(entry.placement.terminal).catch(error => { if (error instanceof HerdrError && error.code === 'owner-unplaced') return null; throw error; });
      let placement = await current();
      if (placement && (placement.space !== entry.placement.space || placement.tab !== entry.placement.tab && placement.tab !== move.tab)) throw new HerdrError('tab-owner-conflict', 'Allocated terminal moved to an unrelated tab');
      const command = async (name: string, args: Record<string, unknown>) => { const reply = await ports.app.command(name, args); if (reply.error) throw new HerdrError(reply.error.code, reply.error.message); };
      if (placement?.tab !== move.tab) {
        const deadline = ports.clock() + 30_000, signal = options.signal ?? new AbortController().signal;
        if (placement) {
          await command('terminal.park', { terminal: entry.placement.terminal });
          while ((placement = await current()) !== null) {
            if (signal.aborted) throw new HerdrError('aborted', 'Cutover aborted');
            if (ports.clock() >= deadline) throw new HerdrError('pane-placement-timeout', 'App did not park the new terminal');
            await ports.waitForChange(deadline, signal);
          }
        }
        for (;;) {
          if (signal.aborted) throw new HerdrError('aborted', 'Cutover aborted');
          const liveAnchor = move.anchor ? await ports.app.ownerPlacement(move.anchor) : anchor;
          if (liveAnchor.tab !== move.tab || liveAnchor.space !== anchor.space) throw new HerdrError('tab-owner-conflict', 'Pane destination moved');
          await command('pane.focus', move.anchor ? { terminal: move.anchor } : { pane: move.pane });
          const reply = await ports.app.command('terminal.keep', { terminal: entry.placement.terminal, place: move.anchor ? move.direction : 'right' });
          if (!reply.error) break;
          if (reply.error.code !== 'app-error' || !/^no running terminal\b/i.test(reply.error.message)) throw new HerdrError(reply.error.code, reply.error.message);
          const state = await ports.terminalState?.(entry.placement);
          if (state === 'finished' || state === 'absent') throw new HerdrError('owner-terminal-finished', 'The parked session terminal is no longer running');
          if (ports.clock() >= deadline) throw new HerdrError('pane-placement-timeout', 'App did not recognize the parked session terminal');
          await ports.waitForChange(deadline, signal);
        }
        await ports.app.awaitPane(entry.placement.terminal, anchor, { signal: options.signal, timeoutMs: Math.max(1, deadline - ports.clock()) });
      }
      if (move.pane) {
        const reply = await ports.app.command('pane.close', { pane: move.pane });
        if (reply.error && !(reply.error.code === 'app-error' && /^no such pane$/i.test(reply.error.message))) throw new HerdrError(reply.error.code, reply.error.message);
        const leftovers = (await ports.layoutSnapshot()).spaces.flatMap(space => space.tabs.filter(tab => tab.name === move!.label && tab.id !== move!.tab).map(tab => ({ space, tab })));
        if (leftovers.some(({ space, tab }) => space.id !== entry.placement.space || tabTerminals(tab).length)) throw new HerdrError('tab-owner-conflict', 'Placeholder allocation has a different owner');
        for (const { tab } of leftovers) await command('tab.close', { id: tab.id, confirmed: true });
        await command('tab.rename', { id: move.tab, name: entry.tabName ?? entry.target.spaceName });
      }
      if (paneMode && !snapshot.spaces.some(space => space.tabs.some(tab => tab.id === previousTab))) {
        for (const other of journal.tabs) if (other !== entry && other.placement.space === entry.placement.space) {
          if (other.pane?.tab === previousTab) other.pane = { tab: move.tab, anchor: entry.placement.terminal, direction: 'down' };
          if (other.placement.tab === previousTab) { other.placement.tab = move.tab; other.tabName = entry.tabName; }
        }
      }
      entry.placement.tab = move.tab; delete entry.pane; entry.failure = null; await save();
    }
    async function checkRecorded(entry: JournalTab): Promise<LaunchedSession | null> {
      const snapshot = await ports.layoutSnapshot(); const space = snapshot.spaces.find(s => s.id === entry.placement.space); const tab = space?.tabs.find(t => t.id === entry.placement.tab);
      const matches = layoutPanes(snapshot).filter(position => position.row.terminal === layoutTerminal(entry));
      if (matches.length > 1) throw new HerdrError('tab-owner-conflict', 'A session terminal appears in several panes');
      const row = matches[0]?.tab === tab ? matches[0]?.row : undefined;
      if (tab && (!entry.manuallyMoved && !recordedNameMatches(entry, tab) || row?.ownerSessionId && row.ownerSessionId !== entry.target.sessionId)) throw new HerdrError('tab-owner-conflict', 'Journalled tab no longer has its recorded owner identity');
      if (tab && !row && !entry.pane && matches.length) throw new HerdrError('tab-owner-conflict', 'A session terminal moved to another tab');
      try {
        if ((!tab || !row) && !entry.pane && await ports.terminalState?.(entry.placement) !== 'live' || entry.failure === 'terminal-not-fresh') throw new HerdrError('owner-activation-unconfirmed', 'Recorded terminal must be retired');
        let current = confirmed.get(entry.target.sessionId);
        if (current) {
          const process = await ports.processInventory.probe(current.pid), feed = await ports.liveSessionFeed!(entry.target);
          const records = await ports.processInventory.presence.list();
          const present = records.some(record => record.kind === 'top-level' && record.pid === current!.pid && record.startIdentity === current!.startIdentity && record.sessionId === current!.sessionId && record.sessionFile === current!.sessionFile && record.hcAddress === entry.placement.terminal);
          if (process.kind !== 'live' || process.startIdentity !== current.startIdentity || await ports.terminalState!(entry.placement) !== 'live' || !present || !feed || feed.sessionId !== current.sessionId || feed.owner.terminal.address !== entry.placement.terminal || feed.owner.sessionFile !== current.sessionFile || feed.owner.cwd !== current.cwd) { confirmed.delete(entry.target.sessionId); current = undefined; }
        }
        if (!current && entry.result && ports.liveSessionFeed && await ports.terminalState?.(entry.placement) === 'live' && !await ports.liveSessionFeed(entry.target)) {
          const records = await ports.processInventory.presence.list();
          if (!records.some(record => record.hcAddress === entry.placement.terminal && record.sessionId && record.sessionId !== entry.target.sessionId)) throw new HerdrError('owner-activation-unconfirmed', 'The running session has no confirmed feed');
        }
        const result = current ?? await ports.verifyOwner(entry.target, entry.placement, options.signal);
        if (result.sessionId !== entry.target.sessionId || !current && (result.sessionFile !== entry.target.file || result.cwd !== entry.target.cwd)) throw new HerdrError('session-owner-mismatch', 'New tab did not publish the exact session ID, file and cwd');
        if (!entry.result || entry.result.pid !== result.pid || entry.result.startIdentity !== result.startIdentity) { entry.result = result; entry.failure = null; await save(); }
        if (!row && !entry.pane && !entry.manuallyMoved) {
          const anchor = tab && journal.tabs.find(other => other !== entry && other.placement.space === entry.placement.space && other.placement.tab === tab.id && tabTerminals(tab).some(value => value.terminal === other.placement.terminal));
          entry.pane = { tab: tab?.id ?? entry.placement.tab, ...(anchor ? { anchor: anchor.placement.terminal } : {}), direction: 'down' }; await save();
        }
        if (entry.pane) await finishMove(entry);
        else if (!entry.manuallyMoved && tab && tab.name === entry.label) { const reply = await ports.app.command('tab.rename', { id: tab.id, name: entry.tabName ?? entry.target.name ?? entry.target.sessionId }); if (reply.error) throw new HerdrError(reply.error.code, reply.error.message); }
        return result;
      } catch (error) {
        if (options.signal?.aborted) throw new HerdrError('aborted', 'Cutover aborted');
        const state = await ports.terminalState?.(entry.placement) ?? 'live';
        if (hasSettledOwner(entry) && ownerActivationFailed(error) && await sessionIsNotRunning(entry, state, config, ports)) {
          await refuseDifferentOwner(entry, ports, row);
          ports.reportLayout?.(notRunningNotice(entry));
          manual.notRunning.add(entry);
          excludedFiles.add(entry.target.file); return null;
        }
        if (entry.manuallyMoved && error instanceof HerdrError && error.code === 'owner-session-switched') throw ownerConflict();
        if (entry.result !== null && state === 'live' && ownerActivationFailed(error)) {
          const name = entry.target.name ?? entry.target.sessionId;
          if (!excluded.has(entry.target.sessionId)) { unplaced.push(name); ports.reportBlocked(runningSessionUnplacedNotice(name)); }
          excluded.add(entry.target.sessionId); excludedFiles.add(entry.target.file); return null;
        }
        const inventory = selectedProcessInventory(config, ports.processInventory, [{ file: entry.target.file, sessionId: entry.target.sessionId }]);
        const live = await assessSessionLiveness(entry.target.file, inventory, undefined, entry.target.sessionId), sameId = await recordedSessionLiveness(entry.target.file, inventory, entry.target.sessionId);
        const process = entry.result ? await ports.processInventory.probe(entry.result.pid) : null;
        if (error instanceof HerdrError && error.code === 'owner-session-switched' && live.kind === 'free' && sameId.kind === 'free' && tab && row && !entry.manuallyMoved) {
          replacementAnchors.set(entry.target.file, { space: entry.placement.space, tab: tab.id, terminal: entry.placement.terminal, name: tab.name });
          const desired = config.spaces[entry.target.spaceOrder];
          if ((desired.layout ?? config.layout ?? 'panes') === 'panes' && !journal.intents!.some(intent => intent.target.file === entry.target.file)) {
            const currentCore = await ports.coreIdentity(), mappings = await ports.registry.list();
            const retired = mappings.filter(mapping => mapping.owner.terminal.coreId === currentCore.coreId && mapping.owner.terminal.socket === currentCore.socket && mapping.owner.terminal.sessionNamespace === currentCore.sessionNamespace).map(mapping => mapping.owner.terminal.address);
            journal.intents!.push({ target: entry.target, space: entry.placement.space, tabName: tab.name, label: `${entry.target.name ?? entry.target.sessionId} [spider:${randomBytes(16).toString('hex')}]`, retired: [...new Set([...retired, ...(journal.retired ?? []).map(placement => placement.terminal), entry.placement.terminal])], pane: { tab: tab.id, anchor: entry.placement.terminal, direction: 'down' } });
          }
          ports.reportLayout?.(foreignPanesNotice(space!.name, tab.name, [entry.placement.terminal]));
          journal.retired!.push(entry.placement); journal.tabs = journal.tabs.filter(t => t !== entry); await save(); return null;
        }
        if (!entry.manuallyMoved && state !== 'live' && live.kind === 'free' && sameId.kind === 'free' && (!process || process.kind === 'absent' || process.kind === 'live' && process.startIdentity !== entry.result!.startIdentity)) {
          if (tab && row) { const shared = tabTerminals(tab).length > 1; const reply = await ports.app.command(shared ? 'pane.close' : 'tab.close', shared ? { pane: (await ports.app.ownerPlacement(entry.placement.terminal)).pane } : { id: entry.placement.tab }); if (reply.error) throw new HerdrError(reply.error.code, reply.error.message); }
          journal.retired!.push(entry.placement); journal.tabs = journal.tabs.filter(t => t !== entry); journal.focused = false; await save(); return null;
        }
        if (entry.result !== null) throw error; return null;
      }
    }
    for (const entry of journal.tabs) {
      if (entry.manuallyClosed || excluded.has(entry.target.sessionId)) continue;
      const rows = layoutPanes(initialSnapshot).filter(position => position.row.terminal === layoutTerminal(entry));
      const found = rows[0];
      if (found && (rows.length !== 1 || found.row.ownerSessionId && found.row.ownerSessionId !== entry.target.sessionId || found.space.id !== entry.placement.space || found.tab.id !== entry.placement.tab && found.tab.id !== entry.pane?.tab) && await ports.terminalState?.(entry.placement) === 'live') {
        const name = entry.target.name ?? entry.target.sessionId;
        unplaced.push(name); excluded.add(entry.target.sessionId); excludedFiles.add(entry.target.file); ports.reportBlocked(runningSessionUnplacedNotice(name));
      }
    }
    const manifest = await discoverSessions(config, ports);
    for (const notice of closedSessionNotices(manual.closedEntries, manifest.sessions)) ports.reportLayout?.(notice);
    const cutover = await startCutover(manifest, {
      ...ports, signal: options.signal, excludeFiles: excludedFiles,
      beforeLaunch: () => preflight(true),
      async alreadyLaunched(target) {
        const entry = journal.tabs.find(t => t.target.file === target.file); if (!entry || excludedFiles.has(entry.target.file)) return null;
        if (!sameSelection(entry.target, target)) throw new HerdrError('tab-owner-conflict', 'Session selection changed since tab allocation');
        if (entry.manuallyClosed || manual.notRunning.has(entry)) { excludedFiles.add(entry.target.file); return null; }
        return checkRecorded(entry);
      },
      async launchLeasedSession(target) {
        let entry = journal.tabs.find(t => t.target.file === target.file);
        if (entry && (entry.target.sessionId !== target.sessionId || entry.target.spaceName !== target.spaceName || entry.target.cwd !== target.cwd)) throw new HerdrError('tab-owner-conflict', 'Session selection changed since tab allocation');
        if (!entry) {
          const desiredSpace = config.spaces[target.spaceOrder];
          const previousInSpace = journal.tabs.filter(t => !t.manuallyClosed && t.target.spaceName === target.spaceName);
          const hint = replacementAnchors.get(target.file);
          const paneMode = (desiredSpace.layout ?? config.layout ?? 'panes') === 'panes'
            && previousInSpace.every(t => t.tabName === target.spaceName || t.tabName !== (t.target.name ?? t.target.sessionId) && t.placement.tab === previousInSpace[0].placement.tab);
          const tabName = paneMode ? previousInSpace[0]?.tabName ?? hint?.name ?? target.spaceName : target.name ?? target.sessionId;
          const snapshot = await ports.layoutSnapshot(); const recordedSpace = journal.spaces.find(s => s.name === target.spaceName);
          if (!recordedSpace && snapshot.spaces.some(s => s.name === target.spaceName)) throw new HerdrError('space-name-conflict', 'An unrelated space already has the configured name');
          const previous = await ports.registry.list(); const currentCore = await ports.coreIdentity();
          const latest = previous.filter(m => m.owner.sessionFile === target.file).sort((a, b) => b.recordedAt - a.recordedAt)[0];
          refuseExplicitExtensions(target.name ?? target.sessionId, latest?.environment.extensionArguments ?? []);
          const retired = new Set(previous.filter(m => m.owner.terminal.coreId === currentCore.coreId && m.owner.terminal.socket === currentCore.socket && m.owner.terminal.sessionNamespace === currentCore.sessionNamespace).map(m => m.owner.terminal.address));
          for (const placement of journal.retired ?? []) retired.add(placement.terminal);
          let intent = journal.intents!.find(i => i.target.file === target.file);
          if (!intent) {
            intent = { target, tabName, label: `${target.name ?? target.sessionId} [spider:${randomBytes(16).toString('hex')}]`, space: recordedSpace?.id ?? null, retired: [...retired] };
            if (paneMode && (previousInSpace.length || hint)) {
              const step = panePlan(desiredSpace.sessions.length)[Math.max(0, target.sessionOrder - 1)];
              const placed = previousInSpace.filter(t => snapshot.spaces.find(s => s.id === t.placement.space)?.tabs.some(tab => tab.id === t.placement.tab && tabTerminals(tab).some(row => row.terminal === t.placement.terminal)));
              const anchor = placed.find(t => t.target.sessionOrder === step?.anchor) ?? placed[0];
              const destination = anchor ? { space: anchor.placement.space, tab: anchor.placement.tab, terminal: anchor.placement.terminal } : hint;
              const tab = destination && snapshot.spaces.find(s => s.id === destination.space)?.tabs.find(t => t.id === destination.tab && tabTerminals(t).some(row => row.terminal === destination.terminal));
              if (!destination || !tab || tab.name !== tabName) throw new HerdrError('tab-owner-conflict', 'Pane destination is not the recorded space tab');
              intent.pane = { tab: tab.id, anchor: destination.terminal, direction: step?.direction ?? 'down' };
            }
            journal.intents!.push(intent); await save();
          }
          let placement: SessionTab;
          const argv = leasedLauncherArgv(target, ports.launcher, config.agentDirectory);
          if (!recordedSpace) {
            const reply = await ports.app.command('space.new', { name: target.spaceName, folder: target.cwd, tab: intent.label, argv });
            if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
            if (!reply.space || !reply.tab || !reply.terminal) throw new HerdrError('space-allocation-unconfirmed', 'App did not return space, tab and terminal IDs');
            placement = { space: reply.space, tab: reply.tab, terminal: reply.terminal }; journal.spaces.push({ name: target.spaceName, id: reply.space, adopted: false });
          } else {
            const space = snapshot.spaces.find(s => s.id === recordedSpace.id);
            if (!space) throw new HerdrError('space-owner-conflict', 'Journalled space was replaced');
            if (!intent.pane && !recordedSpace.adopted && space.tabs.some(t => t.name === (target.name ?? target.sessionId))) throw new HerdrError('tab-name-conflict', 'An unrelated tab already has the selected name');
            placement = await allocateTab(ports.app, recordedSpace.id, intent.label, target.cwd, argv);
          }
          entry = { target, placement, result: null, failure: retired.has(placement.terminal) ? 'terminal-not-fresh' : null, label: intent.label, tabName: intent.tabName ?? tabName, ...(intent.pane ? { pane: intent.pane } : {}) };
          journal.tabs.push(entry); journal.intents = journal.intents!.filter(i => i !== intent); await save();
          if (entry.failure) throw new HerdrError('terminal-not-fresh', 'Cutover must use a fresh terminal; a retired address can still have a cached note task');
        }
        try {
          const result = await ports.verifyOwner(target, entry.placement, options.signal);
          if (result.sessionId !== target.sessionId || result.sessionFile !== target.file || result.cwd !== target.cwd) throw new HerdrError('session-owner-mismatch', 'New tab did not publish the exact session ID, file and cwd');
          entry.result = result; entry.failure = null; await save();
          if (entry.pane) await finishMove(entry);
          const snapshot = await ports.layoutSnapshot(); const tab = snapshot.spaces.flatMap(s => s.tabs).find(t => t.id === entry!.placement.tab);
          if (tab?.name !== entry.tabName) { const reply = await ports.app.command('tab.rename', { id: entry.placement.tab, name: entry.tabName ?? target.name ?? target.sessionId }); if (reply.error) throw new HerdrError(reply.error.code, reply.error.message); }
          return result;
        } catch (error) { entry.failure = error instanceof Error ? error.message.slice(0, 200) : 'Launch verification failed'; await save(); throw error; }
      },
    });
    // Focus only after all owners are verified, once. An unchanged retry performs no writes or focus changes.
    const active = journal.tabs.filter(entry => !entry.manuallyClosed);
    if (!journal.focused && active.length) {
      const first = active.reduce((a, b) => a.target.spaceOrder < b.target.spaceOrder ? a : b);
      const reply = await ports.app.command('space.select', { id: first.placement.space }); if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
      journal.focused = true; await save();
    }
    if (unplaced.length) throw new HerdrError('running-session-unplaced', unplaced.map(runningSessionUnplacedNotice).join('\n'), { sessions: unplaced });
    const stopped = active.flatMap(entry => manual.notRunning.has(entry) ? [{ terminal: entry.placement.terminal, sessionId: entry.target.sessionId }] : []);
    return { launched: cutover.launched, tabs: active.sort((a, b) => a.target.spaceOrder - b.target.spaceOrder || a.target.sessionOrder - b.target.sessionOrder).map(t => t.placement), ...(conflicts.length ? { conflicts } : {}), ...(stopped.length ? { stopped } : {}) };
  }, { timeoutMs: 1000 }).catch(error => {
    if (error instanceof HerdrError && error.code === 'lock-occupied') throw new HerdrError('setup-occupied', 'Another cutover owns the setup lock');
    throw error;
  });
}
