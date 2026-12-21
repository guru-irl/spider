import net from "node:net";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { decodeBoxToHubLinkOperation, decodeHubToBoxLinkOperation, decodeHubLinkDelivery, INTERCOM_LINK_FEATURE,
  label, type HubLinkDelivery, type LinkLookup, type LinkRosterRequest, type LinkDelivery, type LinkResult, type LinkOutcome, type PinnedEndpoint, type RosterRow,
} from "../roam-link.js";
import { V0_ASK_MAX_MS, V0_INTERCOM_BYTES, V0_INTERCOM_MS, v0TextFits } from "../roam-v0.js";
import { correlatesSubmission } from "./relay-links.js";
import { createMessageReader, writeMessage } from "./framing.js";
import { isPrivateBrokerHealth, privateBroker, samePrivateBroker } from "./roam-v0-client.js";
import {
  isLinkIdentifier, isPinnedEndpoint, LINK_BROKER_MS, parseLinkBrokerReply, parseLinkBrokerRequest,
  type LinkBrokerFrame as DiscoveryFrame, type LinkBrokerReply as DiscoveryReply, type LinkBrokerRequest as DiscoveryRequest,
} from "./protocol.js";

type ResidentFenceRequest = ({ kind: "fenceResident" } | { kind: "unfenceResident" }) & { sessionId: string; fenceId: string };
type DeliveryRequest = { kind: "deliver"; delivery: HubLinkDelivery; relayId?: string };
type BoxLookupRequest = { kind: "boxLookup"; lookup: LinkLookup; relayId: string };
type BoxRosterRequest = { kind: "boxRoster"; roster: LinkRosterRequest; relayId: string };
type LinkGenerationRequest = { kind: "linkGeneration"; hubId: string };
type SubmitLinkRequest = { kind: "submitLink"; operation: LinkDelivery | LinkLookup | LinkRosterRequest; hubId: string; remainingMs: number };
export interface LinkThread {
  askId: string;
  asker: PinnedEndpoint;
  recipient: PinnedEndpoint;
  generation: string;
}
type WaitAskRequest = LinkThread & { kind: "waitAsk"; timeoutMs: number };
type AuthorizeThreadRequest = LinkThread & { kind: "authorizeThread"; delivery: "ask" | "reply" };
// Inspect during preparation. Consume only once the trusted carrier is handing off the reply.
type GrantRequest = { kind: "getReplyGrant"; askId: string; recipient: PinnedEndpoint; consume?: true };
export type LinkAskOutcome = { kind: "no_reply" | "unknown"; id: string }
  | { kind: "replied"; id: string; replyId: string; text: string; originLabel: string };
export type LinkReplyGrant = Omit<LinkThread, "askId"> & { remainingMs: number };
type PrivateOperation = ResidentFenceRequest | DeliveryRequest | BoxLookupRequest | BoxRosterRequest | LinkGenerationRequest | SubmitLinkRequest | AuthorizeThreadRequest | WaitAskRequest | GrantRequest;
type PrivateHeader = { type: "roam_link"; requestId: string; deadlineMs: number };
export type LinkBrokerFrame = DiscoveryFrame | (PrivateOperation & PrivateHeader);
export type LinkBrokerRequest = DiscoveryRequest | (PrivateOperation & { deadlineMs?: number; expectedBrokerInstanceId?: string });
export type LinkBrokerReply = DiscoveryReply
  | { kind: "residentFence"; sessionId: string; fenceId: string; ok: boolean }
  | { kind: "delivery"; outcome: LinkOutcome }
  | { kind: "submitted"; result: LinkResult }
  | { kind: "linkGeneration"; generation: string | null }
  | { kind: "askResult"; outcome: LinkAskOutcome }
  | { kind: "threadAuthorized"; remainingMs: number }
  | ({ kind: "replyGrant" } & LinkReplyGrant);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function samePinnedEndpoint(left: PinnedEndpoint, right: PinnedEndpoint): boolean {
  return left.machineId === right.machineId && left.sessionId === right.sessionId && left.scopeId === right.scopeId &&
    left.endpointEpoch === right.endpointEpoch && left.pin.kind === right.pin.kind &&
    (left.pin.kind === "resident" || right.pin.kind === "homed" && left.pin.homeEpoch === right.pin.homeEpoch);
}

