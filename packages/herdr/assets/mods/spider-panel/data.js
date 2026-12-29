// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
// This file also loads straight from the package, where the shared folder that setup copies into each
// installed mod does not exist. A test keeps this value equal to FEED_DISCONNECT_MS in assets/shared/feed.js.
export const PANEL_DISCONNECT_MS = 20_000;
export function panelSessionState(feed, now) {
  return feed.lifecycle === 'closed' ? 'closed' : now - feed.updatedAt > PANEL_DISCONNECT_MS ? 'disconnected' : 'live';
}
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export function projectSpiderPanel(feeds) {
  const shared = new Map();
  for (const feed of feeds) for (const approval of feed.approvals) {
    if (approval.ownerSessionId === null) shared.set(JSON.stringify([approval.scope, approval.repoKey, approval.uuid]), approval);
  }
  const ordered = [...feeds].sort((a, b) => {
    if (!a.placement !== !b.placement) return a.placement ? -1 : 1;
    return (a.placement?.spaceOrder ?? Infinity) - (b.placement?.spaceOrder ?? Infinity)
      || compare(a.placement?.spaceId ?? '', b.placement?.spaceId ?? '') || compare(a.sessionId, b.sessionId);
  });
  const spaces = new Map();
  for (const feed of ordered) {
    const id = feed.placement?.spaceId ?? null;
    if (!spaces.has(id)) spaces.set(id, { id, name: feed.placement?.spaceName ?? null, sessionIds: [] });
    spaces.get(id).sessionIds.push(feed.sessionId);
  }
  return { sessions: ordered.map(feed => ({ id: feed.sessionId, feed })), spaces: [...spaces.values()], sharedApprovals: [...shared.values()] };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const nameOf = feed => feed.owner.name || feed.sessionId;

/** Thousands-separated whole credits; the mod runtime may lack Intl. */
export function formatCredits(value) {
  const whole = Math.round(value), sign = whole < 0 ? '-' : '';
  return sign + String(Math.abs(whole)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
export function relativeAge(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}
const pad = n => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function nextLabel(at, now) {
  if (at === null) return 'not scheduled';
  const date = new Date(at), time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return at - now < 86400000 ? `next ${time}` : `next ${MONTHS[date.getMonth()]} ${date.getDate()} ${time}`;
}

/** The shown Herdr space, from the app's spaces() list. */
export function selectedSpace(spaces) {
  const active = Array.isArray(spaces) ? spaces.find(space => space && space.active) : null;
  return active ? { id: active.id, name: active.name ?? null } : null;
}

/** One account-wide pace model from the newest reading; no bar without data. */
export function projectPace(feeds, now) {
  const readings = feeds.map(feed => feed.pace).filter(pace => pace.used !== null);
  if (!readings.length) {
    const reason = feeds.map(feed => feed.pace.unavailableReason).find(Boolean);
    return { state: 'unavailable', reason: reason ?? 'No usage data' };
  }
  const pace = readings.reduce((best, next) => (next.updatedAt ?? -1) > (best.updatedAt ?? -1) ? next : best);
  const clamp = value => Math.min(1, Math.max(0, value));
  // The dashboard's own strings when the feed has them; whole credits otherwise.
  const exact = value => value === null ? 'unavailable' : formatCredits(value);
  const labels = pace.labels ?? { month: null, usedCompact: exact(pace.used), used: exact(pace.used), projected: exact(pace.projected), budget: exact(pace.budget), remaining: exact(pace.remaining), updatedAt: null };
  const updated = pace.updatedAt === null ? null : relativeAge(now - pace.updatedAt);
  // Without a budget there is no scale: the bar draws no proportional fill.
  if (pace.budget === null || !(pace.budget > 0)) return { state: 'unscaled', used: pace.used, labels, updated };
  const span = pace.periodStart !== null && pace.periodEnd !== null && pace.periodEnd > pace.periodStart ? pace.periodEnd - pace.periodStart : null;
  return {
    state: 'ok', used: pace.used, projected: pace.projected, budget: pace.budget, labels, updated,
    usedFraction: clamp(pace.used / pace.budget),
    projectedFraction: pace.projected === null ? null : clamp(pace.projected / pace.budget),
    todayFraction: span === null ? null : clamp((now - pace.periodStart) / span),
    over: (pace.projected ?? pace.used) > pace.budget,
  };
}

const agent = (text, icon = 'session') => ({ type: 'agent', icon, text });
const words = text => ({ type: 'text', text });
/** Plain text of an item's parts, for tooltips and accessibility labels. */
export function notificationText(item) { return item.parts.map(part => part.text).join(' '); }

const approvalKey = approval => JSON.stringify([approval.scope, approval.repoKey, approval.uuid]);
/** Pending approvals the given sessions can see, once each by scope, repo and uuid. */
function pendingApprovals(feeds) {
  const ids = new Set(feeds.map(feed => feed.sessionId)), owners = new Map(), shared = new Map();
  for (const feed of feeds) for (const approval of feed.approvals) {
    const key = approvalKey(approval);
    if (approval.ownerSessionId === null) shared.set(key, approval);
    else if (ids.has(approval.ownerSessionId)) owners.set(key, approval);
  }
  return [...owners.values(), ...shared.values()];
}

const NOTICE_LIFETIME_MS = 7 * 86400000;
const urgencyOrder = { urgent: 0, attention: 1, low: 2 };
/** Intentional occurrences are global; a stale owner leaves a dismissible card. */
export function projectNotifications(feeds, now) {
  const items = new Map();
  for (const feed of [...feeds].sort((a, b) => b.updatedAt - a.updatedAt)) for (const notice of feed.notifications) {
    if (notice.kind !== 'intentional' || notice.createdAt > now || now - notice.createdAt >= NOTICE_LIFETIME_MS) continue;
    const key = `intentional:${feed.sessionId}:${notice.id}`;
    if (items.has(key)) continue;
    const sender = notice.runId ? (feed.runs.rows.find(run => run.id === notice.runId)?.name || `Run ${notice.runId.slice(0, 8)}`) : null;
    items.set(key, { kind: 'intentional', key, tokens: [key], sessionId: feed.sessionId, runId: notice.runId,
      urgency: notice.urgency, createdAt: notice.createdAt, expiresAt: notice.createdAt + NOTICE_LIFETIME_MS,
      parts: notice.source ? [words(notice.title), ...(notice.body ? [words(notice.body)] : [])]
        : [agent(nameOf(feed)), ...(sender ? [agent(sender, 'subagent')] : []), words(notice.body)], action: 'Open' });
  }
  return [...items.values()].sort((a, b) => urgencyOrder[a.urgency] - urgencyOrder[b.urgency] || b.createdAt - a.createdAt || compare(a.key, b.key));
}

/** Items with at least one token the user has not dismissed. */
export function visibleNotifications(items, dismissed) {
  return items.filter(item => item.tokens.some(token => !dismissed.has(token)));
}
export function notificationBadge(items, dismissed) {
  return visibleNotifications(items, dismissed).filter(item => item.urgency === 'attention' || item.urgency === 'urgent').length;
}

const DISMISSED_LIMIT = 512;
/** Read old string tokens and new [token, expiry] entries without losing a temporarily absent occurrence. */
export function readDismissed(value, now) {
  const entries = [];
  for (const entry of Array.isArray(value) ? value : []) {
    if (typeof entry === 'string') entries.push([entry, now + NOTICE_LIFETIME_MS]);
    else if (Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1])) entries.push([entry[0], entry[1]]);
  }
  return new Map(entries.filter(([, expiry]) => expiry > now).slice(-DISMISSED_LIMIT));
}
/** An absent feed does not erase a dismissal; expiration and the cap bound storage. */
export function pruneDismissed(dismissed, items, now = Date.now()) {
  const expiry = new Map(items.flatMap(item => item.tokens.map(token => [token, item.expiresAt])));
  const entries = [...dismissed].map(entry => Array.isArray(entry) ? entry : [entry, now + NOTICE_LIFETIME_MS]);
  return new Map(entries.filter(([token, until]) => typeof token === 'string' && Number.isFinite(until) && until > now)
    .map(([token, until]) => [token, Math.min(until, expiry.get(token) ?? until)]).filter(([, until]) => until > now).slice(-DISMISSED_LIMIT));
}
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

/** The basename of a repo key (its git common dir), for people. */
function repoName(repoKey) {
  const parts = String(repoKey).split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  return (last === '.git' ? parts[parts.length - 2] : last.replace(/\.git$/, '')) || String(repoKey);
}
/** Cards for the Memories view, from the feeds; full text comes from the CLI. */
export function projectMemoryReview(feeds) {
  return pendingApprovals(feeds).map(approval => ({ ...approval, key: approvalKey(approval),
    scopeLabel: approval.scope === 'global' ? 'Global' : approval.repoKey ? repoName(approval.repoKey) : 'Repo' }));
}

/** Recheck the rendered owner after refreshing the feed, before opening its read-only view. */
export function ledgerOpenRequest(rendered, current, liveOwners, now) {
  if (!rendered.ledger.ready || !current?.ledger.ready || !current.ipc || !liveOwners.has(current.sessionId)
    || current.sessionId !== rendered.sessionId || current.generation !== rendered.generation
    || panelSessionState(current, now) !== 'live') return null;
  const a = rendered.owner.terminal, b = current.owner.terminal;
  return a.coreId === b.coreId && a.terminalId === b.terminalId && a.address === b.address
    ? { op: 'openView', view: 'ledger' } : null;
}

function projectLedger({ ledger }) {
  return { ledger, moreActive: ledger.ready ? ledger.active - ledger.rows.length : null };
}

/** A session's own view: the active Ledger page, runs newest first, and usage. */
export function projectSessionView(feed, now) {
  const runs = [...feed.runs.rows].sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? -1 : 1))
    .map(run => ({ id: run.id, name: run.name || run.id, status: run.status, viewer: run.viewer, when: relativeAge(now - run.startedAt) }));
  const credits = feed.monthCost && feed.monthCost.credits !== null && feed.monthCost.label !== 'unavailable' ? feed.monthCost.label : 'Unavailable';
  return { id: feed.sessionId, name: nameOf(feed), state: panelSessionState(feed, now), ...projectLedger(feed),
    moreRuns: Math.max(0, feed.runs.total - feed.runs.rows.length), runs, usage: [{ label: 'Credits this month', value: credits }] };
}

