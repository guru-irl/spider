import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionIdOf } from "../session-context";
import { backgroundWarning } from "../warnings/index.js";
import { answerText } from "./actions";
import { hasDecisionUi, type DecisionSession } from "./session";
import { DECISION_MESSAGE_TYPE, DecisionHistoryError, readDecisionReceipts, type DecisionReceipt } from "./store";
import type { AnsweredDecision, DecisionAnswer, DecisionId } from "./types";

export { DECISION_MESSAGE_TYPE } from "./store";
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

type SendTarget = "triggeredTurn" | number;
type Attempt = { kind: "sending"; decision: AnsweredDecision; target: SendTarget }
  | { kind: "nextPrompt" | "failed"; decision: AnsweredDecision };
type Activation = {
  session: DecisionSession;
  run: number;
  warnedConflicts: Set<string>;
  attempt?: Attempt;
  cancelWake?: () => void;
  manualCompactionFinishing?: boolean;
};
const receiptKey = ({ id, answerSeq }: Pick<DecisionMessageDetails, "id" | "answerSeq">) => `${id}:${answerSeq}`;

function matchesReceipt(receipt: DecisionReceipt, decision: AnsweredDecision): boolean {
  // Content also binds the question, which the receipt details don't carry.
  // Keep the existing format and compare exact payloads, without normalizing history.
  return receipt.content === makeDecisionMessage(decision).content && receipt.title === decision.title &&
    isDeepStrictEqual(receipt.answer, decision.answer) && receipt.note === decision.note;
}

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
    activation?.cancelWake?.();
    activation = undefined;
  }
  function notifyFailure(state: Activation, message: string): void {
    if (!current(state)) return;
    backgroundWarning(state.session.ctx, message, "decisions");
  }
  function readFailure(state: Activation, error: unknown): void {
    const advice = error instanceof DecisionHistoryError ? error.message : "Run /doctor.";
    notifyFailure(state, `Could not read saved decision answers. ${advice}`);
  }
  function fail(state: Activation, decision: AnsweredDecision): void {
    state.attempt = { kind: "failed", decision };
    notifyFailure(state, `Answer ${decision.id} was saved but not delivered. Spider can try again when you reopen the session.`);
  }
  function reconcile(state: Activation): AnsweredDecision | undefined {
    const { session } = state;
    const pending = session.store.pendingAnswers();
    if (pending.length === 0 && !state.attempt) return;
    const byKey = new Map(pending.map(decision => [receiptKey(decision), decision]));
    const attemptedKey = state.attempt && receiptKey(state.attempt.decision);
    const { evidence, attemptHasReceipt } = readDecisionReceipts(session.ctx.sessionManager, session.sessionId, receipts => {
      const evidence = new Map<string, "match" | "conflict">();
      let attemptHasReceipt = false;
      for (const receipt of receipts) {
        const key = receiptKey(receipt);
        if (key === attemptedKey) attemptHasReceipt = true;
        const decision = byKey.get(key);
        // A divergent duplicate makes the identity ambiguous even if another receipt matches.
        if (decision && evidence.get(key) !== "conflict") {
          evidence.set(key, matchesReceipt(receipt, decision) ? "match" : "conflict");
        }
      }
      return { evidence, attemptHasReceipt };
    });
    if (attemptedKey && (attemptHasReceipt || !byKey.has(attemptedKey))) state.attempt = undefined;
    let head: AnsweredDecision | undefined;
    let blocked = false;
    for (const decision of pending) {
      const key = receiptKey(decision);
      switch (evidence.get(key)) {
        case "match":
          session.store.markDelivered(decision.id);
          break;
        case "conflict":
          blocked = true;
          if (!state.warnedConflicts.has(key)) {
            state.warnedConflicts.add(key);
            notifyFailure(state, `Answer ${decision.id}: The delivery receipt conflicts with the saved answer. Delivery is on hold. Keep this session's history and ask for help resolving the conflict.`);
          }
          break;
        case undefined:
          if (!blocked) head ??= decision;
          break;
      }
    }
    return head;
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
    const running = ctx.signal !== undefined;
    if (!running && !ctx.isIdle()) {
      // Pi emits successful session_compact before awaiting the remaining hooks
      // and exposes no later extension event. Wait for idle without sending yet.
      if (state.manualCompactionFinishing) wake(true);
      return;
    }
    state.manualCompactionFinishing = false;
    let head: AnsweredDecision | undefined;
    try { head = reconcile(state); }
    catch (error) { readFailure(state, error); return; }
    if (!head) return;
    send(state, head, running ? state.run : "triggeredTurn");
  }
  function wake(waitForCompaction = false): void {
    const state = activation;
    if (!state || !current(state) || state.cancelWake || state.attempt || !hasDecisionUi(state.session.ctx)) return;
    const run = () => {
      state.cancelWake = undefined;
      drive(state);
    };
    // Never call a turn-starting API on the session-start or context event stack.
    if (waitForCompaction) {
      const timer = setTimeout(run, 50).unref();
      state.cancelWake = () => clearTimeout(timer);
    } else {
      const immediate = setImmediate(run);
      state.cancelWake = () => clearImmediate(immediate);
    }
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
      try { head = reconcile(state); }
      catch (error) { readFailure(state, error); return; }
      // A live context hook can queue a steer before Pi polls for it again.
      // Deferring that send lets the run settle and can start an extra turn.
      if (!state.attempt && head && !settled && ctx.signal?.aborted === false) {
        send(state, head, state.run);
        return;
      }
    }
    if (!state.attempt) wake();
    else if (settled && state.attempt.kind === "sending" && state.attempt.target === state.run) {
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
      const state = activation = { session, run: 0, warnedConflicts: new Set<string>() };
      // Even a headless activation can acknowledge messages already in the transcript.
      try { if (reconcile(state)) wake(); }
      catch (error) { readFailure(state, error); }
    }),
    pi.on("session_shutdown", reset),
    pi.on("before_agent_start", (event, ctx) => {
      const state = stateFor(ctx);
      if (!state) return;
      ++state.run;
      const attempt = state.attempt;
      if (attempt?.kind === "nextPrompt" && event.messageType === "user") {
        let head: AnsweredDecision | undefined;
        try { head = reconcile(state); }
        catch (error) { readFailure(state, error); return; }
        if (state.attempt !== attempt || !head || receiptKey(head) !== receiptKey(attempt.decision)) return;
        // Return a message for this run only. A failed preflight cannot leave a
        // second copy in Pi's nextTurn queue for the next recovery to race with.
        state.attempt = { kind: "sending", decision: head, target: state.run };
        return { message: makeDecisionMessage(head) };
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
      catch (error) { readFailure(state, error); return; }
      state.attempt = undefined;
      wake();
    }),
    // Observe only. Changing the message list here makes Pi rebuild the request.
    pi.on("context", (_event, ctx) => { boundary(ctx, false); }),
    pi.on("agent_settled", (_event, ctx) => { boundary(ctx, true); }),
    pi.on("session_compact", (event, ctx) => {
      const state = stateFor(ctx);
      if (!state) return;
      try {
        if (!reconcile(state)) return;
      } catch (error) { readFailure(state, error); return; }
      state.manualCompactionFinishing = event.reason === "manual";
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
