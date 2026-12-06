import { realpathSync } from 'node:fs';
import { isReplyableRunPhase, RUN_VIEW_PROTOCOL, type RunId, type RunSummary, type RunViewFrame, type RunViewInfo } from '@spider/herdr/contracts';
import { SessionTail } from '@spider/herdr/viewers/session-tail';
import { TranscriptMessages, TranscriptSanitizer } from '@spider/herdr/viewers/transcript';
import type { PiRunView, ViewState } from '@spider/herdr/viewers/pi-app';
import type { RunTranscriptSource } from '../herdr/run-transcript.js';

const TERMINAL = new Set<RunSummary['status']>(['done', 'failed', 'cancelled']);
const FALLBACK_EVENTS = new Set(['message', 'tool_intent', 'tool_result', 'log', 'error']);
const UNAVAILABLE = 'The owning session is unavailable. The saved log is read-only.';
const FILE_UNAVAILABLE = 'Saved transcript is unavailable.';

export interface PlaybackState {
  run: RunSummary | null;
  problem: string | null;
  readOnlyReason: string | null;
  canStop: boolean;
  completedMessages: number;
}

interface PlaybackOptions {
  view: PiRunView;
  runId: RunId;
  cwd: string;
  task?: string;
  source: RunTranscriptSource;
  changed(state: PlaybackState, baseline: boolean): void;
}

