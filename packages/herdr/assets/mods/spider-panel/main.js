// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { View, div, svg } from 'gpui-kit';
import { v_flex, h_flex, TextView } from 'gpui-base';
import * as gpuiBase from 'gpui-base';
import { exec, run, theme, watchFolder, panes, spaces, shared, setShared, props } from 'herdr';
import * as herdr from 'herdr';
import { FEED_REFRESH_MS, agentDisplayName, createFeedLoad, createFeedReader, panelIpcArgv, parseSessionIpcReply } from './shared/feed.js';
import { panelSessionState, panelIsShown, selectedSpace, panelConfigProblem, soundPreference, describePanelProblems, projectSpaceNotifications, readDockSelection, selectNotificationType, relativeAge, ownerReadOptions, SPACE_NOTIFICATION_DISMISSED_KEY, spaceNotificationDismissals } from './data.js';
import { italicName } from './shared/italic.js';
import { identityPill } from './shared/look.js';
import { createDecisionToasts, observeNotificationSounds, soundNotifications } from './sound.js';

// Neutral chrome: colour only marks failure (danger) and needs-you (amber).
const DANGER = '#ff6b6b';
const PILL = '#ffffff0d', CODE = '#ffffff12', CARD_BORDER = '#58585b';
// Herdr has no robot or bell icon; spider ships them with its agents mod.
const OWN_ICONS = 'mods/spider-agents';
const PANEL_TICK_MS = 2000;
const MACHINES_POLL_MS = 10000;
const MACHINE_OK = '#4fc27a', MACHINE_BAD = '#e0a33a', MACHINE_UNKNOWN = '#6e6e72', MACHINE_MUTED = '#8e8e92', MACHINE_LABEL = '#b4b4b5';
const NOTIFICATION_ICONS = 'mods/spider-rail/icons';
const NOTIFICATION_EMPTY = { all: 'No notifications.', decisions: 'No open decisions.', status: 'No status updates.' };
const NOTIFICATION_ROW_HEIGHT = 64, NOTIFICATION_TIP_HEIGHT = 40;
const NOTIFICATION_HEALTH = { pending: 'Loading notifications…', stale: 'Some notification feeds are stale.', failed: 'Notifications are unavailable.' };
const STATUS_SEEN_KEY = 'spider.notifications.statusSeen';
const STATUS_SEEN_LIMIT = 512;
const activeSpace = () => selectedSpace(spaces());
const notificationRows = (model, space, all, filter) => model.rows.filter(row => (all || (space && row.spaceId === space.id)) && (filter === 'all' || row.kind === filter));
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
    this.config = config; this.feeds = []; this.liveOwners = new Set(); this.errors = []; this.pendingActions = new Set(); this.closed = false;
    this.coreId = ''; this.machineIds = new Map();
    this.notificationRead = 'pending'; this.notificationErrors = []; this.all = false; this.noSpaceFilter = 'all';
    this.handle = cx.focus_handle();
    // A panel without usable paths starts nothing; render() explains how to fix it.
    this.configProblem = panelConfigProblem(config);
    if (this.configProblem || herdr.checking?.()) return;
    this.notificationScroll = gpuiBase.ScrollHandle?.new?.() ?? null;
    this.soundMountedAt = Date.now(); this.soundObserved = false; this.soundWasHidden = false; this.soundSnapshotReady = false;
/* spider-look:panel-b-start-snapshot */    this.reader = createFeedReader(config, { exec, fetch: (url, options) => fetch(url, options), timer: cx.timer });
    this.feedLoad = createFeedLoad(() => this.reader?.reset?.());
