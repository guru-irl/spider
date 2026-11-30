// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
export const MOVE_DISPLAYS_KEY = 'spider.move-displays';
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

// Only the reason code selects this copy. Never show a hub error or command.
const reasonCopy = {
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
  if (typeof name !== 'string' || name === record.sessionId || name === record.requestId || name === record.moveId) return null;
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim().slice(0, 100) || null;
}

function displayMove(record, name, now) {
  const { state, outcome, destinationLabel: destination, sourceLabel: source } = record;
  const route = `${source} → ${destination}`;
  const elapsed = record.elapsedMs === null ? null : `${Math.floor(record.elapsedMs / 1000)} s`;
  const timed = label => elapsed ? `${label} · ${elapsed}` : label;
  const base = { requestId: record.requestId, name: name ?? 'Session', route, elapsed };
  const notice = (kind, short, mark, [title, detail]) => ({ ...base, kind, short, paneLabel: short, mark, title, detail, tooltip: `${title} ${detail}` });
  if (outcome === 'relocated') {
    if (now >= record.finishedAt + ARRIVAL_MS) return null;
    if (onMachine(record, destination, 'stopped')) {
      const [title, detail] = recovery(record, ['The session is stopped.', `Start it on ${destination} when ready.`]);
      return { ...notice('arrival', timed(`Moved to ${destination} · Stopped`), '✓', [title, detail]), paneLabel: `Moved to ${destination} · Stopped` };
    }
    if (!onMachine(record, destination, 'running')) return notice('arrival', `Moved to ${destination}`, '✓', [`Moved to ${destination}.`, checkLocation]);
    const title = timed(`${name ?? 'Session'} is now on ${destination}`);
    return { ...base, kind: 'arrival', short: destination, paneLabel: `Now on ${destination}`, arrivalMachine: destination, arrivalEpoch: record.availability.homeEpoch, mark: '✓', title, tooltip: title, accent: ACCENT };
  }
  if (outcome === 'failed') return notice('failed', 'Move failed', 'ⓘ', recovery(record, unknown));
  if (outcome === 'undone') return notice('undone', 'Move undone', '↶', recovery(record, reasonCopy.undone(record)));
  if (state === 'interrupted') return notice('interrupted', 'Move interrupted', 'ⓘ', recovery(record, ['Move interrupted.', checkLocation]));
  if (now - record.updatedAt >= STALE_MS) return notice('stale', 'Status unavailable', 'ⓘ', ['Move status unavailable.', checkLocation]);
  const short = state === 'queued' ? 'Waiting to move' : timed(phases[record.phase] ?? 'Moving');
  const checklist = Object.entries(phases).map(([phase, label]) => {
    const current = record.phase === phase, done = record.completedPhases.includes(phase) && !current;
    return { text: `${current ? '◆' : done ? '✓' : '◇'} ${label}`, current, done };
  });
  const stepDetail = state === 'active' && Object.hasOwn(stepCopy, record.step) ? stepCopy[record.step](destination) : null;
  return { ...base, kind: state, short, paneLabel: short, mark: state === 'queued' ? '◇' : '◆', accent: ACCENT,
    title: `Moving ${name ?? 'session'}`, tooltip: `${short} · ${route}`, checklist, stepDetail };
}

/** One owner for move presentation and overlays. Refreshes never reopen a dismissed request. */
export function createMoveDisplays({ shared, setShared, openOverlay, closeOverlay }) {
  const records = new Map(), retired = new Set();
  let value = null, stamp = JSON.stringify(shared(MOVE_DISPLAYS_KEY) ?? null);
  const removeOverlay = entry => {
    if (entry.overlay) closeOverlay(entry.overlay);
    entry.overlay = null;
  };
  const publish = next => {
    const key = JSON.stringify(next);
    if (key !== stamp) { setShared(MOVE_DISPLAYS_KEY, next); stamp = key; }
  };
  const tick = (now = Date.now()) => {
    const displays = [], completed = [], unopened = [];
    for (const [sessionId, entry] of records) {
      const view = displayMove(entry.record, entry.name, now);
      if (!view) {
        if (entry.overlay) removeOverlay(entry);
        if (entry.record.availability?.homeEpoch !== undefined) completed.push([sessionId, { kind: 'completed', homeEpoch: entry.record.availability.homeEpoch }]);
        continue;
      }
      displays.push([sessionId, view]);
      if (!entry.opened) unopened.push([sessionId, entry]);
    }
    value = displays.length ? Object.fromEntries(displays) : null;
    publish(completed.length ? { ...value, ...Object.fromEntries(completed) } : value);
    for (const [sessionId, entry] of unopened) {
      // A regular notification is fixed-height and always expires in Herdr
      // 0.1.18. A frame-free window fits the checklist and doesn't take focus.
      entry.overlay = openOverlay({ mod: 'spider-toast', kind: 'window', frame: 'none', props: { moveDisplay: { sessionId, requestId: entry.record.requestId } } });
      entry.opened = true;
    }
  };
  return {
    value: () => value,
    observe(moves, feeds, now = Date.now()) {
      if (moves) {
        const names = new Map(feeds.map(feed => [feed.sessionId, feed.owner.name]));
        for (const [session, incoming] of Object.entries(moves)) {
          const previous = records.get(session);
          const same = previous?.record.requestId === incoming.requestId;
          if (!same && retired.has(`${session}:${incoming.requestId}`)) continue;
          // A newly selected request may have queued before the previous move's
          // last heartbeat. Only compare revisions within the same request.
          const record = same && incoming.revision <= previous.record.revision ? previous.record : incoming;
          if (previous && !same) {
            retired.add(`${session}:${previous.record.requestId}`);
            if (retired.size > MAX_RETIRED_REQUESTS) retired.delete(retired.values().next().value);
            removeOverlay(previous);
          }
          const name = namedOwner(record, names.get(session)) ?? previous?.name;
          records.delete(session);
          records.set(session, { ...(same ? previous : {}), name, record });
        }
        while (records.size > MAX_SESSIONS) {
          const key = records.keys().next().value;
          removeOverlay(records.get(key)); records.delete(key);
        }
      }
      tick(now);
    },
    tick,
    close() {
      for (const entry of records.values()) removeOverlay(entry);
      records.clear(); retired.clear(); value = null; publish(null);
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
