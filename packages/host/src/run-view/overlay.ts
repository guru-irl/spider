import type { KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, matchesKey, truncateToWidth, visibleWidth, type Component, type Focusable, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from '@earendil-works/pi-tui';
import { ReaderPane, formatDuration, paintedChildHeights, renderRoleAccent, statusToken, type AgentSnapshot, type IconStyle, type ReaderAnchor } from '@spider/ui';
import { createPiRunView, type PiRunViewComponents, type PiRunViewOptions } from '@spider/herdr/viewers/pi-app';
import { TranscriptSanitizer } from '@spider/herdr/viewers/transcript';
import type { RunId, SteerReply } from '@spider/herdr/contracts';
import type { RunTranscriptSource } from '../herdr/run-transcript.js';
import { piTheme } from '../agents/theme-adapter.js';
import { startRunPlayback, type PlaybackState } from './playback.js';

const MIN_WIDTH = 24, MIN_HEIGHT = 9, STOP_WINDOW = 3000;
const clean = (text: string) => new TranscriptSanitizer().push(text);
const oneLine = (text: string) => clean(text).replace(/[\t\n]/g, ' ');

type Stop = { kind: 'idle' } | { kind: 'confirm'; until: number } | { kind: 'pending' } | { kind: 'error'; message: string };
type PaintedBlock = { item: Component; top: number; height: number };
export interface RunViewOverlayOptions {
  tui: TUI;
  theme: Theme;
  keys: KeybindingsManager;
  components: PiRunViewComponents;
  runId: RunId;
  cwd: string;
  ownerName?: string | null;
  source: RunTranscriptSource;
  readRun(): AgentSnapshot | undefined;
  subscribeFacts?(listener: () => void): () => void;
  readNotices?(): readonly string[];
  message?(text: string): Promise<SteerReply | null>;
  kill?(runId: RunId): void | Promise<void>;
  isCurrent?(): boolean;
  iconStyle?: IconStyle;
  spiderGlyphs?: boolean;
  hideThinking?: boolean;
  outputPad?: number;
  builtInRenderers?: PiRunViewOptions['builtInRenderers'];
  back(): void;
  now?(): number;
}
export interface RunViewOverlay extends Component, Focusable {
  capturesViewportInput: true;
  handleInput(data: string): void;
  dispose(): void;
}

export function createRunViewOverlay(o: RunViewOverlayOptions): RunViewOverlay {
  const { tui, theme, components, runId } = o;
  const now = o.now ?? Date.now;
  let disposed = false, leaving = false, focused = false;
  const request = () => { if (!disposed) tui.requestRender(); };
  const small = () => tui.terminal.columns < MIN_WIDTH || tui.terminal.rows < MIN_HEIGHT;
  const current = () => o.isCurrent?.() !== false;
  const adapter = piTheme(theme, o.iconStyle, o.spiderGlyphs);
  let facts = o.readRun();
  const view = createPiRunView({ ui: { terminal: tui.terminal, requestRender: request }, runName: facts?.name ?? runId,
    ownerName: o.ownerName ?? null, cwd: o.cwd, now, builtInRenderers: o.builtInRenderers,
    embedded: { components, theme, keys: o.keys, hideThinking: o.hideThinking, outputPad: o.outputPad },
  });
  if (o.message) view.onSteer(text => small() || !current()
    ? Promise.resolve({ accepted: false, delivered: false, queued: false, delivery: 'refused', error: 'The run view is not available.' })
    : o.message!(text));

  const factsText = new components.Text('', 1, 0);
  const empty = new components.Text('', 1, 0);
  const noticesText = new components.Text('', 1, 0);
  const { history, transcript, steers, composer, footer } = view.parts;
  let state: PlaybackState = { run: null, problem: null, readOnlyReason: null, canStop: false, completedMessages: 0 };
  let blocks: PaintedBlock[] = [];
  let chatStart = 0, chatHeight = 0;
  let unread = 0;
  let stop: Stop = { kind: 'idle' };
  let confirm: ReturnType<typeof setTimeout> | undefined;
  const clearConfirm = () => { clearTimeout(confirm); confirm = undefined; };
  let bodyHeight = 0, editorTop = 0, editorRows = 0, editorOffset = 0, fullEditorRows = 0;

  const reading = {
    render(width: number) {
      blocks = [];
      const output: string[] = [];
      const append = (item: Component, lines: readonly string[]) => {
        if (lines.length) blocks.push({ item, top: output.length, height: lines.length });
        output.push(...lines);
      };
      append(factsText, factsText.render(width));
      append(noticesText, noticesText.render(width));
      append(history, history.render(width));
      const chat = transcript.render(width);
      chatStart = output.length; chatHeight = chat.length;
      const heights = paintedChildHeights(transcript, width, chat.length);
      if (heights) {
        let at = 0;
        for (const [i, height] of heights.entries()) {
          append(transcript.children[i]!, chat.slice(at, at + height)); at += height;
        }
      } else append(transcript, chat);
      if (view.itemCount() === 0 && state.readOnlyReason !== 'Run not found.') {
        const done = state.run && ['done', 'failed', 'cancelled'].includes(state.run.status);
        empty.setText(theme.fg('dim', done ? 'No recorded conversation.' : 'Waiting for output.'));
        append(empty, empty.render(width));
      }
      return output;
    },
    invalidate() { factsText.invalidate(); history.invalidate(); noticesText.invalidate(); transcript.invalidate(); empty.invalidate(); },
  } satisfies Component;
  const pane = new ReaderPane(reading, { theme, requestRender: request }, { followEnd: true, anchor: {
    at(row) {
      const block = blocks.find(block => row >= block.top && row < block.top + block.height);
      return block && { item: block.item, offset: row - block.top };
    },
    locate({ item, offset }: ReaderAnchor) {
      const block = blocks.find(block => block.item === item);
      return block && block.top + Math.min(offset, block.height - 1);
    },
  } });

  function updateFacts() {
    facts = o.readRun() ?? facts;
    const bits = facts ? [facts.tokenCount !== undefined ? `${facts.tokenCount.toLocaleString('en-US')} tokens` : '',
      facts.costText ?? (facts.cost ? `$${facts.cost.toFixed(2)}` : ''),
      facts.compactionCount ? `${facts.compactionCount} ${facts.compactionCount === 1 ? 'compaction' : 'compactions'}` : ''].filter(Boolean) : [];
    const title = theme.fg('dim', `Run ${oneLine(runId)}${bits.length ? ' · ' + bits.map(oneLine).join(' · ') : ''}`);
    factsText.setText([title, ...(facts?.task ? [theme.fg('text', clean(facts.task)), ''] : [])].join('\n'));
    const notes = o.readNotices?.() ?? [];
    noticesText.setText(notes.map(note => theme.fg('muted', clean(note))).join('\n'));
    pane.invalidate(); request();
  }
  updateFacts();
  const offFacts = o.subscribeFacts?.(updateFacts);
  const offPlayback = startRunPlayback({ view, runId, cwd: o.cwd, task: facts?.task, source: o.source, changed(next, baseline) {
    if (disposed) return;
    if (pane.following || baseline) unread = 0;
    else unread += Math.max(0, next.completedMessages - state.completedMessages);
    const newSnapshot = state.run !== next.run;
    state = next;
    if (!next.canStop && stop.kind !== 'error') { stop = { kind: 'idle' }; clearConfirm(); }
    if (newSnapshot) updateFacts(); else { pane.invalidate(); request(); }
  } });
  const ageTimer = setInterval(() => { if (state.run?.status === 'running') request(); }, 1000);
  ageTimer.unref?.();

  function header(width: number): string {
    const status = state.run?.status ?? facts?.status;
    const role = oneLine(facts?.role ?? facts?.agent ?? 'agent');
    const name = oneLine(state.run?.name ?? facts?.name ?? runId);
    const sep = theme.fg('dim', ' · ');
    const turns = facts?.stepCount ?? 0;
    const start = facts?.startedAt ?? state.run?.startedAt ?? now();
    const age = formatDuration((state.run?.finishedAt ?? facts?.endedAt ?? now()) - start);
    const left = [theme.italic(renderRoleAccent(adapter, role, role)) + ' ' + theme.fg('toolTitle', theme.bold(name)),
      theme.fg((status ? statusToken(status) : 'dim') as Parameters<Theme['fg']>[0], status ?? 'waiting'),
      theme.fg('dim', `${turns} ${turns === 1 ? 'turn' : 'turns'}`), theme.fg('muted', age)].join(sep);
    const right = unread && !pane.following ? theme.fg('accent', `↓ ${unread} new`) : '';
    if (!right || visibleWidth(right) >= width) return truncateToWidth(left, width);
    return truncateToWidth(left, width - visibleWidth(right) - 1, '…', true) + ' ' + right;
  }

  function stopRun() {
    if (!o.kill || !state.canStop || !current() || stop.kind === 'pending') return;
    if (stop.kind !== 'confirm' || now() >= stop.until) {
      stop = { kind: 'confirm', until: now() + STOP_WINDOW };
      clearConfirm(); confirm = setTimeout(() => { stop = { kind: 'idle' }; request(); }, STOP_WINDOW); confirm.unref?.();
      request(); return;
    }
    clearConfirm(); stop = { kind: 'pending' }; request();
    void Promise.resolve().then(() => { if (!disposed && current()) return o.kill!(runId); }).catch(error => {
      if (disposed) return;
      const reason = oneLine(error instanceof Error ? error.message : String(error)).trim().slice(0, 120);
      stop = { kind: 'error', message: `Could not stop the run. ${reason}` }; request();
    });
  }
  const scroll = (move: () => void) => { move(); if (pane.following) unread = 0; request(); };
  const draftHint = () => view.getDraft().length ? 'Esc clear draft' : 'Esc back';

  return {
    capturesViewportInput: true,
    get focused() { return focused; },
    set focused(value) { focused = value; if (view.editor) view.editor.focused = value && !small(); },
    render(width) {
      const height = tui.terminal.rows;
      const fit = (rows: readonly string[]) => Array.from({ length: height }, (_, i) => truncateToWidth(rows[i] ?? '', width, '', true));
      if (small() || width < MIN_WIDTH) {
        if (view.editor) view.editor.focused = false;
        bodyHeight = 0; editorRows = 0;
        return fit([theme.fg('warning', 'Use a larger terminal'), theme.fg('dim', draftHint())]);
      }
      if (view.editor) view.editor.focused = focused;
      const tail = footer.render(width).slice(-2);
      const stopCanAct = Boolean(o.kill && state.canStop && current());
      const hint = theme.fg('dim', `${draftHint()}   PgUp/PgDn scroll   End follow${stopCanAct ? '   Alt+X stop' : ''}`);
      const stopNote = stop.kind === 'pending' ? 'Stopping the run…' : stop.kind === 'confirm' ? 'Alt+X again to stop this run' : stop.kind === 'error' ? stop.message : null;
      const note = stopNote ? theme.fg(stop.kind === 'error' ? 'error' : 'warning', stopNote) : state.problem ? theme.fg('warning', state.problem) : null;
      const available = Math.max(1, height - 3 - tail.length - Number(note !== null)); // Header, body and hints each get a row.
      const reason = !current() ? 'The owning session is unavailable. The saved log is read-only.' : state.readOnlyReason;
      const input = view.editor && current() ? composer.render(width) : reason ? new components.Text(theme.fg('dim', reason), 1, 0).render(width) : [];
      fullEditorRows = input.length;
      editorOffset = Math.max(0, input.findIndex(row => row.includes(CURSOR_MARKER)) - available + 1);
      const inputRows = input.slice(editorOffset, editorOffset + available);
      editorRows = inputRows.length;
      const chips = steers.render(width).slice(1);
      const chipLimit = Math.max(0, available - inputRows.length);
      const shownChips = chipLimit > 0 ? chips.slice(-chipLimit) : [];
      const dock = [...shownChips, ...inputRows, ...tail, ...(note ? [note] : []), hint];
      bodyHeight = Math.max(1, height - 1 - dock.length);
      editorTop = 1 + bodyHeight + shownChips.length;
      return fit([header(width), ...pane.render(width, bodyHeight), ...dock]);
    },
    invalidate() { pane.invalidate(); view.root.invalidate(); },
    handleInput(data) {
      if (disposed || leaving) return;
      if (matchesKey(data, 'escape')) {
        if (view.getDraft()) view.clearDraft();
        else { leaving = true; o.back(); }
        return;
      }
      if (small() || matchesKey(data, 'ctrl+c')) return;
      if (matchesKey(data, 'alt+x')) { stopRun(); return; }
      if (matchesKey(data, 'pageUp')) { scroll(() => pane.page(-1)); return; }
      if (matchesKey(data, 'pageDown')) { scroll(() => pane.page(1)); return; }
      if (matchesKey(data, 'end')) { scroll(() => pane.end()); return; }
      if (matchesKey(data, 'alt+up') || (!view.editor && matchesKey(data, 'up'))) { scroll(() => pane.scrollBy(-1)); return; }
      if (matchesKey(data, 'alt+down') || (!view.editor && matchesKey(data, 'down'))) { scroll(() => pane.scrollBy(1)); return; }
      if (matchesKey(data, 'ctrl+o')) { view.toggleTools(); pane.invalidate(); return; }
      if (matchesKey(data, 'ctrl+t')) { view.toggleThinking(); pane.invalidate(); return; }
      if (current()) view.editor?.handleInput(data);
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.type === 'wheel') {
        if (!small() && !disposed) scroll(() => pane.scrollBy(event.wheelDelta ?? 0));
        return { handled: true };
      }
      if (disposed || small()) return;
      const result = pane.handleMouse({ ...event, y: event.y - 1, height: bodyHeight });
      if (result) { if (pane.following) unread = 0; return result; }
      if (event.y >= editorTop && event.y < editorTop + editorRows && view.editor && current()) {
        const hit = view.editor.handleMouse?.({ ...event, y: event.y - editorTop + editorOffset, height: fullEditorRows });
        if (hit) return { ...hit, focus: false };
      }
      const row = pane.rowAt(event.y - 1);
      if (row === undefined || row < chatStart || row >= chatStart + chatHeight || event.x >= event.width - 1) return;
      const hit = transcript.handleMouse({ ...event, y: row - chatStart, width: event.width - 1, height: chatHeight });
      if (hit) {
        if (event.type === 'click') pane.invalidate();
        return { handled: true, capture: hit.capture, render: hit.render, focus: false };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true; clearInterval(ageTimer); clearConfirm();
      offFacts?.(); offPlayback(); pane.dispose(); view.dispose();
    },
  };
}
