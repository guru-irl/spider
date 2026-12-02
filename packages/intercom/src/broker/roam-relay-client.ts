import { decodeBoxToHubLinkOperation, decodeHubToBoxLinkOperation, decodeLinkFrame, identifier, INTERCOM_LINK_FEATURE } from "../roam-link.js";
import type { LinkSubmission, NegotiatedPoll, NegotiatedPollReply, PollRefusal } from "./relay-links.js";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  parseV0BrokerReply, parseV0RelayAskBrokerRequest, parseV0RelayReplyAuthorization, V0_ASK_MAX_MS, V0_INTERCOM_MS,
  type V0Delivery, type V0Endpoint, type V0RelayAskBrokerRequest, type V0RelayAskInput, type V0RelayReplyAuthorization,
} from "../roam-v0.js";
import {
  V0_INTERCOM_BYTES, RELAY_HOLD_MS, RELAY_POLL_MAX_BYTES, RELAY_BROKER_FEATURE, RELAY_MAX_LINKS, RELAY_MAX_SLOTS, RELAY_POLL_REMOTE_MS, RELAY_PROTOCOL_VERSION,
  correlatesRelayReady, isRelayLinkView, isRelayReady, isRelayResult, isRelaySubmit, parseRelayBrokerRequest,
  relayReady, relayRefused, relayUnknown, type RelayBrokerRequest, type RelayLinkView, type RelayPoll, type RelayPollReply,
  type RelayReady, type RelayResult, type RelaySubmit,
} from "../relay-protocol.js";
import { createMessageReader, writeMessage } from "./framing.js";
import { isPrivateBrokerHealth, privateBroker, samePrivateBroker } from "./roam-v0-client.js";

export type { RelayLinkView } from "../relay-protocol.js";

const HEALTH_MS = 2000;
// The endpoint-discovery feature alone does not prove a running broker has the poll dispatcher.
export const INTERCOM_LINK_POLL_FEATURE = "intercom-link-poll-v1";
const WAITER_RESULT_RESERVE_MS = 250;
type LegacyRequest = RelayBrokerRequest | V0RelayAskBrokerRequest;
type Request = LegacyRequest | { type: "roam_link_poll"; requestId: string; poll: NegotiatedPoll };
type FailureCode = "changed" | "unreachable" | "unauthorized" | "unsupported" | "invalid";
type Exchange<T> = { ok: true; value: T } | { ok: false; code: FailureCode; sent: boolean };
type Frame = Record<string, unknown>;
const invalid = () => new Error("Invalid private relay broker reply");

/** An operation owns its socket. A failed exchange never starts a broker or retries. */
async function exchange<T>(agentDir: string, budgetMs: number, signal: AbortSignal | undefined,
  request: (requestId: string, remainingMs: number) => Request, read: (frame: Frame) => T | undefined,
  negotiated?: { expectedBrokerInstanceId?: string; readHealth?(brokerInstanceId: string): T }): Promise<Exchange<T>> {
  const deadline = performance.now() + budgetMs;
  if (signal?.aborted) return { ok: false, code: "unreachable", sent: false };
  let broker: ReturnType<typeof privateBroker>;
  try { broker = privateBroker(agentDir); } catch { return { ok: false, code: "unreachable", sent: false }; }
  if (!broker) return { ok: false, code: "unauthorized", sent: false };

  const requestId = randomUUID(), healthId = randomUUID();
  return new Promise(resolve => {
    const socket = net.connect(broker.path);
    let sent = false, settled = false, reply: T | undefined;
    const finish = (result: Exchange<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", fail);
      socket.destroy();
      resolve(result);
    };
    const fail = () => finish({ ok: false, code: "unreachable", sent });
    const arm = (ms: number) => { const timer = setTimeout(fail, ms); timer.unref(); return timer; };
    let timer = arm(Math.min(HEALTH_MS, Math.max(0, deadline - performance.now())));
    signal?.addEventListener("abort", fail, { once: true });
    socket.on("error", fail);
    socket.on("close", fail);
    socket.on("end", () => {
      if (reply === undefined || performance.now() >= deadline) { fail(); return; }
      finish({ ok: true, value: reply });
    });
    socket.on("connect", () => {
      try {
        if (!samePrivateBroker(broker, privateBroker(agentDir))) {
          finish({ ok: false, code: "unauthorized", sent }); return;
        }
        writeMessage(socket, { type: "health", requestId: healthId, ...(negotiated?.readHealth && { probePoll: true }) });
      } catch { fail(); }
    });
    socket.on("data", createMessageReader(value => {
      if (settled) return;
      if (!sent) {
        if (!isPrivateBrokerHealth(value, healthId, negotiated ? INTERCOM_LINK_FEATURE : RELAY_BROKER_FEATURE)) {
          finish({ ok: false, code: "unsupported", sent }); return;
        }
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs <= 0) { fail(); return; }
        if (negotiated) {
          if (negotiated.readHealth && !isPrivateBrokerHealth(value, healthId, INTERCOM_LINK_POLL_FEATURE) ||
              !record(value) || !identifier(value.brokerInstanceId)) {
            finish({ ok: false, code: "unsupported", sent }); return;
          }
          if (negotiated.expectedBrokerInstanceId !== undefined && value.brokerInstanceId !== negotiated.expectedBrokerInstanceId) {
            finish({ ok: false, code: "changed", sent }); return;
          }
          if (negotiated.readHealth) { finish({ ok: true, value: negotiated.readHealth(value.brokerInstanceId) }); return; }
        }
        const outbound = request(requestId, remainingMs);
        if (!(outbound.type === "roam_link_poll" ? parseNegotiatedBrokerPoll(outbound) :
          outbound.type === "roam_v0_relay_ask" ? parseV0RelayAskBrokerRequest(outbound) : parseRelayBrokerRequest(outbound))) {
          finish({ ok: false, code: "invalid", sent }); return;
        }
        clearTimeout(timer);
        timer = arm(remainingMs);
        sent = true;
        writeMessage(socket, outbound);
        return;
      }
      if (reply !== undefined || !value || typeof value !== "object" || Array.isArray(value) ||
          !("requestId" in value) || value.requestId !== requestId) throw invalid();
      reply = read(value as Frame);
    }, fail));
  });
}