/** Read and subscribe outside render. A failed refresh never drops the last good rows. */
export function startRunPlayback({ view, runId, cwd, task, source, changed }: PlaybackOptions): () => void {
  let run: RunSummary | null = null, info: RunViewInfo | undefined;
  let currentFile: string | null = null, loadedFile: string | null = null;
  let tail: SessionTail | null = null;
  let problem: string | null = null, recordGap = false, foreign = false, ownerMissing = false, notFound = false;
  let closed = false, ended = false, opening = true, skipBrief = true, savedCwd: string | null = null;
  let interval: ReturnType<typeof setInterval> | undefined;
  let drain: ReturnType<typeof setTimeout> | undefined;
  let off: (() => void) | undefined;
  const messages = new TranscriptMessages();
  const fallbackText = new TranscriptSanitizer();
  let recordedMessages = 0;

  function update(baseline = false) {
    const status = run?.status ?? null;
    const readOnlyReason = notFound ? 'Run not found.'
      : ownerMissing ? UNAVAILABLE
      : foreign ? 'This run is history from another machine. The saved log is read-only.'
      : status === null ? 'Waiting for the run.'
      : !isReplyableRunPhase(status) ? `This run is ${status}.`
      : run?.childMode === 'print' ? 'This is a one-shot print child. Start a new run to change its brief.'
      : !run?.canSteer ? 'The owning session has no live RPC pipe.'
      : null;
    const state: ViewState = { status, steerable: !ended && readOnlyReason === null, reachable: !ownerMissing, readOnlyReason };
    view.setState(state);
    changed({ run, problem, readOnlyReason, canStop: !ended && !ownerMissing && !foreign && !notFound && status !== null && !TERMINAL.has(status)
      && (status !== 'waiting' || run?.canSteer === true),
      completedMessages: view.completedAssistantMessages + recordedMessages }, opening || baseline);
  }

  function readSaved(final = false, baseline = false) {
    clearTimeout(drain); drain = undefined;
    if (!tail || !currentFile || closed || (ended && !final)) return;
    try {
      // The source has checked the owned path. Recheck it before opening again,
      // including its ancestors; SessionTail checks the opened file itself.
      if (realpathSync(currentFile) !== currentFile) throw new Error('Unverified transcript path');
      const page = tail.read();
      if (page.missing) throw new Error('Missing transcript');
      const replace = loadedFile !== currentFile || page.reset;
      if (replace) {
        view.reset(); if (info) view.setRunInfo(info);
        loadedFile = currentFile; recordGap = false; savedCwd = null;
        skipBrief = !page.truncatedHead;
      }
      const recovered = problem !== null;
      problem = null;
      if (savedCwd !== (page.cwd ?? cwd)) {
        savedCwd = page.cwd ?? cwd;
        view.addEntries([{ type: 'session', cwd: savedCwd }]);
      }
      if (page.truncatedHead) {
        view.setHistoryTruncated(); view.notice('Earlier messages are not shown. Showing the saved tail.');
      }
      if (!recordGap && (page.invalid || (final && !page.hasMore && page.incompleteTail))) {
        view.setHistoryTruncated(); view.notice('Some saved session records could not be shown.'); recordGap = true;
      }
      const entries = page.entries.filter(entry => {
        if (!entry || typeof entry !== 'object' || !('type' in entry)) return true;
        if (entry.type === 'session') return false;
        if (!skipBrief || entry.type !== 'message' || !('message' in entry)) return true;
        const message = entry.message as { role?: string; content?: string | Array<{ type?: string; text?: string }> } | null;
        if (message?.role !== 'user') return true;
        skipBrief = false;
        const text = typeof message.content === 'string' ? message.content
          : Array.isArray(message.content) ? message.content.filter(part => part?.type === 'text').map(part => part.text).join('') : '';
        return !task || text.trim() !== task.trim();
      });
      if (entries.length) view.addEntries(entries);
      if (recovered || replace || entries.length || page.invalid || final || baseline) update(baseline || replace);
      if (page.hasMore) { drain = setTimeout(() => readSaved(final, baseline || opening || replace), 0); drain.unref?.(); }
    } catch { problem = FILE_UNAVAILABLE; update(baseline); }
  }

  const stop = () => { clearInterval(interval); interval = undefined; clearTimeout(drain); drain = undefined; off?.(); off = undefined; };
  function receive(frame: RunViewFrame) {
    if (closed || ended || frame.runId !== runId) return;
    switch (frame.kind) {
      case 'snapshot': {
        run = frame.data.run; info = frame.data.view;
        const file = info?.sessionFile ?? null;
        if (file !== currentFile) {
          currentFile = file; tail = file ? new SessionTail(file) : null;
          if (!file && loadedFile) problem = FILE_UNAVAILABLE;
        }
        if (info) view.setRunInfo(info);
        if (run.name) view.setRunName(run.name);
        readSaved(); update();
        break;
      }
      case 'live': {
        if (!currentFile || currentFile !== loadedFile || problem) return;
        const event = frame.data.event;
        view.live(event);
        if (event.type === 'message_end' || event.type === 'tool_execution_end') readSaved();
        update();
        break;
      }
      case 'event': {
        if (loadedFile) return; // Keep saved and fallback playback disjoint.
        const text = fallbackText.push(frame.data.text);
        if (text) view.text(text);
        for (const event of frame.data.events) {
          const show = messages.shouldRender(event);
          if (event.type === 'message') recordedMessages++;
          if (show && FALLBACK_EVENTS.has(event.type)) view.text(event.summary ?? event.tool ?? '');
        }
        update();
        break;
      }
      case 'gap': {
        if (frame.data.reason.startsWith('Transcript unavailable on this machine.')) {
          foreign = true; problem = frame.data.reason;
        } else if (frame.data.reason !== 'transcript-missing' || loadedFile) problem = FILE_UNAVAILABLE;
        update();
        break;
      }
      case 'end': {
        ended = true; stop();
        if (frame.data.reason === 'finished') readSaved(true);
        else if (frame.data.reason === 'run-not-owned') notFound = true;
        else ownerMissing = true;
        update();
        break;
      }
    }
  }
  try {
    const unsubscribe = source.subscribe(runId, null, receive, { view: RUN_VIEW_PROTOCOL });
    if (ended) unsubscribe(); else off = unsubscribe;
  } catch (error) {
    notFound = (error as { code?: string })?.code === 'run-not-owned';
    ownerMissing = !notFound;
    update(true);
  }
  opening = false;
  if (!ended && off) { interval = setInterval(readSaved, 1000); interval.unref?.(); }
  return () => { if (!closed) { closed = true; stop(); source.dispose(); } };
}
