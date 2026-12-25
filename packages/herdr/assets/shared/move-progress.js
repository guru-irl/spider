// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { cleanDisplayName } from './feed.js';

export const MOVE_DISPLAYS_KEY = 'spider.move-displays';
export const MOVE_POPUPS_KEY = 'spider.move-popups';
const MOVE_MODEL_KEY = 'spider.move-model';
const LEFTOVER_HOMES_KEY = 'spider.leftover-homes';
// Refresh a live hint before the pane header's 15 s age limit.
const HOME_REFRESH_MS = 5000;
const STALE_MS = 10_000;
const ARRIVAL_MS = 6_000;
const MAX_SESSIONS = 64;
const MAX_RETIRED_REQUESTS = 256;
const ACCENT = '#82aaff';
const phases = { preparing: 'Preparing', stopping: 'Stopping', copying: 'Copying', starting: 'Starting' };
const openingPi = destination => `Opening pi on ${destination}`;
const stepCopy = {
  'mark-moving': () => 'Marking the session as moving',
  'commit-home': () => 'Saving the new session location',
  'start-destination': openingPi,
  confirm: openingPi,
};
const checkLocation = 'Check the session location.';
const beforeOpening = 'Check the session location before opening pi.';
const unknown = ['The move outcome could not be verified.', beforeOpening];

// Only the reason code selects this copy. Never show a hub error.
const reasonCopy = {
  'presentation-failed': ({ platform }) => [null, `Couldn't open it in this tab. Press ${platform === 'macos' ? 'Cmd-P' : 'Ctrl-P'} and choose the session to open it.`],
  'invalid-arguments': () => ['This move request is invalid.', 'Choose the session and destination again.'],
  'mac-required': () => ['This move must start on the Mac hub.', 'Open the session menu there.'],
  'replication-disabled': () => ['Session moves are turned off.', 'Enable roaming on the Mac hub, then try again.'],
  'session-not-found': () => ['The session could not be found.', 'Reopen the session list.'],
  'ambiguous-session': () => ['More than one session matches.', 'Choose the exact session.'],
  'machine-not-found': ({ destinationLabel: d }) => [`${d} could not be found.`, 'Choose a destination again.'],
  'machine-revoked': () => ['A machine involved in this move is no longer allowed.', 'Check the session location before choosing a destination.'],
  'destination-not-provisioned': ({ destinationLabel: d }) => [`${d} is not set up for moves.`, 'Finish setup or choose another destination.'],
  'home-unavailable': () => ['The current session location could not be verified.', 'Check the session location before retrying.'],
  'home-conflict': () => ['The session location changed.', 'Reopen the session menu.'],
  'move-in-progress': () => ['A move for this session is already in progress.', 'Follow that move rather than starting another.'],
  'session-busy': () => ['The session has work in progress.', 'Wait for it to finish, then try again.'],
  'source-unreachable': ({ sourceLabel: s }) => [`Cannot reach ${s}.`, 'Reconnect it and check the session location.'],
  'destination-unreachable': ({ destinationLabel: d }) => [`Cannot reach ${d}.`, 'Reconnect it and check the session location.'],
  'repo-unmapped': ({ destinationLabel: d }) => [`The project is not set up on ${d}.`, 'Set it up or choose a destination with the project.'],
  'unsupported-workspace': () => ['This workspace cannot be moved.', 'Keep working where the session is available.'],
  'destination-dirty': ({ destinationLabel: d }) => [`${d} has uncommitted changes.`, 'Save them before retrying.'],
  'confirmation-required': () => ['This move needs confirmation.', 'Review the move prompt before continuing.'],
  'destination-copy-missing': ({ destinationLabel: d }) => [`The saved session could not be found on ${d}.`, 'Check the session location before retrying.'],
  'stop-timeout': stopPending,
  'stop-pending': stopPending,
  'stop-check-failed': () => ['The move could not verify that pi stopped.', 'Check the session status before retrying.'],
  'sync-failed': copyFailed,
  'transfer-failed': copyFailed,
  'install-failed': ({ destinationLabel: d }) => [`The copied session could not be set up on ${d}.`, 'Check the destination and open move details.'],
  'start-pending': ({ destinationLabel: d }) => [`pi has not confirmed startup on ${d}.`, 'Check startup there before retrying.'],
  'relay-landed': ({ sessionId, relayTarget, availability }) => {
    const safeSession = typeof sessionId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(sessionId);
    const safeTarget = typeof relayTarget === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(relayTarget);
    return [`The session is stopped on ${availability?.machineLabel ?? 'the Mac'}.`, safeSession && safeTarget
      ? `On the Mac, run spider roam relocate ${sessionId} ${relayTarget} to continue.` : checkLocation];
  },
  'journal-unavailable': () => unknown,
  'user-requested-undo': record => ['You chose to return.', afterUndo(record)],
  undone: record => ['The move was reversed.', afterUndo(record)],
  'workspace-config-changed': ({ destinationLabel: d }) => [`Project settings changed on ${d}.`, 'Review them before starting pi.'],
};
function stopPending({ sourceLabel }) {
  return [`The move could not verify that pi stopped on ${sourceLabel}.`, 'Check the session status before retrying.'];
}
function onMachine(record, machineLabel, state) {
  return record.availability?.state === state && record.availability.machineLabel === machineLabel;
}
function copyFailed(record) {
  const { sourceLabel: s, destinationLabel: d } = record;
  const next = onMachine(record, s, 'stopped') && record.recoveryActions?.includes('retry-same-route')
    ? `Retry the move. The session is stopped on ${s}.` : onMachine(record, s, 'running') ? `Continue on ${s}.` : beforeOpening;
  return [`Copy to ${d} failed.`, next];
}
function afterUndo(record) {
  const { sourceLabel: s } = record;
  return onMachine(record, s, 'stopped') ? `The session is stopped on ${s}. Start it there when ready.`
    : onMachine(record, s, 'running') ? `Continue on ${s}.` : beforeOpening;
}
function recovery(record, fallback) {
  return Object.hasOwn(reasonCopy, record.reasonCode) ? reasonCopy[record.reasonCode](record) : fallback;
}
function namedOwner(record, name) {
  if (typeof name !== 'string') return null;
  const label = cleanDisplayName(name);
  const isId = value => value === record.sessionId || value === record.requestId || value === record.moveId;
  if (isId(label.trim())) return null;
  const bounded = cleanDisplayName([...label].slice(0, 100).join('')).trim();
  return bounded && !isId(bounded) ? bounded : null;
}

