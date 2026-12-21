import type {
  Attachment,
  Message,
  MessageControl,
  MessageProvenance,
  MessageReceipt,
  MessageReceiptStatus,
  SessionInfo,
  SessionRegistration,
  RemoteSessionInfo,
} from "../types.js";
import { V0_INTERCOM_BYTES } from "../roam-v0-constants";
import { identifier } from "../roam-link-identifiers";
import type { EndpointPin, LinkRefusalCode, LinkSelector, PinnedEndpoint, RosterRow, RosterSessionRow } from "../roam-link.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMessageReceiptStatus(value: unknown): value is MessageReceiptStatus {
  return value === "receiver_received"
    || value === "queued"
    || value === "injected"
    || value === "acknowledged"
    || value === "expired"
    || value === "cancelled"
    || value === "superseded"
    || value === "cancellation_requested"
    || value === "matched_waiter"
    || value === "not_injected"
    || value === "unknown";
}

export function isMessageReceipt(value: unknown): value is MessageReceipt {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.messageId !== "string" || !isMessageReceiptStatus(value.status) || typeof value.timestamp !== "number") {
    return false;
  }
  if (value.evidence !== undefined && !isReceiptEvidence(value.evidence)) return false;
  if (["injected", "matched_waiter", "not_injected"].includes(value.status) && value.evidence !== undefined && !isConsumptionReceipt(value as unknown as MessageReceipt)) return false;
  return value.detail === undefined || typeof value.detail === "string";
}

export function isSessionAddress(value: unknown): value is import("../protocol.js").SessionAddress {
  return isRecord(value) && Object.keys(value).length === 2 && typeof value.sessionId === "string" && value.sessionId.length > 0 && (value.scopeId === null || typeof value.scopeId === "string" && value.scopeId.length > 0);
}

export function isSessionEndpoint(value: unknown): value is import("../protocol.js").SessionEndpoint {
  return isRecord(value) && Object.keys(value).length === 4 && isSessionAddress(value.address)
    && typeof value.machineId === "string" && value.machineId.length > 0
    && (value.homeEpoch === null || Number.isSafeInteger(value.homeEpoch) && Number(value.homeEpoch) >= 1)
    && typeof value.activationEpoch === "string" && value.activationEpoch.length > 0;
}

export function isReceiptEvidence(value: unknown): value is import("../protocol.js").ConsumptionEvidence {
  if (!isRecord(value) || typeof value.sessionId !== "string" || !value.sessionId || typeof value.activationEpoch !== "string" || !value.activationEpoch) return false;
  if (value.kind === "entry") return typeof value.entryId === "string" && value.entryId.length > 0;
  if (value.kind === "waiter") return typeof value.entryId === "string" && value.entryId.length > 0 && typeof value.askId === "string" && value.askId.length > 0;
  return value.kind === "absence" && value.complete === true && value.excludedGeneration === value.activationEpoch;
}

export function isConsumptionReceipt(receipt: MessageReceipt): boolean {
  if (!isReceiptEvidence(receipt.evidence)) return false;
  return receipt.status === "injected" && receipt.evidence.kind === "entry"
    || receipt.status === "matched_waiter" && receipt.evidence.kind === "waiter"
    || receipt.status === "not_injected" && receipt.evidence.kind === "absence";
}

