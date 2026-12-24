import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { sessionHistory } from "../session-history.js";
import { sessionIdOf } from "../session-context";
import { backgroundWarning } from "../warnings/index.js";
import { answerText } from "./actions";
import { hasDecisionUi, type DecisionSession } from "./session";
import type { AnsweredDecision, DecisionAnswer, DecisionId } from "./types";

export const DECISION_MESSAGE_TYPE = "spider.decision";
export type DecisionMessageDetails = {
  sessionId: string; id: DecisionId; answerSeq: number; title: string; answer: DecisionAnswer; note?: string;
};
type DecisionMessage = Omit<Parameters<ExtensionAPI["sendMessage"]>[0], "details"> & { details: DecisionMessageDetails };

export function makeDecisionMessage(decision: AnsweredDecision): DecisionMessage {
  const { sessionId, id, answerSeq, title, question, answer, note } = decision;
  return {
    customType: DECISION_MESSAGE_TYPE,
    content: [`User decision ${id}: ${title}`, `Question: ${question}`, `Answer: ${answerText(answer)}`,
      ...(note === undefined ? [] : [`Note: ${note}`])].join("\n"),
    display: true,
    details: { sessionId, id, answerSeq, title, answer, ...(note === undefined ? {} : { note }) },
  };
}

type SendTarget = "triggeredTurn" | "steered" | number;
type Attempt = { kind: "sending"; decision: AnsweredDecision; target: SendTarget }
  | { kind: "nextPrompt" | "failed"; decision: AnsweredDecision };
type Activation = {
  session: DecisionSession;
  run: number;
  attempt?: Attempt;
  cancelWake?: () => void;
};
const receiptKey = ({ id, answerSeq, title, answer, note }: Partial<DecisionMessageDetails>) =>
  JSON.stringify([id, answerSeq, title, answer?.kind, answer?.kind === "options" ? answer.labels : answer?.text, note]);

