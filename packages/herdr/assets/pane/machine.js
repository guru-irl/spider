// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { div } from 'gpui-kit';

const proxyKind = labels => labels['spider.kind'] === 'pane-proxy' || labels['spider.kind'] === 'roam-proxy' ||
  Boolean(labels['spider.target-core'] || labels['spider.target-terminal']);
const agentKind = labels => ['session', 'subagent-viewer', 'remote-console', 'remote-observer'].includes(labels['spider.kind']);

export function panePresentation(pane, presentations) {
  const matches = presentations.filter(item => item.visibility === 'visible' &&
    (item.mode === 'proxy' ? item.proxy === pane.address && pane.address !== null : item.target.address === pane.address && pane.address !== null));
  if (matches.length !== 1) return null;
  const item = matches[0];
  if (item.mode === 'proxy') {
    const labels = pane.labels;
    if (labels['spider.kind'] !== 'pane-proxy' || labels['spider.pane-id'] !== item.id ||
        labels['spider.target-core'] !== item.target.coreId || labels['spider.target-terminal'] !== item.target.terminalId) return null;
  } else if (Object.entries(item.target.identityLabels).some(([key, value]) => pane.labels[key] !== value)) return null;
  return item;
}

export function paneMachineFact(pane, presentations, localMachineName = '(unknown machine)') {
  const item = panePresentation(pane, presentations);
  if (item) {
    if (item.role === 'shell' && item.mode === 'native' && !pane.programIsAgent && !agentKind(pane.labels)) return null;
    if (item.mode === 'proxy' && !item.target.alias) return { label: 'Machine unavailable', known: false };
    return { label: item.target.alias ?? localMachineName, known: true };
  }
  if (proxyKind(pane.labels) || presentations.some(item => pane.address !== null &&
    (item.mode === 'proxy' ? item.proxy === pane.address : item.target.address === pane.address)))
    return { label: 'Machine unavailable', known: false };
  if (!pane.programIsAgent && !agentKind(pane.labels)) return null;
  if (pane.address && !pane.address.includes('/')) return { label: localMachineName, known: true };
  // A native remote pane shows its own terminal, so a session or plain agent runs on the machine its
  // address names. Viewers and consoles run apart from the agent they show.
  const remote = /^([^/]+)\/[^/]+$/.exec(pane.address ?? '');
  const kind = pane.labels['spider.kind'];
  return remote && (kind === undefined || kind === 'session') ? { label: remote[1], known: true } : { label: 'Machine unavailable', known: false };
}

export function paneTargetFacts(pane, presentations, targetFacts) {
  const item = panePresentation(pane, presentations);
  if (!item || item.mode !== 'proxy') return null;
  const target = item.target;
  const facts = targetFacts[`${target.coreId}/${target.terminalId}`];
  if (!facts || facts.createdMs !== target.createdMs || facts.terminal?.address !== `${target.coreId}/${target.terminalId}` ||
      Object.entries(target.identityLabels).some(([key, value]) => facts.identityLabels?.[key] !== value || facts.terminal.labels?.[key] !== value)) return null;
  return facts;
}

// This helper is also installed on its own. Match shared/feed.js's agentDisplayName cwd rule.
function proxyFolderName(cwd) {
  if (!cwd) return 'Agent';
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? /[\\/]+/ : /\/+/;
  return cwd.split(separator).filter(Boolean).at(-1) || cwd[0];
}

export function resolvePaneHeaderFacts(pane, presentations, targetFacts, localMachineName) {
  const machine = paneMachineFact(pane, presentations, localMachineName);
  const item = panePresentation(pane, presentations);
  const isProxy = proxyKind(pane.labels) || presentations.some(row => row.mode === 'proxy' && row.proxy === pane.address && pane.address !== null);
  if (!isProxy) return { name: pane.nativeTitle, status: pane.nativeStatus, cwd: pane.nativeCwd, machine };
  const facts = paneTargetFacts(pane, presentations, targetFacts);
  const title = facts?.title || item?.target.name;
  const name = title ? /^\u03c0 - (.+) - [^/]*$/.exec(title)?.[1] ?? title
    : item?.role === 'shell' ? 'Terminal'
    : item?.role === 'agent' ? proxyFolderName(facts?.currentCwd || item.target.cwd) : 'Agent';
  return { name, status: facts?.status ?? null, cwd: facts?.currentCwd ?? null, machine };
}