export function isFirstHomeAttestation(value: unknown): value is import("../types.js").FirstHomeAttestation {
  return isRecord(value) && Object.keys(value).length === 3 && typeof value.activation === "string" && value.activation.length > 0 &&
    value.fromEpoch === null && Number.isSafeInteger(value.toEpoch) && Number(value.toEpoch) >= 1;
}
const remoteSessionFields = new Set([
  "remote", "id", "address", "machineId", "machineAlias", "homeEpoch", "activationEpoch", "endpointEpoch",
  "name", "cwd", "model", "startedAt", "lastActivity", "status", "reachability", "stale",
  "contextPct", "contextTokens", "contextWindow", "firstHome",
]);
export function isRemoteSessionInfo(value: unknown): value is RemoteSessionInfo {
  if (!isRecord(value) || Object.keys(value).some(key => !remoteSessionFields.has(key))) return false;
  if (!isRecord(value) || value.remote !== true || !isSessionAddress(value.address) || value.id !== value.address.sessionId) return false;
  if (["pid", "peerUid", "trustedLocal", "tmuxPane", "runtimeFallbackAlias"].some(key => key in value)) return false;
  if (typeof value.machineId !== "string" || !value.machineId || typeof value.machineAlias !== "string" || !value.machineAlias) return false;
  const safeText = (text: unknown, limit: number) => typeof text === "string" && text.length <= limit && !/[\u0000-\u001f\u007f-\u009f]/.test(text);
  for (const [field, limit] of [["name", 256], ["machineAlias", 255], ["cwd", 4096], ["model", 256], ["status", 512]] as const) {
    if (value[field] !== undefined && !safeText(value[field], limit)) return false;
  }
  if (!safeText(value.id, 256) || value.address.scopeId !== null && !safeText(value.address.scopeId, 1024) || !safeText(value.activationEpoch, 256)) return false;
  if (value.homeEpoch !== null && (!Number.isSafeInteger(value.homeEpoch) || Number(value.homeEpoch) < 1)) return false;
  if (typeof value.activationEpoch !== "string" || !value.activationEpoch || value.endpointEpoch !== value.activationEpoch) return false;
  if (value.firstHome !== undefined && (!isFirstHomeAttestation(value.firstHome) || value.firstHome.activation !== value.activationEpoch || value.firstHome.toEpoch !== value.homeEpoch)) return false;
  if (typeof value.cwd !== "string" || typeof value.model !== "string" || !Number.isSafeInteger(value.startedAt) || !Number.isSafeInteger(value.lastActivity)) return false;
  if (value.name !== undefined && typeof value.name !== "string" || value.status !== undefined && typeof value.status !== "string") return false;
  if (value.stale !== undefined && typeof value.stale !== "boolean") return false;
  for (const key of ["contextPct", "contextTokens", "contextWindow"]) if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) return false;
  return value.reachability === undefined || typeof value.reachability === "string" && ["live", "recovering", "down", "unknown"].includes(value.reachability);
}

export function isFederationDispatchResult(value: unknown): value is import("../protocol.js").FederationDispatchResult {
  if (!isRecord(value) || !isRecord(value.acceptance) || typeof value.acceptance.accepted !== "boolean" || typeof value.acceptance.durable !== "boolean") return false;
  if (value.acceptance.durable && (!value.acceptance.accepted || typeof value.acceptance.location !== "string" || !value.acceptance.location)) return false;
  if (!value.acceptance.durable && value.acceptance.location !== undefined) return false;
  if (typeof value.delivery !== "string" || !["socket_delivered", "queued", "failed", "unknown"].includes(value.delivery) || typeof value.retryable !== "boolean" || typeof value.outcomeKnown !== "boolean") return false;
  if (value.delivery === "queued" && !value.acceptance.durable) return false;
  if (value.delivery === "unknown" ? value.outcomeKnown !== false : value.outcomeKnown !== true) return false;
  if (["socket_delivered", "queued"].includes(value.delivery) && !value.acceptance.accepted || value.delivery === "failed" && value.acceptance.accepted) return false;
  if (value.code !== undefined && typeof value.code !== "string" || value.reason !== undefined && typeof value.reason !== "string") return false;
  return value.consumption === undefined || isMessageReceipt(value.consumption) && (isConsumptionReceipt(value.consumption) || value.consumption.status === "expired");
}

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const localPresenceFields = new Set(["address", "homeEpoch", "activationEpoch", "name", "cwd", "model", "status", "startedAt", "lastActivity"]);
function isLocalPresence(value: unknown): value is import("../protocol.js").LocalPresence {
  return isRecord(value) && Object.keys(value).every(key => localPresenceFields.has(key))
    && isSessionAddress(value.address) && nonempty(value.activationEpoch)
    && (value.homeEpoch === null || Number.isSafeInteger(value.homeEpoch) && Number(value.homeEpoch) >= 1)
    && typeof value.cwd === "string" && typeof value.model === "string"
    && Number.isSafeInteger(value.startedAt) && Number.isSafeInteger(value.lastActivity)
    && (value.name === undefined || typeof value.name === "string")
    && (value.status === undefined || typeof value.status === "string");
}
function isBlockers(value: unknown): value is import("../protocol.js").FederationBlockers {
  return isRecord(value) && Object.keys(value).length === 4 && Array.isArray(value.asks)
    && value.asks.every(edge => isRecord(edge) && Object.keys(edge).length === 3 && nonempty(edge.id) && isSessionAddress(edge.from) && isSessionAddress(edge.to))
    && [value.pendingDispatch, value.unknownOutcomes, value.unobservedReceipts].every(ids => Array.isArray(ids) && ids.every(nonempty));
}
/** Local socket frames are parsed once before calling the service-owned bridge. */
export function isIntercomIntakeFence(value: unknown): value is import("../protocol.js").IntercomIntakeFence {
  return isRecord(value) && isSessionAddress(value.address) && nonempty(value.moveId) && nonempty(value.generation) &&
    Number.isSafeInteger(value.expectedEpoch) && Number(value.expectedEpoch) >= 1;
}
export function isIntercomIntakeAction(value: unknown): value is import("../protocol.js").IntercomIntakeAction {
  return value === "close" || value === "check" || value === "open";
}

