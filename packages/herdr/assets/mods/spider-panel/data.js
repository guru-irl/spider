// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
// This file also loads straight from the package, where the shared folder that setup copies into each
// installed mod does not exist. A test keeps this value equal to FEED_DISCONNECT_MS in assets/shared/feed.js.
export const PANEL_DISCONNECT_MS = 20_000;
export function panelSessionState(feed, now) {
  return feed.lifecycle === 'closed' ? 'closed' : now - feed.updatedAt > PANEL_DISCONNECT_MS ? 'disconnected' : 'live';
}
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const nameOf = feed => feed.owner.name || feed.sessionId;

export function relativeAge(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}
/** The shown Herdr space, from the app's spaces() list. */
export function selectedSpace(spaces) {
  const active = Array.isArray(spaces) ? spaces.find(space => space && space.active) : null;
  return active ? { id: active.id, name: active.name ?? null } : null;
}

const words = text => ({ type: 'text', text });

/** Whether a layout currently exposes this mod, respecting hidden nodes and stacks. */
export function panelIsShown(snapshot, modId) {
  const seen = new Set();
  function visit(node) {
    if (!node || typeof node !== 'object' || node.hidden || seen.has(node)) return false;
    seen.add(node);
    if (node.content?.mod === modId) return true;
    let children = Array.isArray(node.children) ? node.children.filter(child => child && !child.hidden) : [];
    if (node.type === 'stack') children = [typeof node.active === 'string' ? children.find(child => child.id === node.active) : children[0]].filter(Boolean);
    return children.some(visit);
  }
  return typeof modId === 'string' && modId.length > 0 && visit(snapshot);
}

const PANEL_PATHS = ['feedRoot', 'cliPath', 'nodePath', 'configPath'];
const absolutePath = value => typeof value === 'string' && /^(\/|[A-Za-z]:[\\/])/.test(value) && !/[\u0000-\u001f]/.test(value) && !value.split(/[\\/]/).includes('..');

/** Missing notification props preserve the default; malformed props fail closed. */
export function soundPreference(props) {
  const notifications = props?.notifications;
  if (notifications === undefined) return true;
  return notifications && typeof notifications === 'object' && !Array.isArray(notifications) && typeof notifications.sound === 'boolean' ? notifications.sound : null;
}

/**
 * Why the panel cannot start, or null when its layout props are usable. Setup
 * writes these props and doctor checks them, so the fix is the same each time.
 */
export function panelConfigProblem(props) {
  const given = props && typeof props === 'object' ? props : {};
  const missing = PANEL_PATHS.filter(key => given[key] === undefined || given[key] === null || given[key] === '');
  const invalid = PANEL_PATHS.filter(key => !missing.includes(key) && !absolutePath(given[key]));
  if (!missing.length && !invalid.length) return null;
  return {
    title: "Spider panel can't start",
    text: missing.length === PANEL_PATHS.length ? "The panel's layout entry has no spider settings." : "The panel's layout entry has paths spider can't use.",
    fix: [words('In pi, run'), { type: 'command', text: '/herdr-setup' }], then: 'Then run the doctor command it prints.',
    detail: [missing.length ? `Missing layout props: ${missing.join(', ')}.` : '', invalid.length ? `Not absolute paths in the layout props: ${invalid.join(', ')}.` : ''].filter(Boolean).join(' '),
  };
}

// What a failed action was, and why, in words.
const ACTIONS = {
  'Run view': "The run's output didn't open.", 'Notification action': "The notice's action didn't run.",
};
const CAUSES = {
  'Owner endpoint unavailable': "Its pi session isn't reachable.", 'Owner unavailable': "Its pi session isn't reachable.",
  "This computer's Herdr restarted; reopen the session": "This computer's Herdr restarted; reopen the session.",
  'Unknown notification': 'Spider no longer has that notice.', 'Action unavailable': 'The notice has no action.',
};
const SERVICE_HEALTH = new Set(['Feed watch', 'Notifications', 'Notification setup', 'Notification commands', 'Notification sound']);
const feedCount = n => n === 1 ? 'a session feed' : `${n} session feeds`;
const FEED_CODES = {
  'unsafe-feed-path': n => `Spider skipped ${feedCount(n)} that ${n === 1 ? 'is a link or a special file' : 'are links or special files'}.`,
  'feed-too-large': n => `Spider skipped ${feedCount(n)} larger than 1 MB.`,
  'Unavailable: invalid feed': n => `Spider skipped ${feedCount(n)} it couldn't parse.`,
};
const TRUNCATED = /^Snapshot truncated/;

