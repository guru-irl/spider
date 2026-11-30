// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { View, div, svg } from 'gpui-kit';
import { v_flex } from 'gpui-base';
import { exec, layout, panes, props, run, setShared, shared, spaces, terminals, theme } from 'herdr';
import * as herdr from 'herdr';
import { createFeedReader, FEED_REFRESH_MS } from './shared/feed.js';
import { dockPressedButton, ownerReadOptions, panelConfigProblem, pressDockButton, projectSpaceNotifications, readDockSelection, SPACE_NOTIFICATION_DISMISSED_KEY, spaceNotificationDismissals } from './data.js';

const RAIL_WIDTH = 44, CELL_HEIGHT = 40, ICON_SIZE = 15, COUNT_SIZE = 9;
const EDGE = '#58585b', MUTED = '#b4b4b5', SELECTED = '#ececed', PRESSED = '#ffffff1a';
const NAVIGATION = [
  ['files', 'Files', 'folder_open'], ['changes', 'Changes', 'compare_arrows'], ['sessions', 'Sessions', 'terminal'],
];
const FILTERS = [
  ['all', 'Notifications', 'notifications', 'item'], ['decisions', 'Decisions', 'balance', 'open decision'], ['status', 'Status updates', 'route', 'status update'],
];

const activeSpace = () => spaces().find(space => space.active) ?? null;

export default class SpiderRail extends View {
  init(_props, cx) {
    this.closed = false; this.read = 'pending'; this.feeds = []; this.errors = []; this.liveOwners = new Set();
    if (herdr.checking?.()) return;
    const config = props();
    if (panelConfigProblem(config)) { this.read = 'failed'; return; }
    this.reader = createFeedReader(config, { exec, fetch: (url, options) => fetch(url, options), timer: cx.timer });
    cx.spawn(next => this.reload(next));
    this.timer = cx.timer.every(FEED_REFRESH_MS, next => { if (!this.reloading) next.spawn(current => this.reload(current)); });
  }
  async reload(cx) {
    if (this.closed || this.reloading) return;
    this.reloading = true;
    try {
      const snapshot = await this.reader.read(ownerReadOptions(panes(), terminals()));
      if (this.closed) return;
      this.feeds = snapshot.feeds; this.errors = snapshot.errors; this.liveOwners = snapshot.liveOwners ?? new Set(); this.read = 'ready';
    } catch {
      if (this.closed) return;
      this.feeds = []; this.errors = []; this.liveOwners = new Set(); this.read = 'failed';
    } finally { this.reloading = false; }
    cx.notify();
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.timer?.cancel();
    await this.reader?.close();
  }
  button([id, name, icon, unit], on, model) {
    const t = theme(), total = unit ? model.counts[id] : 0;
    const health = unit ? model.health : 'ready';
    const summary = unit && (total || health === 'ready') ? `${name}: ${total} ${unit}${total === 1 ? '' : 's'}` : name;
    const note = health === 'pending' ? 'loading' : health === 'stale' ? 'some notifications are stale' : health === 'failed' ? 'some notifications are unavailable' : '';
    const label = note ? `${summary} (${note})` : summary;
    const badge = total > 99 ? '99+' : total ? String(total) : health === 'stale' || health === 'failed' ? '?' : '';
    const ink = on ? SELECTED : MUTED;
    const press = () => pressDockButton(layout(), activeSpace()?.id ?? null, id, { run, shared, setShared });
    return div().id(`rail-${id}`).relative().w(RAIL_WIDTH).h(CELL_HEIGHT).flex_none().flex().items_center().justify_center()
      .bg(on ? PRESSED : '#00000000').text_color(ink).cursor_pointer().tooltip(label).role('button').tab_index(0)
      .accessibility_label(on ? `${label}, open` : label)
      .when(!on, el => el.hover(s => s.bg(t.hover).text_color(SELECTED)))
      .focus(s => s.border(1).border_color(t.accent))
      .on_mouse_down('left', (_event, cx) => cx.stop_propagation())
      .on_click(press)
      .on_key_down((event, cx) => {
        const key = event?.keystroke?.key ?? event?.key;
        if (key === 'enter' || key === 'space') { cx.stop_propagation(); press(); }
      })
      .child(svg(`mods/spider-rail/icons/${icon}.svg`).size(ICON_SIZE).flex_none())
      .when(on, el => el.child(div().id(`rail-${id}-pressed`).absolute().left(0).top(0).bottom(0).w(1).bg(t.accent)))
      .when(Boolean(badge), el => el.child(div().id(`rail-${id}-count`).absolute().top(8)
        .when(total > 99, el => el.right(1)).when(total <= 99, el => el.left((RAIL_WIDTH + ICON_SIZE) / 2 + 1))
        .font_family('CaskaydiaCove Nerd Font').font_semibold().text_size(COUNT_SIZE).line_height(1).child(badge)));
  }
  render() {
    const space = activeSpace(), pressed = dockPressedButton(layout(), readDockSelection(space?.id ?? null, shared));
    const model = projectSpaceNotifications({ feeds: this.feeds, space, now: Date.now(), read: this.read, errors: this.errors,
      dismissed: spaceNotificationDismissals(shared(SPACE_NOTIFICATION_DISMISSED_KEY)),
      scope: { spaces: space ? [space] : [], panes: panes(), terminals: terminals(), liveOwners: this.liveOwners } });
    const row = item => this.button(item, item[0] === pressed, model);
    return v_flex().id('notification-rail').relative().size_full().overflow_hidden().bg('#1212145c')
      .children(NAVIGATION.map(row))
      .child(div().id('rail-divider').flex_none().h(1).mx(9).my(5).bg(EDGE))
      .children(FILTERS.map(row));
  }
}
