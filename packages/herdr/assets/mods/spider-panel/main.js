// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { View, div, svg } from 'gpui-kit';
import { v_flex, h_flex, Button, TextView } from 'gpui-base';
import * as gpuiBase from 'gpui-base';
import { exec, run, theme, watchFolder, panes, spaces, shared, setShared, props } from 'herdr';
import * as herdr from 'herdr';
import { FEED_REFRESH_MS, agentDisplayName, createFeedLoad, createFeedReader, panelIpcArgv, parseSessionIpcReply, requestPaneService } from './shared/feed.js';
import { panelSessionState, projectSpacePanel, projectNotifications, pruneDismissed, readDismissed, notificationBadge, panelIsShown, projectMemoryReview, ledgerOpenRequest, projectSessionView, selectedSpace, notificationText, panelConfigProblem, soundPreference, describePanelProblems, describeFeedError, doctorCommand, projectSpaceNotifications, readDockSelection, relativeAge, ownerReadOptions, SPACE_NOTIFICATION_DISMISSED_KEY, spaceNotificationDismissals } from './data.js';
/* spider-look:panel-snapshot-index-import */import { projectNavigation, indexPaneNavigation } from './shared/navigation.js';
/* spider-look:panel-b-imports */import { describeOpenFailure } from './shared/open-failure.js';
import { FEED_DISCONNECT_MS } from './shared/feed.js';
import { indexPaneNavigation as validatePaneSnapshot } from './shared/navigation.js';
import { createPaneServiceState, disableUnavailableRemoteActions } from './shared/pane-service-state.js';
import { italicName } from './shared/italic.js';
import { identityPill } from './shared/look.js';
import { createDecisionToasts, observeNotificationSounds, soundNotifications } from './sound.js';

// Neutral chrome: colour only marks failure (danger) and needs-you (amber).
const HAIRLINE = '#2f2f32', RAIL = '#3a3a3d', TRACK = '#242426', HATCH = '#55555a', TODAY = '#8a8a8e', INK = '#e6e6e8', DANGER = '#ff6b6b', AMBER = '#f2c063';
const PILL = '#ffffff0d', CODE = '#ffffff12', POPOVER = '#1c1c1e', CARD_BORDER = '#58585b';
// Herdr has no robot or bell icon; spider ships them with its agents mod.
const OWN_ICONS = 'mods/spider-agents';
const PANEL_TICK_MS = 2000;
const MACHINES_POLL_MS = 10000;
const MACHINE_OK = '#4fc27a', MACHINE_BAD = '#e0a33a', MACHINE_UNKNOWN = '#6e6e72', MACHINE_MUTED = '#8e8e92', MACHINE_LABEL = '#b4b4b5';
const NOTIFICATION_ICONS = 'mods/spider-rail/icons';
const NOTIFICATION_TITLE = { all: 'Notifications', decisions: 'Notifications · Decisions', status: 'Notifications · Status updates' };
const NOTIFICATION_EMPTY = { all: 'No notifications.', decisions: 'No open decisions.', status: 'No status updates.' };
const NOTIFICATION_ROW_HEIGHT = 64, NOTIFICATION_TIP_HEIGHT = 40;
const NOTIFICATION_HEALTH = { pending: 'Loading notifications…', stale: 'Some notification feeds are stale.', failed: 'Notifications are unavailable.' };
const STATUS_SEEN_KEY = 'spider.notifications.statusSeen';
const STATUS_SEEN_LIMIT = 512;
const activeSpace = () => spaces().find(space => space.active) ?? null;
const activationKey = event => {
  const key = event?.keystroke?.key ?? event?.key;
  return key === 'enter' || key === 'space';
};

