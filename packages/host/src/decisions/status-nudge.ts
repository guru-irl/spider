import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { latestCustomEntry, type HistoryRead } from "../session-history.js";
import type { DecisionSession } from "./session";

export const STATUS_NUDGE = "Update the Spider status report now with spider status set.";
const CLOCK_ENTRY = "spider.status-clock";

type Checkpoint = { sessionId: string; reportVersion: number; activeMs: number; lastNudgeAtActiveMs: number };
type Clock = {
  session: DecisionSession;
  checkpoint: Checkpoint;
  startedAt?: number;
  dirty: boolean;
  unsubscribe: () => void;
};

function restoreCheckpoint(session: DecisionSession, reportVersion: number): HistoryRead<Checkpoint | undefined> {
  const manager = session.ctx.sessionManager;
  // A stock host without session-entry APIs can still count time for this activation.
  const read = latestCustomEntry(manager, CLOCK_ENTRY, () => manager.getEntries?.(),
    entry => (entry.data as Partial<Checkpoint> | undefined)?.sessionId === session.sessionId);
  if (read.kind === "unknown") return read;
  const data = read.value?.data as Partial<Checkpoint> | undefined;
  if (data?.reportVersion === reportVersion && typeof data.activeMs === "number" && Number.isFinite(data.activeMs) &&
      typeof data.lastNudgeAtActiveMs === "number" && Number.isFinite(data.lastNudgeAtActiveMs) &&
      data.lastNudgeAtActiveMs >= 0 && data.lastNudgeAtActiveMs <= data.activeMs) {
    return { kind: "known", value: { sessionId: session.sessionId, reportVersion, activeMs: data.activeMs, lastNudgeAtActiveMs: data.lastNudgeAtActiveMs } };
  }
  return { kind: "known", value: undefined };
}

export function installStatusNudge(
  pi: Pick<ExtensionAPI, "on" | "appendEntry" | "sendMessage">,
  ports: { active(): DecisionSession | undefined; minutes(): number; now(): number },
): () => void {
  let clock: Clock | undefined;
  function activeClock() {
    return clock && ports.active() === clock.session ? clock : undefined;
  }
  function checkpoint(state: Clock) {
    if (state.startedAt !== undefined) {
      const elapsed = ports.now() - state.startedAt;
      state.checkpoint.activeMs += elapsed;
      state.dirty ||= elapsed > 0;
      state.startedAt = undefined;
    }
    if (state.dirty) {
      pi.appendEntry?.(CLOCK_ENTRY, { ...state.checkpoint });
      state.dirty = false;
    }
  }
  function clear() {
    const previous = clock;
    clock = undefined;
    previous?.unsubscribe();
  }
  const hooks = [
    pi.on("session_start", event => {
      clear();
      const session = ports.active();
      if (!session) return;
      const reportVersion = session.store.viewStatus()?.version ?? 0;
      const restored = event.reason !== "new" && event.reason !== "fork" ? restoreCheckpoint(session, reportVersion) : undefined;
      if (restored?.kind === "unknown") {
        session.ctx.ui.notify("Could not restore the saved status clock. Session history is unavailable.", "warning");
        return;
      }
      const state: Clock = {
        session, dirty: false,
        checkpoint: restored?.value ?? { sessionId: session.sessionId, reportVersion, activeMs: 0, lastNudgeAtActiveMs: 0 },
        unsubscribe: session.subscribe(change => {
          if (change.kind !== "status") return;
          state.checkpoint = { sessionId: session.sessionId, reportVersion: change.status.version, activeMs: 0, lastNudgeAtActiveMs: 0 };
          if (state.startedAt !== undefined) state.startedAt = ports.now();
          state.dirty = true;
        }),
      };
      clock = state;
    }),
    pi.on("agent_start", () => {
      const state = activeClock();
      if (state) state.startedAt ??= ports.now();
    }),
    pi.on("turn_end", () => {
      const state = activeClock();
      if (!state || state.startedAt === undefined) return;
      const point = state.checkpoint;
      const activeMs = point.activeMs + (ports.now() - state.startedAt);
      if (activeMs - point.lastNudgeAtActiveMs < ports.minutes() * 60_000) return;
      try {
        // Keep the reminder in later prompts without starting another turn.
        pi.sendMessage({ customType: "spider.status_nudge", content: STATUS_NUDGE, display: false }, { triggerTurn: false });
      } catch {
        // Admission can refuse the write. Leave the reminder due for the next turn boundary.
        return;
      }
      point.lastNudgeAtActiveMs = activeMs;
      state.dirty = true;
    }),
    pi.on("agent_end", () => {
      const state = activeClock();
      if (state) checkpoint(state);
    }),
    pi.on("session_shutdown", () => {
      // The session owner closes its store first. The clock needs only its in-memory state.
      try { if (clock) checkpoint(clock); }
      finally { clear(); }
    }),
  ];
  return () => { clear(); for (const unsubscribe of hooks) unsubscribe?.(); };
}
