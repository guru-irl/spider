// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { View, div, svg } from 'gpui-kit';
import { v_flex, h_flex, TextView } from 'gpui-base';
import { agents, exec, layout, panes, props, run, spaces, terminals, theme } from 'herdr';
import * as herdr from 'herdr';
import { createReportClient } from './backend.js';
import { panelIsShown, selectedSpace } from './data.js';
import { accentPill, DEFAULT_SESSION_ACCENT, sessionAccent } from './shared/look.js';
import { italicName } from './shared/italic.js';

const EDGE = '#58585b', MUTED = '#b4b4b5', SELECTED = '#ffffff1a';
const icon = () => svg('mods/spider-chrome/file-text.svg').size(15).flex_none().text_color(MUTED);
const pad = n => String(n).padStart(2, '0');
const day = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function dateGroups(rows, now) {
  const date = new Date(now), today = day(date);
  date.setDate(date.getDate() - 1);
  const yesterday = day(date), groups = new Map();
  for (const row of [...rows].sort((a, b) => b.createdAt - a.createdAt)) {
    const at = new Date(row.createdAt), key = day(at);
    if (!groups.has(key)) groups.set(key, { label: key === today ? 'Today' : key === yesterday ? 'Yesterday' : key, entries: [] });
    groups.get(key).entries.push({ row, time: `${pad(at.getHours())}:${pad(at.getMinutes())}` });
  }
  return [...groups.values()];
}

function reportAuthors(spaces) {
  const owners = terminals().filter(t => !t.labels?.['spider.kind'] || t.labels['spider.kind'] === 'session');
  const live = new Map(owners.filter(t => t.state === 'live').map(t => [t.address, t]));
  const tabs = new Map(spaces.flatMap(space => space.tabs.map(tab => [tab.id, space.id])));
  const placed = panes().flatMap(pane => {
    const owner = live.get(pane.terminal);
    // Pi's native title has the same session name the pane header displays.
    const name = /^π - (.+) - [^/]*$/.exec(pane.title ?? '')?.[1];
    return owner && name ? [{ ...owner, name, spaceId: tabs.get(pane.tab) }] : [];
  });
  return { owners, placed, open: agents() };
}

// A report without a saved space, like every report from another machine, belongs where its agent is open now.
function reportSpace(row, { owners, open }) {
  if (row.spaceId !== null || !row.sessionId) return row.spaceId;
  const own = new Set(owners.filter(({ labels }) => sessionAccent({ labels, sessionId: row.sessionId })).map(owner => owner.address));
  const found = new Set(open.filter(agent => own.has(agent.address)).map(agent => agent.space));
  return found.size === 1 ? found.values().next().value : null;
}

function reportAccent(row, { owners, placed }) {
  const matches = row.sessionId
    ? owners.filter(({ labels }) => sessionAccent({ labels, sessionId: row.sessionId }))
    : placed.filter(pane => pane.name === row.agent);
  const preferred = matches.filter(match => row.sessionId ? match.state === 'live' : match.spaceId === row.spaceId);
  const colors = new Set();
  for (const { labels, state } of preferred.length ? preferred : matches) {
    const accent = sessionAccent({ labels, sessionId: row.sessionId ?? labels?.['spider.session'] });
    if (accent || state === 'live') colors.add(accent?.toLowerCase() ?? DEFAULT_SESSION_ACCENT);
  }
  if (colors.size === 1) return colors.values().next().value;
  return row.accent || DEFAULT_SESSION_ACCENT;
}

function control(element, label, press) {
  return element.role('button').tab_index(0).accessibility_label(label).cursor_pointer()
    .hover(s => s.bg(theme().hover)).focus(s => s.bg(theme().hover))
    .on_click((_event, cx) => press(cx))
    .on_key_down((event, cx) => {
      const key = event?.keystroke?.key ?? event?.key;
      if (key === 'enter' || key === 'space') { cx.stop_propagation(); press(cx); }
    });
}

