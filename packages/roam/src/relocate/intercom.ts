import { decodeBoxToHubLinkOperation, decodeHubToBoxLinkOperation, decodeLinkFrame, identifier, label, linkDeliveryFits,
  type HubLinkDelivery, type LinkDelivery, type LinkLookup, type LinkLookupOutcome, type LinkRosterRequest, type LinkRosterOutcome, type LinkOperation, type LinkOutcome, type LinkRefusalCode, type LinkResult, type PinnedEndpoint,
} from "@spider/intercom/roam-link";
import { linkThreadOf, requestLinkBroker, samePinnedEndpoint, waitForLinkReply, type LinkAskOutcome, type LinkBrokerReply } from "@spider/intercom/broker/roam-link-client";
import { submissionFailure } from "@spider/intercom/broker/relay-links";
import type { ManagedIntercomLinks, NegotiatedLink } from "./relay-service";
import { readPeerRevocation } from "../revocation";
import { createIntercomForwardBudget } from "./intercom-forward-budget";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { openRoamPathReadOnly } from "@spider/db-core/roam/reads";
import { isHerdrConnectivityFailure } from "@spider/herdr/client/availability";
import { HerdrError } from "@spider/herdr/client/parse";
import { requestV0Broker } from "@spider/intercom/broker/roam-v0-client";
import { authorizeV0RelayReply, beginV0RelayAsk } from "@spider/intercom/broker/roam-relay-client";
import { RELAY_ASK_MIN_MS, relayRefused, relayUnknown, type RelayResult, type RelaySubmit, type RelayTarget } from "@spider/intercom/relay-protocol";
import {
  parseV0AgentReply, parseV0AgentRequest, parseV0RelayAgentRequest, v0BrokerOrigin, v0ExplicitName,
  V0_ASK_MAX_MS, V0_INTERCOM_BYTES, V0_INTERCOM_MS, V0_INTERCOM_POST_CHECK_MS as POST_CHECK_MS,
  type V0AgentReply, type V0AgentRequest, type V0Code, type V0Endpoint, type V0Prepare, type V0PrepareReply, type V0Refused,
  type V0RelayAgentRequest, type V0Reply, type V0RouteResult, type V0SendPlan, type V0Text,
} from "@spider/intercom/roam-v0";
import type { LocalSessionInfo } from "@spider/intercom/types";
import { DEFAULT_LIMITS, type Peer, type RoamConfig, type Transport } from "../contracts";
import { isMachineId } from "../machine-id";
import { filterRevokedHubPeers, PeerRouteJournalError } from "../peer-publication";
import { readLocalIdentity } from "../runtime";
import { createTransport } from "../transport";
import { createHomeStore, readExactHome } from "./home";
import { localHerdrConnection } from "./local";
import { intercomPeerLabel, isV0Alias, readIntercomBoxRoutes, readManagedIntercomRoutes, readV0Routes, sameIntercomRoute, type V0Routes } from "./intercom-routes";
import { configuredRelayLinks, routeV0Relay } from "./intercom-relay-route";
import { observeV0HerdrRoutes, type PolledOrigin } from "./relay-poll";
import type { RelocateHome, SessionId } from "./types";

export interface V0IntercomDeps {
  broker?: typeof requestV0Broker;
  transport?: (peers: readonly Peer[]) => Pick<Transport, "resolve" | "exec">;
}

const ASK_REPLY_RESERVE_MS = 10_000;
const REMOTE_ASK_STARTUP_MS = 9500;
const SUGGESTION_BUDGET_MS = 1500;

