import { channel } from "node:diagnostics_channel";
import {
  decodeBoxToHubLinkOperation, decodeHubToBoxLinkOperation, linkDeliveryFits,
  type BoxToHubLinkOperation, type LinkGeneration, type LinkOperation, type LinkRefusalCode, type LinkResult,
} from "../roam-link.js";
import { brokerRelayObserver } from "./relay-observations.js";
import { V0_INTERCOM_MS } from "../roam-v0.js";
import {
  V0_INTERCOM_BYTES, RELAY_HANDOFF_MS, RELAY_HOLD_MS, RELAY_MAX_LINKS, RELAY_MAX_SLOTS, RELAY_POLL_CALL_MS, RELAY_POLL_MAX_BYTES, RELAY_POLL_REMOTE_MS, RELAY_PROTOCOL_VERSION, RELAY_RESULT_RESERVE_MS,
  relayReady, relayRefused, relayUnknown, type RelayLinkView, type RelayPoll, type RelayPollReply, type RelayReady,
  type RelayResult, type RelaySubmit,
} from "../relay-protocol.js";

const deliveryTiming = channel("spider.intercom.delivery");
type DeliveryPhase = "admitted" | "pickedUp" | "accepted" | "acknowledged";

/** A local diagnostic. Subscribers need a shared clock to compare machines. */
export function recordLinkTiming(messageId: string | null, phase: DeliveryPhase): void {
  if (messageId !== null && deliveryTiming.hasSubscribers)
    deliveryTiming.publish({ messageId, phase, monotonicNs: process.hrtime.bigint() });
}

const LIVENESS_GRACE_MS = 10_000;
type Hold = RelayPoll["holdMs"];
type ReadyCode = Extract<RelayReady, { ok: false }>["code"];
type WaitFailure = "handoff-expired" | "relay-stopping";

export interface RelayClock {
  /** Monotonic milliseconds, used only for elapsed-time comparisons. */
  now(): number;
  wallNow(): number;
  later(ms: number, fn: () => void): () => void;
}
export interface RelayLinks extends NegotiatedOutbox {
  /** The broker supplies a writer so a call stays active until its socket reply finishes. */
  poll(poll: RelayPoll, signal?: AbortSignal, writeReply?: (reply: RelayPollReply) => Promise<void>): Promise<RelayPollReply>;
  /** The private client passes the budget remaining after its health check. */
  submit(relayId: string, submit: RelaySubmit, signal?: AbortSignal, remainingMs?: number): Promise<RelayResult>;
  list(): readonly RelayLinkView[];
  close(): void;
}

interface Pending {
  stage: { kind: "waiting"; submit: RelaySubmit; untilMs: number } | { kind: "handed" };
  deadlineMs: number;
  finish(result: RelayResult): void;
  fail(code: WaitFailure): void;
  arm(untilMs: number): void;
}
interface ActiveCall {
  pollId: string;
  deadlineMs: number;
  wake: (() => void) | null;
  cancel(): void;
}
interface Link {
  view: RelayLinkView;
  toMachineId: string;
  calls: Map<Hold, ActiveCall>;
  // A null entry still owns a handed-off slot, but no text or local waiter.
  pending: Map<string, Pending | null>;
  grace: { untilMs: number; cancel(): void } | null;
}
interface KnownRelay {
  current: Link;
  retired: Map<string, number>;
}

