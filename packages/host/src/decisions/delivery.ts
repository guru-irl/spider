import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionIdOf } from "../session-context";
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

type Attempt = { kind: "sending" | "failed"; decision: AnsweredDecision };
type Activation = { session: DecisionSession; attempt?: Attempt; scheduled?: ReturnType<typeof setImmediate> };
const receiptKey = (id: string, answerSeq: number) => `${id}:${answerSeq}`;

export function installDecisionDelivery(
  pi: Pick<ExtensionAPI, "on" | "sendMessage">,
  active: () => DecisionSession | undefined,
): { wake(): void; dispose(): void } {
  let activation: Activation | undefined;
  let disposed = false;

  function current(state: Activation): boolean {
    return !disposed && activation === state && active() === state.session && state.session.admitted();
  }
  function reset(): void {
    if (activation?.scheduled !== undefined) clearImmediate(activation.scheduled);
    activation = undefined;
  }
  function notifyFailure(state: Activation, message: string): void {
    if (!current(state)) return;
    try { if (state.session.ctx.hasUI) state.session.ctx.ui.notify(message, "warning"); } catch { /* the answer remains pending */ }
  }
  function fail(state: Activation, decision: AnsweredDecision): void {
    state.attempt = { kind: "failed", decision };
    notifyFailure(state, `Answer ${decision.id} was saved but not delivered. Spider can try again when you reopen the session.`);
  }
  function reconcile(state: Activation): AnsweredDecision[] {
    const { session } = state;
    const pending = session.store.pendingAnswers();
    if (pending.length === 0 && !state.attempt) return pending;
    const accepted = new Set<string>();
    // getEntries includes messages on branches other than the session's current leaf.
    for (const entry of session.ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom_message" || entry.customType !== DECISION_MESSAGE_TYPE) continue;
      const details = entry.details as Partial<DecisionMessageDetails> | null | undefined;
      if (details?.sessionId === session.sessionId && typeof details.id === "string" && typeof details.answerSeq === "number") {
        accepted.add(receiptKey(details.id, details.answerSeq));
      }
    }
    const unaccepted = pending.filter(decision => {
      if (!accepted.has(receiptKey(decision.id, decision.answerSeq))) return true;
      session.store.markDelivered(decision.id);
      return false;
    });
    const attempted = state.attempt?.decision;
    if (attempted && accepted.has(receiptKey(attempted.id, attempted.answerSeq))) state.attempt = undefined;
    return unaccepted;
  }
  function drive(state: Activation): void {
    if (!current(state) || state.attempt) return;
    const ctx = state.session.ctx;
    if (!hasDecisionUi(ctx) || typeof pi.sendMessage !== "function" || typeof ctx.isIdle !== "function") return;
    const running = ctx.signal !== undefined;
    if (!running && !ctx.isIdle()) return; // Manual compaction is busy but cannot take a steer.
    let head: AnsweredDecision | undefined;
    try { [head] = reconcile(state); }
    catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); return; }
    if (!head) return;
    state.attempt = { kind: "sending", decision: head };
    try { pi.sendMessage(makeDecisionMessage(head), running ? { deliverAs: "steer" } : { triggerTurn: true }); }
    catch { fail(state, head); }
  }
  function wake(): void {
    const state = activation;
    if (!state || !current(state) || state.scheduled !== undefined || state.attempt || !hasDecisionUi(state.session.ctx)) return;
    // Never call a turn-starting API on the session-start or context event stack.
    state.scheduled = setImmediate(() => {
      state.scheduled = undefined;
      drive(state);
    });
  }
  function stateFor(ctx: ExtensionContext): Activation | undefined {
    const state = activation;
    if (state && current(state) && sessionIdOf(ctx) === state.session.sessionId) return state;
  }
  function boundary(ctx: ExtensionContext, settled: boolean, aborted = false): void {
    const state = stateFor(ctx);
    if (!state) return;
    if (!state.attempt && settled) wake();
    if (state.attempt?.kind !== "sending") return;
    const { decision } = state.attempt;
    try { reconcile(state); }
    catch { fail(state, decision); return; }
    if (!state.attempt) wake();
    else if (aborted) {
      // Escape clears Pi's steer queue. Preserve the user's stop and carry the answer
      // with the next prompt instead of starting another turn here.
      try { pi.sendMessage(makeDecisionMessage(decision), { deliverAs: "nextTurn" }); }
      catch { fail(state, decision); }
    } else if (settled) fail(state, decision);
  }
  const unsubscribe = [
    pi.on("session_start", (_event, ctx) => {
      reset();
      const session = active();
      if (disposed || !session || session.sessionId !== sessionIdOf(ctx) || !session.admitted()) return;
      const state = activation = { session };
      // Even a headless activation can acknowledge messages already in the transcript.
      try { if (reconcile(state).length > 0) wake(); }
      catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); }
    }),
    pi.on("session_shutdown", reset),
    pi.on("context", (_event, ctx) => { boundary(ctx, false); }),
    pi.on("agent_settled", (event, ctx) => { boundary(ctx, true, event.aborted); }),
    pi.on("session_compact", (_event, ctx) => {
      const state = stateFor(ctx);
      if (!state) return;
      try { reconcile(state); }
      catch { notifyFailure(state, "Could not read saved decision answers. Run /doctor."); return; }
      wake();
    }),
    pi.on("session_compact_failed", (_event, ctx) => { if (stateFor(ctx)) wake(); }),
  ];
  return {
    wake,
    dispose() {
      disposed = true;
      reset();
      for (const remove of unsubscribe) remove?.();
    },
  };
}