function displayMove(record, name, now, platform) {
  const { state, outcome, destinationLabel: destination, sourceLabel: source } = record;
  const route = `${source} → ${destination}`;
  const elapsed = record.elapsedMs === null ? null : `${Math.floor(record.elapsedMs / 1000)} s`;
  const timed = label => elapsed ? `${label} · ${elapsed}` : label;
  const base = { requestId: record.requestId, name: name ?? 'Session', route, elapsed };
  const notice = (kind, short, mark, [title, detail]) => ({ ...base, kind, short, paneLabel: short, mark, title, detail, tooltip: `${title} ${detail}` });
  if (state === 'settled' && outcome === null) {
    if (now >= record.updatedAt + ARRIVAL_MS) return null;
    return { ...base, kind: 'already-home', elapsed: null, title: `${base.name} is already on ${destination}` };
  }
  if (outcome === 'relocated') {
    const title = timed(`${base.name} is now on ${destination}`);
    if (record.presentation?.state === 'failed') {
      const [, detail] = recovery({ reasonCode: record.presentation.reasonCode, platform }, unknown);
      return { ...notice('reopen', destination, '✓', [title, detail]), paneLabel: `Now on ${destination}`,
        arrivalMachine: destination, arrivalEpoch: record.availability?.homeEpoch, accent: ACCENT };
    }
    if (now >= record.finishedAt + ARRIVAL_MS) return null;
    if (onMachine(record, destination, 'stopped')) {
      const [title, detail] = recovery(record, ['The session is stopped.', `Start it on ${destination} when ready.`]);
      return { ...notice('arrival', timed(`Moved to ${destination} · Stopped`), '✓', [title, detail]), paneLabel: `Moved to ${destination} · Stopped` };
    }
    if (!onMachine(record, destination, 'running')) return notice('arrival', `Moved to ${destination}`, '✓', [`Moved to ${destination}.`, checkLocation]);
    const detail = record.presentation?.state === 'pending' && record.presentation.reasonCode === 'awaiting-app'
      ? 'Waiting for Herdr to show the session.' : null;
    return { ...base, kind: 'arrival', short: destination, paneLabel: `Now on ${destination}`, arrivalMachine: destination, arrivalEpoch: record.availability.homeEpoch, mark: '✓', title, ...(detail ? { detail } : {}), tooltip: detail ? `${title} ${detail}` : title, accent: ACCENT };
  }
  if (outcome === 'failed') return notice('failed', 'Move failed', 'ⓘ', recovery(record, unknown));
  if (outcome === 'undone') return notice('undone', 'Move undone', '↶', recovery(record, reasonCopy.undone(record)));
  if (state === 'interrupted') return notice('interrupted', 'Move interrupted', 'ⓘ', recovery(record, ['Move interrupted.', checkLocation]));
  if (state === 'active' && now - record.updatedAt >= STALE_MS) return notice('stale', 'Status unavailable', 'ⓘ', ['Move status unavailable.', checkLocation]);
  const short = state === 'queued' ? 'Waiting to move' : timed(phases[record.phase] ?? 'Moving');
  const checklist = Object.entries(phases).map(([phase, label]) => {
    const current = record.phase === phase, done = record.completedPhases.includes(phase) && !current;
    return { text: `${current ? '◆' : done ? '✓' : '◇'} ${label}`, current, done };
  });
  const stepDetail = state === 'active' && Object.hasOwn(stepCopy, record.step) ? stepCopy[record.step](destination) : null;
  return { ...base, kind: state, short, paneLabel: short, mark: state === 'queued' ? '◇' : '◆', accent: ACCENT,
    title: `Moving ${name ?? 'session'}`, tooltip: `${short} · ${route}`, checklist, stepDetail };
}