export function createRelayLinks(clock: RelayClock, observe?: (view: RelayLinkView) => void): RelayLinks {
  const relays = new Map<string, KnownRelay>();
  const negotiated = createNegotiatedOutbox(clock);
  const observations = brokerRelayObserver();
  let closed = false;

  function record(link: Link): void {
    const wallNow = clock.wallNow();
    const deadline = link.calls.size ? Math.min(...[...link.calls.values()].map(call => call.deadlineMs)) : link.grace?.untilMs;
    const expiresAt = link.view.state === "up" && deadline !== undefined ? wallNow + Math.ceil(deadline - clock.now()) : null;
    observations.link(link.toMachineId, link.view, expiresAt, wallNow);
  }

  function clearGrace(link: Link): void {
    link.grace?.cancel();
    link.grace = null;
  }
  function down(link: Link, error: string, sinceMs = clock.wallNow()): void {
    if (link.view.state === "down") return;
    link.view = { ...link.view, state: "down", sinceMs, lastError: error };
    clearGrace(link);
    for (const call of link.calls.values()) call.cancel();
    for (const pending of link.pending.values()) pending?.fail("relay-stopping");
    link.pending.clear();
    record(link);
    observe?.(link.view);
  }
  function expireGrace(link: Link, untilMs: number): void {
    const lagMs = Math.floor(Math.max(0, clock.now() - untilMs));
    down(link, "poll-expired", clock.wallNow() - lagMs);
  }
  function refresh(link: Link): void {
    if (link.grace && clock.now() >= link.grace.untilMs) expireGrace(link, link.grace.untilMs);
  }
  function startGrace(link: Link): void {
    const untilMs = clock.now() + LIVENESS_GRACE_MS;
    link.grace = { untilMs, cancel: clock.later(LIVENESS_GRACE_MS, () => expireGrace(link, untilMs)) };
  }
  function expire(pending: Pending, now: number): boolean {
    const until = pending.stage.kind === "waiting" ? pending.stage.untilMs : pending.deadlineMs;
    if (now < until) return false;
    pending.fail("handoff-expired");
    return true;
  }
  function claim(link: Link): RelaySubmit[] {
    const now = clock.now();
    const submissions: RelaySubmit[] = [];
    for (const pending of link.pending.values()) {
      if (pending?.stage.kind !== "waiting" || expire(pending, now)) continue;
      submissions.push(pending.stage.submit);
      pending.stage = { kind: "handed" };
      pending.arm(pending.deadlineMs);
    }
    return submissions;
  }

  function poll(poll: RelayPoll, signal?: AbortSignal, writeReply?: (reply: RelayPollReply) => Promise<void>): Promise<RelayPollReply> {
    const { hello, reach, holdMs, results } = poll;
    const refused = (code: ReadyCode): RelayPollReply => ({ ready: relayReady(hello, code), submissions: [] });
    async function refuse(code: ReadyCode): Promise<RelayPollReply> {
      const reply = refused(code);
      if (!signal?.aborted) await writeReply?.(reply);
      return reply;
    }
    if (closed || signal?.aborted) return refuse("unreachable");
    const relayId = hello.relay.machineId;
    let known = relays.get(relayId);
    if (hello.version !== RELAY_PROTOCOL_VERSION) {
      observations.mismatch(hello.toMachineId, hello.relay, hello.version, clock.wallNow(), known?.current.view);
      return refuse("version-mismatch");
    }
    if (known) refresh(known.current);
    const now = clock.now(), wallNow = clock.wallNow();
    if (!known || known.current.view.linkId !== hello.linkId) {
      // A new generation cannot have a result to send yet. Also fence IDs of
      // old calls that could still arrive within their transport budget.
      if (results.length) return refuse("unreachable");
      if (known) {
        for (const [id, untilMs] of known.retired) if (now >= untilMs) known.retired.delete(id);
        if (known.retired.has(hello.linkId)) return refuse("unreachable");
        known.retired.set(known.current.view.linkId, now + RELAY_POLL_CALL_MS);
        down(known.current, "link-replaced");
      } else if (relays.size >= RELAY_MAX_LINKS) return refuse("relay-busy");
      const link: Link = {
        view: { relay: hello.relay, reach: reach.peers, linkId: hello.linkId, state: "up", sinceMs: wallNow,
          lastCallMs: null, lastError: null, messagesCarried: known?.current.view.messagesCarried ?? 0 },
        toMachineId: hello.toMachineId, calls: new Map(), pending: new Map(), grace: null,
      };
      known = { current: link, retired: known?.retired ?? new Map() };
      relays.set(relayId, known);
    }

    const link = known.current;
    if (link.view.state === "down" || link.toMachineId !== hello.toMachineId) return refuse("unreachable");
    if (link.calls.has(holdMs) || [...link.calls.values()].some(call => call.pollId === hello.pollId)) return refuse("relay-busy");
    clearGrace(link);

    return new Promise(resolve => {
      let cancelHold = () => {};
      const finish = (reply: RelayPollReply, normal: boolean) => {
        cancelHold();
        signal?.removeEventListener("abort", abort);
        link.calls.delete(holdMs);
        if (normal) {
          if (link.calls.size === 0) startGrace(link);
          record(link);
        }
        resolve(reply);
      };
      const abort = () => down(link, "poll-closed");
      const call: ActiveCall = { pollId: hello.pollId, deadlineMs: now + RELAY_POLL_REMOTE_MS, wake: null,
        cancel: () => finish(refused("unreachable"), false) };
      const reply = (submissions: readonly RelaySubmit[]) => {
        call.wake = null;
        cancelHold();
        const value = { ready: relayReady(hello), submissions };
        const completed = () => {
          if (link.calls.get(holdMs) === call) finish(value, true);
        };
        if (!writeReply) { completed(); return; }
        try { void writeReply(value).then(completed, () => { if (link.calls.get(holdMs) === call) abort(); }); }
        catch { abort(); }
      };
      link.calls.set(holdMs, call);
      signal?.addEventListener("abort", abort, { once: true });

      let carried = 0;
      for (const result of results) {
        const pending = link.pending.get(result.messageId);
        if (pending === undefined || pending?.stage.kind === "waiting") continue;
        if (pending && !expire(pending, now)) {
          pending.finish(result);
          if (result.outcome.kind === "socket_delivered") carried++;
        }
        link.pending.delete(result.messageId);
      }
      link.view = { ...link.view, relay: hello.relay, reach: reach.peers, lastCallMs: wallNow,
        messagesCarried: link.view.messagesCarried + carried };
      record(link);
      observe?.(link.view);
      if (link.calls.get(holdMs) !== call) return;

      const submissions = claim(link);
      if (holdMs === 0 || submissions.length > 0) { reply(submissions); return; }
      const holdUntilMs = now + holdMs;
      call.wake = () => {
        if (clock.now() >= holdUntilMs) { reply([]); return; }
        const submissions = claim(link);
        if (submissions.length > 0) reply(submissions);
      };
      cancelHold = clock.later(Math.max(0, Math.ceil(holdUntilMs - clock.now())), () => reply([]));
    });
  }

  function submit(relayId: string, submit: RelaySubmit, signal?: AbortSignal, remainingMs = V0_INTERCOM_MS): Promise<RelayResult> {
    const { id } = submit.message;
    if (closed) return Promise.resolve(relayRefused(id, "relay-stopping"));
    const link = relays.get(relayId)?.current;
    if (link) refresh(link);
    if (!link || link.view.state !== "up" || signal?.aborted) return Promise.resolve(relayRefused(id, "relay-stopping"));
    if (remainingMs <= RELAY_RESULT_RESERVE_MS) return Promise.resolve(relayRefused(id, "handoff-expired"));
    const now = clock.now();
    for (const pending of link.pending.values()) if (pending) expire(pending, now);
    if (link.pending.has(id)) return Promise.resolve(relayRefused(id, "invalid"));
    if (link.pending.size >= RELAY_MAX_SLOTS) return Promise.resolve(relayRefused(id, "relay-busy"));

    return new Promise(resolve => {
      let cancelTimer = () => {};
      const deadlineMs = now + Math.min(remainingMs, V0_INTERCOM_MS);
      // Leave time to return a proved refusal over the private socket.
      const untilMs = Math.min(now + RELAY_HANDOFF_MS, deadlineMs - RELAY_RESULT_RESERVE_MS);
      const abort = () => pending.fail("relay-stopping");
      const pending: Pending = {
        stage: { kind: "waiting", submit, untilMs }, deadlineMs,
        finish(result) {
          cancelTimer();
          signal?.removeEventListener("abort", abort);
          resolve(result);
        },
        fail(code) {
          if (pending.stage.kind === "waiting") {
            link.pending.delete(id);
            pending.finish(relayRefused(id, code));
          } else {
            link.pending.set(id, null);
            pending.finish(relayUnknown(id));
          }
        },
        arm(until) {
          cancelTimer();
          cancelTimer = clock.later(Math.max(0, Math.ceil(until - clock.now())), () => pending.fail("handoff-expired"));
        },
      };
      link.pending.set(id, pending);
      signal?.addEventListener("abort", abort, { once: true });
      pending.arm(untilMs);
      link.calls.get(RELAY_HOLD_MS)?.wake?.();
    });
  }

  return {
    ...negotiated, poll, submit,
    list() {
      for (const { current } of relays.values()) refresh(current);
      return [...relays.values()].map(({ current }) => current.view);
    },
    close() {
      closed = true;
      negotiated.close();
      for (const { current } of relays.values()) down(current, "relay-stopping");
    },
  };
}


