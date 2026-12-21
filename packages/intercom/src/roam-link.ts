/// <reference lib="es2024.string" />
import type { SessionAddress } from "./protocol.js";
import { V0_ASK_MAX_MS, V0_INTERCOM_BYTES } from "./relay-protocol.js";
import { identifier, label } from "./roam-link-identifiers.js";
export { identifier, label } from "./roam-link-identifiers.js";

// This capability is independent of route-file and legacy poll versions.
export const INTERCOM_LINK_FEATURE = "intercom-link-v1";

export type LinkGeneration = string;
export type EndpointPin = { kind: "resident" } | { kind: "homed"; homeEpoch: number };
export interface PinnedEndpoint {
  machineId: string;
  scopeId: SessionAddress["scopeId"];
  sessionId: string;
  endpointEpoch: string;
  pin: EndpointPin;
}
export interface RosterRow {
  sessionId: string;
  name?: string;
  endpointEpoch: string;
  pin: EndpointPin;
}
export interface RosterSessionRow extends RosterRow {
  cwd: string;
  model: string;
  status?: string;
}
export interface LinkSelector { by: "id" | "name"; value: string }
export interface LinkMessage { id: string; timestamp: number; text: string }
export interface LinkRequestHeader { toMachineId: string; generation: LinkGeneration; operationId: string }
export interface LinkResponseHeader { machineId: string; generation: LinkGeneration; operationId: string }

export type LinkLookup = LinkRequestHeader & { kind: "lookup"; from: PinnedEndpoint; selector: LinkSelector };
export type LinkRosterRequest = LinkRequestHeader & { kind: "roster"; from: PinnedEndpoint; cursor?: string };
export type LinkFence = LinkRequestHeader & { kind: "fence"; sessionId: string; fenceId: string };
export type LinkUnfence = LinkRequestHeader & { kind: "unfence"; sessionId: string; fenceId: string };
export type LinkDelivery = LinkRequestHeader & {
  kind: "deliver";
  from: PinnedEndpoint;
  target: PinnedEndpoint;
  fromName?: string;
  // The decoder only accepts this on box-to-hub sends and asks.
  targetGeneration?: string;
  message: LinkMessage;
} & (
  | { delivery: "send" }
  | { delivery: "ask"; timeoutMs: number }
  // The endpoints are the original recipient and asker, in that order. The
  // receiver must compare both pins and replyTo with the live grant or waiter.
  | { delivery: "reply"; replyTo: string }
);

// Only the hub router adds this label when it forwards a delivery to a box.
// Decoding this shape does not authenticate the helper's caller.
export type HubLinkDelivery = LinkDelivery & { originLabel: string };

const refusalCodes = [
  "moving", "offline", "no-match", "ambiguous", "incomplete", "changed", "unreachable",
  "not-configured", "unauthorized", "unsupported", "invalid", "self", "reply-only", "invalid-config",
  "home-unreadable", "asker-no-longer-waiting", "no-relay", "relay-unreachable", "relay-busy", "relay-stopping",
  "handoff-expired", "ask-timeout-too-short", "outbox-full", "rate-limited", "upgrade-required",
] as const;
export type LinkRefusalCode = typeof refusalCodes[number];
const refusals: ReadonlySet<unknown> = new Set(refusalCodes);
export type LinkRefusal = { kind: "refused"; code: LinkRefusalCode; suggestion?: string };
export type LinkOutcome =
  | { kind: "socket_delivered"; id: string }
  | { kind: "unknown"; id: string }
  | { kind: "refused"; id: string; code: LinkRefusalCode };
export type LinkLookupOutcome = LinkRefusal | { kind: "matches"; rows: [RosterRow, ...RosterRow[]];
  target?: { machineId: string; label: string; generation: string } };