/** A present but invalid file opts in and fails closed rather than falling back to federation. */
export function hasV0IntercomConfig(root: string): boolean {
  try { lstatSync(join(root, "roam", "intercom-v0.json")); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

async function withHomes<T>(root: string, config: RoamConfig, read: (homes: ReturnType<typeof createHomeStore>) => Promise<T>): Promise<T> {
  const db = openRoamPathReadOnly(join(root, "spider.db"));
  if (!db) throw new Error("Home store unavailable");
  try {
    const meta = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as { machine_id?: unknown; store_key?: unknown } | undefined;
    if (meta?.machine_id !== config.machineId || meta.store_key !== "global" && meta.store_key !== null) throw new Error("Home store identity mismatch");
    return await read(createHomeStore({ db, localMachineId: config.machineId, hubMachineId: config.hubMachineId }));
  } finally { db.close(); }
}

function homeCode(home: RelocateHome | null, machineId: string, epoch: number | undefined): V0Code | null {
  if (!home) return "changed";
  if (home.state === "moving") return "moving";
  if (home.state === "stopped") return "offline";
  if (home.machineId !== machineId || (epoch !== undefined && home.epoch !== epoch)) return "changed";
  return null;
}
function refused(code: V0Code): V0Refused { return { kind: "refused", code }; }
function routeReadRefusal(error: unknown): V0Code {
  return error instanceof PeerRouteJournalError ? "unreachable" : "invalid-config";
}
function localMatches(scoped: readonly LocalSessionInfo[], to: string): LocalSessionInfo[] {
  const exact = scoped.filter(item => item.id === to || item.address?.sessionId === to);
  if (exact.length) return exact;
  const names = scoped.filter(item => item.name?.toLowerCase() === to.toLowerCase());
  return names.length ? names : scoped.filter(item => item.id.startsWith(to));
}
function pinLocal(from: LocalSessionInfo, target: LocalSessionInfo) {
  if (target.id === from.id || from.address && target.address?.sessionId === from.address.sessionId) return refused("self");
  if (!target.endpointEpoch) return refused("changed");
  return { kind: "local" as const, target: { id: target.id, endpointEpoch: target.endpointEpoch } };
}
function matching(endpoint: V0Endpoint, request: Extract<V0AgentRequest, { kind: "lookup" }>): boolean {
  return endpoint.address.scopeId === request.from.address.scopeId &&
    (request.selector.by === "id" ? endpoint.address.sessionId === request.selector.value
      : endpoint.name !== null && endpoint.name.toLowerCase() === request.selector.value.toLowerCase());
}

function sameEndpoint(a: V0Endpoint, b: V0Endpoint): boolean {
  return a.address.sessionId === b.address.sessionId && a.address.scopeId === b.address.scopeId &&
    a.name === b.name && a.homeEpoch === b.homeEpoch && a.endpointEpoch === b.endpointEpoch;
}
function endpointOf(session: LocalSessionInfo): V0Endpoint | null {
  if (!session.address || !session.endpointEpoch || session.v0HomeEpoch === undefined) return null;
  return { address: { ...session.address }, name: v0ExplicitName(session),
    homeEpoch: session.v0HomeEpoch, endpointEpoch: session.endpointEpoch };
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

type V0WireRequest = V0AgentRequest | V0RelayAgentRequest;
class DirectRouteUnavailable extends Error {}

function replyResult(reply: V0AgentReply): V0Reply {
  const { version: _version, requestId: _requestId, machineId: _machineId, ...result } = reply;
  return result;
}

function createV0PeerCaller(root: string, deps: V0IntercomDeps) {
  return async function callPeer(configured: V0Routes, peer: Peer, wire: V0WireRequest, deadline: number,
    deliveryDeadline: number, signal?: AbortSignal, onDeliveryHandOff?: () => void, onRouteUnavailable?: () => void): Promise<V0Reply> {
    const request = wire.version === 2 ? parseV0RelayAgentRequest(wire)?.request : parseV0AgentRequest(wire);
    if (!request) return refused("invalid");
    let invoked = false, resolved = false;
    try {
      return await bounded(deadline, signal, async callSignal => {
        const peers = configured.sendTo;
        if (!peers.some(route => sameIntercomRoute(route, peer))) return refused("changed");
        const transport = deps.transport?.(peers) ?? createTransport({
          ...localHerdrConnection(root), policy: readLocalIdentity(root), get enrolled() { return configured.sendTo; },
        });
        const resolveMs = Math.floor(Math.min(deadline, deliveryDeadline) - performance.now());
        if (resolveMs <= 0) throw new Error("Intercom delivery deadline expired");
        const target = await bounded(Math.min(deadline, deliveryDeadline), callSignal,
          resolveSignal => {
            if (!configured.sendTo.some(route => sameIntercomRoute(route, peer))) throw new Error("Intercom route changed");
            return transport.resolve(peer, { timeoutMs: resolveMs, signal: resolveSignal });
          });
        resolved = true;
        if (!sameIntercomRoute(peer, target)) return refused("changed");
        if (callSignal.aborted || performance.now() >= deliveryDeadline) throw new Error("Intercom delivery deadline expired");
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= POST_CHECK_MS) throw new Error("Intercom post-check reserve unavailable");
        const input = request.kind === "lookup" ? { stdin: Buffer.from(JSON.stringify(wire)) } : {
          stdinForTimeout: (remoteMs: number) => {
            const deliveryMs = Math.floor(deliveryDeadline - performance.now());
            if (callSignal.aborted || deliveryMs <= 0) throw new Error("Intercom delivery deadline expired");
            let outbound = wire;
            if (request.kind === "ask") {
              // Herdr starts this window before the remote agent reads stdin.
              const timeoutMs = Math.min(request.timeoutMs, deliveryMs, remoteMs - REMOTE_ASK_STARTUP_MS);
              if (timeoutMs <= 0) throw new Error("Intercom ask deadline expired");
              outbound = { ...request, timeoutMs };
            }
            const body = Buffer.from(JSON.stringify(outbound));
            invoked = true;
            onDeliveryHandOff?.();
            return body;
          },
        };
        if (!configured.sendTo.some(route => sameIntercomRoute(route, peer))) return refused("changed");
        const output = await transport.exec(target, ["roam", "agent", "--v0", "intercom"], {
          timeoutMs: remaining, maxBytes: V0_INTERCOM_BYTES, postReserveMs: POST_CHECK_MS, signal: callSignal, ...input,
          ...(onRouteUnavailable && { onConnected(connected: boolean) { if (!connected) throw new DirectRouteUnavailable(); } }),
        });
        if (!Buffer.isBuffer(output) || output.length > V0_INTERCOM_BYTES) throw new Error("Invalid intercom reply size");
        const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output));
        const reply = parseV0AgentReply(raw, wire.version === 2 && wire.thread?.kind === "reply");
        if (!reply || reply.requestId !== request.requestId || reply.machineId !== peer.machineId ||
            wire.version === 1 && reply.kind === "refused" && reply.code === "reply-only")
          throw new Error("Uncorrelated intercom reply");
        if (wire.version === 2 && request.kind === "deliver" && !invoked) throw new Error("Missing intercom delivery hand-off");
        const result = replyResult(reply);
        if (result.kind === "refused") return result;
        if (request.kind === "lookup") {
          if (result.kind !== "matches") throw new Error("Invalid lookup result");
          return result;
        }
        if (result.kind === "matches" || result.id !== request.message.id ||
            request.kind === "deliver" && result.kind !== "socket_delivered" && result.kind !== "unknown" ||
            request.kind === "ask" && result.kind !== "replied" && result.kind !== "no_reply" && result.kind !== "unknown")
          throw new Error("Invalid delivery result");
        return result;
      });
    } catch (error) {
      if (request.kind !== "lookup" && invoked) return { kind: "unknown", id: request.message.id };
      if (!invoked && onRouteUnavailable && !signal?.aborted && performance.now() < deliveryDeadline) {
        if (error instanceof DirectRouteUnavailable || error instanceof HerdrError && error.code === "machine-not-found") onRouteUnavailable();
        else if (!resolved && isHerdrConnectivityFailure(error)) {
          // A failed dial alone says nothing about enrollment, trust, or the peer's identity.
          try {
            const states = await bounded(deliveryDeadline, signal,
              s => observeV0HerdrRoutes(localHerdrConnection(root), [peer], s));
            const state = states.get(peer.machineId);
            if (state === "missing" || state === "disconnected") onRouteUnavailable();
          } catch { /* No positive route observation. Preserve the refusal. */ }
        }
      }
      return refused(error instanceof HerdrError && (error.code === "machine-not-found" || error.code === "machine-ambiguous")
        ? "invalid-config" : "unreachable");
    }
  };
}