// The supported 0.1.18 look has fixed-pixel chrome around a flexible work body.
// Match the native toast inset and gap inside the terminal's part of that layout.
export function movePopupBounds(viewport, layout, zoom = 1) {
  const child = (node, id) => node?.children?.find(item => item.id === id && !item.hidden);
  const fixed = node => node ? Math.max(node.min ?? 0, Math.min(node.max ?? Infinity, node.size?.px ?? 0)) : 0;
  const padding = (node, axis) => Array.isArray(node?.padding) ? node.padding[axis] : node?.padding ?? 0;
  const separator = node => (node.gap ?? 0) + (node.divider?.width ?? 0);
  const work = child(layout, 'work'), body = child(work, 'work-body');
  if (!viewport || !child(body, 'main')) return null;
  const sidebar = child(layout, 'sidebar'), panel = child(body, 'panel'), tabs = child(work, 'tabs'), status = child(work, 'status');
  const x = 16 + padding(layout, 1) + padding(work, 1) + padding(body, 1);
  const y = 16 + padding(layout, 0) + padding(work, 0) + padding(body, 0);
  return {
    left: (x + (sidebar ? fixed(sidebar) + separator(layout) : 0)) * zoom,
    right: viewport.width - (x + (panel ? fixed(panel) + separator(body) : 0)) * zoom,
    top: (y + (tabs ? fixed(tabs) + separator(work) : 0)) * zoom,
    bottom: viewport.height - (y + (status ? fixed(status) + separator(work) : 0)) * zoom,
    zoom,
  };
}

const hidesRowOnDismiss = view => ['failed', 'undone', 'arrival', 'reopen'].includes(view?.kind);
const showsResult = view => hidesRowOnDismiss(view) || view?.kind === 'already-home';

/** A toast can close itself without touching a newer request for the same session. */
export function dismissMoveToast(id, shared, setShared, closeOverlay) {
  const popups = shared(MOVE_POPUPS_KEY);
  if (popups && Object.hasOwn(popups, id)) {
    delete popups[id];
    setShared(MOVE_POPUPS_KEY, Object.keys(popups).length ? popups : null);
  }
  closeOverlay(id);
}