/**
 * Action failures and missing feeds, in order of first appearance. Service
 * health belongs in doctor, not the Agents list. A failed session listing is
 * reported inside Sessions instead of as a separate problem row.
 */
export function describePanelProblems(errors, options = {}) {
  const limit = options.limit ?? 3, groups = new Map();
  let sessions = null;
  for (const error of errors) {
    const message = String(error.message ?? '');
    if (error.scope === 'sessions' && !TRUNCATED.test(message)) { sessions ??= { detail: message }; continue; }
    if (error.scope === 'feed' || TRUNCATED.test(message)) {
      const kind = TRUNCATED.test(message) ? 'truncated' : FEED_CODES[message] ? message : 'unreadable', key = `feed:${kind}`;
      // One snapshot reports each feed once, so every entry is a feed.
      const group = groups.get(key) ?? { key, count: 0, tips: [] };
      group.count++; group.tips.push(`${error.source} (${message})`);
      const n = group.count;
      group.text = kind === 'truncated' ? 'Some older sessions are hidden because their feeds exceed what the panel reads at once.'
        : kind === 'unreadable' ? `Spider couldn't read ${feedCount(n)}.` : FEED_CODES[kind](n);
      groups.set(key, group); continue;
    }
    if (SERVICE_HEALTH.has(error.source)) continue;
    const named = error.source === 'Notification action' && (/^[A-Za-z0-9._-]{1,253} was rebuilt or can't be verified$/.test(message)
      || /^Owner on [A-Za-z0-9._ -]{1,253} is unreachable$/.test(message) || message === 'Run /reload to enable session reopening') ? `${message}.` : null;
    const text = ACTIONS[error.source] ? [ACTIONS[error.source], CAUSES[message] ?? named].filter(Boolean).join(' ') : `${error.source} failed.`;
    const key = `run:${text}`;
    if (!groups.has(key)) groups.set(key, { key, text, tips: [message], command: error.command ?? null });
  }
  const all = [...groups.values()].map(group => ({ key: group.key, text: group.text, tip: [...new Set(group.tips)].join('\n'), command: group.command ?? null }));
  return { rows: all.slice(0, limit), all, more: Math.max(0, all.length - limit), sessions };
}

/** Request the feed reader's verified liveness evidence for placed owners. */
export function ownerReadOptions(panes, terminals) {
  const ownerTerminals = panes.map(pane => pane.terminal).filter(Boolean);
  const ownerPids = Object.fromEntries(terminals.filter(terminal => terminal.state === 'live' && Number.isSafeInteger(terminal.pid) && terminal.pid > 0).map(terminal => [terminal.address, terminal.pid]));
  return { ownerTerminals, ownerPids };
}

/** Join verified feed owners to their visible terminal and its space. */
function placedOwners(feeds, scope, preferred) {
  const tabs = new Map((scope?.spaces ?? []).flatMap(space => space.tabs.map(tab => [tab.id, space])));
  const placements = new Map();
  for (const pane of scope?.panes ?? []) {
    const space = tabs.get(pane.tab);
    if (pane.terminal && space && (!placements.has(pane.terminal) || space.id === preferred?.id)) placements.set(pane.terminal, space);
  }
  const terminals = new Map((scope?.terminals ?? []).filter(terminal => terminal.state === 'live' && placements.has(terminal.address)).map(terminal => [terminal.address, terminal]));
  return feeds.flatMap(feed => {
    if (!scope?.liveOwners.has(feed.sessionId)) return [];
    const owner = feed.owner.terminal;
    const address = owner.address === `${owner.coreId}/${owner.terminalId}` ? owner.terminalId : owner.address;
    const terminal = terminals.get(owner.address) ?? terminals.get(address), labels = terminal?.labels ?? {};
    if (!terminal || (labels['spider.session'] && labels['spider.session'] !== feed.sessionId)
      || (labels['spider.owner-core'] && labels['spider.owner-core'] !== owner.coreId)
      || (labels['spider.owner-terminal'] && ![owner.terminalId, owner.address].includes(labels['spider.owner-terminal']))) return [];
    return [{ feed, labels, space: placements.get(terminal.address), focusTerminal: terminal.address }];
  });
}

const DOCK_NOTIFICATIONS = { view: 'notifications', filter: 'all' }, DOCK_MACHINES = { view: 'machines' };
const dockViewKey = spaceId => `spider.dock-view/${spaceId}`;
const notificationFilter = value => value === 'all' || value === 'decisions' || value === 'status';

