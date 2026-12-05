// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { View, div, svg } from 'gpui-kit';
import { v_flex, h_flex, InputState, Input, TextView } from 'gpui-base';
import * as herdr from 'herdr';
import { SPACE_ICON_CATALOG, SPACE_ICON_IDS } from './catalog.js';
import { applySpaceIconSelection, filterSpaceIcons, GRID_COLUMNS, moveGridIndex } from './model.js';
import { assignSpaceIdentities, customSpaceIcon } from './shared/look.js';
import { italicName } from './shared/italic.js';

const ICONS_KEY = 'space.icons';
const KEY_CONTEXT = 'SpiderSpaceIconPicker';
const ARROWS = ['left', 'right', 'up', 'down'];
const actionFor = key => `spider-space-icon-${key}`;
const FONT = 'CaskaydiaCove Nerd Font';
const BG = '#161618', BORDER = '#58585b', HIGHLIGHT = '#ffffff14', SAVED = '#ffffff18';
const CELL_WIDTH = 36, CELL_HEIGHT = 34, GAP = 4, ROW_STRIDE = CELL_HEIGHT + GAP, VIEWPORT = 224;
const rowTop = index => Math.floor(index / GRID_COLUMNS) * ROW_STRIDE;
const iconPath = id => `mods/spider-space-icons/icons/${id}.svg`;
const glyph = (path, size, color) => svg(path).size(size).flex_none().rounded(0).text_color(color);

export default class SpaceIconPicker extends View {
  init(_props, cx) {
    const props = herdr.props() ?? {};
    this.overlay = props.overlay;
    this.spaceId = props.spaceId;
    this.spaceName = props.spaceName;
    this.checking = Boolean(herdr.checking?.());
    this.closed = false;
    this.fonts = props.fonts;
    this.fallbackShape = /^(triangle|diamond|pentagon|hexagon|heptagon|octagon|star)$/.test(props.fallbackShape)
      ? props.fallbackShape : assignSpaceIdentities(herdr.spaces()).get(this.spaceId)?.shape ?? 'triangle';
    this.saved = customSpaceIcon(this.spaceId, herdr.shared(ICONS_KEY));
    this.matches = SPACE_ICON_CATALOG;
    this.index = this.matches.findIndex(icon => icon.id === this.saved);
    this.hoverActive = false;
    this.scroll = 0;
    this.followHighlight();
    this.input = InputState.new({ placeholder: `Search ${SPACE_ICON_CATALOG.length} icons…` });
    this.input.on('change', (_event, current) => {
      this.matches = filterSpaceIcons(SPACE_ICON_CATALOG, this.input.value());
      this.scroll = 0;
      this.index = this.matches.length ? 0 : -1;
      this.hoverActive = false;
      current.notify();
    });
    this.input.on('submit', () => this.chooseHighlighted());
    // Older Herdr releases can omit checking(); only a live popup has an overlay ID.
    if (this.checking || !this.overlay) return;
    // Input's caret actions run before raw keys. Bind at Input's depth on
    // every open because Herdr can reset app bindings without reloading the mod.
    cx.bind_keys(ARROWS.map(key => ({ keystroke: key, action: actionFor(key), context: `${KEY_CONTEXT} > Input` })));
    this.input.focus();
  }

  close() {
    if (this.checking || this.closed || !this.overlay) return;
    this.closed = true;
    herdr.closeOverlay(this.overlay);
  }

  choose(icon) {
    if (this.checking || this.closed || !this.overlay || !this.spaceId) return;
    const next = applySpaceIconSelection(herdr.shared(ICONS_KEY), this.spaceId, icon, herdr.spaces(), herdr.machines(), SPACE_ICON_IDS);
    herdr.setShared(ICONS_KEY, next);
    this.close();
  }

  chooseHighlighted() {
    const match = this.matches[this.index];
    if (match) this.choose(match.id);
  }

  rowCount() { return Math.ceil(this.matches.length / GRID_COLUMNS); }

  clampScroll(offset) {
    const max = Math.max(0, this.rowCount() * ROW_STRIDE - GAP - VIEWPORT);
    return Math.max(0, Math.min(offset, max));
  }

  followHighlight() {
    if (this.index < 0) return;
    const top = rowTop(this.index);
    this.scroll = this.clampScroll(Math.min(top, Math.max(this.scroll, top + CELL_HEIGHT - VIEWPORT)));
  }

  move(key, cx) {
    this.hoverActive = false;
    this.index = moveGridIndex(this.index, key, this.matches.length);
    this.followHighlight();
    cx.stop_propagation();
    cx.notify();
  }