function readBatch<T>(limit: number, count: (frame: Frame) => unknown, item: (frame: Frame) => T): (frame: Frame) => readonly T[] | undefined {
  let expected: number | undefined;
  const values: T[] = [];
  return frame => {
    if (expected === undefined) {
      const n = count(frame);
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > limit) throw invalid();
      expected = n;
    } else values.push(item(frame));
    return values.length === expected ? values : undefined;
  };
}

export async function pollV0RelayBroker(agentDir: string, poll: RelayPoll, signal?: AbortSignal): Promise<RelayPollReply> {
  let ready: RelayReady;
  const read = readBatch(RELAY_MAX_SLOTS, frame => {
    if (frame.type !== "roam_v0_relay_ready" || !isRelayReady(frame.ready) || frame.ready.version !== RELAY_PROTOCOL_VERSION ||
        !correlatesRelayReady(frame.ready, poll.hello) || !frame.ready.ok && frame.count !== 0) throw invalid();
    ready = frame.ready;
    return frame.count;
  }, frame => {
    if (frame.type !== "roam_v0_relay_submission" || !isRelaySubmit(frame.submit)) throw invalid();
    return frame.submit;
  });
  const response = await exchange(agentDir, RELAY_POLL_REMOTE_MS, signal, requestId => ({ type: "roam_v0_relay", requestId, kind: "poll", poll }), frame => {
    const submissions = read(frame);
    if (!submissions) return;
    if (new Set(submissions.map(submit => submit.message.id)).size !== submissions.length) throw invalid();
    return { ready, submissions };
  });
  return response.ok ? response.value : { ready: relayReady(poll.hello, response.code === "unauthorized" ? "unauthorized" : "unreachable"), submissions: [] };
}

export async function listV0RelayLinks(agentDir: string, signal?: AbortSignal): Promise<readonly RelayLinkView[]> {
  const read = readBatch(RELAY_MAX_LINKS, frame => {
    if (frame.type !== "roam_v0_relay_links") throw invalid();
    return frame.count;
  }, frame => {
    if (frame.type !== "roam_v0_relay_link" || !isRelayLinkView(frame.link)) throw invalid();
    return frame.link;
  });
  const response = await exchange(agentDir, HEALTH_MS, signal, requestId => ({ type: "roam_v0_relay", requestId, kind: "list" }), read);
  return response.ok ? response.value : [];
}