export function linkThreadOf(operation: LinkDelivery): Omit<AuthorizeThreadRequest, "kind"> | null {
  const { generation, delivery, from, target } = operation;
  if (delivery === "send") return null;
  return delivery === "ask" ? { delivery, generation, askId: operation.message.id, asker: from, recipient: target }
    : { delivery, generation, askId: operation.replyTo, asker: target, recipient: from };
}

/** These operations are for trusted callers on the negotiated private socket only. */
export function parsePrivateLinkRequest(value: unknown): LinkBrokerFrame | null {
  if (!record(value) || value.type !== "roam_link" || !isLinkIdentifier(value.requestId, 48) ||
      !Number.isSafeInteger(value.deadlineMs) || Number(value.deadlineMs) < 1 || Number(value.deadlineMs) > LINK_BROKER_MS) return null;
  const base = ["type", "requestId", "deadlineMs", "kind"];
  if (value.kind === "fenceResident" || value.kind === "unfenceResident") {
    return exact(value, [...base, "sessionId", "fenceId"]) && isLinkIdentifier(value.sessionId) && isLinkIdentifier(value.fenceId)
      ? value as LinkBrokerFrame : null;
  }
  if (value.kind === "deliver") {
    try {
      const routed = Object.hasOwn(value, "relayId");
      return exact(value, [...base, "delivery", ...(routed ? ["relayId"] : [])]) && (!routed || isLinkIdentifier(value.relayId)) &&
        decodeHubLinkDelivery(value.delivery) &&
        Buffer.byteLength(JSON.stringify(value), "utf8") + 4 <= V0_INTERCOM_BYTES ? value as LinkBrokerFrame : null;
    } catch { return null; }
  }
  if (value.kind === "linkGeneration") return exact(value, [...base, "hubId"]) && isLinkIdentifier(value.hubId)
    ? value as LinkBrokerFrame : null;
  if (value.kind === "boxLookup") {
    return exact(value, [...base, "lookup", "relayId"]) && isLinkIdentifier(value.relayId) &&
      decodeBoxToHubLinkOperation(value.lookup)?.kind === "lookup" ? value as LinkBrokerFrame : null;
  }
  if (value.kind === "boxRoster") {
    return exact(value, [...base, "roster", "relayId"]) && isLinkIdentifier(value.relayId) &&
      decodeBoxToHubLinkOperation(value.roster)?.kind === "roster" ? value as LinkBrokerFrame : null;
  }
  if (value.kind === "submitLink") {
    const operation = decodeBoxToHubLinkOperation(value.operation);
    return exact(value, [...base, "operation", "hubId", "remainingMs"]) && isLinkIdentifier(value.hubId) &&
      (operation?.kind === "deliver" || operation?.kind === "lookup" || operation?.kind === "roster") && operation.toMachineId !== operation.from.machineId &&
      Number.isSafeInteger(value.remainingMs) && Number(value.remainingMs) > 0 && Number(value.remainingMs) <= V0_INTERCOM_MS &&
      Buffer.byteLength(JSON.stringify(value), "utf8") + 4 <= V0_INTERCOM_BYTES ? value as LinkBrokerFrame : null;
  }
  if (value.kind === "waitAsk" || value.kind === "authorizeThread") {
    const valid = value.kind === "waitAsk" ? Number.isSafeInteger(value.timeoutMs) && Number(value.timeoutMs) > 0 && Number(value.timeoutMs) <= V0_ASK_MAX_MS
      : value.delivery === "ask" || value.delivery === "reply";
    return valid && exact(value, [...base, "askId", "asker", "recipient", "generation", value.kind === "waitAsk" ? "timeoutMs" : "delivery"]) &&
      isLinkIdentifier(value.askId) && isLinkIdentifier(value.generation) && isPinnedEndpoint(value.asker) && isPinnedEndpoint(value.recipient) &&
      value.asker.machineId !== value.recipient.machineId && value.asker.scopeId === value.recipient.scopeId ? value as LinkBrokerFrame : null;
  }
  if (value.kind === "getReplyGrant") {
    const consume = Object.hasOwn(value, "consume");
    return exact(value, [...base, "askId", "recipient", ...(consume ? ["consume"] : [])]) &&
      isLinkIdentifier(value.askId) && isPinnedEndpoint(value.recipient) && (!consume || value.consume === true)
      ? value as LinkBrokerFrame : null;
  }
  return parseLinkBrokerRequest(value);
}