const sessionToken = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);
const feedbackKey = sessionId => `spider.agent-roam:${sessionId}`;
// Match the working moon in the pane status and Pi's activity indicator.
const workingMoonFrames = Array.from({ length: 14 }, (_, i) => String.fromCodePoint(0xE3E3 - 2 * i));

export function readAgentRoamFeedback(host, sessionId) {
  const feedback = host.shared(feedbackKey(sessionId));
  if (feedback?.expiresAt <= Date.now()) return feedback.kind === 'pending' ? { kind: 'unknown' } : null;
  return feedback ?? null;
}

export function writeAgentRoamFeedback(host, sessionId, feedback) {
  host.setShared(feedbackKey(sessionId), feedback);
}

export function renderAgentRoamNotice(feedback, theme, compact = false) {
  const message = feedback?.kind === 'refused' ? `${feedback.message} ${feedback.nextStep}`
    : feedback?.kind === 'unknown' ? 'Outcome unknown, run `spider roam doctor`'
    : feedback?.kind === 'invalid' ? 'Invalid agent action. See the Herdr log.' : null;
  if (!message) return null;
  const tooltip = feedback.kind === 'refused' ? `${message} (${feedback.code})` : message;
  return div().id('spider-agent-roam-notice').px(8).py(2).rounded(0).bg(theme.hover ?? '#ffffff12').text_size(11)
    .text_color(theme.blocked ?? theme.foreground).tooltip(tooltip)
    .when(compact, el => el.flex_shrink_1().min_w(0).truncate()).child(message);
}

function captureAgentMachinePane({ pane, header, binding }) {
  // A proxy binding identifies a terminal, not the current roaming home of its session.
  if (!header.address || header.address.includes('/') || binding?.mode === 'proxy' || proxyKind(header.labels)) return null;
  const sessionId = header.labels['spider.session'];
  if (!sessionToken(sessionId) || header.labels['spider.kind'] !== 'session') return null;
  if (binding && (binding.role !== 'agent' || binding.target.kind !== 'session' || binding.target.sessionId !== sessionId)) return null;
  return { pane, terminal: header.address, sessionId, labels: { 'spider.kind': 'session', 'spider.session': sessionId } };
}

export function renderMachinePill(fact, theme, font, control) {
  const capture = control && !control.displayOnly && captureAgentMachinePane(control);
  const { binding, host } = control ?? {};
  const proxySession = binding?.mode === 'proxy' && binding.role === 'agent' && binding.target.kind === 'session'
    ? binding.target.sessionId : null;
  // The binding identifies the display to read. Only a native capture can act.
  const sessionId = capture?.sessionId ?? (sessionToken(proxySession) ? proxySession : null);
  const displays = sessionId && host?.shared?.('spider.move-displays');
  const display = displays && Object.hasOwn(displays, sessionId) ? displays[sessionId] : null;
  const move = display?.kind === 'completed' ? null : display;
  const feedback = !move && sessionId && host?.shared ? readAgentRoamFeedback(host, sessionId) : null;
  const pending = feedback?.kind === 'pending';
  const homeEpoch = binding?.target.homeEpoch;
  const confirmed = feedback?.kind === 'complete' && feedback.epoch !== display?.homeEpoch && feedback.epoch >= (homeEpoch ?? 0);
  const locked = pending || ['queued', 'active', 'stale', 'interrupted'].includes(move?.kind);
  const arrivalElsewhere = move?.arrivalMachine && (!fact.known || fact.label !== move.arrivalMachine || (homeEpoch != null && homeEpoch !== move.arrivalEpoch));
  const address = control?.header.address;
  const homes = address && !address.includes('/') && host?.shared?.('spider.leftover-homes');
  const age = typeof homes?.at === 'number' ? Date.now() - homes.at : Infinity;
  const home = age >= 0 && age <= 15_000 && homes.byAddress && Object.hasOwn(homes.byAddress, address)
    ? homes.byAddress[address] : null;
  const homeLabel = typeof home === 'string' && home.length > 0 ? home : null;
  const label = move ? (arrivalElsewhere ? `Moved to ${move.arrivalMachine}` : move.paneLabel) : pending || confirmed ? feedback.label : (homeLabel ?? fact.label);
  const pill = div().id('spider-machine-pill').flex_shrink_1().min_w(0).max_w(pending || move ? 220 : 150).truncate().px(8).h(18).flex().items_center()
    .rounded(0).bg(move?.accent ? '#202633' : '#ffffff14').font_family(font).text_size(11)
    .text_color(move?.accent ?? theme.muted ?? theme.dim ?? theme.foreground).tooltip(arrivalElsewhere ? `${label}. Reopen the session to connect.` : move?.tooltip ?? label);
  if (!sessionId) return pill.child(label);
  pill.gap(4)
    .when(Boolean(capture && host?.openOverlay && !locked), el => el.cursor_pointer().hover(style => style.bg(theme.hover ?? '#ffffff12'))
      .on_click((_event, cx) => {
        cx.stop_propagation();
        if (move || readAgentRoamFeedback(host, capture.sessionId)?.kind !== 'pending')
          host.openOverlay({ mod: 'spider-agent-machine-menu', kind: 'popup', frame: 'none', width: 310, props: capture });
      }))
    .when(pending, el => el.child(div().flex_none().text_color(theme.working ?? theme.foreground).font_family('CaskaydiaCove Nerd Font').frames(workingMoonFrames, 1000 / workingMoonFrames.length)))
    .child(div().min_w(0).truncate().child(label));
  const notice = renderAgentRoamNotice(feedback, theme, true);
  return notice ? div().flex().min_w(0).flex_shrink_1().items_center().gap(6).child(pill).child(notice) : pill;
}