export async function beginV0RelayAsk(agentDir: string, input: V0RelayAskInput, signal?: AbortSignal): Promise<{ result: Promise<V0Delivery>; close(): void }> {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) throw invalid();
  const askMs = Math.min(input.timeoutMs, V0_ASK_MAX_MS);
  const controller = new AbortController();
  const close = () => controller.abort();
  let confirmReady!: () => void, rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { confirmReady = resolve; rejectReady = reject; });
  let registered = false;
  const timer = setTimeout(close, Math.min(askMs, HEALTH_MS));
  timer.unref();
  const result = exchange<V0Delivery>(agentDir, askMs + WAITER_RESULT_RESERVE_MS,
    signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    (requestId, remainingMs) => ({ type: "roam_v0_relay_ask", requestId, kind: "begin", ...input,
      timeoutMs: remainingMs - WAITER_RESULT_RESERVE_MS }), frame => {
      if (frame.type === "roam_v0_relay_ask_ready" && !registered && Object.keys(frame).length === 2) {
        registered = true;
        clearTimeout(timer);
        confirmReady();
        return;
      }
      const answer = parseV0BrokerReply(frame);
      if (!answer || answer.kind === "matches" || answer.kind === "socket_delivered" ||
          answer.kind !== "refused" && (!registered || answer.id !== input.askId)) throw invalid();
      const { type: _type, requestId: _id, ...delivery } = answer;
      return delivery;
    }).then(response => {
      if (!registered) rejectReady(new Error("The local broker could not register the ask waiter"));
      return response.ok ? response.value : { kind: "unknown" as const, id: input.askId };
    }, error => {
      rejectReady(error);
      return { kind: "unknown" as const, id: input.askId };
    }).finally(() => clearTimeout(timer));
  await ready;
  return { result, close };
}

export async function authorizeV0RelayReply(agentDir: string, from: V0Endpoint, askId: string, signal?: AbortSignal): Promise<V0RelayReplyAuthorization> {
  const response = await exchange(agentDir, HEALTH_MS, signal,
    requestId => ({ type: "roam_v0_relay_ask", requestId, kind: "authorize", from, askId }), frame => {
      const authorization = frame.type === "roam_v0_relay_reply_authorization" && parseV0RelayReplyAuthorization(frame.authorization);
      if (!authorization) throw invalid();
      return authorization;
    });
  return response.ok ? response.value : { kind: "refused", code: response.code };
}

export async function submitV0Relay(agentDir: string, relayId: string, submit: RelaySubmit,
  signal?: AbortSignal, budgetMs: number = V0_INTERCOM_MS): Promise<RelayResult> {
  const messageId = submit.message.id;
  const response = await exchange(agentDir, Math.min(budgetMs, V0_INTERCOM_MS), signal,
    (requestId, remainingMs) => ({ type: "roam_v0_relay", requestId, kind: "submit", relayId, submit, remainingMs }), frame => {
      if (frame.type !== "roam_v0_relay_result" || !isRelayResult(frame.result) || frame.result.messageId !== messageId) throw invalid();
      return frame.result;
    });
  if (response.ok) return response.value;
  if (response.sent) return relayUnknown(messageId);
  return relayRefused(messageId, response.code === "unreachable" ? "relay-stopping" : response.code === "changed" ? "invalid" : response.code);
}