export interface LinkMachineGroup { machineId: string; label: string; rows: RosterRow[] }
export type LinkRosterIssueReason = LinkRefusalCode | "topology-unavailable" | "box-route-to-hub";
export interface LinkRosterIssue { machine: string; reason: LinkRosterIssueReason }
export interface LinkRoster { groups: LinkMachineGroup[]; issues: LinkRosterIssue[]; partial: boolean }
export type LinkRosterOutcome = LinkRefusal | { kind: "page"; rows: (RosterRow | RosterSessionRow)[]; nextCursor: string | null; complete: boolean; machine?: true }
  | ({ kind: "roster" } & LinkRoster);
export type LinkFenceOutcome = LinkRefusal | { kind: "ack"; sessionId: string; fenceId: string };
export type LinkResult = LinkResponseHeader & { kind: "result" } & (
  | { for: "deliver"; outcome: LinkOutcome }
  | { for: "lookup"; outcome: LinkLookupOutcome }
  | { for: "roster"; outcome: LinkRosterOutcome }
  | { for: "fence"; outcome: LinkFenceOutcome }
  | { for: "unfence"; outcome: LinkFenceOutcome }
);
export type LinkOperation = LinkLookup | LinkDelivery | LinkResult | LinkRosterRequest | LinkFence | LinkUnfence;
export type LinkDirection = "box-to-hub" | "hub-to-box";
export type BoxToHubLinkOperation = Exclude<LinkOperation, LinkFence | LinkUnfence>;
export type HubToBoxLinkOperation = Exclude<LinkOperation, LinkDelivery> | HubLinkDelivery;