/** One session row: its state glyph, compact facts and the expanded detail. */
export function projectSessionFacts(feed, now) {
  const lifecycle = panelSessionState(feed, now);
  const state = lifecycle === 'live' ? feed.status.effective ?? 'idle' : lifecycle;
  const live = feed.runs.rows.filter(run => ['running', 'queued', 'paused', 'waiting'].includes(run.status)).length;
  const { ledger } = feed;
  // Icon and count pairs in the row; the label is the tooltip.
  const facts = [live ? { kind: 'live', count: live, label: `${plural(live, 'live subagent')}` } : null,
    ledger.ready && ledger.active ? { kind: 'ledger', count: ledger.active, label: plural(ledger.active, 'active workstream') } : null].filter(Boolean);
  return {
    id: feed.sessionId, name: nameOf(feed), state, live, facts,
    // The dashboard's label for this session's credits this month; absent in older feeds.
    cost: feed.monthCost ? feed.monthCost.label : null,
    ...projectLedger(feed),
    triggers: feed.triggers.map(trigger => ({ name: trigger.name, next: nextLabel(trigger.nextAt, now) })),
  };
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

const shellWord = value => /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${String(value).replace(/'/g, `'\\''`)}'`;
/** The doctor command for this installation, quoted for a POSIX shell. */
export function doctorCommand(config) {
  return [config.nodePath, config.cliPath, 'doctor', '--config', config.configPath].map(shellWord).join(' ');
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

const FEED_SOURCES = { jobs: "Spider can't read this session's commands.", placement: "Spider can't tell which space this session is in." };
/** A session feed's own error, as a sentence. */
export function describeFeedError(error) {
  return FEED_SOURCES[error.source] ?? (/[.!?]$/.test(error.message) ? error.message : `${error.message}.`);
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

export const SPACE_NOTIFICATION_DISMISSED_KEY = 'spider.notifications.dismissed';

export function spaceNotificationDismissals(stored, additions = []) {
  const previous = Array.isArray(stored) ? stored.slice(-DISMISSED_LIMIT).filter(key => typeof key === 'string') : [];
  const keys = new Set(previous);
  for (const key of additions) { keys.delete(key); keys.add(key); }
  return new Set([...keys].slice(-DISMISSED_LIMIT));
}

/** Phase 4 contains no legacy notices or inferred statuses from runs. */
export function projectSpaceNotifications({ feeds, space, scope, now, read, errors, seen, dismissed, displayName }) {
  const rows = [], counts = { all: 0, decisions: 0, status: 0 };
  if (read !== 'ready') return { health: read, rows, counts };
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
        counts.decisions += openDecisions;
      }
    }
    if (status) {
      const key = JSON.stringify(['status', sessionId, status.at]);
      if (!dismissed?.has(key)) {
        rows.push({ kind: 'status', key, ...identity, at: status.at,
          action: 'posted a status update', detail: status.headline, unread: status.at > (seen?.get(sessionId) ?? -1) });
        counts.status++;
      }
    }
  }
  rows.sort((a, b) => Number(a.spaceId !== space?.id) - Number(b.spaceId !== space?.id) || (b.at ?? -1) - (a.at ?? -1) || compare(a.key, b.key));
  counts.all = rows.length;
  return { health: errors.length ? 'failed' : stale ? 'stale' : 'ready', rows, counts };
}

/** The panel for the shown space; missing or unverified owners stay hidden. */
export function projectSpacePanel(feeds, space, now, extra = {}) {
  const scope = extra.scope && { ...extra.scope, spaces: extra.scope.spaces.filter(item => item.id === space?.id) };
  const mine = placedOwners(projectSpiderPanel(feeds).sessions.map(row => row.feed), scope).map(({ feed }) => feed);
  const pace = projectPace(feeds, now);
  const notifications = visibleNotifications(projectNotifications(mine, now), extra.dismissed ?? new Map());
  return { space, pace, notifications, sessions: mine.map(feed => ({ ...projectSessionFacts(feed, now), feed })) };
}