export default class Reports extends View {
  init(_props, cx) {
    this.all = false; this.rows = []; this.read = 'pending'; this.revision = 0;
    this.opening = new Set(); this.failed = new Set();
    if (herdr.checking?.()) return;
    const config = props();
    this.modId = config?.modId;
    this.client = createReportClient({ ...config, exec });
    this.refresh(cx);
    this.timer = cx.timer.every(5000, next => this.refresh(next));
  }
  close() { this.closed = true; this.timer?.cancel(); }
  shown() {
    if (this.closed || !this.client || herdr.window?.()?.visible === false) return false;
    try { return panelIsShown(layout(), this.modId); } catch { return false; }
  }
  refresh(cx) {
    if (this.loading || !this.shown()) return;
    this.loading = true;
    const revision = this.revision;
    cx.spawn(async next => {
      try {
        if (!this.shown()) return;
        const rows = await this.client.list();
        // A successful open may have marked a row read while this list was in flight.
        if (this.closed || this.revision !== revision) return;
        this.rows = rows; this.read = 'ready';
      } catch {
        if (this.closed || this.revision !== revision) return;
        this.rows = []; this.read = 'failed';
      } finally { this.loading = false; this.lastRefresh = Date.now(); }
      next.notify();
    });
  }
  open(id, cx) {
    if (!this.shown() || this.opening.has(id)) return;
    this.opening.add(id); this.failed.delete(id); cx.notify();
    cx.spawn(async next => {
      try {
        if (this.closed) return;
        await this.client.open(id);
        this.revision++;
        this.rows = this.rows.map(row => row.id === id ? { ...row, unread: false } : row);
      } catch { this.failed.add(id); }
      finally { this.opening.delete(id); }
      if (!this.closed) next.notify();
    });
  }
  report({ row, time }, accent) {
    const t = theme(), pill = accentPill(accent, t), pending = this.opening.has(row.id);
    const failure = this.failed.has(row.id) ? row.app === 'Firefox'
      ? 'Preview unavailable or expired. Confirm a fresh preview and try again.'
      : `Could not open in ${row.app}. Try again.` : '';
    const label = `${row.title}, ${row.agent}, ${time}${row.unread ? ', unread' : ''}, open in ${row.app}${failure ? `, ${failure}` : ''}`;
    const body = h_flex().id(`report-${row.id}`).flex_none().min_w(0).items_start().gap(6).py(10).pr(6)
      .border_b(1).border_color('#3a3a3d')
      .child(div().w(5).flex_none().mt(5).when(row.unread, el => el.child(div().id(`report-unread-${row.id}`).size(4).rounded_full().bg(t.foreground))))
      .child(icon().mt(1))
      .child(v_flex().flex_1().min_w(0).gap(9)
        .child(h_flex().min_w(0).gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(row.title).text_size(12.5)
            .when(row.unread, el => el.font_semibold()).child(row.title))
          .child(div().flex_none().text_color(MUTED).child(time)))
        .child(h_flex().min_w(0).gap(8).items_center()
          .child(div().min_w(0).max_w_1_2().px(5).py(1).bg(pill?.background ?? '#ffffff0d').tooltip(row.agent)
            .child(italicName(TextView, `report-agent-${row.id}`, row.agent, pill?.text ?? t.foreground).truncate()))
          .child(div().flex_1())
          .child(div().flex_none().text_color(MUTED).child(pending ? 'Opening…' : `${row.app} ↗`)))
        .when(Boolean(failure), el => el.child(div().text_color(MUTED).child(failure))));
    return pending ? body.accessibility_label(`Opening ${row.title}`) : control(body, label, cx => this.open(row.id, cx));
  }
  render(cx) {
    // Hidden panes skip timer ticks. On return, refresh stale rows without
    // launching a new list command on every redraw.
    const now = Date.now();
    if (this.read === 'pending' || now - this.lastRefresh >= 1000) this.refresh(cx);
    const t = theme(), allSpaces = spaces(), space = selectedSpace(allSpaces);
    const authors = this.rows.length ? reportAuthors(allSpaces) : null;
    const rows = this.all ? this.rows : this.rows.filter(row => space && reportSpace(row, authors) === space.id);
    const unread = rows.filter(row => row.unread).length;
    const scope = this.all ? 'All spaces' : space?.name ?? 'Current space';
    const tip = this.read === 'pending' ? 'Loading reports…' : this.read === 'failed' ? 'Could not load reports.'
      : rows.length ? null : this.all ? 'No reports yet.' : space ? 'No reports in this space.' : 'Select a space or choose All.';
    const filter = (all, name) => control(div().id(all ? 'reports-all' : 'reports-current').px(9).py(4)
      .border(1).border_color(EDGE).text_color(this.all === all ? t.foreground : MUTED)
      .when(this.all === all, el => el.bg(SELECTED).font_semibold()).child(name),
    this.all === all ? `${name}, selected` : name, next => { this.all = all; next.notify(); });
    const close = control(div().id('reports-close').p(4).text_color(MUTED).tooltip('Close panel')
      .child(svg('mods/spider-chrome/x.svg').size(14)), 'Close panel', () => run('layout.hide', { id: 'panel' }));
    return v_flex().id('reports').size_full().min_h(0).overflow_hidden().font_family('CaskaydiaCove Nerd Font').text_size(11.5).text_color(t.foreground)
      .child(h_flex().id('reports-header').h(32).flex_none().pl(8).pr(4).gap(8).items_center().border_b(1).border_color(EDGE)
        .child(icon()).child(div().flex_1().text_size(12.5).font_semibold().child('Reports')).child(close))
      .child(h_flex().flex_none().items_center().px(9).py(11)
        .child(filter(false, 'Current space')).child(filter(true, 'All')).child(div().flex_1())
        .when(this.read === 'ready', el => el.child(div().text_color(MUTED).child(`${unread} unread`))))
      .when(this.read === 'ready', el => el.child(div().flex_none().px(9).truncate().text_color(MUTED).child(`${scope} · ${rows.length} report${rows.length === 1 ? '' : 's'}`)))
      .child(v_flex().id('reports-list').flex_1().min_h(0).overflow_y_scrollbar().px(3).pb(10)
        .when(Boolean(tip), el => el.child(div().px(6).py(12).text_color(MUTED).child(tip)))
        .children(dateGroups(rows, now).flatMap(({ label, entries }) => [
          h_flex().flex_none().px(6).mt(15).mb(6).text_color(MUTED)
            .child(div().flex_1().font_semibold().child(label)).child(String(entries.length)),
          ...entries.map(entry => this.report(entry, reportAccent(entry.row, authors))),
        ])));
  }
}