/* spider-look:panel-b-tick-snapshot */    this.timer = cx.timer.every(PANEL_TICK_MS, cx => {
      if (this.closed) return;
      // Leave one clock tick of slack before the heartbeat refresh deadline.
      const refreshDue = Date.now() - this.reloadAt >= FEED_REFRESH_MS - PANEL_TICK_MS;
      if ((this.pendingReload || refreshDue) && this.feedLoad.ready() && Date.now() - this.reloadAt >= 1000) {
        this.pendingReload = false;
        cx.spawn(async next => { if (this.watchFailed) this.startWatch(next); await this.initializeFeed(next); });
      }
      // Session states, the shown space and the minute (for relative ages) decide a redraw.
      let space = null; try { space = selectedSpace(spaces())?.id ?? null; } catch { space = null; }
      const state = [...this.feeds.map(feed => panelSessionState(feed, Date.now())), space, Math.floor(Date.now() / 60000)].join(',');
      if (state !== this.clockState) { this.clockState = state; cx.notify(); }
      this.syncMachines(cx);
      this.syncSoundProblem(cx); this.updateBadge(); this.observeSounds(cx);
      this.markVisibleStatuses();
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
          if (Date.now() - this.reloadAt >= 1000 && this.feedLoad.ready()) await this.reload(cx);
          else this.pendingReload = true;
        }
      } catch (error) { this.watchFailed = true; this.unavailable('Feed watch', error.message, cx); }
      finally { this.watch?.cancel?.(); this.watch = null; this.watching = false; }
    });
  }
  async close() {
    if (this.closed) return;
/* spider-look:panel-b-close-snapshot */    this.closed = true; this.feedLoad?.cancel(); this.timer?.cancel(); this.stopMachines(); this.watch?.cancel?.(); this.watchTask?.cancel(); this.refreshTask?.cancel?.();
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
  updateBadge() {
    if (this.closed || herdr.checking?.() || typeof herdr.setBadge !== 'function') return;
    let count = 0;
    try {
      const allSpaces = spaces(), space = selectedSpace(allSpaces);
      if (space) {
        const model = projectSpaceNotifications({ feeds: this.feeds, space, now: Date.now(), read: this.notificationRead, errors: this.notificationErrors,
          scope: { spaces: [allSpaces.find(item => item.id === space.id)], panes: panes(), terminals: herdr.terminals(), liveOwners: this.liveOwners } });
        count = model.rows.filter(row => row.kind === 'decisions' && row.spaceId === space.id).length;
      }
    } catch { /* A missing space or inventory has no current-space badge. */ }
    const badge = count ? String(count) : null;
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
    this.pendingReload = false; this.reloadAt = Date.now(); let success = false;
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
      this.syncSoundProblem(cx); this.updateBadge(); this.observeSounds(cx); success = true;
    } catch (error) {
      if (this.closed || !current()) return false;
      this.notificationRead = 'failed'; this.liveOwners = new Set(); this.updateBadge();
      this.errors = [{ source: 'sessions', scope: 'sessions', message: String(error.message), updatedAt: Date.now() }, ...this.runtimeErrors()];
    }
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
    if (!reply.ok) throw new Error(reply.message);
    if (result.code !== 0) throw new Error('IPC action failed');
    if (reply.op !== request.op) throw new Error('Unexpected IPC acknowledgement');
    return reply;
  }
  mono() { return this.config?.fonts?.paths ?? 'CaskaydiaCove Nerd Font'; }
  muted() { const t = theme(); return t.muted ?? t.dim; }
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
  statusSeen() {
    const stored = shared(STATUS_SEEN_KEY);
    return new Map((Array.isArray(stored) ? stored.slice(-STATUS_SEEN_LIMIT) : []).filter(entry =>
      Array.isArray(entry) && typeof entry[0] === 'string' && Number.isSafeInteger(entry[1]) && entry[1] >= 0));
  }
  selection(space) {
    if (!space) return { view: 'notifications', filter: this.noSpaceFilter };
    const stored = readDockSelection(space.id, shared);
    return !this.config?.rail && stored.view === 'machines' ? { view: 'notifications', filter: 'all' } : stored;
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
    const space = activeSpace(), selection = this.selection(space), rendered = this.renderedNotifications;
    if (selection.view !== 'notifications' || selection.filter === 'decisions' || !this.notificationScroll || !rendered || rendered.spaceId !== (space?.id ?? null) || rendered.filter !== selection.filter || rendered.all !== this.all) return;
    const seen = this.statusSeen(), rows = notificationRows(this.notifications(space, Date.now(), seen), space, this.all, selection.filter);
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
      if (!latest || !fresh?.focusTerminal) return;
      run('pane.focus', { terminal: fresh.focusTerminal });
      await this.ipc(latest, { op: row.kind === 'status' ? 'openStatus' : 'openDecisions' });
      if (!this.closed && row.kind === 'status') this.markStatusesSeen([row]);
    } catch (error) { this.unavailable('Notification action', error.message, cx); }
    finally { this.pendingActions.delete(row.key); if (!this.closed) cx.notify(); }
  }
  notificationsView(root, close, space, filter, now) {
    const model = this.notifications(space, now), all = this.all, spaceId = space?.id ?? null;
    const rows = notificationRows(model, space, all, filter);
    const t = theme(), muted = '#b4b4b5';
    const icon = name => svg(`${NOTIFICATION_ICONS}/${name}.svg`).size(15).flex_none();
    const tip = model.health === 'ready' ? rows.length ? null : !all && !space ? 'Select a space or choose All.' : NOTIFICATION_EMPTY[filter] : NOTIFICATION_HEALTH[model.health];
    this.renderedNotifications = { spaceId, filter, all, keys: rows.map(row => row.key).join('\n'), tipHeight: tip ? NOTIFICATION_TIP_HEIGHT : 0 };
    const stillCurrent = () => {
      const current = activeSpace(), selection = this.selection(current);
      return (current?.id ?? null) === spaceId && this.all === all && selection.view === 'notifications' && selection.filter === filter;
    };
    const resetScroll = () => this.notificationScroll?.scroll_to_item?.(0);
    const choice = (id, name, label, selected, action) => this.notificationControl(
      div().id(id).px(9).py(4).border(1).border_color(CARD_BORDER).text_color(selected ? t.foreground : muted)
        .when(selected, el => el.bg('#ffffff1a').font_semibold()).child(name),
      selected ? `${label}, selected` : label, action);
    const scopeChoice = (value, name, label) => choice(value ? 'notifications-all' : 'notifications-current', name, label, all === value, cx => {
      if ((activeSpace()?.id ?? null) !== spaceId) return;
      this.all = value; resetScroll(); cx.notify();
    });
    const typeChoice = (value, name, label) => choice(`notifications-type-${value}`, name, label, filter === value, cx => {
      if (!stillCurrent()) return;
      if (spaceId) selectNotificationType(spaceId, value, setShared); else this.noSpaceFilter = value;
      resetScroll(); cx.notify();
    });
    const clearLabel = all ? 'Clear all spaces' : 'Clear this space';
    const clear = div().id('notifications-clear').flex_none().px(5).py(3).text_size(11.5).text_color(t.dim).child(clearLabel)
      .when(rows.length > 0, el => this.notificationControl(el, clearLabel, cx => { if (stillCurrent()) this.dismissSpaceNotifications(rows, cx); }));
    return root.font_family(this.mono()).text_size(11.5)
      .child(h_flex().id('notifications-header').h(32).flex_none().pl(8).pr(4).gap(8).items_center().border_b(1).border_color(CARD_BORDER)
        .child(icon('notifications')).child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().child('Notifications')).child(clear).child(close))
      .child(h_flex().id('notifications-scope').flex_none().items_center().px(9).pt(11).pb(4)
        .child(scopeChoice(false, 'Current space', 'Current space')).child(scopeChoice(true, 'All', 'All spaces')))
      .child(h_flex().id('notifications-types').flex_none().items_center().flex_wrap().px(9).pb(11)
        .child(typeChoice('all', 'All', 'All types')).child(typeChoice('decisions', 'Decisions', 'Decisions')).child(typeChoice('status', 'Status updates', 'Status updates')))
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
    const t = theme(), now = Date.now();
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
    const selection = this.selection(space);
    this.syncMachines(cx);
    if (selection.view === 'machines') return this.machinesView(root, close, now);
    const filter = selection.filter;
    const problems = describePanelProblems(this.errors);
    if (problems.all.length) root.child(this.problemsGroup(problems));
    return this.notificationsView(root, close, space, filter, now);
  }
}
