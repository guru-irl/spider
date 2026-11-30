// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { div } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';

const mono = 'CaskaydiaCove Nerd Font';

export function renderMoveStatus(view, theme, stacked = false) {
  const tooltip = view.stepDetail ? `${view.tooltip}\n${view.stepDetail}` : view.tooltip;
  return h_flex().id('spider-move-status').min_w(0).max_w(stacked ? 240 : 144).gap(4).items_center().truncate()
    .font_family(mono).text_size(11).text_color(view.accent ?? theme.muted ?? theme.foreground).tooltip(tooltip)
    .child(div().flex_none().child(view.mark)).child(div().min_w(0).truncate().child(view.short));
}

export function withMoveDetail(row, view, theme, width, indent) {
  const detail = view.stepDetail;
  // Allow for glyph advances and row padding before spending a second line.
  const cells = [...(detail ?? '')].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x7f ? 2 : 1), 0);
  if (!detail || width < 160 || width - indent - 8 < cells * 6) return row;
  return v_flex().w_full().min_w(0).flex_none().child(row)
    .child(div().min_w(0).pl(indent).pr(8).pb(4).truncate().text_size(10).font_family(mono).text_color(theme.muted ?? theme.foreground).child(detail));
}

/** An ownerless move has status, but no pane or session action. */
export function renderMoveRow(view, theme, stacked = false, width = Infinity) {
  const row = div().min_w(0).w_full().flex().flex_none().px(8).py(3).gap(stacked ? 1 : 6)
    .when(stacked, el => el.flex_col()).when(!stacked, el => el.items_center())
    .tooltip(`${view.name} · ${view.tooltip}`)
    .child(div().min_w(0).flex_1().truncate().font_family(mono).text_size(11).text_color(theme.foreground).child(view.name))
    .child(renderMoveStatus(view, theme, stacked));
  return withMoveDetail(row, view, theme, width, 8);
}