const pollRefusals: ReadonlySet<unknown> = new Set<PollRefusal>(["upgrade-required", "unauthorized", "changed", "unreachable", "relay-busy"]);
const identityFields = ["machineId", "hubId", "generation", "brokerInstanceId", "pollId"] as const;
function record(value: unknown): value is Frame { return !!value && typeof value === "object" && !Array.isArray(value); }
function exact(value: Frame, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function validPoll(value: unknown): value is NegotiatedPoll {
  if (!record(value) || !identityFields.every(key => identifier(value[key])) ||
      !exact(value, [...identityFields, "holdMs", ...(Object.hasOwn(value, "result") ? ["result"] : [])])) return false;
  if (!Object.hasOwn(value, "result")) return value.holdMs === RELAY_HOLD_MS;
  const result = decodeHubToBoxLinkOperation(value.result);
  return value.holdMs === 0 && result?.kind === "result" && result.generation === value.generation && result.machineId === value.hubId;
}
/** The broker dispatcher must also compare poll.brokerInstanceId with its own instance. */
export function parseNegotiatedBrokerPoll(value: unknown): Extract<Request, { type: "roam_link_poll" }> | null {
  return record(value) && exact(value, ["type", "requestId", "poll"]) && value.type === "roam_link_poll" && identifier(value.requestId) &&
    validPoll(value.poll) ? { type: "roam_link_poll", requestId: value.requestId, poll: value.poll } : null;
}
function lines(input: Buffer): unknown[] {
  const values: unknown[] = [];
  if (input.length > RELAY_POLL_MAX_BYTES) throw invalid();
  for (let offset = 0; offset < input.length;) {
    const end = input.indexOf(10, offset);
    if (end < 0 || values.length === RELAY_MAX_SLOTS + 1) throw invalid();
    // The box and hub select the directional decoder, not a frame field.
    const item = decodeLinkFrame(input.subarray(offset, end + 1), value => record(value) ? value : null);
    if (!item) throw invalid();
    values.push(item);
    offset = end + 1;
  }
  return values;
}
function encodeLines(items: readonly unknown[]): Buffer {
  return Buffer.from(items.map(item => `${JSON.stringify(item)}\n`).join(""));
}
export function encodeNegotiatedPoll(poll: NegotiatedPoll): Buffer {
  const { result, ...header } = poll;
  return encodeLines(result ? [header, result] : [header]);
}
export function decodeNegotiatedPoll(input: Buffer): NegotiatedPoll {
  const [header, result, ...extra] = lines(input);
  if (!record(header) || Object.hasOwn(header, "result") || extra.length) throw invalid();
  const poll = result === undefined ? header : { ...header, result };
  if (!validPoll(poll)) throw invalid();
  return poll;
}
function readStatus(value: Frame, poll: NegotiatedPoll, extra: readonly string[]): { ok: true } | { ok: false; code: PollRefusal } {
  if (!identityFields.every(key => value[key] === poll[key]) ||
      !exact(value, [...identityFields, "ok", ...(value.ok === false ? ["code"] : []), ...extra])) throw invalid();
  if (value.ok === true) return { ok: true };
  if (value.ok === false && pollRefusals.has(value.code)) return { ok: false, code: value.code as PollRefusal };
  throw invalid();
}
function readSubmission(raw: unknown, poll: NegotiatedPoll): LinkSubmission {
  const operation = decodeBoxToHubLinkOperation(raw);
  if (!operation || operation.kind === "result" || operation.generation !== poll.generation) throw invalid();
  return operation;
}
function readReply(poll: NegotiatedPoll, status: ReturnType<typeof readStatus>, submissions: readonly LinkSubmission[]): NegotiatedPollReply {
  if (submissions.length && (!status.ok || poll.holdMs === 0)) throw invalid();
  if (new Set(submissions.map(s => s.operationId)).size !== submissions.length) throw invalid();
  return status.ok ? { ok: true, submissions } : { ...status, submissions: [] };
}
export function encodeNegotiatedReply(poll: NegotiatedPoll, reply: NegotiatedPollReply): Buffer {
  const { holdMs: _hold, result: _result, ...header } = poll;
  return encodeLines([{ ...header, ok: reply.ok, ...(reply.ok ? {} : { code: reply.code }) }, ...reply.submissions]);
}
export function decodeNegotiatedReply(input: Buffer, poll: NegotiatedPoll): NegotiatedPollReply {
  const [header, ...submissions] = lines(input);
  if (!record(header)) throw invalid();
  return readReply(poll, readStatus(header, poll, []), submissions.map(item => readSubmission(item, poll)));
}
export async function pollNegotiatedBroker(agentDir: string, poll: NegotiatedPoll, signal?: AbortSignal): Promise<NegotiatedPollReply> {
  let status: ReturnType<typeof readStatus>;
  const read = readBatch(RELAY_MAX_SLOTS, frame => {
    const { requestId: _requestId, type, count, ...header } = frame;
    if (type !== "roam_link_poll_ready") throw invalid();
    status = readStatus(header, poll, []);
    return count;
  }, frame => {
    if (frame.type !== "roam_link_poll_submission" || !exact(frame, ["type", "requestId", "operation"])) throw invalid();
    return readSubmission(frame.operation, poll);
  });
  const response = await exchange(agentDir, poll.holdMs === 0 ? 5000 : RELAY_POLL_REMOTE_MS, signal,
    requestId => ({ type: "roam_link_poll", requestId, poll }), frame => {
      const submissions = read(frame);
      if (submissions) return readReply(poll, status, submissions);
    }, { expectedBrokerInstanceId: poll.brokerInstanceId });
  return response.ok ? response.value : { ok: false, submissions: [],
    code: response.code === "unsupported" ? "upgrade-required" : response.code === "unauthorized" || response.code === "changed" ? response.code : "unreachable" };
}


export type PollBrokerReadiness = { ok: true; brokerInstanceId: string } | { ok: false; code: "upgrade-required" | "unreachable" };
export async function probePollBroker(agentDir: string, signal?: AbortSignal): Promise<PollBrokerReadiness> {
  const response = await exchange<string>(agentDir, HEALTH_MS, signal, () => { throw invalid(); }, () => undefined, { readHealth: id => id });
  return response.ok ? { ok: true, brokerInstanceId: response.value } : { ok: false, code: response.code === "unsupported" ? "upgrade-required" : "unreachable" };
}