const absolute = value => typeof value === 'string' && (/^\//.test(value) || /^[a-zA-Z]:[\\/]/.test(value)) && !value.includes('\0');
const operationId = () => Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

// Every pane header reads one shared snapshot. Herdr runs each request as a new node process, so a
// request per header every 5 s grows with the number of panes and queues them all on the pane service.
const HEADER_SNAPSHOT_REUSE_MS = 4000;
const headerSnapshot = { inflight: null, reply: null, at: 0 };
async function fetchHeaderSnapshot(host, config) {
  const request = { version: 1, op: 'snapshot', operationId: operationId() };
  const result = await host.exec(config.nodePath, [config.cliPath, 'panes', 'request', '--json', JSON.stringify(request)], { timeout: 5000 });
  const reply = result.code === 0 ? JSON.parse(result.stdout) : null;
  return reply?.version === 1 && reply.kind === 'snapshot' && Array.isArray(reply.presentations) && reply.targetFacts && typeof reply.targetFacts === 'object' ? reply : null;
}
function readHeaderSnapshot(host, config) {
  const age = Date.now() - headerSnapshot.at;
  // A clock that stepped backwards gives a negative age; treat that reply as stale.
  if (headerSnapshot.reply && age >= 0 && age < HEADER_SNAPSHOT_REUSE_MS) return Promise.resolve(headerSnapshot.reply);
  if (headerSnapshot.inflight) return headerSnapshot.inflight;
  // Settle in callbacks, which run after the assignment below, so a failed request never stays cached.
  const pending = fetchHeaderSnapshot(host, config).then(
    reply => { headerSnapshot.inflight = null; if (reply) { headerSnapshot.reply = reply; headerSnapshot.at = Date.now(); } return reply; },
    error => { headerSnapshot.inflight = null; throw error; });
  headerSnapshot.inflight = pending;
  return pending;
}

export function initPaneHeaderProjection(view, cx, host) {
  const state = view.machineProjection = { closed: false, pending: false, timer: null };
  if (!cx || host.checking?.()) return;
  cx.spawn(async current => {
    try {
      const content = await host.readTextFile(`${host.appHome()}/mods/spider-machine-picker/config.json`);
      const config = content ? JSON.parse(content) : null;
      if (!config || config.version !== 1 || config.checkMode || !absolute(config.nodePath) || !absolute(config.cliPath) || state.closed) return;
      const refresh = async context => {
        if (state.pending || state.closed) return;
        state.pending = true;
        try {
          const reply = await readHeaderSnapshot(host, config);
          if (!state.closed && reply) {
            view.machineSnapshot = { presentations: reply.presentations, targetFacts: reply.targetFacts };
            context.notify();
          }
        } catch { /* Retain the last verified display until the next refresh. */ }
        finally { state.pending = false; }
      };
      await refresh(current);
      if (!state.closed) state.timer = current.timer?.every(5000, next => next.spawn(async context => refresh(context)));
    } catch { /* A missing configuration leaves native headers unchanged. */ }
  });
}

export function closePaneHeaderProjection(view) {
  if (!view.machineProjection) return;
  view.machineProjection.closed = true;
  view.machineProjection.timer?.cancel?.();
}
