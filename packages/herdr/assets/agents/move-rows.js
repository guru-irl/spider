// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { div } from 'gpui-kit';
import { h_flex } from 'gpui-base';

const mono = 'CaskaydiaCove Nerd Font';

export function renderMoveStatus(view, theme, stacked = false) {
  return h_flex().id('spider-move-status').min_w(0).max_w(stacked ? 240 : 144).gap(4).items_center().truncate()
    .font_family(mono).text_size(11).text_color(view.accent ?? theme.muted ?? theme.foreground).tooltip(view.tooltip)
    .child(div().flex_none().child(view.mark)).child(div().min_w(0).truncate().child(view.short));
}

/** An ownerless move has status, but no pane or session action. */
export function renderMoveRow(view, theme, stacked = false) {
  const row = div().min_w(0).w_full().flex().flex_none().px(8).py(3).gap(stacked ? 1 : 6)
    .when(stacked, el => el.flex_col()).when(!stacked, el => el.items_center())
    .tooltip(`${view.name} · ${view.tooltip}`)
    .child(div().min_w(0).flex_1().truncate().font_family(mono).text_size(11).text_color(theme.foreground).child(view.name))
    .child(renderMoveStatus(view, theme, stacked));
  return row;
}
