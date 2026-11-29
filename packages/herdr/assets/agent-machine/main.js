// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { View, div } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';
import * as herdr from 'herdr';
import { readAgentRoamFeedback, renderAgentRoamNotice, writeAgentRoamFeedback } from './machine.js';
import { AGENT_ROAM_ACTION_TIMEOUT_MS, createAgentRoamActions } from './roam-actions.js';

const MOD = 'spider-agent-machine-menu';
const FONT = 'CaskaydiaCove Nerd Font';
const notices = { disabled: 'Roaming is disabled', unavailable: 'Roaming status is unavailable', missing: 'Session home is unavailable' };
const ROW = 31;

function items(status) {
  if (status?.kind !== 'ready' || status.state === 'unsettled') return [];
  const moves = status.machines.filter(machine => machine.id !== status.home.id).map(machine => ({
    id: `move-${machine.id}`, label: `Move agent to ${machine.label}`, progress: `Moving to ${machine.label}…`,
    action: { kind: 'move', machine: machine.selector },
  }));
  if (status.state === 'running') return [...moves,
    { id: 'stop', label: 'Stop', progress: 'Stopping…', action: { kind: 'stop', now: false } },
    { id: 'stop-now', label: 'Stop now', progress: 'Stopping now…', action: { kind: 'stop', now: true } },
  ];
  return status.home.selector === 'mac' ? moves : [...moves, { id: 'start', label: 'Start', progress: 'Starting…', action: { kind: 'start' } }];
}

function paneIdentity(target) {
  const pane = herdr.panes().find(row => row.pane === target.pane);
  if (!pane) return 'gone';
  if (pane.terminal !== target.terminal) return 'changed';
  const labels = herdr.terminals().find(row => row.address === pane.terminal)?.labels;
  return labels && target.labels && Object.entries(target.labels).every(([key, value]) => labels[key] === value) ? 'same' : 'changed';
}

export default class AgentMachineMenu extends View {
  init(_props, cx) {
    this.target = herdr.props() ?? {};
    this.handle = cx.focus_handle();
    this.selected = 0;
    if (herdr.checking?.()) return;
    this.handle.focus();
    cx.spawn(async current => {
      try {
        if (paneIdentity(this.target) !== 'same') { this.problem = 'The agent pane changed.'; return; }
        const config = JSON.parse(await herdr.readTextFile(`${herdr.appHome()}/mods/${MOD}/config.json`));
        this.font = config?.fonts?.label;
        this.roam = createAgentRoamActions(config, herdr.exec);
        this.status = await this.roam.status(this.target.sessionId);
      } catch { this.problem = notices.unavailable; }
      finally { current.notify(); }
    });
  }

  mayAct(id, status) {
    const pane = paneIdentity(this.target), proof = this.stopProof;
    if (pane === 'same') return true;
    // Herdr can remove the finished terminal. Only the menu that confirmed
    // this box Stop may Start the same stopped home without a pane.
    return pane === 'gone' && id === 'start' && proof && status.kind === 'ready' && status.state === 'stopped' &&
      status.epoch === proof.epoch && status.home.id === proof.machineId;
  }