  grid(t) {
    const grid = div().id('space-icon-grid').relative().w_full().h(VIEWPORT).flex_none().rounded(0).overflow_hidden()
      .on_scroll_wheel((event, cx) => {
        this.scroll = this.clampScroll(this.scroll - event.delta.y);
        if (this.hoverActive) {
          const top = rowTop(this.index);
          if (top + CELL_HEIGHT <= this.scroll || top >= this.scroll + VIEWPORT) {
            this.index = -1;
            this.hoverActive = false;
          }
        }
        cx.stop_propagation();
        cx.notify();
      });
    if (!this.matches.length) return grid.child(h_flex().size_full().items_center().justify_center().rounded(0)
      .text_color(t.muted).child('No matching icons'));
    const first = Math.floor(this.scroll / ROW_STRIDE);
    const end = Math.min(this.rowCount(), Math.ceil((this.scroll + VIEWPORT) / ROW_STRIDE));
    for (let row = first; row < end; row++) {
      const start = row * GRID_COLUMNS;
      const cells = this.matches.slice(start, start + GRID_COLUMNS).map((icon, column) => {
        const index = start + column, saved = icon.id === this.saved, highlighted = index === this.index;
        // Keep an incomplete last row aligned with the columns above it.
        return h_flex().id(`space-icon-choice-${icon.id}`).w(CELL_WIDTH).h(CELL_HEIGHT).flex_none().items_center().justify_center()
          .rounded(0).cursor_pointer().tooltip(icon.id)
          .when(saved, cell => cell.border_1().border_color(t.accent).bg(SAVED))
          .when(!saved && highlighted, cell => cell.bg(HIGHLIGHT))
          .hover(style => style.bg(saved ? SAVED : HIGHLIGHT))
          .on_mouse_move((_event, cx) => {
            this.hoverActive = true;
            if (this.index === index) return;
            this.index = index;
            cx.notify();
          })
          .on_click(() => this.choose(icon.id))
          .child(glyph(iconPath(icon.id), 16, saved || highlighted ? t.foreground : t.muted));
      });
      grid.child(h_flex().absolute().left(0).right(0).top(row * ROW_STRIDE - this.scroll).h(CELL_HEIGHT)
        .gap(GAP).rounded(0).children(cells));
    }
    return grid;
  }

  render() {
    const t = herdr.theme(), selected = this.matches[this.index], body = this.fonts?.body ?? FONT;
    const button = (id, label, color, click) => div().id(id).h(28).px(8).flex_none().flex().items_center().rounded(0)
      .text_size(12).text_color(color).cursor_pointer().hover(style => style.bg(HIGHLIGHT))
      .on_click(click).child(label);
    const root = v_flex().id('space-icon-picker').size_full().px(12).pt(14).pb(14).gap(12).rounded(0)
      .bg(BG).border_1().border_color(BORDER).font_family(body).text_size(13)
      .on_mouse_down('left', (_event, cx) => cx.stop_propagation())
      .key_context(KEY_CONTEXT).on_key_down((event, cx) => {
        if (ARROWS.includes(event.key)) return this.move(event.key, cx);
        if (event.key === 'escape') this.close();
        else if (event.key === 'enter') this.chooseHighlighted();
        else return;
        cx.stop_propagation();
      });
    for (const key of ARROWS) root.on_action(actionFor(key), (_event, cx) => this.move(key, cx));
    return root
      .child(h_flex().h(28).flex_none().items_center().gap(6).rounded(0)
        .child(div().rounded(0).flex_none().text_color(t.muted).child(this.spaceName ? 'Icon for' : 'Space icon'))
        .child(h_flex().rounded(0).flex_1().min_w(0).overflow_hidden()
          .when(Boolean(this.spaceName), title => title.child(italicName(TextView, 'space-icon-title', this.spaceName, t.foreground).rounded(0))))
        .child(button('space-icon-esc', 'Esc', t.muted, () => this.close())))
      .child(h_flex().h(36).flex_none().px(9).gap(8).items_center().rounded(0).border_1().border_color(BORDER)
        .child(glyph('mods/spider-chrome/search.svg', 15, t.dim))
        .child(Input.new(this.input).flex_1().min_w(0).h_full().rounded(0).font_family(body).font_normal().text_size(13).text_color(t.foreground))
        .child(div().rounded(0).flex_none().text_size(12).text_color(t.muted).child(String(this.matches.length))))
      .child(this.grid(t))
      .child(h_flex().h(42).flex_none().items_center().gap(8).rounded(0)
        .child(h_flex().id('space-icon-preview').items_center().gap(8).flex_1().min_w(0).rounded(0)
          .child(glyph(selected ? iconPath(selected.id) : `mods/spider-agents/space-${this.fallbackShape}.svg`, 14, t.foreground))
          .child(v_flex().flex_1().min_w(0).rounded(0)
            .child(div().rounded(0).truncate().font_family(this.fonts?.paths ?? FONT).text_size(12).text_color(t.foreground)
              .child(selected?.id ?? this.fallbackShape))
            .when(Boolean(selected?.tags.length), label => label.child(div().rounded(0).truncate().text_size(11).text_color(t.muted)
              .child(selected.tags.slice(0, 2).join(' · '))))))
        .child(button('space-icon-auto', 'Auto shape', this.saved ? t.foreground : t.muted, () => this.choose(null))));
  }
}