export function createV0Intercom(root: string, deps: V0IntercomDeps = {}): {
  prepare: V0Prepare;
  prepareReply: V0PrepareReply;
  handle(raw: unknown): Promise<V0AgentReply | null>;
} {
  const broker = deps.broker ?? requestV0Broker;
  const callPeer = createV0PeerCaller(root, deps);
  const receive = createV0AgentReceiver(root, broker);

  const prepare: V0Prepare = async ({ to, from, locals, signal }) => {
    const deadline = performance.now() + V0_INTERCOM_MS;
    const selector = selectedTarget(to);
    if (!selector) return refused("invalid");
    let config: RoamConfig | undefined, configured: V0Routes | undefined, routeFailure: V0Code = "invalid-config";
    try { config = readLocalIdentity(root); configured = readV0Routes(root, config); }
    catch (error) { routeFailure = routeReadRefusal(error); }
    let all: readonly RelocateHome[] | null = null;
    if (config) {
      const identity = config;
      try { all = await bounded(deadline, signal, () => withHomes(root, identity, homes => homes.list()).catch(() => null)); }
      catch { return refused("unreachable"); }
    }
    if (signal?.aborted || performance.now() >= deadline) return refused("unreachable");
    const byId = (id: string) => all?.find(home => home.sessionId === id) ?? null;
    const unqualifiedHome = byId(to);
    const scoped = locals.filter(item => !item.address || item.address.scopeId === (from.address?.scopeId ?? null));
    const atHome = (home: RelocateHome) => scoped.filter(item => item.address?.sessionId === home.sessionId);
    if (!config || !configured || !all) {
      // Only the live broker roster can prove a local destination when the
      // roaming inputs are unavailable. Never fall through to an unknown ID.
      if (selector.kind === "bare" && (!unqualifiedHome || unqualifiedHome.machineId === config?.machineId)) {
        const local = unqualifiedHome ? atHome(unqualifiedHome) : localMatches(scoped, to);
        if (local.length && from.v0HomeEpoch === undefined) return { kind: "legacy" };
        if (local.length > 1) return refused("ambiguous");
        if (local.length === 1) return pinLocal(from, local[0]);
      }
      return refused(configured ? "home-unreadable" : routeFailure);
    }
    const { machineId, hubMachineId, role } = config;
    const senderHome = byId(from.address?.sessionId ?? from.id);
    const qualifiedPeer = selector.kind === "qualified" ? configured.sendTo.find(peer => peer.alias.toLowerCase() === selector.machine.toLowerCase()) : undefined;
    const qualifiedHome = selector.kind === "qualified" ? byId(selector.value) : null;
    let qualifiedMachine: string | undefined = qualifiedPeer?.machineId;
    let exactHome = unqualifiedHome ?? (qualifiedPeer && qualifiedHome?.machineId === qualifiedPeer.machineId ? qualifiedHome : null);
    const macQualified = selector.kind === "qualified" && configured.acceptFrom.some(peer =>
      peer.machineId === hubMachineId && peer.alias.toLowerCase() === selector.machine.toLowerCase());
    if (role === "box" && (exactHome?.machineId === hubMachineId || macQualified)) return refused("reply-only");
    if (from.v0HomeEpoch === undefined) {
      return selector.kind === "qualified" || exactHome && exactHome.machineId !== machineId
        ? refused("not-configured") : { kind: "legacy" };
    }
    if (!senderHome) return refused("changed");
    const candidateSource = endpointOf(from);
    if (!candidateSource || !locals.some(local => local.id === from.id && endpointOf(local) !== null && sameEndpoint(endpointOf(local)!, candidateSource)))
      return refused("changed");
    const source: V0Endpoint = candidateSource;
    const senderCode = homeCode(senderHome, machineId, source.homeEpoch);
    if (senderCode) return refused(senderCode);
    const useRelays = configured.version === 2;
    const knownPeers = [...configured.sendTo, ...configured.acceptFrom, ...config.peers];
    const machineLabel = (id: string) => knownPeers.find(peer => peer.machineId === id)?.alias ?? id;
    if (useRelays && selector.kind === "qualified") {
      let advertised;
      try { advertised = await bounded(deadline, signal, s => configuredRelayLinks(configured!, s)); }
      catch { return refused("unreachable"); }
      const qualifier = selector.machine.toLowerCase();
      const reachable = advertised.filter(link => link.state === "up").flatMap(link => link.reach);
      const matches = new Set([...knownPeers, ...reachable].filter(peer => isMachineId(peer.machineId) &&
        (peer.alias.toLowerCase() === qualifier || peer.machineId === qualifier)).map(peer => peer.machineId));
      if (qualifiedHome?.machineId === qualifier) matches.add(qualifiedHome.machineId);
      if (matches.size > 1) return refused("ambiguous");
      [qualifiedMachine] = matches;
      if (role === "box" && qualifiedMachine === hubMachineId) return refused("reply-only");
      exactHome = qualifiedHome?.machineId === qualifiedMachine ? qualifiedHome : null;
    }
    if (qualifiedMachine && qualifiedHome && qualifiedHome.machineId !== qualifiedMachine) return refused("no-match");

    const localPlan = (target: LocalSessionInfo) => {
      const plan = pinLocal(from, target);
      if (plan.kind === "refused") return plan;
      const home = byId(target.address?.sessionId ?? target.id);
      if (home) {
        const code = homeCode(home, machineId, target.v0HomeEpoch ?? 0);
        if (code) return refused(code);
      } else if (target.v0HomeEpoch !== undefined) return refused("changed");
      return plan;
    };

    if (exactHome) {
      if (exactHome.sessionId === source.address.sessionId) return refused("self");
      if (exactHome.state === "moving") return refused("moving");
      if (exactHome.state === "stopped") return refused("offline");
      if (exactHome.machineId === machineId) {
        const local = atHome(exactHome);
        return local.length > 1 ? refused("ambiguous") : local.length === 1 ? localPlan(local[0]) : refused("offline");
      }
    } else if (selector.kind === "bare") {
      const local = localMatches(scoped, to);
      if (local.length) return local.length > 1 ? refused("ambiguous") : localPlan(local[0]);
    }

    const targetMachine = exactHome?.machineId ?? qualifiedMachine;
    const remoteHomes = new Set(all.filter(home => home.state === "running" && home.machineId !== machineId &&
      !(role === "box" && home.machineId === hubMachineId)).map(home => home.machineId));
    const peers = targetMachine ? configured.sendTo.filter(peer => peer.machineId === targetMachine)
      : selector.kind === "qualified" ? [] : configured.sendTo.filter(peer => remoteHomes.has(peer.machineId));
    const query = exactHome ? { by: "id" as const, value: exactHome.sessionId }
      : { by: "name" as const, value: selector.value };
    const sourceWire = { ...source, machineId };
    const agentDir = configured.agentDir;
    if (config.peerPolicySha256 !== undefined && targetMachine && !peers.length) return refused("not-configured");
    const relayTarget: RelayTarget | undefined = useRelays && targetMachine && targetMachine !== machineId
      ? { machineId: targetMachine, selector: query, ...(exactHome && { homeEpoch: exactHome.epoch }) } : undefined;
    const fanOut = selector.kind === "bare" && !exactHome;
    if (useRelays && fanOut && [...remoteHomes].some(id => !peers.some(peer => peer.machineId === id))) return refused("incomplete");
    if (!peers.length) return relayTarget ? relayPlan(relayTarget) : exactHome || selector.kind === "qualified" ? refused("not-configured") : refused("no-match");
    const lookups = await Promise.all(peers.map(async peer => {
      const request: Extract<V0AgentRequest, { kind: "lookup" }> = {
        version: 1, requestId: randomUUID(), toMachineId: peer.machineId, from: sourceWire, kind: "lookup", selector: query,
      };
      let absent = false;
      const result = await callPeer(configured, peer, request, deadline, deadline, signal, undefined,
        useRelays ? () => { absent = true; } : undefined);
      return { peer, request, result, absent };
    }));
    const candidates: { peer: Peer; endpoint: V0Endpoint }[] = [];
    let incomplete = false;
    for (const { peer, request, result, absent } of lookups) {
      if (absent && relayTarget) return relayPlan(relayTarget, peer);
      if (result.kind === "matches") {
        const bad = result.targets.map(endpoint => !matching(endpoint, request) ? "unauthorized" as const
          : homeCode(byId(endpoint.address.sessionId), peer.machineId, endpoint.homeEpoch)).find(code => code !== null);
        if (!bad) {
          for (const endpoint of result.targets) candidates.push({ peer, endpoint });
          continue;
        }
        if (!fanOut) return refused(bad);
      } else if (!fanOut) {
        return result.kind === "refused" ? result : refused("incomplete");
      }
      incomplete = true;
    }
    if (candidates.length > 1) return refused("ambiguous");
    if ((incomplete && useRelays) || !candidates.length) return refused(incomplete ? "incomplete" : exactHome ? "offline" : "no-match");
    const { peer, endpoint } = candidates[0];
    if (endpoint.address.sessionId === source.address.sessionId) return refused("self");
    const pinnedPeer = { ...peer }, pinnedTarget = { ...endpoint, address: { ...endpoint.address } };
    const label = `${encodeURIComponent(peer.alias)}/${encodeURIComponent(endpoint.name ?? endpoint.address.sessionId)}`;

    function relayPlan(target: RelayTarget, unavailablePeer?: Peer): V0SendPlan {
      const targetMachine = machineLabel(target.machineId);
      return { kind: "remote", label: `${encodeURIComponent(targetMachine)}/${encodeURIComponent(target.selector.value)}`,
        async ask(message, timeoutMs, abort) {
          if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return refused("invalid");
          if (timeoutMs < RELAY_ASK_MIN_MS) return { kind: "refused", code: "ask-timeout-too-short", targetMachine };
          const started = performance.now();
          const deadline = started + Math.min(timeoutMs, V0_ASK_MAX_MS);
          const deliveryDeadline = Math.min(deadline, started + V0_INTERCOM_MS);
          const checked = await revalidate(target, unavailablePeer, deliveryDeadline, abort);
          if ("kind" in checked) return { ...checked, targetMachine };
          if (checked.current.version !== 2) return { ...refused("changed"), targetMachine };
          return relayAsk(checked.current, target, message, deadline, deliveryDeadline, abort);
        },
        async send(message, abort) {
          const deadline = performance.now() + V0_INTERCOM_MS;
          const checked = await revalidate(target, unavailablePeer, deadline, abort);
          if ("kind" in checked) return { ...checked, targetMachine };
          if (checked.current.version !== 2) return { ...refused("changed"), targetMachine };
          return submit(checked.current, target, message, deadline, abort);
        } };
    }

    function submit(current: V0Routes, target: RelayTarget, message: V0Text, deadline: number, abort?: AbortSignal) {
      return routeV0Relay(current, machineId, machineLabel(target.machineId),
        { type: "submit", kind: "send", from: sourceWire, target, message }, abort, deadline);
    }

    async function relayAsk(current: V0Routes, target: RelayTarget, message: V0Text, deadline: number, deliveryDeadline: number, abort?: AbortSignal): Promise<V0RouteResult> {
      const targetMachine = machineLabel(target.machineId);
      const timeoutMs = Math.floor(deadline - performance.now());
      if (performance.now() >= deliveryDeadline || abort?.aborted) return { ...refused("unreachable"), targetMachine };
      if (timeoutMs < RELAY_ASK_MIN_MS) return { kind: "refused", code: "ask-timeout-too-short", targetMachine };
      let waiter;
      try { waiter = await beginV0RelayAsk(current.agentDir, { from: sourceWire, target, askId: message.id, timeoutMs }, abort); }
      catch { return { ...refused("unreachable"), targetMachine }; }
      try {
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs <= 0 || performance.now() >= deliveryDeadline || abort?.aborted) return { ...refused("unreachable"), targetMachine };
        const delivery: V0RouteResult = await routeV0Relay(current, machineId, targetMachine,
          { type: "submit", kind: "ask", from: sourceWire, target, message, timeoutMs: remainingMs }, abort, deliveryDeadline)
          .catch(() => ({ kind: "unknown" as const, id: message.id, targetMachine }));
        if (delivery.kind === "refused") return delivery;
        // A delivery result releases the poll slot, not the waiter. Lost results cannot trigger a resend.
        const reply = await waiter.result;
        if (reply.kind === "no_reply" && delivery.kind === "unknown") return delivery;
        const { path, targetMachine: machine, relaySkips } = delivery;
        return { ...reply, path, targetMachine: machine, relaySkips };
      } finally { waiter.close(); }
    }

    async function revalidate(target: RelayTarget, pinnedPeer: Peer | undefined, deadline: number, abort?: AbortSignal) {
      let identity: RoamConfig, current: V0Routes;
      try { identity = readLocalIdentity(root); current = readV0Routes(root, identity); }
      catch (error) { return refused(routeReadRefusal(error)); }
      if (identity.peerPolicySha256 !== config?.peerPolicySha256 || identity.machineId !== machineId || current.agentDir !== agentDir) return refused("changed");
      try {
        const code = await bounded(deadline, abort, () => withHomes(root, identity, async homes => {
          const sourceHome = await homes.read(source.address.sessionId as SessionId);
          const sourceCode = homeCode(sourceHome, identity.machineId, source.homeEpoch);
          if (sourceCode) return sourceCode;
          if (identity.role === "box" && target.machineId === identity.hubMachineId) return "reply-only";
          if (target.selector.by === "name") return null;
          const targetHome = await homes.read(target.selector.value as SessionId);
          if (targetHome && identity.role === "box" && targetHome.machineId === identity.hubMachineId) return "reply-only";
          return homeCode(targetHome, target.machineId, target.homeEpoch);
        }));
        if (code) return refused(code);
      } catch { return refused(abort?.aborted || performance.now() >= deadline ? "unreachable" : "home-unreadable"); }
      const currentPeer = current.sendTo.find(item => item.machineId === target.machineId);
      if (pinnedPeer ? !currentPeer || !sameIntercomRoute(currentPeer, pinnedPeer) : currentPeer) return refused("changed");
      try {
        const active = await bounded(deadline, abort, s => broker(current.agentDir,
          { kind: "lookup", scopeId: source.address.scopeId, selector: { by: "id", value: source.address.sessionId } }, s));
        if (active.kind === "refused") return active.code === "reply-only" ? refused("unreachable") : active;
        if (active.kind !== "matches" || active.targets.length !== 1 || !sameEndpoint(active.targets[0], source)) return refused("changed");
      } catch { return refused("unreachable"); }
      return { current, currentPeer };
    }

    async function dispatch(kind: "deliver" | "ask", message: V0Text, timeoutMs: number | undefined, abort?: AbortSignal) {
      if (kind === "ask" && (!Number.isSafeInteger(timeoutMs) || timeoutMs! <= 0)) return refused("invalid");
      const started = performance.now();
      const askMs = kind === "ask" ? Math.min(timeoutMs!, V0_ASK_MAX_MS) : undefined;
      const askDeadline = askMs === undefined ? undefined : started + askMs;
      const setupDeadline = askDeadline ?? started + V0_INTERCOM_MS;
      // Leave time for the ask result and Herdr's post-check after the ask's timeout.
      const deadline = askMs === undefined ? setupDeadline
        : started + Math.min(DEFAULT_LIMITS.directMs, askMs + ASK_REPLY_RESERVE_MS + POST_CHECK_MS);
      const target: RelayTarget = { machineId: pinnedPeer.machineId,
        selector: { by: "id", value: pinnedTarget.address.sessionId }, homeEpoch: pinnedTarget.homeEpoch };
      const route = useRelays && kind === "deliver" ? { path: "direct" as const, targetMachine: pinnedPeer.alias } : {};
      const checked = await revalidate(target, pinnedPeer, Math.min(deadline, setupDeadline), abort);
      if ("kind" in checked) return { ...checked, ...route };
      const common = { version: 1 as const, requestId: randomUUID(), toMachineId: pinnedPeer.machineId,
        from: sourceWire, target: pinnedTarget, message };
      const request: V0AgentRequest = kind === "deliver" ? { ...common, kind: "deliver" }
        : { ...common, kind: "ask", timeoutMs: askMs! };
      let absent = false;
      const result = await callPeer(checked.current, checked.currentPeer!, request, deadline, setupDeadline, abort, undefined,
        useRelays && checked.current.version === 2 ? () => { absent = true; } : undefined);
      if (absent) {
        if (askDeadline !== undefined) return relayAsk(checked.current, target, message, askDeadline,
          Math.min(askDeadline, performance.now() + V0_INTERCOM_MS), abort);
        return submit(checked.current, target, message, setupDeadline, abort);
      }
      return { ...(result.kind === "matches" ? { kind: "unknown" as const, id: message.id } : result), ...route };
    }
    return { kind: "remote", label,
      send: (message, abort) => dispatch("deliver", message, undefined, abort),
      ask: (message, timeoutMs, abort) => dispatch("ask", message, timeoutMs, abort) };
  };

  const prepareReply: V0PrepareReply = async ({ from, askId, message, signal }) => {
    const deadline = performance.now() + V0_INTERCOM_MS;
    const source = endpointOf(from);
    if (!source) return refused("changed");
    let config: RoamConfig, routes: V0Routes;
    try { config = readLocalIdentity(root); routes = readV0Routes(root, config); }
    catch (error) { return refused(routeReadRefusal(error)); }
    if (routes.version !== 2) return refused("changed");
    let grant;
    try { grant = await bounded(deadline, signal, s => authorizeV0RelayReply(routes.agentDir, source, askId, s)); }
    catch { return refused("unreachable"); }
    if ("kind" in grant) return grant;
    const { asker: { machineId: targetMachineId, ...target }, remainingMs } = grant;
    const deliveryDeadline = Math.min(deadline, performance.now() + remainingMs);
    const machineId = config.machineId;
    try {
      const stale = await bounded(deliveryDeadline, signal, () => withHomes(root, config, async homes =>
        homeCode(await homes.read(source.address.sessionId as SessionId), machineId, source.homeEpoch) ??
        homeCode(await homes.read(target.address.sessionId as SessionId), targetMachineId, target.homeEpoch)));
      if (stale) return refused(stale);
    } catch { return refused(signal?.aborted || performance.now() >= deliveryDeadline ? "unreachable" : "home-unreadable"); }
    const fromWire = { ...source, machineId };
    const thread = { kind: "reply" as const, replyTo: askId };
    const unknown = { kind: "unknown" as const, id: message.id };
    if (targetMachineId === machineId) {
      try {
        const result = await bounded(deliveryDeadline, signal, s => broker(routes.agentDir,
          { kind: "deliver", from: v0BrokerOrigin(fromWire, config.intercom.machineAlias ?? machineId), target, message, thread }, s));
        return { ...(result.kind === "matches" ? unknown : result), path: "local" };
      } catch { return { ...unknown, path: "local" }; }
    }
    const peer = routes.sendTo.find(entry => entry.machineId === targetMachineId);
    if (peer) {
      const request = { version: 1 as const, requestId: randomUUID(), toMachineId: targetMachineId,
        kind: "deliver" as const, from: fromWire, target, message };
      let absent = false;
      const result = await callPeer(routes, peer, { version: 2, relayId: null, request, thread }, deliveryDeadline, deliveryDeadline,
        signal, undefined, () => { absent = true; });
      if (!absent) return { ...(result.kind === "matches" ? unknown : result), path: "direct", targetMachine: peer.alias };
    }
    if (config.peerPolicySha256 !== undefined && !routes.sendTo.some(route => route.machineId === targetMachineId)) return refused("not-configured");
    const label = peer?.alias ?? [...routes.acceptFrom, ...config.peers].find(entry => entry.machineId === targetMachineId)?.alias ?? targetMachineId;
    return routeV0Relay(routes, machineId, label, { type: "submit", kind: "reply", replyTo: askId, from: fromWire, message,
      target: { machineId: targetMachineId, selector: { by: "id", value: target.address.sessionId }, homeEpoch: target.homeEpoch } }, signal, deliveryDeadline);
  };

  async function handle(raw: unknown): Promise<V0AgentReply | null> {
    const wire = parseV0AgentRequest(raw) ?? parseV0RelayAgentRequest(raw);
    if (!wire) return null;
    const deadline = performance.now() + (wire.version === 1 && wire.kind === "ask" ? wire.timeoutMs : V0_INTERCOM_MS);
    let config: RoamConfig;
    try { config = readLocalIdentity(root); } catch { return null; }
    return receive(config, wire, deadline);
  }
  return { prepare, prepareReply, handle };
}