/** The latest request owns the row and pill. Its window has its own lifetime. */
export function createMoveDisplays({ shared, setShared, openOverlay, closeOverlay, sessionStorage, getBounds, getLeftoverHomes = null, platform = () => 'macos' }) {
  // Herdr reloads a view under the same policy, but starts a fresh JS object.
  // Keep the model there in memory so overlay IDs can't survive an app restart.
  let saved = sessionStorage?.getItem(MOVE_MODEL_KEY);
  const restored = saved ? JSON.parse(saved) : {};
  const records = new Map(restored.records), results = new Map(restored.results), retired = new Set(restored.retired);
  let value = null, live = false;
  let displayStamp = JSON.stringify(shared(MOVE_DISPLAYS_KEY) ?? null);
  let popupStamp = JSON.stringify(shared(MOVE_POPUPS_KEY) ?? null);
  const publishedHomes = getLeftoverHomes ? shared(LEFTOVER_HOMES_KEY) : null;
  let homesStamp = publishedHomes == null ? null : JSON.stringify(publishedHomes.byAddress);
  let homesAt = publishedHomes?.at;
  const persist = () => {
    if (!sessionStorage) return;
    if (!records.size && !results.size && !retired.size) {
      if (saved != null) { sessionStorage.removeItem(MOVE_MODEL_KEY); saved = null; }
      return;
    }
    const next = JSON.stringify({ records: [...records], results: [...results], retired: [...retired] });
    if (saved !== next) { sessionStorage.setItem(MOVE_MODEL_KEY, next); saved = next; }
  };
  const removeOverlay = entry => {
    if (entry.popup) closeOverlay(entry.popup.id);
    entry.popup = null;
  };
  const publish = (displays, popups) => {
    const nextDisplay = JSON.stringify(displays), nextPopup = JSON.stringify(popups);
    if (nextDisplay !== displayStamp) { setShared(MOVE_DISPLAYS_KEY, displays); displayStamp = nextDisplay; }
    if (nextPopup !== popupStamp) { setShared(MOVE_POPUPS_KEY, popups); popupStamp = nextPopup; }
  };
  const publishHomes = (byAddress, now) => {
    const stamp = byAddress === null ? null : JSON.stringify(byAddress);
    const fresh = Number.isFinite(homesAt) && now >= homesAt && now - homesAt < HOME_REFRESH_MS;
    // The pane header rejects a stamp in its future, so a clock step back restamps at once.
    if (stamp === homesStamp && (stamp === null || fresh)) return;
    setShared(LEFTOVER_HOMES_KEY, stamp === null ? null : { at: now, byAddress });
    homesStamp = stamp; homesAt = stamp === null ? undefined : now;
  };
  const tickMoves = now => {
    if (!records.size && !results.size && displayStamp === 'null' && popupStamp === 'null') {
      live = false; persist(); return;
    }
    const currentPlatform = platform() ?? 'macos';
    const previousPopups = shared(MOVE_POPUPS_KEY) ?? {};
    const displays = [], completed = [], popups = [], unopened = [], occupied = [];
    live = false;
    const updatePopup = (entry, view) => {
      if (!entry.popup) return;
      if (!Object.hasOwn(previousPopups, entry.popup.id)) {
        entry.popup = null;
        entry.dismissed = true;
      } else if (!view) removeOverlay(entry);
      else {
        if (view.kind === 'reopen') entry.shownReopen = true;
        popups.push([entry.popup.id, view]);
        occupied.push(entry.popup);
      }
    };
    for (const [id, entry] of results) {
      updatePopup(entry, displayMove(entry.record, entry.name, now, currentPlatform));
      if (!entry.popup) results.delete(id);
    }
    for (const [session, entry] of records) {
      const view = displayMove(entry.record, entry.name, now, currentPlatform);
      updatePopup(entry, view);
      const inFlight = ['active', 'queued'].includes(entry.record.state);
      const dismissed = entry.dismissed && !(view?.kind === 'reopen' && !entry.shownReopen);
      if (inFlight || (!dismissed && ['arrival', 'already-home'].includes(view?.kind))) live = true;
      if (!view || view.kind === 'already-home' || dismissed && hidesRowOnDismiss(view)) {
        const homeEpoch = entry.record.availability?.homeEpoch;
        if (homeEpoch !== undefined) completed.push([session, { kind: 'completed', homeEpoch }]);
      } else displays.push([session, view]);
      if (view && !entry.popup && (!entry.shown || view.kind === 'reopen' && !entry.shownReopen)) unopened.push([entry, view]);
    }
    const bounds = unopened.length ? getBounds?.() : null;
    if (bounds) for (const [entry, view] of unopened) {
      const { record: { sessionId, requestId } } = entry;
      const { zoom } = bounds;
      const width = Math.min(336, (bounds.right - bounds.left) / zoom);
      const height = view.kind === 'already-home' ? 52 : showsResult(view) ? 96 : 152;
      const gap = 8 * zoom;
      let bottom = bounds.bottom;
      for (const popup of [...occupied].sort((a, b) => b.bottom - a.bottom)) {
        if (bottom - height * zoom >= popup.bottom + gap) break;
        bottom = Math.min(bottom, popup.top - gap);
      }
      const at = { x: bounds.right - width * zoom, y: bottom - height * zoom };
      if (width < 160 || at.y < bounds.top) continue;
      const sessionKey = `spider-move:${sessionId}`;
      // A repeated key replaces its window. Use a request suffix only if the
      // previous result is still holding the session's remembered spot.
      const key = occupied.some(popup => popup.key === sessionKey) ? `${sessionKey}:${requestId}` : sessionKey;
      const id = openOverlay({ mod: 'spider-toast', kind: 'window', frame: 'none', key, at, width, height,
        props: { moveDisplay: { sessionId, requestId, width } } });
      entry.popup = { id, key, top: at.y, bottom };
      entry.shown = true;
      if (view.kind === 'reopen') entry.shownReopen = true;
      popups.push([id, view]);
      occupied.push(entry.popup);
    }
    live ||= popups.length > 0;
    value = displays.length ? Object.fromEntries(displays) : null;
    publish(completed.length ? Object.fromEntries([...displays, ...completed]) : value,
      popups.length ? Object.fromEntries(popups) : null);
    persist();
  };
  return {
    value: () => value,
    hasLive: () => live,
    observe(moves, feeds, now = Date.now()) {
      // The decoder leaves out a missing or malformed collection. Only a
      // validated collection (including {}) is evidence a move disappeared.
      if (moves != null) {
        for (const [session, entry] of records) if (!Object.hasOwn(moves, session)) {
          removeOverlay(entry); records.delete(session);
        }
        for (const [id, entry] of results) if (!Object.hasOwn(moves, entry.record.sessionId)) {
          removeOverlay(entry); results.delete(id);
        }
        const names = new Map(feeds.map(feed => [feed.sessionId, feed.owner.name]));
        for (const [session, incoming] of Object.entries(moves)) {
          const previous = records.get(session);
          const same = previous?.record.requestId === incoming.requestId;
          if (!same && retired.has(`${session}:${incoming.requestId}`)) continue;
          // Only compare revisions within the same request.
          let record = same && incoming.revision <= previous.record.revision ? previous.record : incoming;
          if (same && record.state === 'settled' && record.outcome === 'relocated') {
            // Herdr's helper can attach a reopen receipt without a hub revision.
            // A later poll that can't read it doesn't undo a known failure.
            const presentation = previous.record.presentation ?? (record.revision === incoming.revision ? incoming.presentation : undefined);
            if (presentation && presentation !== record.presentation) record = { ...record, presentation };
          }
          if (previous && !same) {
            const id = `${session}:${previous.record.requestId}`;
            retired.add(id);
            if (retired.size > MAX_RETIRED_REQUESTS) retired.delete(retired.values().next().value);
            if (previous.popup && showsResult(displayMove(previous.record, previous.name, now, platform() ?? 'macos'))) results.set(id, previous);
            else removeOverlay(previous);
          }
          const name = namedOwner(record, names.get(session)) ?? previous?.name;
          records.set(session, { ...(same ? previous : {}), name, record });
        }
        // The feed decoder caps the live sessions. Bound detached results too.
        while (results.size > MAX_SESSIONS) {
          const id = results.keys().next().value;
          removeOverlay(results.get(id)); results.delete(id);
        }
      }
      tickMoves(now);
    },
    tick(now = Date.now()) {
      const byAddress = getLeftoverHomes?.();
      // A reloading sidebar has no model yet. Wait for it before clearing a hint.
      if (byAddress !== undefined) publishHomes(byAddress, now);
      tickMoves(now);
    },
    close() {
      for (const entry of [...records.values(), ...results.values()]) removeOverlay(entry);
      records.clear(); results.clear(); retired.clear(); value = null; live = false;
      sessionStorage?.removeItem(MOVE_MODEL_KEY);
      publish(null, null);
      if (getLeftoverHomes) publishHomes(null);
    },
  };
}