export function parseFederationBrokerMessage(value: unknown): import("../protocol.js").FederationBrokerMessage | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "federation_intake_apply":
      return nonempty(value.requestId) && isIntercomIntakeAction(value.action) && isIntercomIntakeFence(value.fence)
        ? { type: value.type, requestId: value.requestId, action: value.action, fence: value.fence } : null;
    case "intake_result":
      return nonempty(value.requestId) && (value.generation === null || nonempty(value.generation))
        ? { type: value.type, requestId: value.requestId, generation: value.generation } : null;
    case "federation_registered":
      return Array.isArray(value.features) && value.features.every(nonempty) ? { type: value.type, features: value.features } : null;
    case "federation_local_presence":
      return Array.isArray(value.sessions) && value.sessions.every(isLocalPresence) ? { type: value.type, sessions: value.sessions } : null;
    case "federation_dispatch": {
      const frame = value.dispatch;
      return nonempty(value.requestId) && isRecord(frame) && isSessionAddress(frame.from) && isRemoteSessionInfo(frame.to) && isMessage(frame.message) && !frame.message.v0RelayAsk && !frame.message.linkAsk
        ? { type: value.type, requestId: value.requestId, dispatch: { from: frame.from, to: frame.to, message: frame.message } } : null;
    }
    case "federation_receipt":
      return isSessionAddress(value.from) && isMessageReceipt(value.receipt) ? { type: value.type, from: value.from, receipt: value.receipt } : null;
    case "federation_control":
      return isSessionAddress(value.from) && isSessionAddress(value.to) && isMessageControl(value.control) ? { type: value.type, from: value.from, to: value.to, control: value.control } : null;
    case "federation_delivery_result":
      return nonempty(value.requestId) && isFederationDispatchResult(value.result) ? { type: value.type, requestId: value.requestId, result: value.result } : null;
    case "federation_notice_result":
      return nonempty(value.requestId) && typeof value.confirmed === "boolean" ? { type: value.type, requestId: value.requestId, confirmed: value.confirmed } : null;
    case "helper_authorized":
      return nonempty(value.requestId) ? { type: value.type, requestId: value.requestId } : null;
    case "federation_helper_exchange":
      return nonempty(value.requestId) && Object.hasOwn(value, "input") && Number.isSafeInteger(value.deadlineMs) &&
        Number(value.deadlineMs) > 0 && Number(value.deadlineMs) <= 30_000
        ? { type: value.type, requestId: value.requestId, input: value.input, deadlineMs: Number(value.deadlineMs) } : null;
    case "federation_helper_cancel":
      return nonempty(value.requestId) ? { type: value.type, requestId: value.requestId } : null;
    case "blockers":
      return nonempty(value.requestId) && isBlockers(value.blockers) ? { type: value.type, requestId: value.requestId, blockers: value.blockers } : null;
    default: return null;
  }
}

export function isMessageControl(value: unknown): value is MessageControl {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.messageId !== "string" || typeof value.timestamp !== "number") {
    return false;
  }
  if (value.action !== "cancel" && value.action !== "supersede") {
    return false;
  }
  if (value.supersededBy !== undefined && typeof value.supersededBy !== "string") {
    return false;
  }
  return value.detail === undefined || typeof value.detail === "string";
}

