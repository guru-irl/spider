import { decodeBoxToHubLinkOperation, decodeHubToBoxLinkOperation, decodeLinkFrame, identifier, label, linkDeliveryFits,
  type HubLinkDelivery, type LinkDelivery, type LinkLookup, type LinkLookupOutcome, type LinkRosterRequest, type LinkRosterOutcome, type LinkOperation, type LinkOutcome, type LinkRefusalCode, type LinkResult, type PinnedEndpoint,
} from "@spider/intercom/roam-link";
import { linkThreadOf, requestLinkBroker, samePinnedEndpoint, waitForLinkReply, type LinkAskOutcome, type LinkBrokerReply } from "@spider/intercom/broker/roam-link-client";
import { submissionFailure } from "@spider/intercom/broker/relay-links";
import { V0_INTERCOM_BYTES, V0_INTERCOM_MS, V0_INTERCOM_POST_CHECK_MS as POST_CHECK_MS, type V0Code } from "@spider/intercom/roam-v0";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { openRoamPathReadOnly } from "@spider/db-core/roam/reads";
import type { ManagedIntercomLinks, NegotiatedLink } from "./relay-service";
import { readPeerRevocation } from "../revocation";
import { createIntercomForwardBudget } from "./intercom-forward-budget";
import type { RoamConfig, Transport } from "../contracts";
import { isMachineId } from "../machine-id";
import { readLocalIdentity } from "../runtime";
import { readExactHome } from "./home";
import { intercomPeerLabel, isV0Alias, readIntercomBoxRoutes, readManagedIntercomRoutes, readV0Routes, sameIntercomRoute } from "./intercom-routes";
import type { PolledOrigin } from "./relay-poll";
import type { RelocateHome, SessionId } from "./types";

const SUGGESTION_BUDGET_MS = 1500;

/** A present but invalid file opts in and fails closed rather than falling back to federation. */
export function hasV0IntercomConfig(root: string): boolean {
  try { lstatSync(join(root, "roam", "intercom-v0.json")); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

function homeCode(home: RelocateHome | null, machineId: string, epoch: number | undefined): V0Code | null {
  if (!home) return "changed";
  if (home.state === "moving") return "moving";
  if (home.state === "stopped") return "offline";
  if (home.machineId !== machineId || (epoch !== undefined && home.epoch !== epoch)) return "changed";
  return null;
}
export function selectedTarget(to: string): { kind: "bare"; value: string } | { kind: "qualified"; machine: string; value: string } | null {
  if (!to) return null;
  const slash = to.indexOf("/");
  if (slash < 0) return { kind: "bare", value: to };
  if (to.length > 1024 || to.indexOf("/", slash + 1) >= 0 || /[\u0000-\u001f\u007f-\u009f]/.test(to)) return null;
  try {
    const machine = decodeURIComponent(to.slice(0, slash)), value = decodeURIComponent(to.slice(slash + 1));
    return isV0Alias(machine) && value.length > 0 && value.length <= 256 && value.trim().length > 0 &&
      !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? { kind: "qualified", machine, value } : null;
  } catch { return null; }
}

/** A deadline aborts ignored port signals too, and checks again before any dispatch. */
async function bounded<T>(deadline: number, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ms = Math.floor(deadline - performance.now());
  if (ms <= 0 || signal?.aborted) throw new Error("Intercom deadline expired");
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (result: { ok: true; value: T } | { ok: false; error: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (result.ok) resolve(result.value); else reject(result.error);
    };
    const abort = () => { controller.abort(); finish({ ok: false, error: new Error("Intercom request aborted") }); };
    const timer = setTimeout(abort, ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new Error("Intercom request aborted");
      return work(controller.signal);
    }).then(value => finish({ ok: true, value }), error => finish({ ok: false, error }));
  });
}

// The daemon derives local origin from a checked broker registration. The
// polled path derives it from the route that supplied the frame.
export type LinkDispatchOperation = LinkLookup | LinkDelivery | LinkRosterRequest;
export interface LinkDispatcherPorts extends Pick<ManagedIntercomLinks, "currentLink" | "checkCurrent"> {
  retireLink(link: NegotiatedLink): void;
  exec: Transport["exec"];
  broker?: typeof requestLinkBroker;
}