function createV0AgentReceiver(root: string, broker: typeof requestV0Broker) {
  return async function receive(config: RoamConfig, wire: V0WireRequest, deliveryDeadline: number,
    signal?: AbortSignal, onDeliveryHandOff?: () => void): Promise<V0AgentReply> {
    const request = wire.version === 2 ? wire.request : wire;
    const envelope = (result: V0Reply): V0AgentReply => ({ version: 1, requestId: request.requestId, machineId: config.machineId, ...result });
    if (request.toMachineId !== config.machineId || wire.version === 1 && config.role === "hub")
      return envelope(refused("unauthorized"));
    let configured: V0Routes;
    try { configured = readV0Routes(root, config); } catch (error) { return envelope(refused(routeReadRefusal(error))); }
    const thread = wire.version === 2 ? wire.thread : undefined;
    let acceptFrom = configured.acceptFrom;
    if (wire.version === 2) {
      if (configured.version !== 2 || wire.relayId !== null && !configured.relays.includes(wire.relayId)) return envelope(refused("unauthorized"));
      // A hub may validate a reply delivered by its own relay. No exec route to the hub is opened.
      if (config.role === "hub" && !(thread?.kind === "reply" && wire.relayId === config.machineId && onDeliveryHandOff))
        return envelope(refused("reply-only"));
      try { acceptFrom = filterRevokedHubPeers(root, config, acceptFrom); }
      catch (error) { return envelope(refused(routeReadRefusal(error))); }
    }
    const source = acceptFrom.find(peer => peer.machineId === request.from.machineId);
    if (!source) return envelope(refused("unauthorized"));
    try {
      const code = await bounded(deliveryDeadline, signal, () => withHomes(root, config, async homes => {
        const sourceHome = await homes.read(request.from.address.sessionId as SessionId);
        const sourceCode = homeCode(sourceHome, request.from.machineId, request.from.homeEpoch);
        if (sourceCode) return sourceCode;
        if (request.kind !== "lookup") {
          if (request.target.address.scopeId !== request.from.address.scopeId) return "unauthorized";
          return homeCode(await homes.read(request.target.address.sessionId as SessionId), config.machineId, request.target.homeEpoch);
        }
        return null;
      }));
      if (code) return envelope(refused(code));
    } catch { return envelope(refused(signal?.aborted || performance.now() >= deliveryDeadline ? "unreachable" : "home-unreadable")); }

    let result: V0Reply;
    try {
      if (request.kind === "lookup") {
        result = await bounded(deliveryDeadline, signal, brokerSignal => broker(configured.agentDir,
          { kind: "lookup", scopeId: request.from.address.scopeId, selector: request.selector }, brokerSignal));
      } else if (request.kind === "deliver") {
        result = await bounded(deliveryDeadline, signal, brokerSignal => {
          const from = v0BrokerOrigin(request.from, source.alias);
          // A local relay hands off here, after the same checks as a remote receipt.
          onDeliveryHandOff?.();
          return broker(configured.agentDir, { kind: "deliver", from, target: request.target, message: request.message,
            ...(thread && { thread }) }, brokerSignal);
        });
      } else {
        const remaining = Math.floor(deliveryDeadline - performance.now());
        if (remaining <= 0 || performance.now() >= deliveryDeadline) return envelope(refused("unreachable"));
        result = await broker(configured.agentDir, { kind: "ask", from: v0BrokerOrigin(request.from, source.alias), target: request.target,
          message: request.message, timeoutMs: Math.min(remaining, V0_ASK_MAX_MS) });
      }
    } catch {
      result = request.kind === "lookup" ? refused("unreachable") : { kind: "unknown", id: request.message.id };
    }
    if (wire.version === 1 && result.kind === "refused" && result.code === "reply-only") result = request.kind === "lookup"
      ? refused("unreachable") : { kind: "unknown", id: request.message.id };
    if (request.kind === "lookup" && result.kind === "matches") {
      if (result.targets.some(endpoint => !matching(endpoint, request))) return envelope(refused("unauthorized"));
      try {
        const targets = result.targets;
        const code = await bounded(deliveryDeadline, signal, () => withHomes(root, config, async homes => {
          for (const endpoint of targets) {
            const stale = homeCode(await homes.read(endpoint.address.sessionId as SessionId), config.machineId, endpoint.homeEpoch);
            if (stale) return stale;
          }
          return null;
        }));
        if (code) return envelope(refused(code));
      } catch { return envelope(refused(signal?.aborted || performance.now() >= deliveryDeadline ? "unreachable" : "home-unreadable")); }
    }
    const answer = envelope(result);
    return parseV0AgentReply(answer, thread?.kind === "reply") ? answer : envelope(request.kind === "lookup"
      ? refused("incomplete") : { kind: "unknown", id: request.message.id });
  };
}