export function readDockSelection(spaceId, read) {
  const stored = spaceId ? read(dockViewKey(spaceId)) : null;
  if (stored?.view === 'machines') return DOCK_MACHINES;
  return stored?.view === 'notifications' && notificationFilter(stored.filter)
    ? { view: 'notifications', filter: stored.filter } : DOCK_NOTIFICATIONS;
}

/** Save only the type choice; space scope is local to the mounted panel. */
export function selectNotificationType(spaceId, filter, setShared) {
  if (spaceId && notificationFilter(filter)) setShared(dockViewKey(spaceId), { view: 'notifications', filter });
}

function findLayoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

function dockState(layout) {
  const panel = findLayoutNode(layout, 'panel'), body = findLayoutNode(panel, 'panel-body');
  return body && { hidden: Boolean(panel.hidden), child: body.active ?? body.children?.find(child => !child.hidden)?.id };
}

function pressedDockButton(dock, selection) {
  if (!dock || dock.hidden) return null;
  if (dock.child === 'reports' || (typeof dock.child === 'string' && dock.child.startsWith('ext-'))) return dock.child;
  if (dock.child !== 'spider') return null;
  return selection.view === 'notifications' ? 'all' : selection.view;
}

export function dockPressedButton(layout, selection) {
  return pressedDockButton(dockState(layout), selection);
}

/** Tabs owns per-space restoration. The rail issues commands only on a press. */
export function pressDockButton(layout, spaceId, button, { shared, setShared, run }) {
  const dock = dockState(layout);
  if (!spaceId || !dock) return;
  const previous = readDockSelection(spaceId, shared), pressed = pressedDockButton(dock, previous);
  if (pressed === button) {
    run('layout.hide', { id: 'panel' });
    return;
  }
  let child = button;
  if (button === 'all' || button === 'machines') {
    child = 'spider';
    const next = button === 'machines' ? DOCK_MACHINES : previous.view === 'notifications' ? previous : DOCK_NOTIFICATIONS;
    if (next.view !== previous.view || next.filter !== previous.filter) setShared(dockViewKey(spaceId), next);
  }
  if (dock.hidden || dock.child !== child) run('layout.select', { stack: 'panel-body', child });
  if (dock.hidden) run('layout.show', { id: 'panel' });
}

const DISMISSED_LIMIT = 512;
export const SPACE_NOTIFICATION_DISMISSED_KEY = 'spider.notifications.dismissed';

export function spaceNotificationDismissals(stored, additions = []) {
  const previous = Array.isArray(stored) ? stored.slice(-DISMISSED_LIMIT).filter(key => typeof key === 'string') : [];
  const keys = new Set(previous);
  for (const key of additions) { keys.delete(key); keys.add(key); }
  return new Set([...keys].slice(-DISMISSED_LIMIT));
}

/** Phase 4 contains no legacy notices or inferred statuses from runs. */
export function projectSpaceNotifications({ feeds, space, scope, now, read, errors, seen, dismissed, displayName }) {
  const rows = [];
  if (read !== 'ready') return { health: read, rows };
  let stale = false;
  for (const { feed, labels, space: ownerSpace, focusTerminal } of placedOwners(feeds, scope, space)) {
    if (feed.lifecycle !== 'live') continue;
    if (panelSessionState(feed, now) === 'disconnected') { stale = true; continue; }
    if (!feed.needs) continue;
    const { openDecisions, decision, status } = feed.needs, { sessionId } = feed;
    const identity = { sessionId, name: displayName ? displayName(feed.owner.name, null, feed.owner.cwd) : nameOf(feed), labels, spaceId: ownerSpace.id, spaceName: ownerSpace.name || 'Unnamed space', focusTerminal };
    if (openDecisions > 0) {
      const key = JSON.stringify(['decision', sessionId, decision?.id ?? null]);
      if (!dismissed?.has(key)) {
        rows.push({ kind: 'decisions', key, ...identity,
          action: `is waiting on ${plural(openDecisions, 'decision')}`, detail: decision?.preview ?? null, at: decision?.at ?? null });
      }
    }
    if (status) {
      const key = JSON.stringify(['status', sessionId, status.at]);
      if (!dismissed?.has(key)) {
        rows.push({ kind: 'status', key, ...identity, at: status.at,
          action: 'posted a status update', detail: status.headline, unread: status.at > (seen?.get(sessionId) ?? -1) });
      }
    }
  }
  rows.sort((a, b) => Number(a.spaceId !== space?.id) - Number(b.spaceId !== space?.id) || (b.at ?? -1) - (a.at ?? -1) || compare(a.key, b.key));
  return { health: errors.length ? 'failed' : stale ? 'stale' : 'ready', rows };
}