function checkLinkHomes(root: string, config: RoamConfig, endpoints: readonly PinnedEndpoint[]): LinkRefusalCode | null {
  try {
    const db = openRoamPathReadOnly(join(root, "spider.db"));
    if (!db) return "home-unreadable";
    try {
      const meta = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as { machine_id?: unknown; store_key?: unknown } | undefined;
      if (meta?.machine_id !== config.machineId || meta.store_key !== "global" && meta.store_key !== null) return "home-unreadable";
      for (const endpoint of endpoints) {
        const row = readExactHome(db, endpoint.sessionId as SessionId);
        if (endpoint.pin.kind === "resident") {
          if (row.kind !== "absent") return "changed";
        } else {
          const code = homeCode(row.kind === "present" ? row.home : null, endpoint.machineId, endpoint.pin.homeEpoch);
          if (code) return code;
        }
      }
      return null;
    } finally { db.close(); }
  } catch { return "home-unreadable"; }
}

function linkHeader(machineId: string, operation: LinkDispatchOperation) {
  return { kind: "result", machineId, generation: operation.generation, operationId: operation.operationId } as const;
}
export function linkFailure(machineId: string, operation: LinkDispatchOperation, code: LinkRefusalCode): LinkResult {
  const header = linkHeader(machineId, operation);
  if (operation.kind === "deliver") return { ...header, for: "deliver", outcome: { kind: "refused", id: operation.message.id, code } };
  return { ...header, for: operation.kind, outcome: { kind: "refused", code } };
}
function lookupOutcome(result: LinkBrokerReply): LinkLookupOutcome {
  if (result.kind === "refused") return result;
  if (result.kind !== "matches") return { kind: "refused", code: "incomplete" };
  const [first, ...rest] = result.rows;
  return first ? { kind: "matches", rows: [first, ...rest] } : { kind: "refused", code: "no-match" };
}
function rosterOutcome(result: LinkBrokerReply): LinkRosterOutcome {
  if (result.kind === "refused") return result;
  return result.kind === "page" ? { ...result, machine: true } : { kind: "refused", code: "incomplete" };
}
function resultMatches(result: LinkResult, machineId: string, op: LinkDispatchOperation): boolean {
  return result.machineId === machineId && result.generation === op.generation && result.operationId === op.operationId &&
    result.for === op.kind && (result.for !== "deliver" || op.kind === "deliver" && result.outcome.id === op.message.id);
}

/** Raw helper ingress is a box-only entry point, even when it names the hub as relay. */
export async function runIntercomLinkReceive(root: string, relayId: string, instanceId: string, bytes: Buffer,
  signal?: AbortSignal): Promise<Buffer | null> {
  const operation = decodeLinkFrame(bytes, decodeHubToBoxLinkOperation);
  if (!operation || operation.kind !== "deliver" && operation.kind !== "lookup" && operation.kind !== "roster" || !identifier(instanceId)) return null;
  const config = readLocalIdentity(root);
  const response = (result: LinkResult) => Buffer.from(`${JSON.stringify(result)}\n`);
  const refuse = (code: LinkRefusalCode) => response(linkFailure(config.machineId, operation, code));
  const routes = readIntercomBoxRoutes(root, config, operation.toMachineId, relayId);
  if (!routes || !isMachineId(relayId) || !isMachineId(operation.from.machineId) || operation.from.machineId === config.machineId ||
      readPeerRevocation(root, relayId) || operation.from.machineId !== relayId && readPeerRevocation(root, operation.from.machineId))
    return refuse("unauthorized");
  // The carrier label is not a display authority. The receiving box names
  // the origin using its own routes, keyed by the machine ID in the frame.
  const originId = operation.from.machineId;
  const peer = routes.sendTo.find(row => row.machineId === originId) ?? routes.acceptFrom.find(row => row.machineId === originId);
  const result = await requestLinkBroker(routes.agentDir, operation.kind === "deliver"
    ? { kind: "deliver", delivery: { ...operation, originLabel: intercomPeerLabel(originId, peer?.alias) }, relayId, expectedBrokerInstanceId: instanceId }
    : operation.kind === "lookup" ? { kind: "boxLookup", lookup: operation, relayId, expectedBrokerInstanceId: instanceId }
    : { kind: "boxRoster", roster: operation, relayId, expectedBrokerInstanceId: instanceId }, signal);
  const header = linkHeader(config.machineId, operation);
  if (operation.kind === "lookup") return response({ ...header, for: "lookup", outcome: lookupOutcome(result) });
  if (operation.kind === "roster") return response({ ...header, for: "roster", outcome: rosterOutcome(result) });
  return result.kind === "delivery" ? response({ ...header, for: "deliver", outcome: result.outcome })
    : refuse(result.kind === "refused" ? result.code : "incomplete");
}