/** The poll carrier has already bound the origin to its linked peer. Never route a submission to another relay. */
export function createV0RelayForwarder(root: string, deps: V0IntercomDeps = {}):
  (submit: RelaySubmit, signal?: AbortSignal) => Promise<RelayResult> {
  const callPeer = createV0PeerCaller(root, deps);
  const broker = deps.broker ?? requestV0Broker;
  const receive = createV0AgentReceiver(root, broker);
  return async (submit, signal) => {
    const { from, target, message } = submit;
    const refuse = (code: V0Code) => relayRefused(message.id, code);
    const started = performance.now();
    const askDeadline = submit.kind === "ask" ? started + submit.timeoutMs : undefined;
    const deadline = Math.min(started + V0_INTERCOM_MS, askDeadline ?? Infinity);
    let attempted = false;
    const handOff = () => { attempted = true; };
    let config: RoamConfig, configured: V0Routes;
    try { config = readLocalIdentity(root); configured = readV0Routes(root, config); }
    catch (error) { return refuse(routeReadRefusal(error)); }
    if (configured.version !== 2 || !configured.relays.includes(config.machineId)) return refuse("unauthorized");
    const local = target.machineId === config.machineId;
    const hub = target.machineId === config.hubMachineId;
    if (hub && (!local || submit.kind !== "reply")) return refuse("reply-only");
    if (submit.kind === "reply" && (target.selector.by !== "id" || target.homeEpoch === undefined)) return refuse("invalid");
    const peer = local ? undefined : configured.sendTo.find(entry => entry.machineId === target.machineId);
    if (!local && !peer) return refuse("not-configured");

    async function checkHomes(identity: RoamConfig, targetId?: string, epoch?: number): Promise<V0Code | null> {
      try {
        return await bounded(deadline, signal, () => withHomes(root, identity, async homes => {
          const sourceCode = homeCode(await homes.read(from.address.sessionId as SessionId), from.machineId, from.homeEpoch);
          if (sourceCode || targetId === undefined) return sourceCode;
          return homeCode(await homes.read(targetId as SessionId), target.machineId, epoch);
        }));
      } catch { return signal?.aborted || performance.now() >= deadline ? "unreachable" : "home-unreadable"; }
    }

    async function exchange(wire: V0RelayAgentRequest, identity: RoamConfig, routes: V0Routes, pinned?: Peer): Promise<V0Reply> {
      if (pinned) return callPeer(routes, pinned, wire, deadline, deadline, signal, handOff);
      if (!parseV0RelayAgentRequest(wire)) return refused("invalid");
      return replyResult(await receive(identity, wire, deadline, signal, handOff));
    }

    try {
      const knownId = target.selector.by === "id" ? target.selector.value : undefined;
      const stale = await checkHomes(config, knownId, target.homeEpoch);
      if (stale) return refuse(stale);
      if (knownId === from.address.sessionId) return refuse("self");
      const header = { version: 1 as const, toMachineId: target.machineId, from };
      const lookup = { ...header, kind: "lookup" as const, requestId: randomUUID(), selector: target.selector };
      const relayHeader = { version: 2 as const, relayId: config.machineId };
      // This lookup stays on the hub's private socket. Only the subsequent reply can be admitted.
      const found = hub ? await bounded(deadline, signal, s => broker(configured.agentDir,
        { kind: "lookup", scopeId: from.address.scopeId, selector: target.selector }, s))
        : await exchange({ ...relayHeader, request: lookup }, config, configured, peer);
      if (found.kind === "refused") return refuse(found.code);
      if (found.kind !== "matches") return refuse("incomplete");
      if (found.targets.some(endpoint => !matching(endpoint, lookup))) return refuse("unauthorized");
      if (found.targets.length > 1) return refuse("ambiguous");
      const [endpoint] = found.targets;
      if (!endpoint) return refuse(knownId === undefined ? "no-match" : "offline");
      if (endpoint.address.sessionId === from.address.sessionId) return refuse("self");
      if (target.homeEpoch !== undefined && target.homeEpoch !== endpoint.homeEpoch) return refuse("changed");
      const pinnedTarget = { ...endpoint, address: { ...endpoint.address } };

      let identity: RoamConfig, current: V0Routes;
      try { identity = readLocalIdentity(root); current = readV0Routes(root, identity); }
      catch (error) { return refuse(routeReadRefusal(error)); }
      if (identity.machineId !== config.machineId || identity.hubMachineId !== config.hubMachineId ||
          identity.role !== config.role || current.agentDir !== configured.agentDir) return refuse("changed");
      if (current.version !== 2 || !current.relays.includes(identity.machineId)) return refuse("unauthorized");
      const currentPeer = peer && current.sendTo.find(entry => entry.machineId === peer.machineId);
      if (peer) {
        if (!currentPeer || !sameIntercomRoute(peer, currentPeer)) return refuse("changed");
        const stale = await checkHomes(identity, pinnedTarget.address.sessionId, pinnedTarget.homeEpoch);
        if (stale) return refuse(stale);
      }
      const request = { ...header, kind: "deliver" as const, requestId: randomUUID(), target: pinnedTarget, message };
      let wire: V0RelayAgentRequest = { ...relayHeader, request };
      if (submit.kind === "reply") wire = { ...relayHeader, request, thread: { kind: "reply", replyTo: submit.replyTo } };
      if (askDeadline !== undefined) {
        const timeoutMs = Math.floor(askDeadline - performance.now());
        if (timeoutMs <= 0) return refuse("unreachable");
        wire = { ...relayHeader, request, thread: { kind: "ask", timeoutMs } };
      }
      const outcome = await exchange(wire, identity, current, currentPeer);
      if (!attempted) return refuse(outcome.kind === "refused" ? outcome.code : "unreachable");
      if (outcome.kind === "refused" || outcome.kind === "socket_delivered" && outcome.id === message.id)
        return { type: "result", messageId: message.id, attempted: true, outcome };
      return relayUnknown(message.id);
    } catch { return attempted ? relayUnknown(message.id) : refuse("unreachable"); }
  };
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