export function installDecisionDelivery(
  pi: Pick<ExtensionAPI, "on" | "sendMessage">,
  active: () => DecisionSession | undefined,
  compacting: () => boolean,
): { wake(): void; steered(): void; dispose(): void } {
  let activation: Activation | undefined;
  let disposed = false;

  function current(state: Activation): boolean {
    return !disposed && activation === state && active() === state.session && state.session.admitted();
  }
  function reset(): void {
    activation?.cancelWake?.();
    activation = undefined;
  }
  function notifyFailure(state: Activation, message: string): void {
    if (!current(state)) return;
    backgroundWarning(state.session.ctx, message, "decisions");
  }
  function fail(state: Activation, decision: AnsweredDecision): void {
    state.attempt = { kind: "failed", decision };
    notifyFailure(state, `Answer ${decision.id} was saved but not delivered. Spider can try again when you reopen the session.`);
  }
  function reconcile(state: Activation): AnsweredDecision[] {
    const { session } = state;
    const pending = session.store.pendingAnswers();
    if (pending.length === 0 && !state.attempt) return pending;
    const collect = (entries: Iterable<SessionEntry>) => {
      const latest = new Map<string, number>();
      for (const entry of entries) {
        if (entry.type !== "custom_message" || entry.customType !== DECISION_MESSAGE_TYPE) continue;
        const details = entry.details as Partial<DecisionMessageDetails> | null | undefined;
        if (details?.sessionId === session.sessionId && typeof details.id === "string" && typeof details.answerSeq === "number") {
          const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
          if (!Number.isFinite(time)) continue;
          const key = receiptKey(details);
          latest.set(key, Math.max(latest.get(key) ?? time, time));
        }
      }
      return latest;
    };
    const manager = session.ctx.sessionManager, history = sessionHistory(manager);
    // Evidence is physical: an abandoned branch can carry a delivered answer.
    const read = history.kind === "windowed"
      ? history.entries({ select: [{ type: "custom_message", customType: DECISION_MESSAGE_TYPE }] }, collect)
      : history.kind === "stock" ? { kind: "known" as const, value: collect(manager.getEntries()) } : history;
    if (read.kind === "unknown") throw new Error("Session history is unavailable");
    const hasReceipt = (decision: AnsweredDecision) => {
      const time = read.value.get(receiptKey(decision));
      // Allow 60 seconds of clock skew between the answer and receipt.
      return time !== undefined && time >= decision.answeredAt - 60_000;
    };
    const unaccepted = pending.filter(decision => {
      if (!hasReceipt(decision)) return true;
      session.store.markDelivered(decision.id);
      return false;
    });
    const attempted = state.attempt?.decision;
    if (attempted && hasReceipt(attempted)) state.attempt = undefined;
    return unaccepted;
  }
  function send(state: Activation, decision: AnsweredDecision, target: SendTarget): void {
    const message = makeDecisionMessage(decision);
    state.attempt = { kind: "sending", decision, target };
    try {
      pi.sendMessage(message, target === "triggeredTurn" ? { triggerTurn: true } : { deliverAs: "steer" });
    } catch { fail(state, decision); }
  }
  function drive(state: Activation): void {
    if (!current(state) || state.attempt) return;
    const ctx = state.session.ctx;
    if (!hasDecisionUi(ctx) || typeof pi.sendMessage !== "function" || typeof ctx.isIdle !== "function") return;
    // During manual compaction the shared queue owns the trigger. Reserve the
    // answer's position now, but acknowledge only its physical session entry.
    const queued = compacting();
    const running = !queued && ctx.signal !== undefined;
    if (!queued && !running && !ctx.isIdle()) return;
    let head: AnsweredDecision | undefined;
    try { [head] = reconcile(state); }
    catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); return; }
    if (!head) return;
    send(state, head, running ? state.run : "triggeredTurn");
  }
  function wake(): void {
    const state = activation;
    if (!state || !current(state) || state.cancelWake || state.attempt || !hasDecisionUi(state.session.ctx)) return;
    const run = () => {
      state.cancelWake = undefined;
      drive(state);
    };
    // Never call a turn-starting API on the session-start or context event stack.
    const immediate = setImmediate(run);
    state.cancelWake = () => clearImmediate(immediate);
  }
  function stateFor(ctx: ExtensionContext): Activation | undefined {
    const state = activation;
    if (state && current(state) && sessionIdOf(ctx) === state.session.sessionId) return state;
  }
  function boundary(ctx: ExtensionContext, settled: boolean): void {
    const state = stateFor(ctx);
    if (!state || (!state.attempt && !settled)) return;
    if (state.attempt?.kind === "sending") {
      let head: AnsweredDecision | undefined;
      try { [head] = reconcile(state); }
      catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); return; }
      // A live context hook can queue a steer before Pi polls for it again.
      // Deferring that send lets the run settle and can start an extra turn.
      if (!state.attempt && head && !settled && ctx.signal?.aborted === false) {
        send(state, head, state.run);
        return;
      }
    }
    if (!state.attempt) wake();
    else if (settled && state.attempt.kind === "sending" && (state.attempt.target === state.run || state.attempt.target === "steered")) {
      // The carrying run ended without a receipt (for example, Escape cleared
      // Pi's steer queue). Wait for the next prompt instead of restarting here.
      state.attempt = { kind: "nextPrompt", decision: state.attempt.decision };
    }
  }
  const unsubscribe = [
    pi.on("session_start", (_event, ctx) => {
      reset();
      const session = active();
      if (disposed || !session || session.sessionId !== sessionIdOf(ctx) || !session.admitted()) return;
      const state = activation = { session, run: 0 };
      // Even a headless activation can acknowledge messages already in the transcript.
      try { if (reconcile(state).length > 0) wake(); }
      catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); }
    }),
    pi.on("session_shutdown", reset),
    pi.on("before_agent_start", (event, ctx) => {
      const state = stateFor(ctx);
      if (!state) return;
      ++state.run;
      const attempt = state.attempt;
      if (attempt?.kind === "nextPrompt" && event.messageType === "user") {
        // Return a message for this run only. A failed preflight cannot leave a
        // second copy in Pi's nextTurn queue for the next recovery to race with.
        state.attempt = { kind: "sending", decision: attempt.decision, target: state.run };
        return { message: makeDecisionMessage(attempt.decision) };
      }
      if (attempt?.kind !== "sending" || attempt.target !== "triggeredTurn" ||
        event.messageType !== "custom" || event.message.customType !== DECISION_MESSAGE_TYPE) return;
      // Pi can defer a triggered turn while emitting the previous run's settle.
      // Claim it by its own trigger, not whichever agent event arrives next.
      const details = event.message.details as Partial<DecisionMessageDetails> | undefined;
      if (details?.sessionId === state.session.sessionId && details.id === attempt.decision.id && details.answerSeq === attempt.decision.answerSeq) {
        attempt.target = state.run;
      }
    }),
    pi.on("agent_start", (_event, ctx) => {
      const state = stateFor(ctx);
      const attempt = state?.attempt;
      if (!state || attempt?.kind !== "sending" || typeof attempt.target !== "number" || attempt.target >= state.run) return;
      // No settle after a failed preflight. Reconcile before releasing the
      // stale attempt, and never release a trigger Pi hasn't started yet.
      try { reconcile(state); }
      catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); return; }
      state.attempt = undefined;
      wake();
    }),
    // Observe only. Changing the message list here makes Pi rebuild the request.
    pi.on("context", (_event, ctx) => { boundary(ctx, false); }),
    pi.on("agent_settled", (_event, ctx) => { boundary(ctx, true); }),
    pi.on("session_compact", (_event, ctx) => {
      const state = stateFor(ctx);
      if (!state) return;
      try {
        if (reconcile(state).length === 0) return;
      } catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); return; }
      wake();
    }),
    pi.on("session_compact_failed", (_event, ctx) => { if (stateFor(ctx)) wake(); }),
  ];
  return {
    wake,
    steered() {
      // A queued trigger released into a starting or running turn becomes a
      // steer. Its run may not have reached before_agent_start yet.
      const attempt = activation?.attempt;
      if (attempt?.kind === "sending" && attempt.target === "triggeredTurn") attempt.target = "steered";
    },
    dispose() {
      disposed = true;
      reset();
      for (const remove of unsubscribe) remove?.();
    },
  };
}