function isAttachment(value: unknown): value is Attachment {
  if (!isRecord(value)) {
    return false;
  }

  if (
    value.type !== "file"
    && value.type !== "snippet"
    && value.type !== "context"
  ) {
    return false;
  }

  if (typeof value.name !== "string" || typeof value.content !== "string") {
    return false;
  }

  return value.language === undefined || typeof value.language === "string";
}

function isMessageProvenance(value: unknown): value is MessageProvenance {
  if (!isRecord(value)) {
    return false;
  }
  return value.type === "extension_outbox"
    && typeof value.extensionId === "string"
    && typeof value.extensionName === "string"
    && typeof value.requestId === "string";
}

export function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) {
    return false;
  }

  if (typeof value.id !== "string" || typeof value.timestamp !== "number") {
    return false;
  }

  for (const key of ["senderSequence", "brokerReceivedAt", "brokerDeliveredAt", "receiverReceivedAt", "injectedAt"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "number") {
      return false;
    }
  }

  if (value.supersedes !== undefined && typeof value.supersedes !== "string") {
    return false;
  }

  if (value.retryOf !== undefined && typeof value.retryOf !== "string") {
    return false;
  }

  if (value.replyTo !== undefined && typeof value.replyTo !== "string") {
    return false;
  }

  if (value.remainingMs !== undefined && (!Number.isSafeInteger(value.remainingMs) || Number(value.remainingMs) <= 0)) return false;
  if (value.expectsReply !== undefined && typeof value.expectsReply !== "boolean") {
    return false;
  }

  if (value.linkAsk !== undefined && (value.linkAsk !== true || value.expectsReply !== true ||
      value.v0RelayAsk !== undefined || value.replyTo !== undefined || value.remainingMs === undefined)) return false;
  if (value.v0RelayAsk !== undefined && (value.v0RelayAsk !== true || value.expectsReply !== true ||
      value.remainingMs === undefined || value.replyTo !== undefined)) return false;

  if (value.provenance !== undefined && !isMessageProvenance(value.provenance)) {
    return false;
  }

  if (!isRecord(value.content) || typeof value.content.text !== "string") {
    return false;
  }

  return value.content.attachments === undefined
    || (Array.isArray(value.content.attachments) && value.content.attachments.every(isAttachment));
}

export function isSessionInfo(value: unknown): value is SessionInfo {
  if (isRecord(value) && value.remote === true) return isRemoteSessionInfo(value);
  if (!isRecord(value)) {
    return false;
  }

  if (
    typeof value.id !== "string"
    || typeof value.cwd !== "string"
    || typeof value.model !== "string"
    || typeof value.pid !== "number"
    || typeof value.startedAt !== "number"
    || typeof value.lastActivity !== "number"
  ) {
    return false;
  }

  if (value.endpointEpoch !== undefined && typeof value.endpointEpoch !== "string") {
    return false;
  }
  if (value.v0HomeEpoch !== undefined && (!Number.isSafeInteger(value.v0HomeEpoch) || Number(value.v0HomeEpoch) < 1)) return false;

  if (value.name !== undefined && typeof value.name !== "string") {
    return false;
  }

  if (value.runtimeFallbackAlias !== undefined && typeof value.runtimeFallbackAlias !== "boolean") {
    return false;
  }

  if (value.status !== undefined && typeof value.status !== "string") {
    return false;
  }

  if (value.peerUid !== undefined && typeof value.peerUid !== "number") {
    return false;
  }

  for (const key of ["contextPct", "contextTokens", "contextWindow"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "number") {
      return false;
    }
  }

  if (value.tmuxPane !== undefined && typeof value.tmuxPane !== "string") {
    return false;
  }

  return value.trustedLocal === undefined || typeof value.trustedLocal === "boolean";
}