const LINK_OUTBOX_BYTES = 4 * 1024 * 1024;
const RETIRED_GENERATIONS_CAP = 4096;
export type LinkSubmission = Extract<BoxToHubLinkOperation, { kind: "deliver" | "lookup" | "roster" }>;
export interface NegotiatedPoll {
  machineId: string;
  hubId: string;
  generation: LinkGeneration;
  brokerInstanceId: string;
  pollId: string;
  holdMs: Hold;
  result?: LinkResult;
}
export type PollRefusal = "upgrade-required" | "unauthorized" | "changed" | "unreachable" | "relay-busy";
export type NegotiatedPollReply = { ok: true; submissions: readonly LinkSubmission[] }
  | { ok: false; code: PollRefusal; submissions: readonly [] };
export type SubmissionResult = Extract<LinkResult, { for: "deliver" | "lookup" | "roster" }>;
export function correlatesSubmission(result: LinkResult, header: Pick<NegotiatedPoll, "hubId" | "generation">,
  operationId: string, kind: LinkSubmission["kind"], messageId: string | null): result is SubmissionResult {
  return result.machineId === header.hubId && result.generation === header.generation && result.operationId === operationId &&
    result.for === kind && (result.for !== "deliver" || result.outcome.id === messageId);
}
export function submissionFailure(hubId: string, generation: LinkGeneration, operationId: string,
  kind: LinkSubmission["kind"], messageId: string | null, code?: LinkRefusalCode): SubmissionResult {
  const common = { kind: "result", machineId: hubId, generation, operationId } as const;
  if (kind === "deliver") return { ...common, for: kind, outcome: code ? { kind: "refused", id: messageId!, code } : { kind: "unknown", id: messageId! } };
  return { ...common, for: kind, outcome: { kind: "refused", code: code ?? "unreachable" } };
}
export function outboxFits(usedBytes: number, frameBytes: number, slots: number): boolean {
  return slots < RELAY_MAX_SLOTS && frameBytes <= V0_INTERCOM_BYTES && usedBytes + frameBytes <= LINK_OUTBOX_BYTES;
}
// Keep the same limit on both ends; a result still uses the single-result frame.
export const NEGOTIATED_RESULT_CALLS = 4;
const NEGOTIATED_HANDOFF_MS = 10_000;
type PickupDecision = true | LinkRefusalCode;
// Boolean checks remain valid for in-process callers without a refusal code.
type PickupCheck = PickupDecision | false | (() => PickupDecision);
export interface NegotiatedPollPorts {
  beforePickup?(): PickupDecision;
  recheck(operation: LinkSubmission, signal: AbortSignal): PickupCheck | Promise<PickupCheck>;
  signal?: AbortSignal;
  writeReply?(reply: NegotiatedPollReply): Promise<void>;
}
interface NegotiatedOutbox {
  pollLink(poll: NegotiatedPoll, ports: NegotiatedPollPorts): Promise<NegotiatedPollReply>;
  submitLink(hubId: string, operation: LinkOperation, deadlineMs: number, signal?: AbortSignal): Promise<SubmissionResult>;
  refuseQueued(matches: (operation: LinkSubmission) => boolean): void;
  retire(generation: LinkGeneration): void;
  currentGeneration(hubId: string): LinkGeneration | null;
  close(): void;
}
interface OutboxEntry {
  kind: LinkSubmission["kind"];
  messageId: string | null;
  deadline: number;
  waiting: { operation: LinkSubmission; bytes: number; until: number } | null;
  finish: ((result: SubmissionResult) => void) | null;
  cancel(): void;
  arm(until: number): void;
}
interface BoxGeneration {
  identity: Pick<NegotiatedPoll, "hubId" | "machineId" | "brokerInstanceId" | "generation">;
  pending: Map<string, OutboxEntry>;
  calls: Map<string, { holdMs: Hold; wake(): void; stop(): void }>;
  bytes: number;
  idleUntil: number;
  cancelIdle(): void;
}

