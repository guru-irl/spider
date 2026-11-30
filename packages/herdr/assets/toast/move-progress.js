// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { div } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';
import { closeOverlay, setShared, shared } from 'herdr';
import { dismissMoveToast, MOVE_POPUPS_KEY } from './shared/move-progress.js';

const mono = 'CaskaydiaCove Nerd Font';
const CHECKLIST_MIN_WIDTH = 200;

export function renderMoveToast(props, theme, width = 336) {
  const { requestId } = props.moveDisplay;
  const popups = shared(MOVE_POPUPS_KEY);
  const view = popups && Object.hasOwn(popups, props.overlay) ? popups[props.overlay] : null;
  if (!view || view.requestId !== requestId) return div();
  const cardWidth = props.moveDisplay.width ?? 336;
  width = Math.min(width, cardWidth);
  const compact = width < CHECKLIST_MIN_WIDTH;
  const showClock = view.elapsed && !compact && !view.title.endsWith(` · ${view.elapsed}`);
  const line = (text, color = theme.muted) => div().min_w(0).text_size(12).text_color(color).whitespace_normal().child(text);
  const step = () => line(view.stepDetail).pl(compact ? 0 : 14).text_size(11);
  const dismiss = (_event, cx) => { cx.stop_propagation(); dismissMoveToast(props.overlay, shared, setShared, closeOverlay); };
  return v_flex().id('spider-move-toast').w(cardWidth).max_w_full().min_w(0).h_full().overflow_y_scroll().px(10).py(7).gap(4)
    .rounded(0).border_1().border_color(theme.border ?? '#45454d').bg(theme.popover).font_family(mono)
    .child(h_flex().min_w(0).items_center().gap(6)
      .child(line(view.title, theme.foreground).flex_1().font_semibold())
      .when(Boolean(showClock), el => el.child(line(view.elapsed).flex_none().whitespace_nowrap()))
      .child(div().id('spider-move-dismiss').flex_none().px(4).text_size(13).text_color(theme.muted)
        .cursor_pointer().tab_index(0).accessibility_label('Dismiss move status').tooltip('Dismiss move status')
        .hover(style => style.bg(theme.hover).text_color(theme.foreground))
        .on_mouse_down('left', (_event, cx) => cx.stop_propagation())
        .on_click(dismiss).on_key_down((event, cx) => {
          const key = event?.keystroke?.key ?? event?.key;
          if (key === 'enter' || key === 'space') dismiss(event, cx);
        }).child('×')))
    .when(Boolean(view.checklist), el => el
      .child(line(view.route).truncate().tooltip(view.route))
      .when(compact, el => el.child(line(view.short, view.accent)).when(Boolean(view.stepDetail), el => el.child(step())))
      .when(!compact, el => el.children(view.checklist.flatMap(phase => {
        const label = line(phase.text, phase.current ? view.accent : phase.done ? theme.foreground : theme.muted)
          .when(phase.current, el => el.font_semibold());
        return phase.current && view.stepDetail ? [label, step()] : [label];
      })))
      .when(!compact && view.kind === 'queued', el => el.child(line(view.short))))
    .when(Boolean(view.detail), el => el.child(line(view.detail)))
    .when(compact && !view.checklist && Boolean(view.elapsed) && !view.title.endsWith(` · ${view.elapsed}`), el => el.child(line(view.elapsed)));
}