// The CLI reply is external data. Keep the same count and text limits as the collector.
function parseMachines(text) {
  const value = JSON.parse(text), object = x => x && typeof x === 'object' && !Array.isArray(x);
  if (!object(value) || value.version !== 1 || !Array.isArray(value.machines) || !Array.isArray(value.releases) || !Array.isArray(value.errors)) throw new Error('Invalid machine status reply');
  const clean = x => x.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 200);
  const errors = value.errors.slice(0, 64).filter(x => typeof x === 'string').map(clean);
  const release = x => object(x) && typeof x.id === 'string' && x.id.length > 0 && typeof x.label === 'string' && x.label.length > 0 && (typeof x.newest === 'boolean' || x.newest === null)
    ? { id: clean(x.id), label: clean(x.label), newest: x.newest } : null;
  const machines = [];
  for (const x of value.machines.slice(0, 64)) {
    if (!object(x) || typeof x.name !== 'string' || !x.name || x.name.length > 200 || /[\x00-\x20\x7f]/.test(x.name) || x.name.startsWith('-') || !['connected', 'unreachable', 'unknown'].includes(x.state) || !['up', 'down', 'direct', 'via', 'unknown'].includes(x.tunnel) || (x.release !== null && !release(x.release))) {
      if (errors.length < 64) errors.push('Malformed machine status entry');
      continue;
    }
    machines.push({ name: clean(x.name), state: x.state, tunnel: x.tunnel, release: x.release === null ? null : release(x.release), local: x.local === true,
      ...(typeof x.reason === 'string' ? { reason: clean(x.reason) } : {}), ...(typeof x.herdrVersion === 'string' ? { herdrVersion: clean(x.herdrVersion) } : {}),
      ...(typeof x.sinceMs === 'number' && Number.isFinite(x.sinceMs) && x.sinceMs >= 0 ? { sinceMs: x.sinceMs } : {}) });
  }
  const releases = [];
  for (const x of value.releases.slice(0, 64)) {
    const item = release(x);
    if (item && Number.isSafeInteger(x.count) && x.count > 0 && x.count <= 64) releases.push({ ...item, count: x.count });
    else if (errors.length < 64) errors.push('Malformed release entry');
  }
  if (value.machines.length > 64 && errors.length < 64) errors.push('Machine list truncated');
  if (!machines.length && errors.length) throw new Error(errors[0]);
  return { machines, releases, errors, receivedAt: Date.now() };
}
function machineAge(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export default class SpiderPanel extends View {
  // Herdr passes {} to init; the layout's props come only from props().
  init(_props, cx) {
    const config = props();
    this.config = config; this.feeds = []; this.liveOwners = new Set(); this.errors = []; this.expanded = new Set(); this.pendingActions = new Set(); this.closed = false;
    this.coreId = ''; this.machineIds = new Map();
    this.notificationRead = 'pending'; this.notificationErrors = [];
    // What the body shows: the home list, the Memories view, or one session's view.
    this.view = { kind: 'home' };
    this.handle = cx.focus_handle();
    // A panel without usable paths starts nothing; render() explains how to fix it.
    this.configProblem = panelConfigProblem(config);
    if (this.configProblem || herdr.checking?.()) return;
    this.notificationScroll = gpuiBase.ScrollHandle?.new?.() ?? null;
    this.soundMountedAt = Date.now(); this.soundObserved = false; this.soundWasHidden = false; this.soundSnapshotReady = false;
/* spider-look:panel-b-start-snapshot */    this.reader = createFeedReader(config, { exec, fetch: (url, options) => fetch(url, options), timer: cx.timer });
    this.feedLoad = createFeedLoad(() => this.reader?.reset?.());
    this.paneService = createPaneServiceState(config, { exec, timer: cx.timer, request: requestPaneService, index: validatePaneSnapshot,
      refreshMs: FEED_REFRESH_MS, staleMs: FEED_DISCONNECT_MS, changed: () => { if (!this.closed) cx.notify(); } });
    void this.paneService.refresh();
    void this.discoverPaneCore(cx);
    this.dismissKey = `spider.dismissed/${config.modId}`;
    try { this.dismissed = readDismissed(shared(this.dismissKey), Date.now()); }
    catch { this.dismissed = new Map(); }
    this.savedDismissed = JSON.stringify([...this.dismissed]);
    this.actions ||= {
      openRun: async (feed,runId) => (await this.ipc(feed,{op:'openRun',runId})).viewer,
    };
/* spider-look:panel-b-tick-snapshot */    this.timer = cx.timer.every(PANEL_TICK_MS, cx => {
      if (this.closed) return;
      void this.paneService.refresh();
      void this.discoverPaneCore(cx);
      // Leave one clock tick of slack before the heartbeat refresh deadline.
      const refreshDue = Date.now() - this.reloadAt >= FEED_REFRESH_MS - PANEL_TICK_MS;
      if ((this.pendingReload || refreshDue) && (!this.reloading || this.feedLoad.ready()) && Date.now() - this.reloadAt >= 1000) {
        this.pendingReload = false;
        cx.spawn(async next => { if (this.watchFailed) this.startWatch(next); await this.initializeFeed(next); });
      }
      // Session states, the shown space and the minute (for relative ages) decide a redraw.
      let space = null; try { space = selectedSpace(spaces())?.id ?? null; } catch { space = null; }
      const state = [...this.feeds.map(feed => panelSessionState(feed, Date.now())), space, Math.floor(Date.now() / 60000)].join(',');
      if (state !== this.clockState) { this.clockState = state; cx.notify(); }
      this.syncMachines(cx);
      this.syncDismissed(); this.syncSoundProblem(cx); this.updateBadge(); this.observeSounds(cx);
      if (config.rail) this.markVisibleStatuses();
    });
    cx.spawn(next => this.initializeFeed(next));
  }
  async initializeFeed(cx) {
    const load = this.reload(cx);
    await load;
    if (this.closed || this.latestReload !== load || this.feedMonitoring) return;
    this.feedMonitoring = true;
    try {
      this.startWatch(cx);
      this.startCommands(cx);
      // A second snapshot closes the gap between the first read and arming the watch.
      await this.reload(cx);
    } catch (error) { this.unavailable('Feed watch', error.message, cx); }
  }
  startCommands(cx) {
    if (typeof herdr.nextCommand !== 'function' || this.closed) return;
    this.refreshTask = cx.spawn(async current => {
      try { while (!this.closed) {
        const command = await herdr.nextCommand(); if (this.closed) return;
        if (command === 'refresh') {
          await this.reload(current);
          try { await this.refreshIdentity(current, null); } catch { /* Actions verify identity before dispatch. */ }
        }
      } } catch { /* Closing the panel ends its command stream. */ }
    });
  }
  startWatch(cx) {
    if (this.closed || this.watching) return;
    this.watching = true; this.watchFailed = false;
    this.watchTask = cx.spawn(async cx => {
      try {
        let next = watchFolder(this.config.feedRoot + '/sessions'); this.watch = next; next.catch(() => {});
        while (!this.closed) {
          await next; next.cancel?.(); if (this.watch === next) this.watch = null;
          if (this.closed) break;
          next = watchFolder(this.config.feedRoot + '/sessions'); this.watch = next; next.catch(() => {});
          if (Date.now() - this.reloadAt >= 1000 && (!this.reloading || this.feedLoad.ready())) await this.reload(cx);
          else this.pendingReload = true;
        }
      } catch (error) { this.watchFailed = true; this.unavailable('Feed watch', error.message, cx); }
      finally { this.watch?.cancel?.(); this.watch = null; this.watching = false; }
    });
  }
  async close() {
    if (this.closed) return;
/* spider-look:panel-b-close-snapshot */    this.closed = true; this.feedLoad?.cancel(); this.paneService?.close(); this.timer?.cancel(); this.stopMachines(); this.watch?.cancel?.(); this.watchTask?.cancel(); this.refreshTask?.cancel?.();
    if (this.lastBadge && typeof herdr.setBadge === 'function') {
      try { herdr.setBadge(null); setShared('spider.notifications.badgeGeneration', Math.random()); } catch { /* Unsupported platforms ignore badges. */ }
    }
    this.notificationScroll?.release?.();
    await this.reader?.close();
  }
  machinesShown() {
    if (this.closed || !this.config?.rail || this.configProblem || herdr.checking?.() || herdr.window?.()?.visible === false) return false;
    try { return panelIsShown(herdr.layout(), this.config.modId) && readDockSelection(activeSpace()?.id ?? null, shared).view === 'machines'; }
    catch { return false; }
  }
  stopMachines() {
    if (!this.machinesTimer) return;
    this.machinesTimer.cancel(); this.machinesTimer = null; this.machinesGeneration = (this.machinesGeneration ?? 0) + 1;
  }
  syncMachines(cx) {
    if (!this.machinesShown()) { this.stopMachines(); return; }
    if (this.machinesTimer) return;
    this.machinesGeneration = (this.machinesGeneration ?? 0) + 1;
    this.machinesTimer = cx.timer.every(MACHINES_POLL_MS, current => {
      if (!this.machinesShown()) { this.stopMachines(); return; }
      this.pollMachines(current);
    });
    this.pollMachines(cx);
  }
  pollMachines(cx) {
    if (this.machinesBusy || !this.machinesShown()) return;
    this.machinesBusy = true;
    const generation = this.machinesGeneration;
    cx.spawn(async current => {
      try {
        const result = await exec(this.config.nodePath, [this.config.cliPath, 'machines', '--json'], { timeout: 5000 });
        if (result.code !== 0) throw new Error(String(result.stderr || 'Machine status command failed').trim().slice(0, 200));
        const snapshot = parseMachines(result.stdout);
        if (this.machinesShown() && generation === this.machinesGeneration) { this.machineSnapshot = snapshot; this.machineError = null; }
      } catch (error) {
        if (this.machinesShown() && generation === this.machinesGeneration) { this.machineSnapshot = null; this.machineError = String(error?.message ?? error).slice(0, 200); }
      } finally {
        this.machinesBusy = false;
        if (!this.closed && this.machinesShown()) {
          if (generation !== this.machinesGeneration) this.pollMachines(current);
          else current.notify();
        }
      }
    });
  }
  machinesView(root, close, now) {
    const snapshot = this.machineSnapshot, machines = snapshot?.machines ?? [], count = machines.filter(row => row.state === 'connected').length;
    const header = h_flex().id('machines-header').flex_none().px(14).pt(12).pb(8).gap(8).items_center().border_b(1).border_color('#2c2c30')
      .font_family(this.mono()).text_size(11).text_color(MACHINE_LABEL)
      .child(h_flex().id('machines-title').flex_1().font_bold().gap(0.88).children([... 'MACHINES'].map(letter => div().child(letter))))
      .when(Boolean(snapshot), el => el.child(div().child(`${count} of ${machines.length} connected`))).child(close);
    const list = v_flex().id('machines-list').flex_1().min_h(0).overflow_y_scrollbar();
    if (this.machineError) list.child(div().id('machines-error').px(14).py(10).font_family(this.mono()).text_size(11).text_color(MACHINE_LABEL)
      .tooltip(this.machineError).child('Machine status is unavailable'));
    else if (snapshot) list.children(machines.map((row, i) => {
      const color = row.state === 'connected' ? MACHINE_OK : row.state === 'unreachable' ? MACHINE_BAD : MACHINE_UNKNOWN;
      const old = row.release?.newest === false;
      const tunnel = row.local ? 'local' : ({ up: 'tunnel up', down: 'tunnel down', direct: 'direct', via: 'via command', unknown: 'unknown' })[row.tunnel];
      return v_flex().id(`machine-${i}`).w_full().px(14).py(8).border_b(1).border_color('#222226').hover(el => el.bg('#ffffff12'))
        .child(h_flex().w_full().gap(8).items_center().text_size(13)
          .child(div().id(`machine-dot-${i}`).size(7).flex_none().bg(color))
          .child(div().flex_1().min_w(0).truncate().tooltip(row.name).child(row.name))
          .child(div().id(`machine-release-${i}`).flex_none().px(6).py(1).border(1).border_color(old ? MACHINE_BAD : CARD_BORDER)
            .text_size(10).text_color(old ? MACHINE_BAD : MACHINE_LABEL).child(row.release?.label ?? 'none')))
        .child(h_flex().ml(15).mt(3).min_w(0).text_size(11).text_color(MACHINE_MUTED)
          .child(div().text_color(row.tunnel === 'down' && !row.local ? MACHINE_BAD : MACHINE_MUTED).child(tunnel))
          .when(Boolean(row.herdrVersion), el => el.child(div().child(` · Herdr ${row.herdrVersion}`)))
          .when(row.sinceMs !== undefined, el => el.child(div().child(` · for ${machineAge(row.sinceMs + Math.max(0, now - snapshot.receivedAt))}`))))
        .when(Boolean(row.reason), el => el.child(div().id(`machine-reason-${i}`).ml(15).mt(2).min_w(0).truncate().text_size(11).text_color(row.state === 'unknown' ? MACHINE_MUTED : MACHINE_BAD).tooltip(row.reason).child(row.reason)));
    }));
    root.font_family(this.mono()).child(header).child(list);
    if (snapshot && new Set(snapshot.releases.map(release => release.id)).size > 1) root.child(h_flex().id('machines-footer').flex_none().w_full().px(14).py(10).gap(0).border_t(1).border_color('#2c2c30').text_size(11).text_color(MACHINE_MUTED)
      .children(snapshot.releases.flatMap((release, i) => [
        ...(i ? [div().child(' · ')] : []), div().text_color(MACHINE_LABEL).child(release.label || release.id),
        div().child(` ${release.count} machine${release.count === 1 ? '' : 's'}${machines.some(row => row.local && row.release?.id === release.id) && !machines.some(row => !row.local && row.release?.id === release.id) ? ' (this machine)' : ''}${release.newest === false ? ' (older)' : ''}`),
      ])));
    return root;
  }
  /** Hide one notification occurrence; saved in Herdr's shared state so a reload keeps it hidden. */
  dismiss(item, cx) {
    this.syncDismissed();
    for (const token of item.tokens) { this.dismissed.delete(token); this.dismissed.set(token, item.expiresAt); }
    this.dismissed = pruneDismissed(this.dismissed, projectNotifications(this.feeds, Date.now()), Date.now());
    this.saveDismissed(); this.updateBadge(); cx.notify();
  }
  syncDismissed() {
    try {
      const saved = shared(this.dismissKey), serialized = JSON.stringify(saved ?? []);
      if (serialized !== this.savedDismissed) { this.dismissed = readDismissed(saved, Date.now()); this.savedDismissed = serialized; }
    } catch { /* Keep this instance's copy when shared storage is unavailable. */ }
  }
  syncSoundProblem(cx) {
    try {
      const problem = shared('spider.notifications.soundProblem'), age = Date.now() - problem?.at;
      if (!Number.isFinite(age) || age < 0 || age >= 60000 || typeof problem.message !== 'string') return;
      const key = `${problem.at}:${problem.message}`;
      if (key === this.soundProblemSeen) return;
      this.soundProblemSeen = key;
      this.errors.push({ source: 'Notification sound', message: problem.message, updatedAt: problem.at });
      cx.notify();
    } catch { /* Shared state is optional. */ }
  }
  panelModel(now) {
    try {
      const allSpaces = spaces();
      return projectSpacePanel(this.feeds, selectedSpace(allSpaces), now, { dismissed: this.dismissed ?? new Map(),
        scope: { spaces: allSpaces, panes: panes(), terminals: herdr.terminals(), liveOwners: this.liveOwners } });
    } catch { return projectSpacePanel(this.feeds, null, now); }
  }
  updateBadge() {
    if (this.closed || herdr.checking?.() || typeof herdr.setBadge !== 'function') return;
    const count = notificationBadge(this.panelModel(Date.now()).notifications, this.dismissed), badge = count ? String(count) : null;
    let generation; try { generation = shared('spider.notifications.badgeGeneration'); } catch { generation = null; }
    if (badge !== this.lastBadge || generation !== this.badgeGeneration) {
      this.lastBadge = badge; this.badgeGeneration = generation;
      try { herdr.setBadge(badge); } catch { /* Unsupported platforms ignore badges. */ }
    }
  }
  observeSounds(cx) {
    if (this.closed || !this.soundSnapshotReady || herdr.checking?.()) return;
    try {
      const now = Date.now(); let notices = soundNotifications(this.feeds, now);
      if (!this.soundHistory) this.soundHistory = new Map(notices.map(notice => [notice.key, notice.expiresAt]));
      if (!panelIsShown(herdr.layout(), this.config.modId)) { this.soundWasHidden = true; return; }
      if (this.soundWasHidden) {
        for (const notice of notices) this.soundHistory.set(notice.key, notice.expiresAt);
        this.soundWasHidden = false;
      }
      const enabled = soundPreference(props());
      if (enabled === null && !this.errors.some(error => error.source === 'Notification sound' && error.message === 'Invalid sound setting')) this.unavailable('Notification sound', 'Invalid sound setting', cx);
      const key = 'spider.notifications.sounded', saved = shared(key);
      if (!this.soundObserved) notices = [];
      else {
        for (const [token, expiry] of this.soundHistory) if (expiry <= now) this.soundHistory.delete(token);
        notices = notices.filter(notice => !this.soundHistory.has(notice.key));
      }
      const result = observeNotificationSounds(notices, saved, enabled === true, now, this.soundMountedAt);
      if (JSON.stringify(saved) !== JSON.stringify(result.state)) setShared(key, result.state);
      this.soundObserved = true;
      const sound = result.sounds.includes('blocked') ? 'blocked' : result.sounds[0];
      if (sound) {
        try { herdr.playSound(sound); }
        catch (error) { this.unavailable('Notification sound', String(error.message), cx); }
      }
    } catch (error) { this.unavailable('Notification sound', String(error.message), cx); }
  }
  saveDismissed() {
    const tokens = [...this.dismissed];
    if (JSON.stringify(tokens) === this.savedDismissed) return;
    this.savedDismissed = JSON.stringify(tokens);
    try { setShared(this.dismissKey, tokens); } catch { /* A lost save only means the card returns after a reload. */ }
  }
  unavailable(source, message, cx, command = null) {
    if (this.closed) return;
    this.errors.push({source,message,command,updatedAt:Date.now()}); cx.notify();
  }
  async refreshIdentity(cx, feed) {
    if (!this.config?.labelContract?.labels?.ownerCore || !this.config?.labelContract?.kinds?.session || typeof herdr.hc !== 'function') throw new Error('Owner identity unavailable');
    const query = async args => {
      let timer;
      try {
        const reply = await Promise.race([herdr.hc(args), new Promise((_, reject) => { timer = cx.timer.every(5000, () => reject(new Error('Owner identity check timed out'))); })]);
        if (reply.code !== 0) throw new Error('Owner identity unavailable');
        return JSON.parse(reply.stdout);
      } finally { timer?.cancel(); }
    };
    this.coreId = ''; this.machineIds = new Map();
    const core = await query(['server', 'status', '--json']);
    if (this.closed) return;
    if (typeof core?.core?.id !== 'string' || !core.core.id) throw new Error('Owner identity unavailable');
    this.coreId = core.core.id;
    if (!feed) return;
    const address = feed.owner.terminal.address, machine = address.includes('/') ? address.slice(0, address.indexOf('/')) : null;
    if (!machine && feed.owner.terminal.coreId !== this.coreId) throw new Error("This computer's Herdr restarted; reopen the session");
    if (machine) {
      const answer = await query(['machine', 'ls', '--json']);
      const values = Array.isArray(answer?.machines) ? answer.machines : [];
      const remote = values.find(item => item.name === machine);
      if (remote && remote.state !== 'connected') throw new Error(`Owner on ${machine} is unreachable`);
      this.machineIds = new Map(values.filter(item => item.state === 'connected' && typeof item.name === 'string' && typeof item.id === 'string').map(item => [item.name, item.id]));
      const matches = [...this.machineIds].filter(([name, id]) => id === feed.owner.terminal.coreId && (!machine || name === machine));
      if (matches.length !== 1) throw new Error(`${machine ?? 'Remote machine'} was rebuilt or can't be verified`);
    }
  }
/* spider-look:panel-b-reload-coalesce */  reload(cx) {
    if (this.closed || !this.feedLoad) return Promise.resolve(false);
    if (this.reloadPromise && !this.feedLoad.ready()) { this.pendingReload = true; return this.reloadPromise; }
    const load = this.feedLoad.run(current => this.reloadFeeds(cx, current));
    const tracked = load.finally(() => { if (this.reloadPromise === tracked) this.reloadPromise = null; });
    this.latestReload = this.reloadPromise = tracked;
    return tracked;
  }
  async reloadFeeds(cx, current) {
    if (this.closed || !this.reader) return false;
    this.reloading = true; this.pendingReload = false; this.reloadAt = Date.now(); let success = false;
    try {
      const snapshot = await this.reader.read(ownerReadOptions(panes(), herdr.terminals()));
      if (this.closed || !current()) return false;
      if (typeof herdr.notify === 'function') {
        this.decisionToasts ??= createDecisionToasts({ shared, setShared, notify: herdr.notify, report: message => this.unavailable('Notifications', message, cx) });
        this.decisionToasts.observe(snapshot);
      }
      this.feeds = snapshot.feeds; this.liveOwners = snapshot.liveOwners ?? new Set(); this.soundSnapshotReady = !snapshot.errors.some(error => error.source === 'sessions');
      this.notificationRead = 'ready'; this.notificationErrors = snapshot.errors;
      this.errors = [...snapshot.errors.map(error => ({...error,scope:error.source === 'sessions' ? 'sessions' : 'feed',updatedAt:Date.now()})), ...this.runtimeErrors()];
      this.syncDismissed(); this.syncSoundProblem(cx);
      this.dismissed = pruneDismissed(this.dismissed, projectNotifications(this.feeds, Date.now()), Date.now());
      this.saveDismissed(); this.updateBadge(); this.observeSounds(cx); success = true;
    } catch (error) {
      if (this.closed || !current()) return false;
      this.notificationRead = 'failed'; this.liveOwners = new Set(); this.updateBadge();
      this.errors = [{ source: 'sessions', scope: 'sessions', message: String(error.message), updatedAt: Date.now() }, ...this.runtimeErrors()];
    }
    finally { if (current()) this.reloading = false; }
    if (!this.closed && current()) cx.notify();
    return success;
  }
  /** Keep recent runtime errors when a feed reload replaces the snapshot. */
  runtimeErrors() {
    const now = Date.now();
    return this.errors.filter(error => !error.scope && now - error.updatedAt < 60000);
  }
  async ipc(feed, request) {
    if (!feed.ipc || panelSessionState(feed, Date.now()) !== 'live') throw new Error('Owner endpoint unavailable');
    const descriptor = {version:1,sessionId:feed.sessionId,generation:feed.generation,...feed.ipc};
    const [command, ...args] = panelIpcArgv(this.config.nodePath,this.config.cliPath,descriptor,{...request,generation:feed.generation});
    const result = await exec(command,args, ['openSession', 'openRun', 'openJob'].includes(request.op) ? { timeout: 65000 } : undefined), reply = parseSessionIpcReply(result.stdout);
    if (!reply) throw new Error('Invalid IPC reply');
    if (!reply.ok) throw new Error(['openSession', 'openRun', 'openJob'].includes(request.op) ? describeOpenFailure(reply) : reply.message);
    if (result.code !== 0) throw new Error('IPC action failed');
    if (reply.op !== request.op) throw new Error('Unexpected IPC acknowledgement');
    return reply;
  }
/* spider-look:panel-b-session-actions */  async discoverPaneCore(cx) {
    if (!this.config.paneServiceConfigured || this.coreId || this.discoveringPaneCore || typeof herdr.hc !== 'function') return;
    this.discoveringPaneCore = true;
    let timer;
    try {
      const reply = await Promise.race([herdr.hc(['server', 'status', '--json']), new Promise((_, reject) => { timer = cx.timer.every(FEED_REFRESH_MS, () => reject(new Error('Owner identity check timed out'))); })]);
      const core = reply.code === 0 ? JSON.parse(reply.stdout)?.core?.id : null;
      if (!this.closed && !this.coreId && typeof core === 'string' && core) { this.coreId = core; cx.notify(); }
    } catch { /* Actions still verify identity before dispatch. */ }
    finally { this.discoveringPaneCore = false; timer?.cancel(); }
  }
  paneRemote(feed) {
    const address = feed.owner.terminal.address;
    return (address.includes('/') && (!this.coreId || !address.startsWith(this.coreId + '/'))) || Boolean(this.coreId && feed.owner.terminal.coreId !== this.coreId);
  }
  paneRemoteUnavailable(feed) { return this.paneRemote(feed) && Boolean(this.paneService?.state().unavailable); }
  async openPanelPaneTarget(feed, runId, cx) {
    if (this.paneRemoteUnavailable(feed)) throw new Error('Pane service unavailable; run doctor');
    await this.refreshIdentity(cx);
    if (!this.paneRemote(feed)) return false;
    await this.refreshIdentity(cx, feed);
    const latest = this.feeds.find(row => row.sessionId === feed.sessionId);
    if (!latest || latest.generation !== feed.generation || latest.owner.terminal.address !== feed.owner.terminal.address || latest.owner.terminal.coreId !== feed.owner.terminal.coreId) throw new Error('Owner unavailable');
    if (this.paneRemoteUnavailable(latest)) throw new Error('Pane service unavailable; run doctor');
    const target = this.navigationTargets().find(row => row.id === (runId ? `run:${feed.sessionId}:${runId}` : `session:${feed.sessionId}`));
    if (target?.action?.kind !== 'pane') throw new Error(target?.disabledReason || 'Owner unavailable');
    await requestPaneService(this.config, exec, target.action.request);
    return true;
  }
  async focusSession(feed, cx) {
    try {
      if (this.paneService?.state().configured && await this.openPanelPaneTarget(feed, null, cx)) return;
      if (panelSessionState(feed, Date.now()) === 'live') run('pane.focus', { terminal: feed.owner.terminal.address });
    } catch (error) { this.unavailable('Session focus', error.message, cx); }
  }
  /** Open a run's output in a Herdr viewer pane, or focus the one already shown. */
  async openRun(feed, row, cx) {
    try {
      if (this.paneService?.state().configured && await this.openPanelPaneTarget(feed, row.id, cx)) return;
      if (row.viewer && panes().some(pane => pane.terminal === row.viewer)) { run('pane.focus', {terminal:row.viewer}); return; }
      if (panelSessionState(feed, Date.now()) !== 'live' || !feed.ipc) throw new Error('Owner endpoint unavailable');
      const viewer = await this.actions.openRun(feed, row.id);
      if (!this.closed) run('pane.focus', {terminal:viewer});
    } catch (error) { this.unavailable('Run view', error.message, cx); }
  }
  /** Run one memory review command through spider's CLI; no pi session is involved. */
  async memoryCli(args) {
    const reply = await exec(this.config.nodePath, [this.config.cliPath, 'memory', ...args]);
    let value = null; try { value = JSON.parse(String(reply.stdout).trim().split('\n').pop()); } catch { value = null; }
    if (!value || typeof value !== 'object') throw new Error(reply.stderr?.trim() || 'Spider gave no answer.');
    if (value.ok !== true) throw new Error(typeof value.message === 'string' ? value.message : 'Spider refused the request.');
    return value;
  }
  showMemories(cx) {
    this.view = { kind: 'memories' }; this.review = { loading: true, text: new Map(), decided: new Set(), busy: new Set(), failures: new Map(), error: null };
    cx.notify();
    cx.spawn(cx => this.loadReview(cx));
  }
  async loadReview(cx) {
    const review = this.review;
    try {
      const repos = [...new Set(projectMemoryReview(this.feeds).filter(row => row.scope === 'repo' && row.repoKey).map(row => row.repoKey))];
      const reply = await this.memoryCli(['pending', ...repos.flatMap(repo => ['--repo', repo])]);
      for (const item of Array.isArray(reply.items) ? reply.items : [])
        if (item && typeof item.content === 'string') review.text.set(JSON.stringify([item.scope, item.repoKey ?? null, item.uuid]), item);
    } catch (error) { review.error = error.message; }
    review.loading = false;
    if (!this.closed && this.review === review) cx.notify();
  }
  async decide(row, op, cx) {
    const review = this.review;
    if (review.busy.has(row.key)) return;
    review.busy.add(row.key); review.failures.delete(row.key); cx.notify();
    try {
      await this.memoryCli([op, '--scope', row.scope, ...(row.scope === 'repo' ? ['--repo', row.repoKey] : []), '--uuid', row.uuid]);
      review.decided.add(row.key);
    } catch (error) { review.failures.set(row.key, error.message); }
    review.busy.delete(row.key);
    if (!this.closed && this.review === review) cx.notify();
  }
  mono() { return this.config?.fonts?.paths ?? 'CaskaydiaCove Nerd Font'; }
  muted() { const t = theme(); return t.muted ?? t.dim; }
  button(id, label, enabled, action, reason = '') {
    const t = theme();
    return Button.new(id).child(label).px(10).py(2).rounded(0).border(1).border_color(HAIRLINE).disabled(!enabled).tooltip(reason || label)
      .bg('#00000000').text_size(11.5).text_color(enabled ? t.foreground : t.dim).hover(s => s.bg(t.hover))
      .on_click((_event, cx) => { if (enabled) action(cx); });
  }
  /**
   * Agents and machines get a slim pill (small icon, monospace name, a faint
   * fill); a command reads like markdown inline code.
   */
  pill(part, id) {
    if (part.type === 'command') return div().id(id).flex_none().min_w(0).max_w(200).px(4).bg(CODE)
      .font_family(this.mono()).text_size(11.5).text_color(theme().foreground).truncate().tooltip(part.text).child(part.text);
    const icon = part.type === 'agent' ? (part.icon === 'subagent' ? `${OWN_ICONS}/bot.svg` : 'mods/spider-chrome/terminal.svg') : 'mods/spider-chrome/server.svg';
    return h_flex().id(id).h(16).px(5).gap(3).flex_none().min_w(0).max_w(170).items_center().bg(PILL)
      .font_family(this.mono()).text_size(10.5).text_color(this.muted()).tooltip(part.text)
      .child(svg(icon).size(10).flex_none())
      .child(div().min_w(0).truncate().child(part.type === 'agent' ? italicName(TextView, `panel-${id}`, part.text, this.muted()) : part.text));
  }
  // Plain phrases with word spacing: "[agent] `command` failed on [machine]".
  parts(item) {
    const t = theme();
    return item.parts.map((part, index) => part.type === 'text' ? div().min_w(0).whitespace_normal().text_color(t.foreground).child(part.text)
      : part.type === 'detail' ? div().min_w(0).truncate().text_color(t.dim).tooltip(part.text).child(part.text)
      : this.pill(part, `pill-${item.key}-${index}`));
  }
  /** The leading mark uses colour only for explicit urgency. */
  glyph(item) {
    const t = theme(), danger = t.ansi1 ?? DANGER, amber = t.blocked ?? AMBER;
    if (item.urgency === 'urgent' || item.urgency === 'attention') {
      const color = item.urgency === 'urgent' ? danger : amber;
      return div().size(14).flex_none().rounded(999).bg(color + '26').text_size(10.5).font_bold().text_color(color).flex().items_center().justify_center().tooltip('Needs you').child('!');
    }
    return svg('mods/spider-chrome/file-text.svg').size(13).flex_none().text_color(this.muted());
  }
  navigationTargets() {
    if (!this.config?.labelContract || !this.coreId) return [];
    try {
      const locations = spaces(), focus = herdr.focused?.();
      const active = locations.find(space => space.machine === null && space.id === focus?.space && space.tabs.some(tab => tab.id === focus.tab));
      const destination = active ? { space: active.id, tab: focus.tab } : null;
      const machines = (herdr.machines?.() ?? []).map(machine => ({ ...machine, ...(this.machineIds.has(machine.name) ? { coreId: this.machineIds.get(machine.name) } : {}) }));
/* spider-look:panel-b-projection */      const state = this.paneService?.state();
      return disableUnavailableRemoteActions(projectNavigation({ spaces: locations, agents: herdr.agents?.() ?? [], terminals: herdr.terminals?.() ?? [], panes: panes(), feeds: this.feeds,
        coreId: this.coreId, localMachineName: this.config.localMachineName, destination, paneSnapshot: state?.snapshot, paneServiceConfigured: state?.configured, machines, contract: this.config.labelContract, now: Date.now(),
        completedHours: this.config.retention?.completedHours ?? 24, completedRows: this.config.retention?.completedRows ?? 50 }), state?.unavailable, this.coreId);
    } catch { return []; }
  }
  notificationAction(item, model) {
    const feed = this.feeds.find(row => row.sessionId === item.sessionId);
/* spider-look:panel-b-notification-availability */    const paneUnavailable = feed && this.paneRemoteUnavailable(feed);
    const enabled = Boolean(feed && panelSessionState(feed, Date.now()) === 'live' && this.config?.labelContract && !this.pendingActions.has(item.key) && !paneUnavailable);
    return { enabled, tip: enabled ? 'Open the agent' : 'Owner unavailable', act: cx => cx.spawn(next => this.activateNotification(item, next)) };
  }
  async activateNotification(item, cx) {
    if (this.closed || this.pendingActions.has(item.key)) return;
    this.pendingActions.add(item.key); cx.notify();
    try {
      if (!await this.reload(cx) || this.closed) return;
      const current = projectNotifications(this.feeds, Date.now()).find(row => row.key === item.key);
      if (!current) return;
      const ownerFeed = this.feeds.find(row => row.sessionId === current.sessionId);
      if (!ownerFeed) return;
      await this.refreshIdentity(cx, ownerFeed);
      if (this.closed || !await this.reload(cx)) return;
      const latest = this.feeds.find(row => row.sessionId === current.sessionId);
      if (!latest || latest.generation !== ownerFeed.generation || latest.owner.terminal.coreId !== ownerFeed.owner.terminal.coreId || latest.owner.terminal.address !== ownerFeed.owner.terminal.address) return;
      const fresh = projectNotifications(this.feeds, Date.now()).find(row => row.key === current.key);
      if (!fresh || fresh.runId !== current.runId || this.dismissed.has(current.key)) return;
      const target = this.navigationTargets().find(row => row.id === (fresh.runId ? `run:${fresh.sessionId}:${fresh.runId}` : `session:${fresh.sessionId}`)), action = target?.action;
      if (!action) throw new Error(target?.disabledReason || 'Owner unavailable');
      if (action.kind === 'focus') run('pane.focus', { pane: action.pane });
      else if (action.kind === 'pane') await requestPaneService(this.config, exec, action.request);
      else if (action.kind === 'keep') run('terminal.keep', { terminal: action.terminal, place: 'tab' });
      else {
        const feed = this.feeds.find(row => row.sessionId === current.sessionId);
        if (!feed) return;
        const reply = await this.ipc(feed, action.request);
        const terminal = reply.op === 'openSession' ? reply.terminal : reply.op === 'openRun' || reply.op === 'openJob' ? reply.viewer : null;
        if (terminal && !this.closed) run('pane.focus', { terminal });
      }
    } catch (error) { this.unavailable('Notification action', error.message, cx); }
    finally { this.pendingActions.delete(item.key); if (!this.closed) cx.notify(); }
  }
  notificationRow(item, model, cx) {
    const t = theme(), action = this.notificationAction(item, model), on = Boolean(action?.enabled);
    const fire = cx => { const now = this.notificationAction(item, model); if (now?.enabled) now.act(cx); };
    // The card's body is the target; the dismiss control sits beside it, so it never runs the card's action.
    const body = h_flex().id(`need-${item.key}`).flex_1().min_w(0).py(7).pl(8).gap(10).items_center().tooltip(action.tip)
      .when(on, e => e.cursor_pointer().hover(s => s.bg(t.hover)).tab_index(0)
        .on_click((_event, cx) => fire(cx))
        .on_key_down((event, cx) => { if (activationKey(event)) fire(cx); }))
      .child(this.glyph(item))
      .child(h_flex().flex_1().min_w(0).flex_wrap().gap(5).items_center().accessibility_label(notificationText(item)).children(this.parts(item)));
    return h_flex().id(`card-${item.key}`).w_full().gap(4).items_center().text_size(12.5)
      .child(body).child(this.dismissControl(`dismiss-${item.key}`, cx => this.dismiss(item, cx)));
  }
  notificationControl(element, label, action) {
    const t = theme();
    const press = (_event, cx) => { cx.stop_propagation?.(); action(cx); };
    return element.cursor_pointer().role('button').tab_index(0).tooltip(label).accessibility_label(label)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.hover).text_color(t.foreground))
      .on_click(press).on_key_down((event, cx) => { if (activationKey(event)) press(event, cx); });
  }
  dismissControl(id, action) {
    return this.notificationControl(div().id(id).flex_none().mr(6).p(3).text_color(theme().dim), 'Dismiss', action)
      .child(svg('mods/spider-chrome/x.svg').size(11));
  }
  sessionRow(row, cx) {
    const t = theme(), feed = row.feed, mono = this.mono(), state = panelSessionState(feed, Date.now()), expanded = this.expanded.has(row.id);
    const toggle = cx => { expanded ? this.expanded.delete(row.id) : this.expanded.add(row.id); cx.notify(); };
    const FACT_ICONS = { live: `${OWN_ICONS}/bot.svg`, ledger: 'mods/spider-chrome/square.svg' };
    // The kind icon leads the row; status lives in the left sidebar. Clicking the icon focuses the session.
    const head = h_flex().id(`session-head-${row.id}`).w_full().py(8).gap(10).items_center().cursor_pointer().on_click((_event, cx) => toggle(cx))
      .child(div().id(`focus-${row.id}`).flex_none().p(2).m(-2).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
/* spider-look:panel-b-session-focus-ui */        .tooltip(this.paneRemoteUnavailable(feed) ? 'Owner unavailable' : state === 'live' ? 'Focus the session' : `${state}: owner unavailable`)
        .when(state === 'live' && !this.paneRemoteUnavailable(feed), e => e.on_click((_event, cx) => { cx.stop_propagation?.(); cx.spawn(next => this.focusSession(feed, next)); }))
        .child(svg('mods/spider-chrome/terminal.svg').size(13)))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_color(state === 'live' ? t.foreground : t.dim).tooltip(state === 'live' ? row.name : `${row.name}: ${state}`).child(italicName(TextView, `panel-session-${row.id}`, row.name, state === 'live' ? t.foreground : t.dim)))
      .child(h_flex().id(`facts-${row.id}`).flex_none().gap(8).items_center().font_family(mono).text_size(11).text_color(t.dim)
        .children(row.facts.map(fact => h_flex().gap(3).items_center().tooltip(fact.label)
          .child(svg(FACT_ICONS[fact.kind]).size(11).flex_none()).child(String(fact.count)))))
      // Credits this month, labelled by the usage dashboard: a right-aligned monospace column.
      .child(div().id(`cost-${row.id}`).flex_none().w(48).truncate().text_right().font_family(mono).text_size(12)
        .text_color(row.cost === null || row.cost === 'unavailable' ? t.dim : t.foreground)
        .tooltip(row.cost === null || row.cost === 'unavailable' ? 'Credits this month unavailable' : `Credits this month: ${row.cost}`).child(row.cost === 'unavailable' ? 'n/a' : row.cost ?? '\u2013'))
      .child(svg(`mods/spider-chrome/chevron-${expanded ? 'down' : 'right'}.svg`).size(11).flex_none().text_color(t.dim));
    const link = (id, label) => h_flex().id(id).gap(4).items_center().text_size(12).text_color(t.dim)
      .cursor_pointer().hover(s => s.text_color(t.foreground)).tab_index(0).tooltip('Show Ledger, runs and usage')
      .on_click((_event, cx) => this.showSession(row.id, cx))
      .on_key_down((event, cx) => { const key = event?.keystroke?.key ?? event?.key; if (key === 'enter' || key === 'space') this.showSession(row.id, cx); })
      .child(label).child(svg('mods/spider-chrome/chevron-right.svg').size(10));
    // The session's own items hang off a rail, like the sidebar's thread keylines.
    const detail = v_flex().ml(6).pl(14).mb(8).gap(6).border_l(1.5).border_color(RAIL)
      .child(this.ledgerPreview(row, true))
      .children(row.triggers.map(trigger => h_flex().gap(8).items_center().min_w(0)
        .child(svg('mods/spider-chrome/clock.svg').size(12).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().font_family(mono).child(trigger.name))
        .child(div().flex_none().font_family(mono).text_size(11.5).text_color(t.dim).child(trigger.next))))
      .children(feed.errors.map(error => this.problemLine(describeFeedError(error), `${error.source}: ${error.message}`)))
      .child(link(`view-${row.id}-ledger`, 'Ledger, runs and usage'));
    return v_flex().id(`session-${row.id}`).w_full().child(head).when(expanded, e => e.child(detail));
  }
  /** The month's credits as a slim pace track pinned to the panel's bottom edge. */
  paceBar(pace, cx) {
    const t = theme(), mono = this.mono(), danger = t.ansi1 ?? DANGER;
    const footer = h_flex().id('spider-pace').flex_none().w_full().h(40).px(16).gap(10).items_center().border_t(1).border_color(CARD_BORDER);
    if (pace.state === 'unavailable') return footer.child(div().text_size(12).text_color(t.dim).tooltip(pace.reason).child('Usage unavailable'));
    const pct = f => `${(f * 100).toFixed(2)}%`, scaled = pace.state === 'ok', ink = scaled && pace.over ? danger : INK;
    const month = (pace.labels.month ?? 'Month').split(' ')[0];
    const track = div().id('pace-track').relative().flex_1().h(6).bg(TRACK)
      .when(scaled && pace.projectedFraction !== null && pace.projectedFraction > pace.usedFraction, e => e.child(
        h_flex().id('pace-projection').absolute().top(0).bottom(0).left(pct(pace.usedFraction)).w(pct(pace.projectedFraction - pace.usedFraction)).gap(3).overflow_hidden()
          .children(Array.from({ length: 80 }, () => div().w(1.5).h_full().flex_none().bg(scaled && pace.over ? danger : HATCH)))))
      .when(scaled, e => e.child(div().id('pace-used').absolute().top(0).bottom(0).left(0).w(pct(pace.usedFraction)).bg(ink)))
      .when(scaled && pace.todayFraction !== null, e => e.child(div().id('pace-today').absolute().top(-2).bottom(-2).left(pct(pace.todayFraction)).w(1.5).bg(TODAY)))
      // The dashboard's ring at the current point, drawn over the slim track.
      .when(scaled, e => e.child(div().id('pace-now').absolute().top(-3).left(pct(pace.usedFraction)).ml(-6).size(12).rounded(999).border(2).border_color(ink).bg('#161618')));
    return footer.cursor_pointer()
      .on_hover((hovered, cx) => { if (this.paceOpen !== hovered) { this.paceOpen = hovered; cx.notify(); } })
      .child(div().flex_none().font_family(mono).text_size(11).text_color(t.dim).child(month))
      .child(track)
      .child(div().id('pace-amount').flex_none().font_family(mono).text_size(12).text_color(scaled && pace.over ? danger : t.foreground).child(pace.labels.usedCompact));
  }
  /** Hover details, as the dashboard's pace popover: exact values, the month, freshness and the pace state. */
  pacePopover(pace) {
    const t = theme(), mono = this.mono(), danger = t.ansi1 ?? DANGER;
    const row = (label, value) => h_flex().w_full().py(4).justify_between().items_center()
      .child(div().text_size(12).text_color(this.muted()).child(label))
      .child(div().font_family(mono).text_size(12).text_color(value === 'unavailable' ? t.dim : t.foreground).child(value));
    const scaled = pace.state === 'ok';
    return v_flex().id('pace-popover').absolute().bottom(46).left(12).right(12).p(14).gap(2).border(1).border_color(HAIRLINE).bg(POPOVER)
      .child(div().mb(6).font_family(mono).text_size(13).font_semibold().text_color(t.foreground).child(pace.labels.month ?? 'This month'))
      .child(row('Used', pace.labels.used))
      .when(scaled, e => e.child(row('Projected month end', pace.labels.projected)).child(row('Budget', pace.labels.budget)).child(row('Remaining', pace.labels.remaining)))
      .child(div().mt(8).text_size(12).text_color(scaled && pace.over ? danger : this.muted())
        .child(!scaled ? 'No budget set, so no pace' : pace.over ? 'Over pace for the budget' : 'On pace for the budget'))
      .when(Boolean(pace.labels.updatedAt || pace.updated), e => e.child(div().text_size(11.5).text_color(t.dim)
        .child(`Updated ${pace.labels.updatedAt ?? pace.updated}${pace.labels.updatedAt && pace.updated ? ` (${pace.updated})` : ''}`)));
  }
  /** One problem: a red mark and a plain sentence; the technical reason is the tooltip. */
  problemLine(text, tip, command = null, id = null) {
    const t = theme(), danger = t.ansi1 ?? DANGER;
    return h_flex().when(Boolean(id), e => e.id(id)).w_full().gap(8).items_start().text_size(12.5).tooltip(tip || text)
      .child(svg('mods/spider-chrome/x.svg').mt(3).size(11).flex_none().text_color(danger))
      .child(h_flex().flex_1().min_w(0).flex_wrap().gap(5).items_center()
        .child(div().text_color(t.foreground).child(text))
        .when(Boolean(command), e => e.child(this.pill({ type: 'command', text: command }, `${id ?? 'problem'}-command`))));
  }
  /** Runtime problems in one compact group: merged, capped, with a toggle for the rest. */
  problemsGroup(problems) {
    const t = theme(), rows = this.problemsOpen ? problems.all : problems.rows;
    return v_flex().id('spider-problems').w_full().gap(6).pb(12)
      .children(rows.map((row, index) => this.problemLine(row.text, row.tip, row.command, `problem-${index}`)))
      .when(problems.all.length > problems.rows.length, e => e.child(div().id('spider-problems-more').ml(19).text_size(12).text_color(t.dim).cursor_pointer()
        .hover(s => s.text_color(t.foreground)).tab_index(0)
        .on_click((_event, cx) => { this.problemsOpen = !this.problemsOpen; cx.notify(); })
        .child(this.problemsOpen ? 'Show fewer' : `+${problems.more} more`)));
  }
  /** The whole panel when it cannot start: what is wrong, the fix, and the technical reason. */
  configState(problem) {
    const t = theme(), danger = t.ansi1 ?? DANGER;
    return v_flex().id('spider-config').w_full().pt(24).gap(10)
      .child(div().size(28).rounded(999).bg(danger + '1f').flex().items_center().justify_center()
        .child(svg('mods/spider-chrome/x.svg').size(14).text_color(danger)))
      .child(div().text_size(14).font_medium().text_color(t.foreground).child(problem.title))
      .child(div().text_size(12.5).text_color(t.foreground).child(problem.text))
      .child(h_flex().id('spider-config-fix').w_full().flex_wrap().gap(5).items_center().text_size(12.5)
        .children(problem.fix.map((part, index) => part.type === 'command' ? this.pill(part, `config-fix-${index}`) : div().text_color(t.foreground).child(part.text))))
      .child(div().mt(-4).text_size(12.5).text_color(t.foreground).child(problem.then))
      // The technical reason, for doctor output and bug reports.
      .child(div().font_family(this.mono()).text_size(11).text_color(this.muted()).child(problem.detail));
  }
  /** The Sessions list, or why it is empty; never "No live sessions" when the feeds could not be read. */
  sessionsBody(model, problems, cx) {
    const t = theme(), doctor = () => v_flex().gap(4)
      .child(div().text_size(11.5).text_color(t.dim).child('Check the installation in a shell:'))
      .child(this.pill({ type: 'command', text: doctorCommand(this.config) }, 'spider-doctor-command'));
    const rows = model.sessions.length
      ? v_flex().w_full().children(model.sessions.map((row, index) => { const item = this.sessionRow(row, cx); return index ? item.border_t(1).border_color(CARD_BORDER) : item; }))
      : null;
    if (problems.sessions) return v_flex().w_full().gap(6)
      .child(v_flex().id('spider-sessions-unread').gap(2)
        .child(div().text_size(12.5).text_color(t.foreground).child("Spider couldn't read the session feeds, so sessions may be missing here."))
        .child(div().text_size(11.5).text_color(this.muted()).child(problems.sessions.detail)))
      .when(Boolean(rows), e => e.child(rows)).when(!rows, e => e.child(doctor()));
    if (rows) return rows;
    if (this.feeds.length) return div().text_color(t.dim).child('No sessions in this space');
    const skipped = problems.all.some(row => row.key.startsWith('feed:') && row.key !== 'feed:truncated');
    return v_flex().gap(6).child(div().text_color(t.dim).child(skipped ? "Spider couldn't read any session feed." : 'No live sessions')).child(doctor());
  }
  showSession(id, cx) { this.view = { kind: 'session', id }; cx.notify(); }
  showHome(cx) { this.view = { kind: 'home' }; this.review = null; cx.notify(); }
  /** A view's header: a back control and the title. */
  viewHeader(id, title, cx, identity = false) {
    const t = theme();
    const back = cx => this.showHome(cx);
    return h_flex().id(`${id}-header`).w_full().pb(10).gap(8).items_center()
      .child(div().id(`${id === 'session-view' ? 'session' : id}-back`).flex_none().p(3).text_color(t.dim).cursor_pointer().tab_index(0).tooltip('Back')
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_event, cx) => back(cx))
        .on_key_down((event, cx) => { const key = event?.keystroke?.key ?? event?.key; if (key === 'enter' || key === 'space') back(cx); })
        .child(svg('mods/spider-chrome/chevron-left.svg').size(12)))
      .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_medium().text_color(t.foreground).child(identity ? italicName(TextView, `panel-header-${id}`, title, t.foreground) : title));
  }
  sectionTitle(text) { return div().w_full().pt(10).pb(4).text_size(12).font_medium().text_color(this.muted()).child(text); }
  /** Pending memories with their full text, and Approve and Reject for each. */
  memoriesView(cx) {
    const t = theme(), review = this.review ?? { loading: true, text: new Map(), decided: new Set(), busy: new Set(), failures: new Map(), error: null };
    const rows = projectMemoryReview(this.feeds).filter(row => !review.decided.has(row.key));
    const view = v_flex().id('spider-memories').w_full().gap(8).child(this.viewHeader('memories', 'Memories to review', cx));
    if (review.error) view.child(this.problemLine("Spider couldn't load the memories.", review.error, null, 'memories-error'));
    if (!rows.length) return view.child(div().id('memories-empty').text_color(t.dim).child('Nothing to review'));
    return view.children(rows.map(row => {
      const full = review.text.get(row.key), busy = review.busy.has(row.key), failure = review.failures.get(row.key);
      const text = full ? full.content : row.preview;
      const origin = full ? full.origin : row.origin;
      return v_flex().id(`memory-${row.uuid}`).w_full().p(10).gap(8).border(1).border_color(CARD_BORDER)
        .child(h_flex().gap(8).items_center().text_size(11.5).text_color(this.muted())
          .child(div().flex_none().font_medium().child(row.category))
          .child(div().min_w(0).truncate().tooltip(row.scope === 'global' ? 'Global memory' : row.repoKey ?? 'Repo memory').child(row.scopeLabel))
          .when(typeof origin === 'string' && origin.length > 0, e => e.child(div().min_w(0).truncate().tooltip(`From ${origin}`).child(`From ${origin}`))))
        .child(div().id(`memory-text-${row.uuid}`).w_full().whitespace_normal().text_size(12.5).text_color(full || review.loading ? t.foreground : t.dim)
          .tooltip(full || review.loading ? text : 'Full text unavailable; showing the preview').child(text))
        .when(Boolean(failure), e => e.child(div().id(`memory-error-${row.uuid}`).text_size(12).text_color(t.ansi1 ?? DANGER).child(failure)))
        .child(h_flex().gap(6)
          .child(this.button(`approve-${row.uuid}`, 'Approve', !busy, cx => cx.spawn(cx => this.decide(row, 'approve', cx)), 'Keep this memory'))
          .child(this.button(`reject-${row.uuid}`, 'Reject', !busy, cx => cx.spawn(cx => this.decide(row, 'reject', cx)), 'Discard this memory')));
    }));
  }
  /** The status mark of a run, by state; colour only for failure. */
  runMark(status) {
    const t = theme();
    if (status === 'waiting') return div().w(12).flex_none().font_family(this.mono()).text_color(t.dim).tooltip('Waiting').child('?');
    const icon = { running: 'spinner', queued: 'clock', paused: 'clock', done: 'check', failed: 'x', cancelled: 'minus' }[status] ?? 'square';
    return svg(`mods/spider-chrome/${icon}.svg`).size(12).flex_none().text_color(status === 'failed' ? t.ansi1 ?? DANGER : t.dim).tooltip(status);
  }
  async openLedger(feed, cx) {
    const key = `ledger:${feed.sessionId}`;
    if (this.closed || this.pendingActions.has(key)) return;
    this.pendingActions.add(key);
    try {
      await this.refreshIdentity(cx, feed);
      if (this.closed || !await this.reload(cx) || this.closed) return;
      const current = this.feeds.find(value => value.sessionId === feed.sessionId);
      const request = ledgerOpenRequest(feed, current, this.liveOwners, Date.now());
      if (!request) return;
      run('pane.focus', { terminal: current.owner.terminal.address });
      await this.ipc(current, request);
    } catch (error) { this.unavailable('Ledger', error.message, cx); }
    finally { this.pendingActions.delete(key); }
  }
  ledgerPreview({ id, ledger, moreActive }, compact) {
    const t = theme(), view = v_flex().w_full().gap(4).min_w(0);
    const note = text => div().text_color(t.dim).text_size(12).whitespace_normal().child(text);
    if (!ledger.ready) return view.child(note('Ledger unavailable for this snapshot'));
    const { active, paused, ended, due, staleReport } = ledger;
    if (!compact) view.child(note(`${active} active · ${paused} paused · ${ended} ended`));
    if (!active) view.child(note('No active work'));
    for (const work of ledger.rows) {
      const title = `${work.state} · ${work.goal}`;
      const item = v_flex().id(`ledger-${id}-${work.id}`).w_full().min_w(0).py(3).gap(2);
      if (compact) item.child(div().truncate().tooltip(`${title} · Next: ${work.next} · Latest: ${work.latest}`).child(title));
      else item.child(div().whitespace_normal().child(title)).child(note(`Next: ${work.next}`)).child(note(`Latest: ${work.latest}`));
      if (work.skippedReview) item.child(note('Duplicate review skipped'));
      view.child(item);
    }
    if (moreActive) view.child(note(`+${moreActive} more active in /ledger`));
    if (due) view.child(note(`${due} due to resume`));
    if (staleReport) view.child(note('Report stale'));
    return view;
  }
  /** One session's Ledger, runs and usage, from its feed. */
  sessionView(cx) {
    const t = theme(), mono = this.mono(), feed = this.feeds.find(f => f.sessionId === this.view.id);
    const view = v_flex().id('spider-session-view').w_full();
    if (!feed) return view.child(this.viewHeader('session-view', 'Session', cx)).child(div().text_color(t.dim).child('This session is gone'));
    const model = projectSessionView(feed, Date.now()), row = (id, ...children) => h_flex().id(id).w_full().py(3).gap(8).items_center().min_w(0).children(children);
    const ledger = v_flex().id('session-view-ledger').w_full().child(this.sectionTitle('Ledger')).child(this.ledgerPreview(model, false));
    if (ledgerOpenRequest(feed, feed, this.liveOwners, Date.now())) {
      const label = 'Open Ledger in Pi';
      ledger.child(this.notificationControl(div().id('open-ledger').py(4).child(label), label, cx => cx.spawn(next => this.openLedger(feed, next))));
    }
    const runs = v_flex().id('session-view-runs').w_full().child(this.sectionTitle('Runs'))
      .children(model.runs.map(item => {
        const source = feed.runs.rows.find(r => r.id === item.id);
        return row(`session-run-${item.id}`, this.runMark(item.status), div().flex_1().min_w(0).truncate().font_family(mono).child(italicName(TextView, `panel-run-${item.id}`, item.name, t.foreground)),
          div().flex_none().font_family(mono).text_size(11.5).text_color(t.dim).child(item.when))
/* spider-look:panel-b-run-view-ui */          .px(4).mx(-4).tooltip(this.paneRemoteUnavailable(feed) ? 'Owner unavailable' : 'Open the output')
          .when(!this.paneRemoteUnavailable(feed), e => e.cursor_pointer().hover(s => s.bg(t.hover)).tab_index(0)
            .on_click((_event, cx) => cx.spawn(cx => this.openRun(feed, source, cx))));
      }))
      .when(!model.runs.length, e => e.child(div().py(3).text_color(t.dim).child('No runs')))
      .when(model.moreRuns > 0, e => e.child(div().py(3).text_size(12).text_color(t.dim).child(`${model.moreRuns} older not shown`)));
    const usage = v_flex().id('session-view-usage').w_full().child(this.sectionTitle('Usage'))
      .children(model.usage.map(fact => h_flex().w_full().py(3).justify_between().items_center()
        .child(div().text_color(this.muted()).child(fact.label))
        .child(div().font_family(mono).text_color(fact.value === 'Unavailable' ? t.dim : t.foreground).child(fact.value))));
    return view.child(this.viewHeader('session-view', model.name, cx, true)).child(ledger).child(runs).child(usage);
  }
  statusSeen() {
    const stored = shared(STATUS_SEEN_KEY);
    return new Map((Array.isArray(stored) ? stored.slice(-STATUS_SEEN_LIMIT) : []).filter(entry =>
      Array.isArray(entry) && typeof entry[0] === 'string' && Number.isSafeInteger(entry[1]) && entry[1] >= 0));
  }
  notifications(space, now, seen = this.statusSeen()) {
    return projectSpaceNotifications({ feeds: this.feeds, space, now,
      scope: { spaces: spaces(), panes: panes(), terminals: herdr.terminals(), liveOwners: this.liveOwners },
      read: this.notificationRead, errors: this.notificationErrors, seen, displayName: agentDisplayName,
      dismissed: spaceNotificationDismissals(shared(SPACE_NOTIFICATION_DISMISSED_KEY)) });
  }
  dismissSpaceNotifications(rows, cx) {
    try {
      const dismissed = spaceNotificationDismissals(shared(SPACE_NOTIFICATION_DISMISSED_KEY), rows.map(row => row.key));
      setShared(SPACE_NOTIFICATION_DISMISSED_KEY, [...dismissed]);
      cx.notify();
    } catch (error) { this.unavailable('Notification action', error.message, cx); }
  }
  markStatusesSeen(rows, seen = this.statusSeen()) {
    let changed = false;
    for (const row of rows) {
      if (row.kind !== 'status' || row.at <= (seen.get(row.sessionId) ?? -1)) continue;
      seen.delete(row.sessionId); seen.set(row.sessionId, row.at); changed = true;
    }
    if (changed) setShared(STATUS_SEEN_KEY, [...seen].slice(-STATUS_SEEN_LIMIT));
  }
  markVisibleStatuses() {
    if (herdr.window?.()?.visible === false || !panelIsShown(herdr.layout(), this.config.modId)) return;
    const space = activeSpace(), selection = readDockSelection(space?.id ?? null, shared), rendered = this.renderedNotifications;
    if (selection.view !== 'notifications' || selection.filter === 'decisions' || !this.notificationScroll || !rendered || rendered.spaceId !== space?.id || rendered.filter !== selection.filter) return;
    const seen = this.statusSeen(), rows = this.notifications(space, Date.now(), seen).rows.filter(row => selection.filter === 'all' || row.kind === selection.filter);
    if (rows.map(row => row.key).join('\n') !== rendered.keys) return;
    const top = this.notificationScroll.offset?.()?.y, height = this.notificationScroll.viewport_size?.()?.height;
    if (!Number.isFinite(top) || !Number.isFinite(height) || height <= 0) return;
    const visible = rows.filter((_row, index) => {
      const start = rendered.tipHeight + index * NOTIFICATION_ROW_HEIGHT;
      return start >= top && start + NOTIFICATION_ROW_HEIGHT <= top + height;
    });
    this.markStatusesSeen(visible, seen);
  }
  async activateSpaceNotification(row, renderedFeed, cx) {
    if (this.closed || this.pendingActions.has(row.key)) return;
    this.pendingActions.add(row.key); cx.notify();
    const matchingFeed = () => {
      const feed = this.feeds.find(value => value.sessionId === row.sessionId);
      if (!feed?.ipc || feed.generation !== renderedFeed.generation || panelSessionState(feed, Date.now()) !== 'live') return null;
      const current = feed.owner.terminal, rendered = renderedFeed.owner.terminal;
      return current.coreId === rendered.coreId && current.terminalId === rendered.terminalId && current.address === rendered.address ? feed : null;
    };
    try {
      if (!await this.reload(cx) || this.closed) return;
      const owner = matchingFeed();
      if (!owner || !this.liveOwners.has(row.sessionId)) return;
      await this.refreshIdentity(cx, owner);
      if (this.closed || !await this.reload(cx) || this.closed) return;
      const latest = matchingFeed(), now = Date.now();
      // The pane can move to another space during the identity check.
      const fresh = this.notifications(activeSpace(), now).rows.find(item => item.key === row.key);
      if (!latest || !fresh) return;
      run('pane.focus', { terminal: fresh.focusTerminal ?? latest.owner.terminal.address });
      await this.ipc(latest, { op: row.kind === 'status' ? 'openStatus' : 'openDecisions' });
      if (!this.closed && row.kind === 'status') this.markStatusesSeen([row]);
    } catch (error) { this.unavailable('Notification action', error.message, cx); }
    finally { this.pendingActions.delete(row.key); if (!this.closed) cx.notify(); }
  }
  notificationsView(root, close, space, filter, now) {
    const model = this.notifications(space, now);
    const rows = model.rows.filter(row => filter === 'all' || row.kind === filter);
    const t = theme(), muted = '#b4b4b5';
    const icon = name => svg(`${NOTIFICATION_ICONS}/${name}.svg`).size(15).flex_none();
    const tip = model.health === 'ready' ? rows.length ? null : NOTIFICATION_EMPTY[filter] : NOTIFICATION_HEALTH[model.health];
    this.renderedNotifications = { spaceId: space?.id, filter, keys: rows.map(row => row.key).join('\n'), tipHeight: tip ? NOTIFICATION_TIP_HEIGHT : 0 };
    const clear = div().id('notifications-clear').flex_none().px(5).py(3).text_size(11.5).text_color(t.dim).child('Clear all spaces')
      .when(rows.length > 0, el => this.notificationControl(el, 'Clear all spaces', cx => this.dismissSpaceNotifications(rows, cx)));
    return root
      .child(h_flex().id('notifications-header').h(32).flex_none().pl(8).pr(4).gap(8).items_center().border_b(1).border_color(CARD_BORDER)
        .child(icon('notifications')).child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().child(NOTIFICATION_TITLE[filter])).child(clear).child(close))
      .child(v_flex().id('notifications-list').flex_1().min_h(0).overflow_y_scrollbar().px(8)
        .when(Boolean(this.notificationScroll), el => el.track_scroll(this.notificationScroll))
        .when(Boolean(tip), el => el.child(div().h(NOTIFICATION_TIP_HEIGHT).flex_none().flex().items_center().text_color(muted).text_size(11.5).child(tip)))
        .children(rows.map(row => {
          const feed = this.feeds.find(value => value.sessionId === row.sessionId);
          const title = `${row.name} ${row.action}`;
          const unread = row.unread === true, pill = identityPill(row.name, t, row);
          const enabled = Boolean(feed?.ipc && panelSessionState(feed, now) === 'live' && this.config?.labelContract);
          const pending = this.pendingActions.has(row.key);
          const open = cx => cx.spawn(next => this.activateSpaceNotification(row, feed, next));
          const body = h_flex().id(`notification-body-${row.key}`).flex_1().min_w(0).py(11).gap(9).items_start()
            .tooltip(!enabled ? 'Owner unavailable' : pending ? 'Opening…' : row.kind === 'status' ? 'Open Status' : 'Open Decisions')
            .accessibility_label(unread ? `${title}, unread` : title)
            .when(enabled && !pending, el => el.cursor_pointer().role('button').tab_index(0).hover(s => s.bg(t.hover)).focus(s => s.bg(t.hover))
              .on_click((_event, cx) => open(cx))
              .on_key_down((event, cx) => { if (activationKey(event)) { cx.stop_propagation?.(); open(cx); } }))
            .child(icon(row.kind === 'decisions' ? 'balance' : 'route').mt(1).text_color(muted))
            .child(v_flex().flex_1().min_w(0).gap(3)
              .child(h_flex().min_w(0).gap(4).items_center().overflow_hidden().text_size(11.5).tooltip(title)
                .child(div().min_w(0).max_w_1_2().px(8).h(18).flex().items_center().bg(pill?.background ?? PILL)
                  .font_family(this.mono()).font_semibold()
                  .child(italicName(TextView, `notice-name-${row.key}`, row.name, pill?.text ?? t.foreground).truncate()))
                .child(div().flex_shrink_0().max_w_full().truncate().when(unread, el => el.font_semibold()).child(row.action)))
              .when(Boolean(row.detail) || row.at !== null || row.spaceId !== space?.id && Boolean(row.spaceName), el => el.child(h_flex().min_w(0).gap(8).items_center().text_color(muted)
                .child(div().flex_1().min_w(0).truncate().text_size(11.5)
                  .when(Boolean(row.detail), detail => detail.tooltip(row.detail).child(row.detail)))
                .when(row.spaceId !== space?.id && Boolean(row.spaceName), detail => detail.child(div().max_w_1_2().truncate().text_size(11).child(row.spaceName)))
                .when(row.at !== null, detail => detail.child(div().flex_none().text_size(11).child(relativeAge(now - row.at)))))));
          return h_flex().id(`notification-${row.key}`).w_full().h(NOTIFICATION_ROW_HEIGHT).flex_none().gap(4).items_center().border_b(1).border_color('#58585bb3')
            .child(body).child(this.dismissControl(`dismiss-notification-${row.key}`, cx => this.dismissSpaceNotifications([row], cx)));
        })));
  }
  render(cx) {
    const t = theme(), now = Date.now(), mono = this.mono();
    const hide = () => { this.stopMachines(); run('layout.hide', { id: 'panel' }); };
    const close = div().id('panel-close').p(4).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip('Close panel')
      .role('button').tab_index(0).accessibility_label('Close panel').focus(s => s.bg(t.hover)).on_click(hide)
      .on_key_down((event, cx) => {
        const key = event?.keystroke?.key ?? event?.key;
        if (key === 'enter' || key === 'space') { cx.stop_propagation(); hide(); }
      }).child(svg('mods/spider-chrome/x.svg').size(14));
    const root = v_flex().id('spider').relative().size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13).track_focus(this.handle);
    // Nothing else can work without the layout's paths: no bell, sessions, doctor or usage.
    if (this.configProblem) return root
      .child(h_flex().h(40).flex_none().px(16).items_center().child(div().flex_1()).child(close))
      .child(v_flex().id('spider-scroll').flex_1().min_h(0).overflow_y_scrollbar().px(16).pb(12).child(this.configState(this.configProblem)));
    let space = null; try { space = activeSpace(); } catch { space = null; }
    const selection = this.config?.rail ? readDockSelection(space?.id ?? null, shared) : null;
    this.syncMachines(cx);
    if (selection?.view === 'machines') return this.machinesView(root, close, now);
    if (selection?.view === 'notifications') return this.notificationsView(root, close, space, selection.filter, now);
    const model = this.panelModel(now);
    const count = model.notifications.length, problems = describePanelProblems(this.errors);
    const home = this.view.kind === 'home';
    return root
      .child(h_flex().h(40).flex_none().px(16).gap(6).items_center()
        .when(Boolean(selection), e => e.child(div().id('sessions-heading').text_size(12.5).font_semibold().child('Sessions')))
        .when(!selection, header => header.child(h_flex().id('spider-bell').gap(6).items_center().text_color(count ? t.foreground : t.dim).tooltip(count ? `${count} to act on` : 'Nothing to act on')
          .child(svg(`${OWN_ICONS}/bell.svg`).size(14).flex_none())
          .when(count > 0, e => e.child(div().id('spider-bell-count').font_family(mono).text_size(12).child(String(count))))))
        .child(div().flex_1())
        .child(div().id('spider-memories-open').p(4).text_color(t.dim).cursor_pointer().tab_index(0).tooltip('Review memories')
          .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_event, current) => this.showMemories(current))
          .on_key_down((event, current) => { const key = event?.keystroke?.key ?? event?.key; if (key === 'enter' || key === 'space') this.showMemories(current); })
          .child(svg('mods/spider-chrome/file-text.svg').size(14)))
        .child(close))
      .child(v_flex().id('spider-scroll').flex_1().min_h(0).overflow_y_scrollbar().px(16).pb(12)
        .when(problems.all.length > 0, e => e.child(this.problemsGroup(problems)))
        .when(this.view.kind === 'memories', e => e.child(this.memoriesView(cx)))
        .when(this.view.kind === 'session', e => e.child(this.sessionView(cx)))
        // Intentional notices retain their actions here; the rail's Notifications view never uses them.
        .when(home && count > 0, e => e.child(v_flex().id('spider-notifications').gap(6).pb(12)
          .when(Boolean(selection), group => group.child(div().text_size(12).font_medium().text_color(this.muted()).child('Intentional notices')))
          .children(model.notifications.map(item => this.notificationRow(item, model, cx)))))
        .when(home, e => e.child(v_flex().id('spider-sessions').w_full().border_t(1).border_color(CARD_BORDER).pt(12)
          .child(h_flex().w_full().pb(4).items_center().text_size(12).font_medium().text_color(this.muted())
            .child(div().flex_1().when(!selection, label => label.child('Sessions')))
            .when(model.sessions.length > 0, e => e.child(div().w(48).text_right().tooltip('Credits used this month').child('AIC')).child(div().w(21))))
          .child(this.sessionsBody(model, problems, cx)))))
      .child(this.paceBar(model.pace, cx))
      .when(Boolean(this.paceOpen) && model.pace.state !== 'unavailable', e => e.child(this.pacePopover(model.pace)));
  }
}
