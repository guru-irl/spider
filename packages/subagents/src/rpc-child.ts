import { createDeliveryObserver } from "@spider/intercom/protocol";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import type { RpcWaitEdge } from "./run-store";
import { messageText, parseEscalationLines } from "./escalation-lines";
import { bindEventSink, newEventGateState, reportEvent, unbindEventSink, type EventSink } from "./rpc-event-gate";
export { MAX_BUFFERED_BYTES, MAX_BUFFERED_EVENTS, MAX_BUFFERED_PERSISTED, MAX_BUFFERED_PERSISTED_BYTES } from "./rpc-event-gate";
export { PERSISTED_EVENT_TYPES } from "./schemas";

/** Accept pi 1.x dispositions and legacy pi 0.87 replies without the field. */
interface RpcInputResponse {
  type: "response";
  id?: string;
  command?: "prompt" | "steer" | "follow_up";
  success: boolean;
  data?: { disposition?: unknown };
}

export type SteerDelivery = "delivered" | "accepted but not confirmed" | "consumed by an extension, not delivered" | "no reply yet, delivery unknown" | "refused";
export interface SteerAck {
  /** RPC success is acceptance, not evidence of conversation entry. */
  accepted: boolean;
  requestId?: string;
  childAccepted?: boolean;
  delivered?: boolean;
  queued?: boolean;
  delivery?: SteerDelivery;
  transformed?: boolean;
  observedText?: string;
  error?: string;
}

/** LF alone delimits RPC records. Preserve Unicode separators and split UTF-8 bytes. */
export function attachRpcReader(stream: NodeJS.ReadableStream, onEvent: (event: Record<string, any>) => void, onError: (error: Error) => void): void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const line = (text: string) => {
    if (!text.trim()) return;
    try { onEvent(JSON.parse(text.endsWith("\r") ? text.slice(0, -1) : text)); }
    catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
  };
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let index: number;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const text = buffer.slice(0, index); buffer = buffer.slice(index + 1); line(text);
    }
  });
  stream.on("end", () => { buffer += decoder.end(); if (buffer) line(buffer); });
}

// JSON child records cannot carry a symbol key. Symbol.for keeps the key stable across a /reload,
// where a new module instance reads events from the old gate.
const HANDLED_PROMPT = Symbol.for("spider.handledPrompt.v1");
export function isHandledPrompt(event: Record<string, any>): boolean { return (event as Record<PropertyKey, unknown>)[HANDLED_PROMPT] === true; }
/**
 * Routes events to a sink that can be unbound across a /reload. While unbound, events queue (bounded,
 * partials skipped) and replay in order to the next sink. If anything the sink would have persisted
 * had to be dropped, the replay starts with a warning carrying `eventsLost`, which the runner turns
 * into a note on the run's final result, so the loss is never silent.
 */
export interface EventGate {
  report(event: Record<string, any>): void;
  unbind(): void;
  bind(next: (event: Record<string, any>) => void): void;
}

// Old pipe/registry callbacks retain the v1 data but look up every operation.
// A gate created before this dispatcher existed keeps its original methods.
// The v1 operation signatures are fixed; changing one requires a new version and key.
const GATE_V1 = Symbol.for("spider.rpcEventGate.v1");
const gateOps = { reportEvent, unbindEventSink, bindEventSink };
const globals = globalThis as typeof globalThis & { [GATE_V1]?: Partial<typeof gateOps> | null };
export function refreshRpcEventGateForActivation(): void { globals[GATE_V1] = gateOps; }

export function createEventGate(initial?: EventSink, requestedModel?: string): EventGate {
  const state = newEventGateState(initial, requestedModel);
  return {
    report: event => { const op = globals[GATE_V1]?.reportEvent; (typeof op === "function" ? op : reportEvent)(state, event); },
    unbind: () => { const op = globals[GATE_V1]?.unbindEventSink; (typeof op === "function" ? op : unbindEventSink)(state); },
    bind: next => { const op = globals[GATE_V1]?.bindEventSink; (typeof op === "function" ? op : bindEventSink)(state, next); },
  };
}