/** A box has one enrolled hub. The legacy state cannot activate this outbox. */
function createNegotiatedOutbox(clock: RelayClock): NegotiatedOutbox {
  let current: BoxGeneration | undefined, closed = false;
  // Keep the most recent generations for the lifetime of this broker, not a call budget.
  const retired = new Set<LinkGeneration>();
  const timer = (at: number, fn: () => void) => clock.later(Math.max(0, Math.ceil(at - clock.now())), fn);
  function settle(box: BoxGeneration, id: string, entry: OutboxEntry, code?: LinkRefusalCode): void {
    if (entry.waiting) {
      box.bytes -= entry.waiting.bytes;
      entry.waiting = null;
      box.pending.delete(id);
    }
    const { hubId, generation } = box.identity;
    entry.finish?.(submissionFailure(hubId, generation, id, entry.kind, entry.messageId, code));
  }
  function retire(generation: LinkGeneration): void {
    const box = current;
    if (!box || generation !== box.identity.generation) return;
    current = undefined;
    retired.add(generation);
    if (retired.size > RETIRED_GENERATIONS_CAP) {
      const oldest = retired.values().next();
      if (!oldest.done) retired.delete(oldest.value);
    }
    box.cancelIdle();
    for (const [id, entry] of box.pending) settle(box, id, entry, entry.waiting ? "relay-stopping" : undefined);
    box.pending.clear();
    for (const call of box.calls.values()) call.stop();
  }
  function live(): BoxGeneration | undefined {
    if (current && !current.calls.size && clock.now() >= current.idleUntil) retire(current.identity.generation);
    return current;
  }
  function expire(box: BoxGeneration, id: string, entry: OutboxEntry): boolean {
    if (clock.now() < (entry.waiting?.until ?? entry.deadline)) return false;
    settle(box, id, entry, entry.waiting ? "handoff-expired" : undefined);
    return true;
  }
  function submitLink(hubId: string, raw: LinkOperation, deadline: number, signal?: AbortSignal): Promise<SubmissionResult> {
    const operation = decodeBoxToHubLinkOperation(raw);
    const kind = raw.kind === "lookup" || raw.kind === "roster" ? raw.kind : "deliver";
    const messageId = raw.kind === "deliver" ? raw.message.id : kind === "deliver" ? raw.operationId : null;
    const { operationId: id, generation } = raw;
    const refuse = (code: LinkRefusalCode) => Promise.resolve(submissionFailure(hubId, generation, id, kind, messageId, code));
    if (!operation || operation.kind === "result" || operation.kind === "deliver" && !linkDeliveryFits(operation)) return refuse("invalid");
    const box = live();
    if (!box || box.identity.hubId !== hubId || box.identity.generation !== generation || signal?.aborted) return refuse("relay-stopping");
    if (operation.from.machineId !== box.identity.machineId) return refuse("unauthorized");
    const now = clock.now();
    if (!Number.isFinite(deadline) || deadline <= now) return refuse("handoff-expired");
    for (const [id, entry] of box.pending) expire(box, id, entry);
    if (box.pending.has(id) || messageId !== null && [...box.pending.values()].some(entry => entry.messageId === messageId)) return refuse("invalid");
    // Snapshot the private submission. The bytes charged must match what we send.
    const json = JSON.stringify(operation), bytes = Buffer.byteLength(json) + 1;
    if (!outboxFits(box.bytes, bytes, box.pending.size)) return refuse("outbox-full");
    return enqueue(box, id, kind, messageId, { operation: JSON.parse(json), bytes, until: Math.min(now + NEGOTIATED_HANDOFF_MS, deadline) }, deadline, signal);
  }
  function enqueue(box: BoxGeneration, id: string, kind: LinkSubmission["kind"], messageId: string | null,
    waiting: NonNullable<OutboxEntry["waiting"]>, deadline: number, signal?: AbortSignal): Promise<SubmissionResult> {
    // The waiter captures metadata and the entry, not the frame outside entry.waiting.
    const { bytes, until } = waiting;
    const entry: OutboxEntry = { kind, messageId, deadline, waiting, finish: null, cancel: () => {}, arm: () => {} };
    return new Promise(resolve => {
      const abort = () => settle(box, id, entry, entry.waiting ? "relay-stopping" : undefined);
      entry.finish = result => {
        entry.finish = null;
        entry.cancel();
        entry.cancel = () => {};
        entry.arm = () => {};
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      entry.arm = at => { entry.cancel(); entry.cancel = timer(at, () => { expire(box, id, entry); }); };
      box.pending.set(id, entry);
      box.bytes += bytes;
      recordLinkTiming(messageId, "admitted");
      entry.arm(until);
      signal?.addEventListener("abort", abort, { once: true });
      for (const call of box.calls.values()) if (call.holdMs === RELAY_HOLD_MS) call.wake();
    });
  }
  async function pollLink(poll: NegotiatedPoll, ports: NegotiatedPollPorts): Promise<NegotiatedPollReply> {
    const { generation, holdMs, result, pollId } = poll;
    const unavailable = { ok: false, code: "unreachable", submissions: [] } as const;
    if (closed || ports.signal?.aborted) return unavailable;
    if (holdMs !== 0 && holdMs !== RELAY_HOLD_MS || result && holdMs !== 0) return unavailable;
    const now = clock.now();
    let box = live();
    if (retired.has(generation)) return unavailable;
    if (box?.identity.generation !== generation) {
      if (holdMs === 0) return unavailable; // Results can never activate a generation.
      if (box) retire(box.identity.generation);
      const { hubId, machineId, brokerInstanceId } = poll;
      box = current = { identity: { hubId, machineId, brokerInstanceId, generation }, pending: new Map(), calls: new Map(),
        bytes: 0, idleUntil: Infinity, cancelIdle: () => {} };
    }
    const identity = box.identity;
    if (identity.hubId !== poll.hubId || identity.machineId !== poll.machineId || identity.brokerInstanceId !== poll.brokerInstanceId) return unavailable;
    if (box.calls.has(pollId) || [...box.calls.values()].filter(call => call.holdMs === holdMs).length >=
        (holdMs === 0 ? NEGOTIATED_RESULT_CALLS : 1))
      return { ok: false, code: "relay-busy", submissions: [] };
    const link = box;
    link.cancelIdle();
    return new Promise(resolve => {
      const end = now + holdMs;
      const checking = new AbortController();
      let cancelHold = () => {}, cancelCall = () => {}, running = false, replying = false;
      const abort = () => { if (current === link) retire(generation); };
      const finish = (reply: NegotiatedPollReply) => {
        cancelHold(); cancelCall(); checking.abort();
        ports.signal?.removeEventListener("abort", abort);
        link.calls.delete(pollId);
        if (current === link && !link.calls.size) {
          link.idleUntil = clock.now() + LIVENESS_GRACE_MS;
          link.cancelIdle = timer(link.idleUntil, abort);
        }
        resolve(reply);
      };
      const reply = (submissions: readonly LinkSubmission[]) => {
        if (replying || current !== link) return;
        replying = true;
        cancelHold(); checking.abort();
        const value = { ok: true, submissions } as const;
        if (!ports.writeReply) finish(value);
        else {
          try { void ports.writeReply(value).then(() => { if (current === link) finish(value); }, abort); }
          catch { abort(); }
        }
      };
      async function pick(): Promise<void> {
        if (replying || current !== link) return;
        if (clock.now() >= end) { reply([]); return; }
        const candidates = [...link.pending].flatMap(([id, entry]) =>
          entry.waiting && !expire(link, id, entry) ? [{ id, entry, waiting: entry.waiting }] : []);
        if (!candidates.length) return;
        const checked = await Promise.all(candidates.map(async ({ waiting }): Promise<PickupCheck> => {
          try { return await ports.recheck(waiting.operation, checking.signal); }
          catch { return "changed"; }
        }));
        if (replying || current !== link) return;
        if (clock.now() >= end) { reply([]); return; }
        const enrollment = ports.beforePickup?.() ?? true;
        if (clock.now() >= end) { reply([]); return; }
        const submissions: LinkSubmission[] = [];
        // Reserve one frame for the header, including the final newline.
        let replyBytes = V0_INTERCOM_BYTES;
        for (const [index, { id, entry, waiting }] of candidates.entries()) {
          if (link.pending.get(id) !== entry || expire(link, id, entry)) continue;
          if (submissions.length >= RELAY_MAX_SLOTS || replyBytes + waiting.bytes > RELAY_POLL_MAX_BYTES) break;
          if (enrollment !== true) { settle(link, id, entry, enrollment); continue; }
          // A check may consume a reply grant. Do not run it for work this poll cannot take.
          const check = checked[index];
          const decision = typeof check === "function" ? check() : check === false ? "changed" : check;
          if (decision !== true) { settle(link, id, entry, decision); continue; }
          replyBytes += waiting.bytes;
          link.bytes -= waiting.bytes;
          entry.waiting = null;
          entry.arm(entry.deadline);
          submissions.push(waiting.operation);
          recordLinkTiming(entry.messageId, "pickedUp");
        }
        if (submissions.length) reply(submissions);
      }
      const wake = () => {
        if (running || replying) return;
        running = true;
        void Promise.resolve().then(pick).then(() => {
          running = false;
          // A submit may run after the iterator completes but before this continuation.
          if (!replying && current === link && [...link.pending.values()].some(entry => entry.waiting)) wake();
        }, abort);
      };
      link.calls.set(pollId, { holdMs, wake, stop: () => finish(unavailable) });
      ports.signal?.addEventListener("abort", abort, { once: true });
      cancelCall = timer(now + RELAY_POLL_REMOTE_MS, abort);
      if (holdMs === 0) {
        const decoded = decodeHubToBoxLinkOperation(result);
        if (decoded?.kind === "result") {
          const entry = link.pending.get(decoded.operationId);
          if (entry && !entry.waiting && correlatesSubmission(decoded, identity, decoded.operationId, entry.kind, entry.messageId)) {
            if (!expire(link, decoded.operationId, entry)) {
              recordLinkTiming(entry.messageId, "acknowledged");
              entry.finish?.(decoded);
            }
            link.pending.delete(decoded.operationId);
          }
        }
        reply([]);
      } else {
        cancelHold = timer(end, () => reply([]));
        wake();
      }
    });
  }
  return { pollLink, submitLink, retire, currentGeneration(hubId) {
    const link = live();
    return link?.identity.hubId === hubId ? link.identity.generation : null;
  },
    refuseQueued(matches) {
      if (!current) return;
      for (const [id, entry] of current.pending) if (entry.waiting && matches(entry.waiting.operation)) settle(current, id, entry, "changed");
    },
    close() { closed = true; if (current) retire(current.identity.generation); },
  };
}