// An @-qualified lookup asks the hub to resolve the machine. Older hubs see
// a non-hub destination and refuse it without losing the poll generation.
export const delegatedLookupTarget = (machine: string): string => `@${machine}`;

export interface LinkDispatcher {
  forward(origin: PolledOrigin, operation: LinkOperation, signal: AbortSignal): Promise<LinkResult>;
  local(operation: LinkDispatchOperation, signal: AbortSignal): Promise<LinkResult>;
}

export function createLinkDispatcher(root: string, ports: LinkDispatcherPorts): LinkDispatcher {
  const hubId = readLocalIdentity(root).machineId;
  const broker = ports.broker ?? requestLinkBroker;
  const budget = createIntercomForwardBudget();
  const admitted = new WeakMap<NegotiatedLink, Set<string>>();
  type AskRoute = {
    asker: PinnedEndpoint;
    recipient: PinnedEndpoint;
    askingBoxBroker: string | undefined;
    answeringBoxBroker: string | undefined;
    generation: string;
    until: number;
    handedOff: boolean;
  };
  const threads = new Map<string, AskRoute>();
  // A lost consume acknowledgement must not make a grant reusable on a new link.
  const spentReplies = new Map<string, number>();
  const repliesInFlight = new Set<string>();
  const suggesting = new Set<string>();
  async function dispatch(origin: PolledOrigin | null, op: LinkDispatchOperation, signal: AbortSignal): Promise<LinkResult> {
    const pickedAt = performance.now();
    const refuse = (code: LinkRefusalCode) => linkFailure(hubId, op, code);
    const unknown = (): LinkResult => op.kind === "deliver"
      ? { ...linkHeader(hubId, op), for: "deliver", outcome: { kind: "unknown", id: op.message.id } } : refuse("unreachable");
    const fromMachineId = origin?.machineId ?? hubId;
    let config: RoamConfig;
    try { config = readLocalIdentity(root); } catch { return refuse("invalid-config"); }
    if (config.machineId !== hubId || config.role !== "hub" || hubId !== config.hubMachineId || !config.enabled || config.intercom.enabled ||
        fromMachineId !== op.from.machineId || fromMachineId === op.toMachineId) return refuse("unauthorized");
    if (op.kind === "deliver") {
      if (!linkDeliveryFits(op)) return refuse("invalid");
      if (op.target.machineId !== op.toMachineId || op.target.scopeId !== op.from.scopeId) return refuse("unauthorized");
      if (op.target.sessionId === op.from.sessionId) return refuse("self");
    }
    const source = origin ? ports.currentLink(fromMachineId) : null;
    const destination = op.toMachineId === hubId ? null : ports.currentLink(op.toMachineId);
    const link = origin ? source : destination;
    if (!link || link.generation !== op.generation || origin && origin.generation !== op.generation) return refuse("changed");
    if (op.toMachineId !== hubId && !destination) return refuse("unreachable");
    const relayed = !!source && !!destination;
    if (op.kind === "deliver" && (relayed && op.delivery !== "reply"
      ? op.targetGeneration !== destination.generation : op.targetGeneration !== undefined)) return refuse("changed");
    const active = () => !signal.aborted && (!source || ports.currentLink(fromMachineId) === source) &&
      (!destination || ports.currentLink(op.toMachineId) === destination);
    const routesCurrent = () => {
      const routes = readManagedIntercomRoutes(root, readLocalIdentity(root));
      return (!source || routes.some(peer => sameIntercomRoute(source.peer, peer))) &&
        (!destination || routes.some(peer => sameIntercomRoute(destination.peer, peer)));
    };
    try { if (!routesCurrent()) return refuse("unauthorized"); } catch { return refuse("invalid-config"); }
    // New boxes resolve the ID against their own table. Previous-release
    // boxes display this machine ID until they update.
    const originLabel = intercomPeerLabel(fromMachineId, source?.peer.alias);
    if (!label(originLabel)) return refuse("invalid-config");
    const endpoints = op.kind === "deliver" ? [op.from, op.target] : [op.from];
    let release: (() => void) | null = null, attempted = false;
    let replyThread: ReturnType<typeof linkThreadOf> = null, replyAgentDir: string | null = null;
    let consumeReply: Promise<unknown> | undefined;
    let askId: string | undefined, askRoute: AskRoute | undefined;
    let askUntil = op.kind === "deliver" && op.delivery === "ask" ? pickedAt + op.timeoutMs : Infinity;
    let replyGrantUntil = 0;
    try {
      if (!active()) return refuse("changed");
      if (op.kind === "deliver") {
        const ids = admitted.get(link) ?? new Set<string>();
        if (ids.has(op.operationId)) return refuse("changed");
        if (ids.size >= 4096) { ports.retireLink(link); return refuse("changed"); }
        admitted.set(link, ids);
        ids.add(op.operationId);
        release = budget.tryReserveDelivery(origin ? fromMachineId : null, op.toMachineId);
        if (!release) return refuse("rate-limited");
        signal.addEventListener("abort", release, { once: true });
      }
      const checks = relayed ? [ports.checkCurrent(source), ports.checkCurrent(destination)] : [ports.checkCurrent(link)];
      if (!(await Promise.all(checks)).every(Boolean) || !active() || !routesCurrent()) return refuse("changed");
      const { agentDir } = readV0Routes(root, config);
      let fromName: string | undefined;
      if (!origin) {
        const rechecked = await broker(agentDir, { kind: "lookup", scopeId: op.from.scopeId,
          selector: { by: "id", value: op.from.sessionId }, expectedBrokerInstanceId: link.hubBrokerInstanceId }, signal);
        if (rechecked.kind !== "matches") return refuse(rechecked.kind === "refused" ? rechecked.code : "changed");
        const [row] = rechecked.rows;
        if (rechecked.rows.length !== 1 || !samePinnedEndpoint(op.from, { ...op.from, sessionId: row.sessionId,
          pin: row.pin, endpointEpoch: row.endpointEpoch })) return refuse("changed");
        fromName = row.name;
        if (!active() || !routesCurrent()) return refuse("changed");
      }
      const stale = checkLinkHomes(root, config, endpoints);
      if (stale) return refuse(stale);
      const thread = op.kind === "deliver" ? linkThreadOf(op) : null;
      if (thread) {
        const now = performance.now();
        for (const [id, route] of threads) if (now >= route.until) threads.delete(id);
        for (const [id, until] of spentReplies) if (now >= until) spentReplies.delete(id);
        if (thread.delivery === "reply") {
          if (repliesInFlight.has(thread.askId) || spentReplies.has(thread.askId)) return refuse("changed");
          const route = threads.get(thread.askId);
          if (!route?.handedOff || route.askingBoxBroker !== destination?.brokerInstanceId ||
              route.answeringBoxBroker !== source?.brokerInstanceId || !samePinnedEndpoint(route.asker, thread.asker) ||
              !samePinnedEndpoint(route.recipient, thread.recipient)) return refuse("changed");
          repliesInFlight.add(thread.askId);
          replyThread = { ...thread, generation: route.generation };
          askUntil = route.until;
          if (!origin) {
            replyAgentDir = agentDir;
            const checked = await broker(agentDir, { kind: "getReplyGrant", askId: thread.askId, recipient: thread.recipient,
              expectedBrokerInstanceId: link.hubBrokerInstanceId }, signal);
            if (checked.kind !== "replyGrant") return refuse(checked.kind === "refused" ? checked.code : "changed");
            if (checked.generation !== route.generation || !samePinnedEndpoint(checked.asker, thread.asker)) return refuse("changed");
            replyGrantUntil = performance.now() + checked.remainingMs;
            askUntil = Math.min(askUntil, replyGrantUntil);
          }
        } else {
          if (!origin) {
            const checked = await broker(agentDir, { kind: "authorizeThread", ...thread, expectedBrokerInstanceId: link.hubBrokerInstanceId }, signal);
            if (checked.kind !== "threadAuthorized") return refuse(checked.kind === "refused" ? checked.code : "changed");
            askUntil = Math.min(askUntil, performance.now() + checked.remainingMs);
          }
          if (threads.has(thread.askId) || spentReplies.has(thread.askId) || repliesInFlight.has(thread.askId)) return refuse("changed");
          if (threads.size + spentReplies.size >= 4096) return refuse("rate-limited");
          askId = thread.askId;
          askRoute = { asker: thread.asker, recipient: thread.recipient, askingBoxBroker: source?.brokerInstanceId,
            answeringBoxBroker: destination?.brokerInstanceId, generation: thread.generation, until: askUntil, handedOff: false };
          threads.set(askId, askRoute);
        }
      }
      if (!destination) {
        // Rewrite the broker-facing machine from the independently polled route.
        let delivery: HubLinkDelivery | null = null;
        if (op.kind === "deliver") {
          const { targetGeneration: _targetGeneration, ...message } = op;
          delivery = { ...message, from: { ...op.from, machineId: fromMachineId }, originLabel };
        }
        if (delivery?.delivery === "ask") {
          const timeoutMs = Math.floor(askUntil - performance.now());
          if (timeoutMs <= 0) return refuse("asker-no-longer-waiting");
          delivery = { ...delivery, timeoutMs };
        }
        if (delivery?.delivery === "reply" && replyThread) {
          if (performance.now() >= askUntil) return refuse("changed");
          // The hub broker keeps the generation of its original waiter.
          delivery = { ...delivery, generation: replyThread.generation };
        }
        attempted = delivery !== null;
        markThreadHandoff();
        const result = await broker(agentDir, delivery
          ? { kind: "deliver", delivery, expectedBrokerInstanceId: link.hubBrokerInstanceId }
          : op.kind === "roster" ? { kind: "rosterPage", scopeId: op.from.scopeId, ...(op.cursor && { cursor: op.cursor }),
            details: true, maxBytes: V0_INTERCOM_BYTES - 8192, expectedBrokerInstanceId: link.hubBrokerInstanceId }
          : { kind: "lookup", scopeId: op.from.scopeId, selector: (op as LinkLookup).selector, expectedBrokerInstanceId: link.hubBrokerInstanceId }, signal);
        if (!active()) return unknown();
        if (op.kind === "deliver") return result.kind === "delivery" && result.outcome.id === op.message.id
          ? { ...linkHeader(hubId, op), for: "deliver", outcome: result.outcome }
          : result.kind === "refused" ? refuse(result.code) : unknown();
        if (op.kind === "roster") return checkedRoster(op, rosterOutcome(result));
        return checkedLookup(op, lookupOutcome(result));
      }
      // Generations belong to individual links. The box checks its own, and
      // the result sent to the source stays correlated with the original poll.
      const carrier = { generation: destination.generation, operationId: relayed ? randomUUID() : op.operationId };
      let outbound: LinkLookup | LinkRosterRequest | HubLinkDelivery;
      if (op.kind === "deliver") {
        const { fromName: registeredName, targetGeneration: _targetGeneration, ...delivery } = op;
        const name = origin ? registeredName : fromName;
        outbound = { ...delivery, ...carrier, from: { ...op.from, machineId: fromMachineId }, originLabel,
          ...(name === undefined ? {} : { fromName: name }) };
      } else outbound = { ...op, ...carrier };
      const body = Buffer.from(`${JSON.stringify(outbound)}\n`);
      let refusedAtHandoff: LinkRefusalCode = "unreachable";
      let output: Buffer;
      try {
        output = await ports.exec(destination.pin.handle, ["roam", "agent", "--v0", "intercom-link", "receive", hubId, destination.brokerInstanceId], {
          signal, timeoutMs: V0_INTERCOM_MS, maxBytes: V0_INTERCOM_BYTES, postReserveMs: POST_CHECK_MS,
          stdinForTimeout() {
            refusedAtHandoff = !active() || !routesCurrent() ? "changed" : checkLinkHomes(root, config, endpoints) ?? "unreachable";
            if (refusedAtHandoff !== "unreachable") throw new Error("Intercom route or endpoint changed");
            if (replyThread && performance.now() >= askUntil) {
              refusedAtHandoff = "changed";
              throw new Error("Intercom reply grant expired before handoff");
            }
            if (outbound.kind === "deliver" && outbound.delivery === "ask") {
              const timeoutMs = Math.floor(askUntil - performance.now());
              if (timeoutMs <= 0) {
                refusedAtHandoff = "asker-no-longer-waiting";
                throw new Error("Intercom ask expired before handoff");
              }
              return Buffer.from(`${JSON.stringify({ ...outbound, timeoutMs })}\n`);
            }
            return body;
          },
          onStdinHandoff() {
            if (attempted) return;
            attempted = op.kind === "deliver";
            markThreadHandoff();
            if (replyThread && replyAgentDir) {
              const thread = replyThread, dir = replyAgentDir;
              // The carrier has taken the frame; a lost acknowledgement is now uncertain.
              consumeReply = Promise.resolve().then(() => broker(dir, { kind: "authorizeThread", ...thread,
                expectedBrokerInstanceId: link.hubBrokerInstanceId })).catch(() => undefined);
            }
          },
        });
      } catch { return attempted ? unknown() : refuse(refusedAtHandoff); }
      const result = decodeLinkFrame(output, decodeBoxToHubLinkOperation);
      if (!active() || !routesCurrent() || !result || result.kind !== "result" || !resultMatches(result, destination.peer.machineId, outbound)) return unknown();
      if (op.kind === "lookup" && result.for === "lookup") return checkedLookup(op, result.outcome);
      if (op.kind === "roster" && result.for === "roster") return checkedRoster(op, result.outcome);
      return { ...result, ...linkHeader(hubId, op) };
    } catch { return attempted ? unknown() : refuse("unreachable"); }
    finally {
      if (askId !== undefined && !attempted && threads.get(askId) === askRoute) threads.delete(askId);
      if (release) { signal.removeEventListener("abort", release); release(); }
      if (replyThread) {
        try { await consumeReply; }
        finally { repliesInFlight.delete(replyThread.askId); }
      }
    }
    function markThreadHandoff(): void {
      if (askRoute) askRoute.handedOff = true;
      if (replyThread) {
        threads.delete(replyThread.askId);
        spentReplies.set(replyThread.askId, Math.max(askUntil, replyGrantUntil));
      }
    }
    function checkedRoster(request: LinkRosterRequest, outcome: LinkRosterOutcome): LinkResult {
      if (outcome.kind === "refused") return { ...linkHeader(hubId, request), for: "roster", outcome };
      if (outcome.kind !== "page" || outcome.machine !== true || !outcome.complete || outcome.nextCursor !== null) return refuse("incomplete");
      let previous = request.cursor;
      for (const row of outcome.rows) {
        if ((previous !== undefined && row.sessionId <= previous) || !("cwd" in row) || !("model" in row)) return refuse("incomplete");
        previous = row.sessionId;
      }
      const code = checkLinkHomes(root, config, outcome.rows.map(row => ({ machineId: request.toMachineId, scopeId: request.from.scopeId,
        sessionId: row.sessionId, endpointEpoch: row.endpointEpoch, pin: row.pin })));
      if (code) return refuse(code);
      if (!active() || !routesCurrent()) return refuse("changed");
      return { ...linkHeader(hubId, request), for: "roster", outcome };
    }
    function checkedLookup(request: LinkLookup, outcome: LinkLookupOutcome): LinkResult {
      if (outcome.kind === "matches") {
        if (outcome.rows.length !== 1) return refuse("ambiguous");
        for (const row of outcome.rows) {
          if (request.selector.by === "id" ? row.sessionId !== request.selector.value
            : row.name?.toLowerCase() !== request.selector.value.toLowerCase()) return refuse("incomplete");
          const code = checkLinkHomes(root, config, [{ machineId: request.toMachineId, scopeId: request.from.scopeId,
            sessionId: row.sessionId, endpointEpoch: row.endpointEpoch, pin: row.pin }]);
          if (code) return refuse(code);
        }
      }
      // A receiving box supplies rows only. Never trust its route metadata or suggestions.
      return { ...linkHeader(hubId, request), for: "lookup", outcome: outcome.kind === "refused"
        ? { kind: "refused", code: outcome.code }
        : { kind: "matches", rows: outcome.rows, ...(relayed && { target: {
            machineId: op.toMachineId, label: intercomPeerLabel(op.toMachineId, destination.peer.alias), generation: destination.generation,
          } }) } };
    }
  }
  async function lookup(origin: PolledOrigin | null, request: LinkLookup, signal: AbortSignal): Promise<LinkResult> {
    const from = origin?.machineId ?? hubId;
    const delegated = origin && request.toMachineId.startsWith("@");
    if (origin && request.toMachineId !== hubId && !delegated) return linkFailure(hubId, request, "unauthorized");
    let to = request.toMachineId;
    if (delegated) {
      const qualifier = to.slice(1).toLowerCase();
      if (!label(qualifier)) return linkFailure(hubId, request, "invalid");
      try {
        const source = ports.currentLink(from);
        const peers = readManagedIntercomRoutes(root, readLocalIdentity(root));
        if (request.from.machineId !== from || !source || source.generation !== origin.generation ||
            source.generation !== request.generation || !peers.some(peer => sameIntercomRoute(source.peer, peer)))
          return linkFailure(hubId, request, "unauthorized");
        if (qualifier === hubId) to = hubId;
        else {
          const peer = isMachineId(qualifier) ? peers.find(peer => peer.machineId === qualifier)
            : peers.find(peer => peer.alias.toLowerCase() === qualifier);
          if (!peer) return linkFailure(hubId, request, "not-configured");
          to = peer.machineId;
        }
      } catch { return linkFailure(hubId, request, "invalid-config"); }
    }
    const op = { ...request, toMachineId: to };
    if (delegated && to !== hubId && op.selector.by === "name") {
      // Try the exact ID first, without resolving the alias again on a miss.
      const selected = ports.currentLink(to);
      const exact = await dispatch(origin, { ...op, selector: { ...op.selector, by: "id" } }, signal);
      if (exact.for !== "lookup" || exact.outcome.kind !== "refused" || exact.outcome.code !== "no-match") return exact;
      if (ports.currentLink(to) !== selected) return linkFailure(hubId, op, "changed");
    }
    const result = await dispatch(origin, op, signal);
    // Old boxes never send delegated lookups and keep their original reply shape.
    if (origin && !delegated || op.selector.by !== "name" || result.for !== "lookup" ||
        result.outcome.kind !== "refused" || result.outcome.code !== "no-match" || signal.aborted ||
        suggesting.has(from) || suggesting.size >= 4) return result;
    suggesting.add(from);
    const deadline = performance.now() + SUGGESTION_BUDGET_MS;
    try {
      const peers = readManagedIntercomRoutes(root, readLocalIdentity(root));
      const alternatives = peers.map(peer => peer.machineId).filter(id => id !== from && id !== to && ports.currentLink(id));
      if (hubId !== from && hubId !== to) alternatives.push(hubId);
      if (alternatives.length > 8) return result;
      const matches = await bounded(deadline, signal, async search => (await Promise.all(alternatives.map(async id => {
        // These are read-only same-scope lookups, never a fallback delivery.
        const alternate = await dispatch(origin, { ...op, toMachineId: id,
          generation: origin ? op.generation : ports.currentLink(id)?.generation ?? "" }, search);
        // dispatch rejects an ambiguous lookup before returning its checked row.
        if (alternate.for === "lookup" && alternate.outcome.kind === "matches")
          return { machineId: id, sessionId: alternate.outcome.rows[0].sessionId };
      }))).filter(match => match !== undefined));
      if (signal.aborted || performance.now() >= deadline || matches.length !== 1) return result;
      const [{ machineId, sessionId }] = matches;
      const encodedId = encodeURIComponent(sessionId);
      if (!selectedTarget(`${machineId}/${encodedId}`)) return result;
      // A double slash asks the sender to use both IDs without alias or name fallback.
      return { ...result, outcome: { ...result.outcome, suggestion: `${machineId}//${encodedId}` } };
    } catch { return result; }
    finally { suggesting.delete(from); }
  }
  async function roster(origin: PolledOrigin | null, request: LinkRosterRequest, signal: AbortSignal): Promise<LinkResult> {
    const from = origin?.machineId ?? hubId;
    const delegated = origin && request.toMachineId.startsWith("@");
    if (origin && request.toMachineId !== hubId && !delegated) return linkFailure(hubId, request, "unauthorized");
    let to = request.toMachineId;
    if (delegated) {
      const qualifier = to.slice(1).toLowerCase();
      if (!label(qualifier)) return linkFailure(hubId, request, "invalid");
      try {
        const source = ports.currentLink(from);
        const peers = readManagedIntercomRoutes(root, readLocalIdentity(root));
        if (request.from.machineId !== from || !source || source.generation !== origin.generation ||
            source.generation !== request.generation || !peers.some(peer => sameIntercomRoute(source.peer, peer)))
          return linkFailure(hubId, request, "unauthorized");
        if (qualifier === hubId) to = hubId;
        else {
          const peer = isMachineId(qualifier) ? peers.find(peer => peer.machineId === qualifier)
            : peers.find(peer => peer.alias.toLowerCase() === qualifier);
          if (!peer) return linkFailure(hubId, request, "not-configured");
          to = peer.machineId;
        }
      } catch { return linkFailure(hubId, request, "invalid-config"); }
    }
    return dispatch(origin, { ...request, toMachineId: to }, signal);
  }
  return { forward(origin: PolledOrigin, operation: LinkOperation, signal: AbortSignal) {
    if (operation.kind === "lookup") return lookup(origin, operation, signal);
    if (operation.kind === "roster") return roster(origin, operation, signal);
    if (operation.kind === "deliver") return dispatch(origin, operation, signal);
    return Promise.resolve(submissionFailure(hubId, origin.generation, operation.operationId, "roster", null, "unsupported"));
  }, local(operation: LinkDispatchOperation, signal: AbortSignal) {
    return operation.kind === "lookup" ? lookup(null, operation, signal)
      : operation.kind === "roster" ? roster(null, operation, signal) : dispatch(null, operation, signal);
  } };
}