export function ownRpcChild(child: ChildProcess, prompt: string, onEvent?: (event: Record<string, any>) => void, requestedModel?: string, options: { steerReplyTimeoutMs?: number; onWaitEdge?: (edge: RpcWaitEdge) => void } = {}) {
  let closed = false, stopping = false, discardAfterSettle = false;
  let turn: "running" | "waiting" | "settled" = "running";
  let question: Pick<Extract<RpcWaitEdge, { status: "waiting" }>, "severity" | "summary"> | undefined;
  let steering: string[] = [], followUp: string[] = [];
  let promptAccepted = false, failureReason: string | undefined, stderrTail = "", warnedDisposition = false;
  const deliveryObserver = createDeliveryObserver<string>();
  const generation = randomUUID();
  type Pending = { id: string; command: string; message?: string; additions?: string[]; entries?: string[]; queuedText?: string; reportedDelivery?: SteerDelivery; finish: (ack: SteerAck) => void; timer?: ReturnType<typeof setTimeout> };
  const pending = new Map<string, Pending>();
  let activeSteer: string | undefined;
  let steerBusy = false;
  const waitingSteers: Array<{ message: string; finish: (ack: SteerAck) => void; timer: ReturnType<typeof setTimeout> }> = [];
  // The sink can be unbound across a /reload: events then queue (bounded) and replay in order
  // to the next sink, while protocol handling below keeps running on the live pipes.
  const gate = createEventGate(onEvent, requestedModel);
  const report = gate.report;
  const inputDisposition = (response: RpcInputResponse, command: string): "started" | "queued" | "handled" | undefined => {
    if (response.success !== true || !["prompt", "steer", "follow_up"].includes(command)) return undefined;
    const value = response.data?.disposition;
    if (value === undefined) return undefined;
    if (value === "handled" || value === "queued" || (command === "prompt" && value === "started")) return value;
    if (!warnedDisposition) {
      warnedDisposition = true;
      report({ type: "warning", requestId: response.id,
        message: `Unknown RPC input disposition ${JSON.stringify(value)} for ${command}; using legacy response handling.` });
    }
    return undefined;
  };
  const deliveryAck = (p: Pending): SteerAck => {
    const observation = deliveryObserver.snapshot(p.id);
    return { accepted: observation?.accepted === true || observation?.observed === true, delivered: observation?.observed === true,
      queued: !observation?.observed && p.queuedText !== undefined && steering.includes(p.queuedText),
      delivery: observation?.observed ? "delivered" : observation?.accepted ? "accepted but not confirmed" : "no reply yet, delivery unknown",
      ...(observation?.observed ? { observedText: p.queuedText, transformed: p.queuedText !== p.message } : {}) };
  };
  const deliveryEvent = (id: string, p: Pending, reason?: string) => {
    const ack = deliveryAck(p);
    if (p.reportedDelivery === "delivered") return;
    p.reportedDelivery = ack.delivery;
    report({ type: "steer_delivery", requestId: id, steer: p.message, ...ack,
      message: `Steer ${ack.delivery}.${ack.transformed ? " Child input transformed the text." : ""}${reason ? ` ${reason}` : ""}` });
  };
  const refused = (message: string, error: string, id: string = randomUUID()): SteerAck => {
    const ack: SteerAck = { accepted: false, requestId: id, delivered: false, delivery: "refused", error };
    report({ type: "steer_delivery", requestId: id, steer: message, ...ack, message: `Steer refused: ${error}` });
    return ack;
  };
  // Queue events have no request IDs. Exact text wins; a rewrite needs a
  // sole addition across the whole acceptance window and a success reply.
  // Exit/abort/settlement without a reply cannot confirm a tentative rewrite.
  const correlate = (p: Pending) => {
    const additions = p.additions ?? [];
    p.queuedText = additions.includes(p.message!) ? p.message : additions.length === 1 ? additions[0] : undefined;
    if (p.queuedText !== undefined && (p.entries ?? []).includes(p.queuedText)
      && (p.queuedText === p.message || deliveryObserver.snapshot(p.id)?.accepted === true)) {
      deliveryObserver.observe(p.id, generation, p.queuedText);
    }
  };
  const releaseSteer = (id: string) => {
    if (activeSteer !== id) return;
    activeSteer = undefined; steerBusy = false;
    const next = waitingSteers.shift();
    if (next) { clearTimeout(next.timer); void startSteer(next.message).then(next.finish); }
  };
  const failPending = (error: string) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer); pending.delete(id);
      if (p.command === "steer") {
        correlate(p);
        deliveryObserver.settle(id, generation);
        deliveryEvent(id, p, error);
        p.finish({ ...deliveryAck(p), requestId: id, error });
      } else p.finish({ accepted: false, error });
      deliveryObserver.forget(id);
    }
    activeSteer = undefined; steerBusy = false;
    for (const next of waitingSteers.splice(0)) { clearTimeout(next.timer); next.finish(refused(next.message, `Not sent: ${error}`)); }
  };
  const finalizeSettledSteers = () => {
    for (const [id, p] of pending) if (p.command === "steer") {
      clearTimeout(p.timer); pending.delete(id);
      deliveryObserver.settle(id, generation);
      const reason = deliveryObserver.snapshot(p.id)?.observed ? undefined : deliveryObserver.snapshot(p.id)?.accepted ? `Run settled; accepted, delivery not confirmed.${steering.length || followUp.length ? " Remaining queue was discarded." : ""}` : "Run settled before the child replied; delivery unknown.";
      deliveryEvent(id, p, reason);
      p.finish({ ...deliveryAck(p), requestId: id, ...(reason ? { error: reason } : {}) });
      deliveryObserver.forget(id);
    }
    activeSteer = undefined; steerBusy = false;
    for (const next of waitingSteers.splice(0)) {
      clearTimeout(next.timer); next.finish(refused(next.message, "Not sent: run settled; start a fresh run."));
    }
  };
  const close = () => { if (closed) return; closed = true; child.stdin?.end(); };
  const send = (command: Record<string, any>): boolean => {
    if (closed || !child.stdin?.writable || child.stdin.destroyed) return false;
    try { child.stdin.write(JSON.stringify(command) + "\n"); return true; }
    catch { return false; }
  };
  const maybeComplete = () => {
    if (!stopping && turn !== "waiting" && pending.size === 0 && (discardAfterSettle || (turn === "settled" && steering.length === 0 && followUp.length === 0))) close();
  };
  const request = (command: Record<string, any>, timeoutMs?: number): Promise<SteerAck> => new Promise(resolve => {
    const id = randomUUID();
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      const p = pending.get(id);
      if (!p) return;
      p.timer = undefined;
      if (command.type === "steer") {
        // The send deadline covers acceptance and observed delivery together.
        // Retain correlation for late replies/events, including an unanswered window.
        if (deliveryAck(p).delivery !== p.reportedDelivery) deliveryEvent(id, p);
        resolve({ ...deliveryAck(p), requestId: id });
      } else {
        pending.delete(id);
        resolve({ accepted: false, error: "No RPC acceptance response." });
      }
      maybeComplete();
    }, timeoutMs);
    timer?.unref();
    if (command.type === "steer") deliveryObserver.register(id, generation);
    pending.set(id, { id, command: command.type, message: command.message, finish: resolve, timer });
    if (command.type === "steer") activeSteer = id;
    if (!send({ ...command, id })) {
      clearTimeout(timer); pending.delete(id);
      const error = "Child RPC pipe is closed.";
      resolve(command.type === "steer" ? refused(command.message, error, id) : { accepted: false, error });
      deliveryObserver.forget(id);
      if (command.type === "steer") releaseSteer(id);
    }
  });
  const onExit = () => {
    closed = true;
    if (!promptAccepted && !stopping && !failureReason) {
      failureReason = `Child exited before acknowledging the prompt.${stderrTail.trim() ? ` Stderr tail:\n${stderrTail.trim()}` : " No stderr diagnostics."}`;
      report({ type: "warning", message: failureReason });
    }
    failPending("Child process has exited.");
  };
  child.on("exit", onExit); child.on("error", onExit);
  child.stdin?.on("error", () => { closed = true; failPending("Child RPC pipe failed."); });
  child.stdout?.on("error", error => report({ type: "warning", message: `Child stdout failed: ${error.message}` }));
  child.stderr?.on("error", error => report({ type: "warning", message: `Child stderr failed: ${error.message}` }));
  // A child's diagnostics must not fill stderr while the parent is busy.
  child.stderr?.on("data", chunk => { stderrTail = (stderrTail + String(chunk)).slice(-4096); });
  attachRpcReader(child.stdout!, event => {
    if (event.type === "extension_ui_request") {
      if (["select", "confirm", "input", "editor"].includes(event.method)) {
        send({ type: "extension_ui_response", id: event.id, cancelled: true });
        report({ type: "warning", message: `Cancelled child extension UI dialog (${event.method}).`, requestId: event.id });
      }
    } else if (event.type === "response") {
      const p = pending.get(event.id);
      if (p) {
        const disposition = inputDisposition(event as RpcInputResponse, p.command);
        if (p.command === "prompt" && event.success === true) {
          promptAccepted = true;
          if (disposition === "handled") {
            failureReason = "The task was consumed by an extension in the child (RPC disposition: handled). No model run started for the task.";
            report({ type: "warning", message: failureReason, [HANDLED_PROMPT]: true });
            close();
          }
        }
        if (p.command === "steer" && event.success === true) {
          deliveryObserver.accept(p.id, generation);
          if (disposition === "handled") {
            clearTimeout(p.timer); p.timer = undefined;
            pending.delete(event.id);
            if (deliveryObserver.snapshot(p.id)?.observed) {
              p.finish({ ...deliveryAck(p), requestId: event.id });
            } else {
              const ack: SteerAck = { accepted: true, childAccepted: true, requestId: event.id,
                delivered: false, queued: false, delivery: "consumed by an extension, not delivered" };
              report({ type: "steer_delivery", requestId: event.id, steer: p.message, ...ack,
                message: "Steer consumed by an extension in the child, not delivered to the model." });
              p.finish(ack);
            }
          } else {
            correlate(p);
            deliveryEvent(event.id, p);
            if (deliveryObserver.snapshot(p.id)?.observed) {
              clearTimeout(p.timer); p.timer = undefined;
              p.finish({ ...deliveryAck(p), requestId: event.id });
              pending.delete(event.id);
            }
          }
        } else {
          clearTimeout(p.timer); p.timer = undefined;
          pending.delete(event.id);
          const error = event.error ?? "Child rejected the command.";
          p.finish(p.command === "steer" ? deliveryObserver.snapshot(p.id)?.observed ? { ...deliveryAck(p), requestId: event.id } : refused(p.message!, error, event.id) : { accepted: event.success === true, ...(event.success === true ? {} : { error }) });
        }
        if (!pending.has(event.id)) deliveryObserver.forget(event.id);
        if (p.command === "steer") releaseSteer(event.id);
      }
    } else if (event.type === "agent_start") {
      const resumed = turn === "waiting";
      turn = "running";
      discardAfterSettle = false;
      question = undefined;
      if (resumed) options.onWaitEdge?.({ status: "running" });
    } else if (event.type === "message_end" && event.message?.role === "assistant" && options.onWaitEdge) {
      question = undefined;
      if (event.message.stopReason === "stop") {
        for (const { severity, summary } of parseEscalationLines((messageText(event.message.content) ?? "").trim())) {
          if (severity !== "warning" && summary) question = { severity, summary };
        }
      }
    } else if (event.type === "agent_settled") {
      if (!closed && !stopping && event.aborted !== true && question && options.onWaitEdge) {
        turn = "waiting";
        options.onWaitEdge({ status: "waiting", waitId: randomUUID(), ...question });
      } else turn = "settled";
      question = undefined;
      // pi 1.2 can settle an aborted run and then exit RPC mode with code 0.
      // Owned shutdown already has its cancellation cause; unexpected aborts
      // must not become a successful result just because the pipe closed cleanly.
      if (event.aborted === true && !stopping && !failureReason) {
        failureReason = "Child run was aborted before completion.";
        report({ type: "warning", message: failureReason });
      }
      if (steering.length || followUp.length || [...pending.values()].some(p => p.command === "steer")) {
        discardAfterSettle = true; send({ type: "clear_queue" });
        finalizeSettledSteers();
      }
    } else if (event.type === "queue_update") {
      const next: string[] = Array.isArray(event.steering) ? event.steering : [];
      // RPC events have no request IDs. Serialize steer acceptance windows and
      // collect all additions in that window, including rewrites.
      const remaining = [...steering], added: string[] = [];
      for (const text of next) {
        const i = remaining.indexOf(text);
        if (i < 0) added.push(text); else remaining.splice(i, 1);
      }
      const p = activeSteer ? pending.get(activeSteer) : undefined;
      if (p && !deliveryObserver.snapshot(p.id)?.accepted) { p.additions = [...(p.additions ?? []), ...added]; correlate(p); }
      steering = next;
      followUp = Array.isArray(event.followUp) ? event.followUp : [];
      // Queue removal alone is not delivery: clear_queue also removes entries.
      if (turn === "settled" && (steering.length > 0 || followUp.length > 0)) {
        discardAfterSettle = true; send({ type: "clear_queue" }); finalizeSettledSteers();
      }
    } else if (event.type === "message_start" && event.message?.role === "user" && !stopping) {
      const content = event.message.content;
      const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter(c => c.type === "text").map(c => c.text).join("") : undefined;
      // One conversation event confirms at most one steer, even for duplicate text.
      for (const [id, p] of pending) if (p.command === "steer" && !deliveryObserver.snapshot(p.id)?.observed && p.queuedText !== undefined && p.queuedText === text) {
        (p.entries ??= []).push(text); correlate(p);
        if (deliveryObserver.snapshot(p.id)?.observed) {
          deliveryEvent(id, p);
          if (deliveryObserver.snapshot(p.id)?.accepted) {
            clearTimeout(p.timer); p.timer = undefined;
            p.finish({ ...deliveryAck(p), requestId: id });
            pending.delete(id);
            deliveryObserver.forget(id);
          }
        }
        break;
      }
    }
    // Update boundaries before notifying observers, preventing late steering.
    report(event);
    maybeComplete();
  }, error => {
    report({ type: "warning", message: `Invalid child RPC record: ${error.message}` });
  });
  // Exactly one prompt per child. No lifecycle command triggers a turn.
  void request({ type: "prompt", message: prompt }, undefined).then(ack => {
    if (!ack.accepted && !stopping && !failureReason) {
      failureReason = ack.error;
      report({ type: "warning", message: failureReason }); close();
    }
  });
  const startSteer = (message: string): Promise<SteerAck> => {
    if (closed || stopping || turn !== "running" || discardAfterSettle) {
      const error = "Child has completed or is shutting down; start a fresh run.";
      for (const next of waitingSteers.splice(0)) { clearTimeout(next.timer); next.finish(refused(next.message, error)); }
      return Promise.resolve(refused(message, error));
    }
    steerBusy = true;
    const ack = request({ type: "steer", message }, options.steerReplyTimeoutMs ?? 10_000);
    return ack;
  };
  return {
    failureReason: (): string | undefined => failureReason,
    /** Routes an event through the same gate as the child's own events (for the spawner's warnings). */
    report: (event: Record<string, any>): void => gate.report(event),
    unbindEvents: (): void => gate.unbind(),
    bindEvents: (next: (event: Record<string, any>) => void): void => gate.bind(next),
    steer(message: string): Promise<SteerAck> {
      if (message.trimStart().startsWith("/")) return Promise.resolve(refused(message, "Steer text starting with '/' can be expanded by the child as a skill or prompt template, or rejected as an extension command; RPC steer has no literal-text option. Rephrase so it does not start with '/'."));
      if (steerBusy) return new Promise(finish => {
        const waiter = { message, finish, timer: setTimeout(() => {
          const index = waitingSteers.indexOf(waiter);
          if (index < 0) return;
          waitingSteers.splice(index, 1);
          finish(refused(message, "Not sent: timed out waiting for an earlier steer's reply."));
        }, 10_000) };
        waiter.timer.unref(); waitingSteers.push(waiter);
      });
      return startSteer(message);
    },
    async abort(graceMs = 250): Promise<void> {
      if (closed || stopping) return;
      stopping = true;
      // Abort alone permits queued continuations. Clear them before aborting.
      send({ type: "clear_queue" });
      await request({ type: "abort" }, Math.max(1, graceMs));
      close();
      failPending("Child was stopped.");
    },
  };
}