  activate(id, cx) {
    const { sessionId } = this.target, previous = this.status;
    const choice = items(previous).find(item => item.id === id);
    if (!choice || this.feedback?.kind === 'unknown' || readAgentRoamFeedback(herdr, sessionId)?.kind === 'pending') return;
    if (!this.mayAct(id, previous)) { this.problem = 'The agent pane changed.'; cx.notify(); return; }
    const operation = `${Date.now()}-${Math.random()}`;
    writeAgentRoamFeedback(herdr, sessionId, {
      kind: 'pending', label: choice.progress, operation, expiresAt: Date.now() + AGENT_ROAM_ACTION_TIMEOUT_MS + 30_000,
    });
    this.feedback = null;
    this.problem = null;
    return cx.spawn(async current => {
      // A second popup or an external CLI may have changed the home after this menu opened.
      const status = await this.roam.status(sessionId);
      this.status = status;
      if (!this.mayAct(id, status) || status.kind !== 'ready' || status.epoch !== previous.epoch || status.home.id !== previous.home.id ||
          !items(status).some(item => item.id === id)) {
        this.problem = paneIdentity(this.target) === 'changed' ? 'The agent pane changed.' : 'The session home changed. Choose an action again.';
        if (readAgentRoamFeedback(herdr, sessionId)?.operation === operation) writeAgentRoamFeedback(herdr, sessionId, null);
        current.notify();
        return;
      }
      const outcome = await this.roam.run(sessionId, choice.action);
      if (readAgentRoamFeedback(herdr, sessionId)?.operation !== operation) return;
      const machine = outcome.kind === 'complete' ? status.machines.find(row => row.id === outcome.machineId) : null;
      this.feedback = machine ? { ...outcome, label: machine.label, expiresAt: Date.now() + 30_000 }
        : outcome.kind === 'complete' ? { kind: 'unknown' } : outcome;
      writeAgentRoamFeedback(herdr, sessionId, this.feedback);
      if (choice.action.kind === 'stop' && machine && machine.selector !== 'mac') {
        this.stopProof = { machineId: machine.id, epoch: outcome.epoch };
        this.status = { ...status, home: machine, epoch: outcome.epoch, state: 'stopped' };
        this.selected = 0;
        current.notify();
      } else if (machine && this.target.overlay) herdr.closeOverlay(this.target.overlay);
      else current.notify();
    });
  }

  render() {
    const t = herdr.theme(), status = this.status;
    const rows = items(status).filter(item => !this.stopProof || this.mayAct(item.id, status));
    const feedback = readAgentRoamFeedback(herdr, this.target.sessionId);
    const pending = feedback?.kind === 'pending';
    const disabled = pending || this.feedback?.kind === 'unknown';
    const home = status?.kind === 'ready' ? status.home.label : null;
    const message = this.problem ?? (status ? notices[status.kind] : 'Reading session home…') ?? (status.state === 'unsettled' ? 'Session state is not settled' : null);
    this.selected = Math.min(this.selected, Math.max(0, rows.length - 1));
    const popover = /^#[\da-f]{8}$/i.test(t.popover) ? t.popover.slice(0, 7) : t.popover;
    const notice = renderAgentRoamNotice(this.feedback, t);
    return v_flex().id('agent-machine-menu').track_focus(this.handle).w_full().p(5).bg(popover ?? '#161618').font_family(this.font ?? FONT).text_size(13)
      .on_key_down((event, cx) => {
        if (event.key === 'escape' && this.target.overlay) herdr.closeOverlay(this.target.overlay);
        else if (!disabled && rows.length && (event.key === 'down' || event.key === 'up'))
          this.selected = (this.selected + (event.key === 'down' ? 1 : rows.length - 1)) % rows.length;
        else if (!disabled && rows.length && event.key === 'enter') this.activate(rows[this.selected].id, cx);
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .when(Boolean(home), el => el.child(h_flex().px(8).h(ROW).gap(8).items_center().text_color(t.muted)
        .child(div().min_w(0).flex_1().truncate().child(home)).child(div().flex_none().text_size(11).child('Current home'))))
      .when(Boolean(message), el => el.child(div().px(8).py(7).text_color(t.muted).child(message)))
      .when(Boolean(rows.length), el => el.child(v_flex().id('agent-roam-items').h(Math.min(310, rows.length * ROW)).overflow_y_scroll().children(rows.map((item, index) =>
        div().id(`agent-roam-${item.id}`).h(ROW).flex_none().flex().min_w(0).items_center().px(8).text_color(disabled ? t.muted : t.foreground)
          .when(!disabled && this.selected === index, row => row.bg(t.selected ?? t.hover))
          .when(!disabled, row => row.cursor_pointer().hover(style => style.bg(t.hover))
            .on_mouse_move((_event, cx) => { this.selected = index; cx.notify(); })
            .on_click((_event, cx) => this.activate(item.id, cx)))
          .child(div().min_w(0).truncate().tooltip(item.label).child(item.label))))))
      .when(pending, el => el.child(div().px(8).py(7).text_color(t.muted).child(feedback.label)))
      .when(Boolean(notice), el => el.child(notice));
  }
}