// Probes are not operations and cannot submit work or pick up a poll result.
export interface LinkProbe extends LinkRequestHeader {
  kind: "probe";
  // The hub advertises aggregation only when it can serve grouped rosters.
  roster?: true;
}
export interface LinkProbeReady extends LinkResponseHeader {
  kind: "probe-ready";
  helperFeature: typeof INTERCOM_LINK_FEATURE;
  brokerFeature: typeof INTERCOM_LINK_FEATURE;
  brokerInstanceId: string;
}

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function fields(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}
function unsigned(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function positive(value: unknown): value is number {
  return unsigned(value) && value > 0;
}
function withinFrame(value: unknown, extraBytes = 0): boolean {
  try {
    const json = JSON.stringify(value);
    // Link frames are newline-delimited. The delimiter counts against the cap.
    return typeof json === "string" && Buffer.byteLength(json, "utf8") + 1 + extraBytes <= V0_INTERCOM_BYTES;
  } catch {
    return false;
  }
}
// The hub adds a label of up to 255 UTF-16 code units, each needing at most
// six escaped JSON bytes. Include the property name and enclosing quotes.
const ORIGIN_LABEL_RESERVE_BYTES = Buffer.byteLength(',"originLabel":""') + 6 * 255;
/** Check the size of an unlabelled delivery, including room for the hub label. */
export function linkDeliveryFits(value: unknown): boolean {
  return withinFrame(value, ORIGIN_LABEL_RESERVE_BYTES);
}
function pin(value: unknown): value is EndpointPin {
  if (!record(value)) return false;
  return value.kind === "resident" && fields(value, ["kind"])
    || value.kind === "homed" && fields(value, ["kind", "homeEpoch"]) && positive(value.homeEpoch);
}
function endpoint(value: unknown): value is PinnedEndpoint {
  return record(value) && fields(value, ["machineId", "scopeId", "sessionId", "endpointEpoch", "pin"])
    && identifier(value.machineId) && (value.scopeId === null || identifier(value.scopeId, 1024))
    && identifier(value.sessionId) && identifier(value.endpointEpoch) && pin(value.pin);
}
function rosterRow(value: unknown): value is RosterRow {
  if (!record(value)) return false;
  const named = Object.hasOwn(value, "name");
  return fields(value, ["sessionId", ...(named ? ["name"] : []), "endpointEpoch", "pin"])
    && identifier(value.sessionId) && (!named || identifier(value.name))
    && identifier(value.endpointEpoch) && pin(value.pin);
}
function rosterSessionRow(value: unknown): value is RosterSessionRow {
  if (!record(value)) return false;
  const { cwd, model, status, ...row } = value;
  return rosterRow(row) && typeof cwd === "string" && typeof model === "string" &&
    (status === undefined || typeof status === "string") &&
    fields(value, ["sessionId", ...(Object.hasOwn(value, "name") ? ["name"] : []), "endpointEpoch", "pin", "cwd", "model", ...(Object.hasOwn(value, "status") ? ["status"] : [])]);
}
function rosterGroup(value: unknown): value is LinkMachineGroup {
  return record(value) && fields(value, ["machineId", "label", "rows"]) && identifier(value.machineId)
    && label(value.label) && Array.isArray(value.rows) && value.rows.every(rosterRow);
}
function rosterIssue(value: unknown): value is LinkRosterIssue {
  return record(value) && fields(value, ["machine", "reason"]) && label(value.machine)
    && (refusals.has(value.reason) || value.reason === "topology-unavailable" || value.reason === "box-route-to-hub");
}
function selector(value: unknown): value is LinkSelector {
  return record(value) && fields(value, ["by", "value"])
    && (value.by === "id" || value.by === "name") && identifier(value.value);
}
// The same encoded-text limit as the legacy V0_TEXT_BYTES.
const LINK_TEXT_BYTES = V0_INTERCOM_BYTES - 8 * 1024;
function linkTextFits(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(JSON.stringify(value), "utf8") - 2 <= LINK_TEXT_BYTES;
}
function message(value: unknown): value is LinkMessage {
  return record(value) && fields(value, ["id", "timestamp", "text"])
    && identifier(value.id) && unsigned(value.timestamp) && linkTextFits(value.text);
}
function requestHeader(value: Record<string, unknown>): value is Record<string, unknown> & LinkRequestHeader {
  return identifier(value.toMachineId) && identifier(value.generation) && identifier(value.operationId);
}
function responseHeader(value: Record<string, unknown>): value is Record<string, unknown> & LinkResponseHeader {
  return identifier(value.machineId) && identifier(value.generation) && identifier(value.operationId);
}
function refusal(value: Record<string, unknown>): boolean {
  return value.kind === "refused" && fields(value, ["kind", "code"]) && refusals.has(value.code);
}
function deliveryOutcome(value: unknown): value is LinkOutcome {
  if (!record(value) || !identifier(value.id)) return false;
  switch (value.kind) {
    case "socket_delivered":
    case "unknown":
      return fields(value, ["kind", "id"]);
    case "refused":
      return fields(value, ["kind", "id", "code"]) && refusals.has(value.code);
    default:
      return false;
  }
}
function result(value: Record<string, unknown>): value is Record<string, unknown> & LinkResult {
  if (value.kind !== "result" || !fields(value, ["kind", "machineId", "generation", "operationId", "for", "outcome"])
      || !responseHeader(value) || !record(value.outcome)) return false;
  const outcome = value.outcome;
  switch (value.for) {
    case "deliver":
      return deliveryOutcome(outcome);
    case "lookup": {
      const { target } = outcome;
      const hasTarget = Object.hasOwn(outcome, "target");
      return refusal(outcome) || outcome.kind === "refused" && outcome.code === "no-match" &&
        // A percent-encoded 255-unit label and 256-unit name plus the slash.
        fields(outcome, ["kind", "code", "suggestion"]) && identifier(outcome.suggestion, 9 * (255 + 256) + 1)
        || outcome.kind === "matches" && fields(outcome, ["kind", "rows", ...(hasTarget ? ["target"] : [])])
        && Array.isArray(outcome.rows) && outcome.rows.length > 0 && outcome.rows.every(rosterRow)
        && (!hasTarget || record(target) && fields(target, ["machineId", "label", "generation"])
          && identifier(target.machineId) && label(target.label) && identifier(target.generation));
    }
    case "roster": {
      const machine = Object.hasOwn(outcome, "machine");
      return refusal(outcome) || outcome.kind === "page" && fields(outcome, ["kind", "rows", "nextCursor", "complete", ...(machine ? ["machine"] : [])])
        && (!machine || outcome.machine === true) && Array.isArray(outcome.rows)
        && outcome.rows.every(row => machine ? rosterSessionRow(row) : rosterRow(row))
        && (outcome.nextCursor === null || identifier(outcome.nextCursor)) && typeof outcome.complete === "boolean"
        && (!outcome.complete || outcome.nextCursor === null)
        || outcome.kind === "roster" && fields(outcome, ["kind", "groups", "issues", "partial"])
        && Array.isArray(outcome.groups) && outcome.groups.every(rosterGroup)
        && Array.isArray(outcome.issues) && outcome.issues.every(rosterIssue)
        && typeof outcome.partial === "boolean" && (outcome.partial || outcome.issues.length === 0);
    }
    case "fence":
    case "unfence":
      return refusal(outcome) || outcome.kind === "ack" && fields(outcome, ["kind", "sessionId", "fenceId"])
        && identifier(outcome.sessionId) && identifier(outcome.fenceId);
    default:
      return false;
  }
}
function delivery(value: Record<string, unknown>): value is Record<string, unknown> & LinkDelivery {
  if (value.kind !== "deliver" || !linkDeliveryFits(value)) return false;
  const name = Object.hasOwn(value, "fromName"), destination = Object.hasOwn(value, "targetGeneration");
  let extra: string[];
  switch (value.delivery) {
    case "send": extra = []; break;
    case "ask": extra = ["timeoutMs"]; break;
    case "reply": extra = ["replyTo"]; break;
    default: return false;
  }
  if (!fields(value, ["kind", "toMachineId", "generation", "operationId", "from", "target", "delivery", "message",
    ...(name ? ["fromName"] : []), ...(destination ? ["targetGeneration"] : []), ...extra])
    || !requestHeader(value) || !endpoint(value.from) || !endpoint(value.target)
    || value.target.machineId !== value.toMachineId || value.from.scopeId !== value.target.scopeId
    || name && !identifier(value.fromName) || destination && (value.delivery === "reply" || !identifier(value.targetGeneration))
    || !message(value.message)) return false;
  return value.delivery === "send"
    || value.delivery === "ask" && positive(value.timeoutMs) && value.timeoutMs <= V0_ASK_MAX_MS
    || value.delivery === "reply" && identifier(value.replyTo);
}

function lookup(raw: Record<string, unknown>): raw is Record<string, unknown> & LinkLookup {
  return raw.kind === "lookup" && fields(raw, ["kind", "toMachineId", "generation", "operationId", "from", "selector"])
    && requestHeader(raw) && endpoint(raw.from) && selector(raw.selector);
}
function rosterRequest(raw: Record<string, unknown>): raw is Record<string, unknown> & LinkRosterRequest {
  const hasCursor = Object.hasOwn(raw, "cursor");
  return raw.kind === "roster" && fields(raw, ["kind", "toMachineId", "generation", "operationId", "from", ...(hasCursor ? ["cursor"] : [])])
    && requestHeader(raw) && endpoint(raw.from) && (!hasCursor || identifier(raw.cursor));
}
function fence(raw: Record<string, unknown>): raw is Record<string, unknown> & (LinkFence | LinkUnfence) {
  return (raw.kind === "fence" || raw.kind === "unfence")
    && fields(raw, ["kind", "toMachineId", "generation", "operationId", "sessionId", "fenceId"])
    && requestHeader(raw) && identifier(raw.sessionId) && identifier(raw.fenceId);
}

// Parse the common operation shapes before applying the direction-specific rules.
function decodeOperationShape(raw: unknown): LinkOperation | null {
  if (!record(raw) || !withinFrame(raw)) return null;
  switch (raw.kind) {
    case "lookup": return lookup(raw) ? raw : null;
    case "roster": return rosterRequest(raw) ? raw : null;
    case "deliver": return delivery(raw) ? raw : null;
    case "result": return result(raw) ? raw : null;
    case "fence":
    case "unfence": return fence(raw) ? raw : null;
    default: return null;
  }
}

function hubDelivery(raw: Record<string, unknown>): raw is Record<string, unknown> & HubLinkDelivery {
  if (!withinFrame(raw) || !label(raw.originLabel) || Object.hasOwn(raw, "targetGeneration")) return false;
  const { originLabel: _label, ...operation } = raw;
  return decodeOperationShape(operation)?.kind === "deliver";
}
/** Use only on the trusted hub-to-box delivery path, after selecting that path. */
export function decodeHubLinkDelivery(raw: unknown): HubLinkDelivery | null {
  return record(raw) && hubDelivery(raw) ? raw : null;
}

/** Validate an operation received from the box on a hub-owned link. */
export function decodeBoxToHubLinkOperation(raw: unknown): BoxToHubLinkOperation | null {
  const operation = decodeOperationShape(raw);
  if (!operation || operation.kind === "fence" || operation.kind === "unfence") return null;
  if (operation.kind === "result") {
    if (operation.for === "roster" && operation.outcome.kind === "roster") return null;
    if (operation.for === "lookup" && ("target" in operation.outcome || "suggestion" in operation.outcome)) return null;
  }
  return operation;
}
/** Validate an operation received by the box from the hub. */
export function decodeHubToBoxLinkOperation(raw: unknown): HubToBoxLinkOperation | null {
  if (!record(raw)) return null;
  if (raw.kind === "deliver") return decodeHubLinkDelivery(raw);
  const operation = decodeOperationShape(raw);
  if (!operation || operation.kind === "deliver"
      || operation.kind === "result" && (operation.for === "fence" || operation.for === "unfence"
        || operation.for === "roster" && operation.outcome.kind === "page" && operation.outcome.machine !== true)) return null;
  return operation;
}
/** Validate an operation for the selected direction. The carrier also checks original frame bytes. */
export function decodeLinkOperation(raw: unknown, direction: LinkDirection): BoxToHubLinkOperation | HubToBoxLinkOperation | null {
  if (direction === "box-to-hub") return decodeBoxToHubLinkOperation(raw);
  if (direction === "hub-to-box") return decodeHubToBoxLinkOperation(raw);
  return null;
}

function probe(raw: Record<string, unknown>): raw is Record<string, unknown> & LinkProbe {
  if (!withinFrame(raw) || raw.kind !== "probe") return false;
  const hasRoster = Object.hasOwn(raw, "roster");
  return fields(raw, ["kind", "toMachineId", "generation", "operationId", ...(hasRoster ? ["roster"] : [])])
    && requestHeader(raw) && (!hasRoster || raw.roster === true);
}
export function decodeLinkProbe(raw: unknown): LinkProbe | null {
  return record(raw) && probe(raw) ? raw : null;
}
function probeReady(raw: Record<string, unknown>): raw is Record<string, unknown> & LinkProbeReady {
  return withinFrame(raw) && raw.kind === "probe-ready"
    && fields(raw, ["kind", "machineId", "generation", "operationId", "helperFeature", "brokerFeature", "brokerInstanceId"])
    && responseHeader(raw) && raw.helperFeature === INTERCOM_LINK_FEATURE && raw.brokerFeature === INTERCOM_LINK_FEATURE
    && identifier(raw.brokerInstanceId);
}
export function decodeLinkProbeReady(raw: unknown): LinkProbeReady | null {
  return record(raw) && probeReady(raw) ? raw : null;
}

/** Check the original newline-delimited bytes before parsing, including whitespace and UTF-8. */
export function decodeLinkFrame<T>(frame: Uint8Array, decode: (raw: unknown) => T | null): T | null {
  if (!(frame instanceof Uint8Array) || frame.length === 0 || frame.length > V0_INTERCOM_BYTES
      || frame[frame.length - 1] !== 10 || frame.subarray(0, -1).includes(10)) return null;
  try {
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame.subarray(0, -1));
    return decode(JSON.parse(json));
  } catch {
    return null;
  }
}