function privateReply(value: unknown, request: Exclude<LinkBrokerRequest, { kind: "ready" }>, requestId: string): LinkBrokerReply | null {
  const discovery = parseLinkBrokerReply(value);
  if (discovery && discovery.requestId === requestId) {
    const { type: _type, requestId: _id, ...result } = discovery;
    return checkReply(request, result);
  }
  if (!record(value) || value.type !== "roam_link_result" || value.requestId !== requestId) return null;
  const base = ["type", "requestId", "kind"];
  if (request.kind === "fenceResident" || request.kind === "unfenceResident") {
    if (value.kind !== "residentFence" || !exact(value, [...base, "sessionId", "fenceId", "ok"]) ||
        value.sessionId !== request.sessionId || value.fenceId !== request.fenceId || typeof value.ok !== "boolean") return null;
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok: value.ok };
  }
  if (request.kind === "deliver" && value.kind === "delivery" && exact(value, [...base, "outcome"])) {
    const delivery = request.delivery;
    const decoded = decodeBoxToHubLinkOperation({ kind: "result", for: "deliver", machineId: delivery.target.machineId,
      generation: delivery.generation, operationId: delivery.operationId, outcome: value.outcome });
    if (decoded?.kind === "result" && decoded.for === "deliver" && decoded.outcome.id === delivery.message.id)
      return { kind: "delivery", outcome: decoded.outcome };
  }
  if (request.kind === "linkGeneration" && value.kind === "linkGeneration" && exact(value, [...base, "generation"]) &&
      (value.generation === null || isLinkIdentifier(value.generation))) return { kind: "linkGeneration", generation: value.generation };
  if (request.kind === "submitLink" && value.kind === "submitted" && exact(value, [...base, "result"])) {
    const op = request.operation, result = decodeHubToBoxLinkOperation(value.result);
    if (result?.kind === "result" && correlatesSubmission(result, { hubId: request.hubId, generation: op.generation },
      op.operationId, op.kind, op.kind === "deliver" ? op.message.id : null)) return { kind: "submitted", result };
  }
  if (request.kind === "waitAsk" && value.kind === "refused" && value.code === "rate-limited" && exact(value, [...base, "code"]))
    return { kind: "refused", code: "rate-limited" };
  if (request.kind === "waitAsk" && value.kind === "askResult" && exact(value, [...base, "outcome"])) {
    const outcome = value.outcome;
    if (!record(outcome) || outcome.id !== request.askId) return null;
    if ((outcome.kind === "no_reply" || outcome.kind === "unknown") && exact(outcome, ["kind", "id"]))
      return { kind: "askResult", outcome: { kind: outcome.kind, id: request.askId } };
    if (outcome.kind === "replied" && exact(outcome, ["kind", "id", "replyId", "text", "originLabel"]) &&
        isLinkIdentifier(outcome.replyId) && v0TextFits(outcome.text) && label(outcome.originLabel))
      return { kind: "askResult", outcome: { kind: "replied", id: request.askId, replyId: outcome.replyId,
        text: outcome.text, originLabel: outcome.originLabel } };
  }
  if (request.kind === "authorizeThread" && request.delivery === "ask" && value.kind === "refused" &&
      value.code === "asker-no-longer-waiting" && exact(value, [...base, "code"]))
    return { kind: "refused", code: "asker-no-longer-waiting" };
  if (request.kind === "authorizeThread" && value.kind === "threadAuthorized" && exact(value, [...base, "remainingMs"]) &&
      typeof value.remainingMs === "number" && Number.isSafeInteger(value.remainingMs) && value.remainingMs > 0 && value.remainingMs <= V0_ASK_MAX_MS)
    return { kind: "threadAuthorized", remainingMs: value.remainingMs };
  if (request.kind === "getReplyGrant" && value.kind === "replyGrant" && exact(value, [...base, "asker", "recipient", "generation", "remainingMs"]) && isLinkIdentifier(value.generation) &&
      isPinnedEndpoint(value.asker) && isPinnedEndpoint(value.recipient) && samePinnedEndpoint(value.recipient, request.recipient) &&
      value.asker.scopeId === value.recipient.scopeId && value.asker.machineId !== value.recipient.machineId &&
      typeof value.remainingMs === "number" && Number.isSafeInteger(value.remainingMs) && value.remainingMs > 0 && value.remainingMs <= V0_ASK_MAX_MS)
    return { kind: "replyGrant", asker: value.asker, recipient: value.recipient, generation: value.generation, remainingMs: value.remainingMs };
  return null;
}