export type ThreadedLinkOutcome = LinkAskOutcome | Extract<LinkOutcome, { kind: "refused" }>;

/** The tool waits on its local broker. The delivery path settles independently. */
export async function submitLinkAsk(agentDir: string, operation: Extract<LinkDelivery, { delivery: "ask" }>,
  submit: (operation: Extract<LinkDelivery, { delivery: "ask" }>, signal?: AbortSignal) => Promise<LinkResult>,
  signal?: AbortSignal): Promise<ThreadedLinkOutcome> {
  const { from: asker, target: recipient, generation, message: { id }, timeoutMs } = operation;
  const unknown = { kind: "unknown", id } as const;
  const deadline = performance.now() + timeoutMs;
  const closeWaiter = new AbortController();
  const active = signal ? AbortSignal.any([signal, closeWaiter.signal]) : closeWaiter.signal;
  let onWaiting!: () => void;
  const installed = new Promise<"installed">(resolve => { onWaiting = () => resolve("installed"); });
  const waiting = waitForLinkReply(agentDir, { askId: id, asker, recipient, generation, timeoutMs }, onWaiting, active);
  function answer(result: LinkBrokerReply, delivered: boolean): ThreadedLinkOutcome {
    if (result.kind === "refused") return { ...result, id };
    if (result.kind !== "askResult" || result.outcome.kind === "no_reply" && !delivered) return unknown;
    return result.outcome;
  }
  try {
    const started = await Promise.race([installed, waiting]);
    if (started !== "installed") return answer(started, false);
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { kind: "refused", code: "handoff-expired", id };
    if (active.aborted) return { kind: "refused", code: "unreachable", id };
    const handoff = Promise.resolve().then(() => submit({ ...operation, timeoutMs: remaining }, signal)).then(result =>
      result.generation === generation && result.operationId === operation.operationId && result.for === "deliver" && result.outcome.id === id
        ? result.outcome : unknown, () => unknown);
    const first = await Promise.race([
      waiting.then(waiter => ({ waiter } as const)),
      handoff.then(receipt => ({ receipt } as const)),
    ]);
    if ("waiter" in first) return answer(first.waiter, false);
    if (first.receipt.kind === "refused") return first.receipt;
    return answer(await waiting, first.receipt.kind === "socket_delivered");
  } finally { closeWaiter.abort(); }
}