/** Keep one row per moving session and don't give an ownerless row a terminal action. */
export function selectMoveRows(list, parked, terminals, displays) {
  const byAddress = new Map(), missing = [];
  if (!displays) return { list, parked, byAddress, bySession: displays, missing };
  const terminalSessions = new Map(terminals.filter(row => row.labels?.['spider.kind'] === 'session')
    .map(row => [row.address, row.labels['spider.session']]));
  const winners = new Map();
  const sessionFor = row => row.navigation?.sessionId ?? terminalSessions.get(row.address);
  for (const row of list) {
    const session = sessionFor(row);
    if (typeof session !== 'string' || !Object.hasOwn(displays, session)) continue;
    const score = row.navigation?.action ? 3 : row.pane && !row.navigation ? 2 : row.navigation ? 1 : 0;
    if (!winners.has(session) || score > winners.get(session).score) winners.set(session, { row, score });
  }
  const visible = list.filter(row => {
    const session = sessionFor(row), winner = winners.get(session);
    if (!winner) return true;
    if (winner.row !== row) return false;
    byAddress.set(row.address, displays[session]);
    return true;
  });
  const unplaced = parked.filter(row => !winners.has(row.sessionId));
  const placed = new Set(unplaced.map(row => row.sessionId));
  for (const [session, view] of Object.entries(displays)) if (!winners.has(session) && !placed.has(session)) missing.push(view);
  return { list: visible, parked: unplaced, byAddress, bySession: displays, missing };
}