function ordered(rows: RosterRow[], cursor?: string): boolean {
  let previous = cursor;
  for (const row of rows) {
    if (previous !== undefined && row.sessionId <= previous) return false;
    previous = row.sessionId;
  }
  return true;
}

function checkReply(request: Exclude<LinkBrokerRequest, { kind: "ready" }>, result: LinkBrokerReply): LinkBrokerReply {
  if (result.kind === "refused") return result;
  const incomplete: LinkBrokerReply = { kind: "refused", code: "incomplete" };
  switch (request.kind) {
    case "recheck": return result.kind === "checked" ? result : incomplete;
    case "lookup":
    case "boxLookup": {
      const selector = request.kind === "lookup" ? request.selector : request.lookup.selector;
      if (result.kind !== "matches" || !ordered(result.rows)) return incomplete;
      if (!result.rows.every(row => selector.by === "id" ? row.sessionId === selector.value
        : row.name !== undefined && row.name.toLowerCase() === selector.value.toLowerCase())) return incomplete;
      return result;
    }
    case "rosterPage":
    case "boxRoster": {
      const cursor = request.kind === "boxRoster" ? request.roster.cursor : request.cursor;
      if (result.kind !== "page" || !ordered(result.rows, cursor)) return incomplete;
      if ((request.kind === "boxRoster" || request.details) && result.rows.some(row => !("cwd" in row) || !("model" in row))) return incomplete;
      if (!result.complete && !result.rows.length && cursor !== undefined) return incomplete;
      if (!result.complete && (result.rows.length ? result.nextCursor !== result.rows.at(-1)!.sessionId : result.nextCursor !== null)) return incomplete;
      return result;
    }
    default: return incomplete;
  }
}

function operationFrame(request: Exclude<LinkBrokerRequest, { kind: "ready" }>, requestId: string, deadlineMs: number): LinkBrokerFrame {
  const { expectedBrokerInstanceId: _instance, ...operation } = request;
  return { ...operation, type: "roam_link", requestId, deadlineMs };
}

/** Never starts a broker or retries an operation after sending it. Negotiated links pass the probed instance ID. */
export function requestLinkBroker(agentDir: string, request: Exclude<LinkBrokerRequest, { kind: "waitAsk" }>, signal?: AbortSignal): Promise<LinkBrokerReply> {
  return requestPrivateLinkBroker(agentDir, request, signal);
}

/** Start handoff only after the receiving broker confirms its waiter is installed. */
export function waitForLinkReply(agentDir: string, request: Omit<WaitAskRequest, "kind"> & { deadlineMs?: number; expectedBrokerInstanceId?: string },
  onWaiting: () => void, signal?: AbortSignal): Promise<LinkBrokerReply> {
  return requestPrivateLinkBroker(agentDir, { ...request, kind: "waitAsk" }, signal, onWaiting);
}

