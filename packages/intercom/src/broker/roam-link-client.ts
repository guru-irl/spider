import net from "node:net";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { INTERCOM_LINK_FEATURE, type RosterRow } from "../roam-link.js";
import { V0_INTERCOM_BYTES } from "../roam-v0.js";
import { createMessageReader, writeMessage } from "./framing.js";
import { isPrivateBrokerHealth, privateBroker, samePrivateBroker } from "./roam-v0-client.js";
import {
  isLinkIdentifier, LINK_BROKER_MS, parseLinkBrokerReply, parseLinkBrokerRequest,
  type LinkBrokerFrame, type LinkBrokerReply, type LinkBrokerRequest,
} from "./protocol.js";

export type { LinkBrokerReply, LinkBrokerRequest } from "./protocol.js";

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
      if (result.kind !== "matches" || !ordered(result.rows)) return incomplete;
      if (!result.rows.every(row => request.selector.by === "id" ? row.sessionId === request.selector.value
        : row.name !== undefined && row.name.toLowerCase() === request.selector.value.toLowerCase())) return incomplete;
      return result;
    case "rosterPage":
      if (result.kind !== "page" || !ordered(result.rows, request.cursor)) return incomplete;
      if (!result.complete && !result.rows.length && request.cursor !== undefined) return incomplete;
      if (!result.complete && (result.rows.length ? result.nextCursor !== result.rows.at(-1)!.sessionId : result.nextCursor !== null)) return incomplete;
      return result;
  }
}

function operationFrame(request: Exclude<LinkBrokerRequest, { kind: "ready" }>, requestId: string, deadlineMs: number): LinkBrokerFrame {
  const { expectedBrokerInstanceId: _instance, ...operation } = request;
  return { ...operation, type: "roam_link", requestId, deadlineMs };
}

/** Never starts a broker or retries an operation after sending it. Negotiated links pass the probed instance ID. */
export async function requestLinkBroker(agentDir: string, request: LinkBrokerRequest, signal?: AbortSignal): Promise<LinkBrokerReply> {
  const startedAt = performance.now();
  const invalid: LinkBrokerReply = { kind: "refused", code: "invalid" };
  const unreachable: LinkBrokerReply = { kind: "refused", code: "unreachable" };
  if (!request || typeof request !== "object" || Object.hasOwn(request, "type") || Object.hasOwn(request, "requestId")) return invalid;
  if (request.kind === "ready" && Object.keys(request).length !== 1) return invalid;
  const budgetMs = request.kind === "ready" ? LINK_BROKER_MS : request.deadlineMs ?? LINK_BROKER_MS;
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > LINK_BROKER_MS) return invalid;
  const requestId = randomUUID();
  if (request.kind !== "ready" && (request.expectedBrokerInstanceId !== undefined && !isLinkIdentifier(request.expectedBrokerInstanceId) ||
      !parseLinkBrokerRequest(operationFrame(request, requestId, budgetMs)))) return invalid;
  if (signal?.aborted) return unreachable;
  let broker: ReturnType<typeof privateBroker>;
  try { broker = privateBroker(agentDir); } catch { return unreachable; }
  if (!broker) return { kind: "refused", code: "unauthorized" };

  const deadline = startedAt + budgetMs, healthId = randomUUID();
  const initialRemainingMs = Math.floor(deadline - performance.now());
  if (initialRemainingMs < 1) return unreachable;
  return new Promise(resolve => {
    const socket = net.connect(broker.path);
    let sent = false, settled = false;
    const finish = (result: LinkBrokerReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(result);
    };
    const onAbort = () => finish(unreachable);
    const timer = setTimeout(onAbort, initialRemainingMs);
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
        if (!parseLinkBrokerRequest(outbound)) { finish(invalid); return; }
        sent = true;
        try { writeMessage(socket, outbound); } catch { onAbort(); }
        return;
      }
      const frame = parseLinkBrokerReply(value);
      if (!frame || frame.requestId !== requestId || request.kind === "ready") { finish(invalid); return; }
      if (performance.now() >= deadline) { onAbort(); return; }
      if (request.kind === "rosterPage" && request.maxBytes !== undefined &&
          Buffer.byteLength(JSON.stringify(value), "utf8") + 4 > request.maxBytes) {
        finish({ kind: "refused", code: "incomplete" }); return;
      }
      const { type: _type, requestId: _id, ...result } = frame;
      finish(checkReply(request, result));
    }, onAbort, V0_INTERCOM_BYTES));
  });
}
