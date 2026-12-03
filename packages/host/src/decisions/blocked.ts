import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { sessionIdOf } from "../session-context";
import { hasDecisionUi, type DecisionSession } from "./session";

const QUESTION = { kind: "question", message: "Waiting for your decision" } as const;
type Source = { done?: () => void };
type Activation = { session: DecisionSession; settled: boolean; source?: Source; unsubscribe: () => void };

function supportsQuestion(version: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.\d+(?:\+[\w.-]+)?$/.exec(version ?? "");
  return !!match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 5));
}

export function installDecisionBlocked(
  pi: Pick<ExtensionAPI, "on" | "events">,
  ports: { active(): DecisionSession | undefined; passiveUi(sessionId: string): Pick<ExtensionUIContext, "custom"> | undefined; piVersion?: string },
): () => void {
  if (!supportsQuestion(ports.piVersion)) return () => {};
  let activation: Activation | undefined;
  function isCurrent(state: Activation): boolean {
    return activation === state && ports.active() === state.session;
  }
  function release(state: Activation) {
    const source = state.source;
    state.source = undefined;
    source?.done?.();
  }
  function clear() {
    const previous = activation;
    activation = undefined;
    if (!previous) return;
    previous.unsubscribe();
    release(previous);
  }
  function refresh(state: Activation) {
    if (!isCurrent(state)) return;
    if (!state.settled || !state.session.store.list().some(row => row.state === "open" && row.waiting)) {
      release(state);
      return;
    }
    if (state.source || !state.session.ctx.isIdle()) return;
    const sessionId = state.session.sessionId;
    const ui = ports.passiveUi(sessionId);
    if (!ui) return;
    const source: Source = {};
    state.source = source;
    const ownsSource = () => isCurrent(state) && state.source === source;
    const removeIfCurrent = () => { if (state.source === source) release(state); };
    try {
      void ui.custom<void>((_tui, _theme, _keys, done) => {
        source.done = () => done();
        if (!ownsSource()) source.done();
        return { render: () => [], invalidate() {} };
      }, {
        overlay: true,
        overlayOptions: { nonCapturing: true, visible: () => false },
        blocked: QUESTION,
        onHandle() {
          if (!ownsSource()) { source.done?.(); return; }
          pi.events.emit("herdr:blocked", { sessionId, ...QUESTION });
        },
      }).then(removeIfCurrent, removeIfCurrent);
    } catch { removeIfCurrent(); }
  }
  function stateFor(ctx: ExtensionContext) {
    return activation && isCurrent(activation) && sessionIdOf(ctx) === activation.session.sessionId ? activation : undefined;
  }
  const hooks = [
    pi.on("session_start", () => {
      clear();
      const session = ports.active();
      if (!session || !hasDecisionUi(session.ctx)) return;
      const state: Activation = {
        session, settled: session.ctx.isIdle(),
        unsubscribe: session.subscribe(change => { if (change.kind !== "status" && change.kind !== "pull-requests") refresh(state); }),
      };
      activation = state;
      refresh(state);
    }),
    pi.on("agent_start", (_event, ctx) => {
      const state = stateFor(ctx);
      if (!state) return;
      state.settled = false;
      release(state);
    }),
    pi.on("agent_settled", (_event, ctx) => {
      const state = stateFor(ctx);
      if (!state) return;
      state.settled = true;
      refresh(state);
    }),
    pi.on("session_shutdown", clear),
  ];
  return () => { clear(); for (const unsubscribe of hooks) unsubscribe?.(); };
}