async function requestPrivateLinkBroker(agentDir: string, request: LinkBrokerRequest, signal?: AbortSignal,
  onWaiting?: () => void): Promise<LinkBrokerReply> {
  const startedAt = performance.now();
  const invalid: LinkBrokerReply = { kind: "refused", code: "invalid" };
  const unreachable: LinkBrokerReply = { kind: "refused", code: "unreachable" };
  if (!request || typeof request !== "object" || Object.hasOwn(request, "type") || Object.hasOwn(request, "requestId")) return invalid;
  if (request.kind === "ready" && Object.keys(request).length !== 1) return invalid;
  const budgetMs = request.kind === "ready" ? LINK_BROKER_MS : request.deadlineMs ?? LINK_BROKER_MS;
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > LINK_BROKER_MS) return invalid;
  const requestId = randomUUID();
  if (request.kind !== "ready" && (request.expectedBrokerInstanceId !== undefined && !isLinkIdentifier(request.expectedBrokerInstanceId) ||
      !parsePrivateLinkRequest(operationFrame(request, requestId, budgetMs)))) return invalid;
  if (signal?.aborted) return unreachable;
  let broker: ReturnType<typeof privateBroker>;
  try { broker = privateBroker(agentDir); } catch { return unreachable; }
  if (!broker) return { kind: "refused", code: "unauthorized" };

  let deadline = startedAt + budgetMs;
  const healthId = randomUUID();
  const initialRemainingMs = Math.floor(deadline - performance.now());
  if (initialRemainingMs < 1) return unreachable;
  return new Promise(resolve => {
    const socket = net.connect(broker.path);
    let sent = false, settled = false, waiting = false;
    const finish = (result: LinkBrokerReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(result);
    };
    const interrupted = (): LinkBrokerReply => sent && request.kind === "submitLink" && request.operation.kind === "deliver"
      ? { kind: "submitted", result: { kind: "result", for: "deliver", operationId: request.operation.operationId,
        machineId: request.hubId, generation: request.operation.generation, outcome: { kind: "unknown", id: request.operation.message.id } } }
      : sent && request.kind === "deliver"
      ? { kind: "delivery", outcome: { kind: "unknown", id: request.delivery.message.id } }
      : waiting && request.kind === "waitAsk" ? { kind: "askResult", outcome: { kind: "unknown", id: request.askId } }
        : unreachable;
    const onAbort = () => finish(interrupted());
    let timer = setTimeout(onAbort, initialRemainingMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    socket.on("error", onAbort);
    socket.on("close", onAbort);
    socket.on("connect", () => {
      try {
        if (!samePrivateBroker(broker, privateBroker(agentDir))) {
          finish({ kind: "refused", code: "unauthorized" }); return;
        }
        writeMessage(socket, { type: "health", requestId: healthId });
      } catch { onAbort(); }
    });
    socket.on("data", createMessageReader(value => {
      if (settled) return;
      if (!sent) {
        if (!isPrivateBrokerHealth(value, healthId, INTERCOM_LINK_FEATURE) || !value || typeof value !== "object" ||
            !("brokerInstanceId" in value) || !isLinkIdentifier(value.brokerInstanceId)) {
          finish({ kind: "refused", code: "unsupported" }); return;
        }
        if (performance.now() >= deadline) { onAbort(); return; }
        if (request.kind === "ready") { finish({ kind: "ready", brokerInstanceId: value.brokerInstanceId }); return; }
        if (request.expectedBrokerInstanceId !== undefined && request.expectedBrokerInstanceId !== value.brokerInstanceId) {
          finish({ kind: "refused", code: "changed" }); return;
        }
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs < 1) { onAbort(); return; }
        const outbound = operationFrame(request, requestId, remainingMs);
        if (!parsePrivateLinkRequest(outbound)) { finish(invalid); return; }
        sent = true;
        if (request.kind === "submitLink") {
          clearTimeout(timer);
          deadline = startedAt + request.remainingMs;
          if (deadline <= performance.now()) { sent = false; onAbort(); return; }
          timer = setTimeout(onAbort, Math.max(1, Math.floor(deadline - performance.now())));
          timer.unref();
        }
        try { writeMessage(socket, outbound); } catch { onAbort(); }
        return;
      }
      if (request.kind === "ready") { finish(invalid); return; }
      if (performance.now() >= deadline) { onAbort(); return; }
      if (request.kind === "waitAsk" && !waiting && record(value) && value.type === "roam_link_result" &&
          value.requestId === requestId && value.kind === "waiting" && value.id === request.askId &&
          exact(value, ["type", "requestId", "kind", "id"])) {
        waiting = true;
        clearTimeout(timer);
        // Allow the broker time to return the result it produces at its deadline.
        const resultBudget = request.timeoutMs + 250;
        deadline = performance.now() + resultBudget;
        timer = setTimeout(onAbort, resultBudget);
        timer.unref();
        try { onWaiting?.(); } catch { onAbort(); }
        return;
      }
      const frame = privateReply(value, request, requestId);
      if (!frame || frame.kind === "askResult" && !waiting) {
        finish(request.kind === "deliver" || request.kind === "submitLink" || waiting ? interrupted() : invalid); return;
      }
      if (request.kind === "rosterPage" && request.maxBytes !== undefined &&
          Buffer.byteLength(JSON.stringify(value), "utf8") + 4 > request.maxBytes) {
        finish({ kind: "refused", code: "incomplete" }); return;
      }
      finish(frame);
    }, onAbort, V0_INTERCOM_BYTES));
  });
}