export function isIntercomTarget(value: unknown): value is import("../types.js").IntercomTarget {
  return isRecord(value) && isSessionId(value.id) && (value.machine === null || typeof value.machine === "string") &&
    (value.name === null || typeof value.name === "string");
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isV0Identifier(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && value.trim().length > 0
    && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

export function isSessionRegistration(value: unknown): value is SessionRegistration {
  if (isRecord(value) && (value.remote !== undefined && value.remote !== false || value.address !== undefined && !isSessionAddress(value.address))) return false;
  if (!isRecord(value)) {
    return false;
  }

  if (
    typeof value.cwd !== "string"
    || typeof value.model !== "string"
    || typeof value.pid !== "number"
    || typeof value.startedAt !== "number"
    || typeof value.lastActivity !== "number"
  ) {
    return false;
  }

  if (value.homeEpoch !== undefined && value.homeEpoch !== null && (!Number.isSafeInteger(value.homeEpoch) || Number(value.homeEpoch) < 1)) return false;
  if (value.v0HomeEpoch !== undefined) {
    if (!Number.isSafeInteger(value.v0HomeEpoch) || Number(value.v0HomeEpoch) < 1 || !isSessionAddress(value.address) ||
        !isV0Identifier(value.address.sessionId, 256) ||
        value.address.scopeId !== null && !isV0Identifier(value.address.scopeId, 1024)) return false;
  }
  if (value.activationEpoch !== undefined && (typeof value.activationEpoch !== "string" || !value.activationEpoch)) return false;
  if (value.name !== undefined && typeof value.name !== "string") {
    return false;
  }
  if (value.runtimeFallbackAlias !== undefined && typeof value.runtimeFallbackAlias !== "boolean") {
    return false;
  }
  if (value.extensions !== undefined && !Array.isArray(value.extensions)) {
    return false;
  }
  if (value.tmuxPane !== undefined && typeof value.tmuxPane !== "string") {
    return false;
  }

  return value.status === undefined || typeof value.status === "string";
}

export const LINK_BROKER_MS = 2000;
export const LINK_PAGE_MIN_BYTES = 256;
// Even a fully multibyte ID must leave room for an empty page at this minimum.
const LINK_REQUEST_ID_CHARS = 48;
type LinkBrokerOperation =
  | { kind: "lookup"; scopeId: string | null; selector: LinkSelector }
  | { kind: "rosterPage"; scopeId: string | null; cursor?: string; maxBytes?: number; details?: true }
  | { kind: "recheck"; endpoint: PinnedEndpoint };
export type LinkBrokerRequest =
  | { kind: "ready" }
  | (LinkBrokerOperation & { deadlineMs?: number; expectedBrokerInstanceId?: string });
/** An empty incomplete page means stop and report this machine as incomplete. */
export type LinkBrokerReply =
  | { kind: "ready"; brokerInstanceId: string }
  | { kind: "matches"; rows: RosterRow[] }
  | { kind: "page"; rows: (RosterRow | RosterSessionRow)[]; nextCursor: string | null; complete: boolean }
  | { kind: "checked" }
  | { kind: "refused"; code: LinkRefusalCode };
export type LinkBrokerFrame = LinkBrokerOperation & { type: "roam_link"; requestId: string; deadlineMs: number };

const linkRefusals = new Set<LinkRefusalCode>(["invalid", "unauthorized", "unsupported", "unreachable", "incomplete", "changed", "offline", "home-unreadable"]);
const exactFields = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
export const isLinkIdentifier = (value: unknown, limit = 256): value is string => identifier(value, limit);
const isLinkScope = (value: unknown): value is string | null => value === null || isLinkIdentifier(value, 1024);
function isLinkPin(value: unknown): value is EndpointPin {
  if (!isRecord(value)) return false;
  return value.kind === "resident" && exactFields(value, ["kind"])
    || value.kind === "homed" && exactFields(value, ["kind", "homeEpoch"]) && Number.isSafeInteger(value.homeEpoch) && Number(value.homeEpoch) > 0;
}
export function isPinnedEndpoint(value: unknown): value is PinnedEndpoint {
  return isRecord(value) && exactFields(value, ["machineId", "scopeId", "sessionId", "endpointEpoch", "pin"])
    && isLinkIdentifier(value.machineId) && isLinkScope(value.scopeId) && isLinkIdentifier(value.sessionId)
    && isLinkIdentifier(value.endpointEpoch) && isLinkPin(value.pin);
}
function isLinkSelector(value: unknown): value is LinkSelector {
  return isRecord(value) && exactFields(value, ["by", "value"]) && (value.by === "id" || value.by === "name") && isLinkIdentifier(value.value);
}
function isLinkRosterRow(value: unknown): value is RosterRow {
  if (!isRecord(value)) return false;
  const named = Object.hasOwn(value, "name");
  return exactFields(value, ["sessionId", ...(named ? ["name"] : []), "endpointEpoch", "pin"])
    && isLinkIdentifier(value.sessionId) && (!named || isLinkIdentifier(value.name))
    && isLinkIdentifier(value.endpointEpoch) && isLinkPin(value.pin);
}
function isDetailedLinkRosterRow(value: unknown): value is RosterSessionRow {
  if (!isRecord(value)) return false;
  const { cwd, model, status, ...row } = value;
  return isLinkRosterRow(row) && typeof cwd === "string" && typeof model === "string" &&
    (status === undefined || typeof status === "string") &&
    exactFields(value, ["sessionId", ...(Object.hasOwn(value, "name") ? ["name"] : []), "endpointEpoch", "pin", "cwd", "model", ...(Object.hasOwn(value, "status") ? ["status"] : [])]);
}
function withinLinkFrame(value: unknown): boolean {
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" && Buffer.byteLength(json, "utf8") + 4 <= V0_INTERCOM_BYTES;
  } catch { return false; }
}

export function parseLinkBrokerRequest(value: unknown): LinkBrokerFrame | null {
  if (!isRecord(value) || !withinLinkFrame(value) || value.type !== "roam_link" || !isLinkIdentifier(value.requestId, LINK_REQUEST_ID_CHARS)
      || !Number.isSafeInteger(value.deadlineMs) || Number(value.deadlineMs) < 1 || Number(value.deadlineMs) > LINK_BROKER_MS) return null;
  const base = ["type", "requestId", "kind", "deadlineMs"];
  switch (value.kind) {
    case "lookup":
      return exactFields(value, [...base, "scopeId", "selector"]) && isLinkScope(value.scopeId) && isLinkSelector(value.selector)
        ? value as LinkBrokerFrame : null;
    case "rosterPage": {
      const cursor = Object.hasOwn(value, "cursor"), maxBytes = Object.hasOwn(value, "maxBytes"), details = Object.hasOwn(value, "details");
      return exactFields(value, [...base, "scopeId", ...(cursor ? ["cursor"] : []), ...(maxBytes ? ["maxBytes"] : []), ...(details ? ["details"] : [])])
        && isLinkScope(value.scopeId) && (!cursor || isLinkIdentifier(value.cursor)) && (!details || value.details === true)
        && (!maxBytes || Number.isSafeInteger(value.maxBytes) && Number(value.maxBytes) >= LINK_PAGE_MIN_BYTES && Number(value.maxBytes) <= V0_INTERCOM_BYTES)
        ? value as LinkBrokerFrame : null;
    }
    case "recheck":
      return exactFields(value, [...base, "endpoint"]) && isPinnedEndpoint(value.endpoint) ? value as LinkBrokerFrame : null;
    default: return null;
  }
}

/** Validate the entire reply, including the private socket correlation fields. */
export function parseLinkBrokerReply(value: unknown): (LinkBrokerReply & { type: "roam_link_result"; requestId: string }) | null {
  if (!isRecord(value) || !withinLinkFrame(value) || value.type !== "roam_link_result" || !isLinkIdentifier(value.requestId, LINK_REQUEST_ID_CHARS)) return null;
  const base = ["type", "requestId", "kind"];
  let valid = false;
  switch (value.kind) {
    case "matches":
      valid = exactFields(value, [...base, "rows"]) && Array.isArray(value.rows) && value.rows.every(isLinkRosterRow); break;
    case "page":
      valid = exactFields(value, [...base, "rows", "nextCursor", "complete"]) && Array.isArray(value.rows)
        && value.rows.every(row => isLinkRosterRow(row) || isDetailedLinkRosterRow(row)) && (value.nextCursor === null || isLinkIdentifier(value.nextCursor))
        && typeof value.complete === "boolean" && (!value.complete || value.nextCursor === null); break;
    case "checked": valid = exactFields(value, base); break;
    case "refused": valid = exactFields(value, [...base, "code"]) && linkRefusals.has(value.code as LinkRefusalCode); break;
  }
  return valid ? value as LinkBrokerReply & { type: "roam_link_result"; requestId: string } : null;
}
