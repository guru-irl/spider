import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { submissionFailure } from "@spider/intercom/broker/relay-links";
import type { LinkGeneration, LinkOperation, LinkResult } from "@spider/intercom/roam-link";
import { checkLinkTopology, readBoxTopology, TOPOLOGY_RECHECK_MS, type BoxTopologyInventory, type TopologyVerdict } from "./intercom-topology";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { invokeCli } from "@spider/herdr/client/hc";
import { HerdrError, object, parseCore } from "@spider/herdr/client/parse";
import { readPrivateJson, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { readManagedLinkObservation, writeManagedLinkObservation, writeRelayObservation, type ManagedLinkStatus } from "@spider/intercom/broker/relay-observations";
import { RELAY_POLL_CALL_MS, type RelayPeer } from "@spider/intercom/relay-protocol";
import { DEFAULT_LIMITS, type Clock, type Peer, type Transport } from "../contracts";
import { readLocalIdentity } from "../runtime";
import { createIntercomLinkTransport, createTransport, readIntercomHubCoreIds, sameIntercomRouteFence,
  type IntercomRouteFence, type IntercomRouteObservation, type IntercomRoutePin, type IntercomRouteTransport } from "../transport";
import { createV0RelayForwarder } from "./intercom";
import { isV0Alias, readManagedIntercomRoutes, readV0Routes, sameIntercomRoute } from "./intercom-routes";
import { localHerdrConnection } from "./local";
import { negotiatedPollFailure, observeV0HerdrRoutes, probeLink, runNegotiatedRelayPoll, runRelayPollLoop,
  type NegotiatedPollFailure, type PolledOrigin, type ProbeOutcome } from "./relay-poll";

const clock: Clock = { now: Date.now, later(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } };
const REACH_REFRESH_MS = 5000;

/** Legacy relay for test fixtures only. Production links start with the hub. */
export async function startV0Relay(root: string): Promise<{ stop(): Promise<void> }> {
  const config = readLocalIdentity(root), routes = readV0Routes(root, config);
  if (routes.version !== 2 || !routes.relays.includes(config.machineId)) throw new Error("This machine is not a configured relay");
  const connection = localHerdrConnection(root);
  const controller = new AbortController(), { signal } = controller;
  let ready!: (service: { stop(): Promise<void> }) => void, rejectReady!: (error: unknown) => void;
  const started = new Promise<{ stop(): Promise<void> }>((resolve, reject) => { ready = resolve; rejectReady = reject; });
  const lifetime = withProcessLock(join(root, "roam"), "roam-relay-v0", async () => {
    let alias = config.intercom.machineAlias;
    if (!isV0Alias(alias)) {
      const status = await invokeCli(connection.binary, ["server", "status", "--json"], connection.env, DEFAULT_LIMITS.replyBytes,
        undefined, { timeoutMs: DEFAULT_LIMITS.controlMs, signal });
      parseCore(status, connection.env);
      const name = object(object(status).core).name;
      if (!isV0Alias(name)) throw new Error("The selected Herdr core has no usable display name");
      alias = name;
    }
    const relay: RelayPeer = { machineId: config.machineId, alias };
    const transport = createTransport({ ...connection, enrolled: routes.sendTo });
    const forward = createV0RelayForwarder(root, { transport: peers => createTransport({ ...connection, enrolled: peers }) });
    async function readReach(): Promise<readonly RelayPeer[]> {
      try {
        const states = await observeV0HerdrRoutes(connection, routes.sendTo, signal);
        return [relay, ...routes.sendTo.filter(peer => states.get(peer.machineId) === "connected")
          .map(({ machineId, alias }) => ({ machineId, alias }))];
      } catch { return [relay]; }
    }
    let reach = await readReach();
    async function refreshUntilStopped(): Promise<void> {
      while (!signal.aborted) {
        try { await delay(REACH_REFRESH_MS, undefined, { signal }); }
        catch { break; }
        // Refresh independently of held polls. The next call advertises the new snapshot.
        reach = await readReach();
      }
    }

    const loops = routes.linkTo.map(id => {
      const peer = routes.sendTo.find(candidate => candidate.machineId === id)!;
      return runRelayPollLoop({ relay, peer, transport, clock, signal, reach: () => reach, forward,
        observe(view) {
          const now = clock.now();
          writeRelayObservation(root, "out", peer, view, view.state === "down" ? null : now + RELAY_POLL_CALL_MS, now);
        } });
    });
    const running = [...loops, refreshUntilStopped()];
    ready({ stop() { controller.abort(); return lifetime; } });
    try { await Promise.all(running); }
    finally { controller.abort(); await Promise.allSettled(running); }
  }, { timeoutMs: 100, reclaimReusedOwner: true });
  void lifetime.catch(rejectReady);
  return started;
}


// The hub is not an enrolled outbound peer. Its own row records startup only.
function hubStartupRow(machineId: string): RelayPeer { return { machineId, alias: "hub" }; }
export function observeLinkManagerStartup(root: string, hubId: string, started: boolean): void {
  writeManagedLinkObservation(root, hubStartupRow(hubId), { state: started ? "connecting" : "down",
    failure: started ? null : "unreachable", topologyRefusal: null, warnings: [] }, Date.now());
}
export function linkManagerStartFailed(root: string, hubId: string, now: number): boolean {
  return readManagedLinkObservation(root, hubStartupRow(hubId), now)?.failure === "unreachable";
}

export interface NegotiatedLink {
  peer: Peer;
  pin: IntercomRoutePin;
  generation: LinkGeneration;
  brokerInstanceId: string;
  hubBrokerInstanceId: string;
}
type LocalBrokerStatus = { kind: "ready"; instanceId: string } | { kind: "unsupported" } | { kind: "unreachable" };

export interface ManagedIntercomPorts extends Pick<IntercomRouteTransport, "readRoutes" | "pin" | "checkPin" | "readBoxMachines"> {
  hubId: string;
  now(): number;
  readPeers(): readonly Peer[];
  readHubCoreIds(signal: AbortSignal): Promise<ReadonlySet<string>>;
  localBroker(signal: AbortSignal): Promise<LocalBrokerStatus>;
  probe(pin: IntercomRoutePin, generation: LinkGeneration, signal: AbortSignal): Promise<ProbeOutcome>;
  poll(link: NegotiatedLink, ports: { signal: AbortSignal; checkCurrent(): Promise<boolean>; onReady(): void;
    onFailure(cause: NegotiatedPollFailure): void }): Promise<string>;
  observe(peer: Peer, status: ManagedLinkStatus): void;
  transition?(event: LinkTransition): void;
}
export interface ManagedIntercomLinks {
  currentLink(machineId: string): NegotiatedLink | null;
  checkCurrent(link: NegotiatedLink): Promise<boolean>;
  refresh(): Promise<void>;
  retireLink?(link: NegotiatedLink): void;
  exec?: Transport["exec"];
  stop(): Promise<void>;
}

type RouteFailure = "route-missing" | "route-ambiguous" | "route-disconnected" | "route-changed" | "route-timeout" | "route-unavailable";
type TopologyFailure = RouteFailure | "hub-evidence-unavailable" | "invalid-inventory" | "unclassified-edge" |
  "topology-timeout" | "proof-expired" | "box-route-to-hub";
type LinkFailure =
  | { stage: "topology"; failure: "topology-refusal" | "route-disconnected"; detail: TopologyFailure; dependency?: string }
  | { stage: "identity" | "route" | "probe"; failure: RouteFailure | "identity-command-timeout" | "identity-pin-failed" | "probe-refused" }
  | { stage: "hub-broker"; failure: "broker-instance-changed" | "broker-unavailable" }
  | { stage: "lifecycle"; failure: "enrollment-changed" | "generation-retired" | "relay-stopping" }
  | NegotiatedPollFailure;

type LinkEvent =
  | { event: "start"; generation: LinkGeneration; stage: "poll" }
  | ({ event: "end"; generation: LinkGeneration } | { event: "refused"; generation: null }) & LinkFailure;
type LinkTransition = LinkEvent & { peerId: string };

interface ProvedRoute { fence: IntercomRouteFence; revision: number }
interface TopologyProof {
  expiresAt: number;
  hubCoreIds: ReadonlySet<string>;
  // Includes the target itself and every enrolled core its inventory names.
  routes: ReadonlyMap<string, ProvedRoute>;
  inventory: BoxTopologyInventory;
}
interface ManagedPeer {
  peer: Peer;
  status: ManagedLinkStatus;
  retryAt: number;
  refusal?: string;
  attempt?: { link: NegotiatedLink; stop: AbortController; proof: TopologyProof };
}
const RETRY_MS = 5000;
const RECHECK_LEAD_MS = 60 * 60 * 1000;

function routeFailure(code: string | undefined): RouteFailure | undefined {
  switch (code) {
    case "machine-not-found": return "route-missing";
    case "machine-ambiguous": return "route-ambiguous";
    case "machine-disconnected": return "route-disconnected";
    case "core-changed": case "peer-invalidated": case "machine-not-enrolled": return "route-changed";
    case "cli-timeout": return "route-timeout";
    case "invalid-reply": case "core-unavailable": return "route-unavailable";
    default: return undefined;
  }
}
function errorCode(error: unknown): string | undefined {
  return error instanceof HerdrError ? error.code : undefined;
}
function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every(id => b.has(id));
}
type RouteDependencies = { ok: true; byPeer: ReadonlyMap<string, IntercomRouteFence> } |
  { ok: false; detail: TopologyFailure; dependency?: string };

function indexRoutes(peers: readonly ManagedPeer[], routes: ReadonlyMap<string, IntercomRouteObservation>) {
  const byCore = new Map<string, string[]>();
  let complete = true;
  for (const { peer: { machineId } } of peers) {
    const route = routes.get(machineId);
    if (!route || route.kind === "unavailable" && !route.complete) complete = false;
    const ids = route?.kind === "connected" ? [route.fence.coreId] : route?.coreIds ?? [];
    for (const id of ids) {
      const owners = byCore.get(id);
      if (owners) owners.push(machineId); else byCore.set(id, [machineId]);
    }
  }
  function ready(peerId: string): IntercomRouteFence | undefined {
    const route = routes.get(peerId);
    return route?.kind === "connected" && byCore.get(route.fence.coreId)?.length === 1 ? route.fence : undefined;
  }
  function failure(peerId: string): RouteFailure {
    const route = routes.get(peerId);
    if (route?.kind === "connected") return "route-ambiguous";
    return routeFailure(route?.code) ?? "route-unavailable";
  }
  function dependencies(peerId: string, fence: IntercomRouteFence, inventory: BoxTopologyInventory): RouteDependencies {
    const byPeer = new Map([[peerId, fence]]);
    for (const coreId of inventory.coreIds) {
      if (coreId === fence.coreId) continue;
      const owners = byCore.get(coreId);
      if (!owners) {
        if (!complete) return { ok: false, detail: "unclassified-edge" };
        continue;
      }
      if (owners.length !== 1) return { ok: false, detail: "route-ambiguous" };
      const dependency = owners[0], neighbour = ready(dependency);
      if (!neighbour) return { ok: false, detail: failure(dependency), dependency };
      byPeer.set(dependency, neighbour);
    }
    return { ok: true, byPeer };
  }
  return { byCore, ready, failure, dependencies };
}

type DirectRead = { kind: "read"; inventory: BoxTopologyInventory; verdict: TopologyVerdict } |
  { kind: "timeout" } | { kind: "failed"; detail: TopologyFailure };
interface DirectObservation { read: DirectRead; revision: number }
interface AuditTopology {
  key: string;
  hubCoreIds: ReadonlySet<string>;
  ready(peerId: string): IntercomRouteFence | undefined;
  refusals: Map<string, { revision: number; detail: TopologyFailure }>;
}
function directRefusal(read: DirectRead): TopologyFailure | undefined {
  if (read.kind === "failed") return read.detail;
  if (read.kind === "read" && !read.verdict.ok)
    return read.verdict.code === "box-route-to-hub" ? read.verdict.code : "invalid-inventory";
  return undefined;
}

/** Each target waits for its own admission checks and its actual one-hop dependencies. */
export function createManagedIntercomLinks(ports: ManagedIntercomPorts): ManagedIntercomLinks {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let cohort: ManagedPeer[] = [];
  let preparing: Promise<void> | null = null;
  let latestTopology: AuditTopology | null = null;
  let readRevision = 0;
  const audits = new Map<ManagedPeer, Promise<void>>();
  const workers = new Set<Promise<void>>();
  const capture = async <T>(run: () => Promise<T>) => {
    try { return { ok: true as const, value: await run() }; }
    catch (error) { return { ok: false as const, error }; }
  };
  function readPeers(): readonly Peer[] { try { return ports.readPeers(); } catch { return []; } }
  function sameCohort(peers: readonly Peer[]): boolean {
    return peers.length === cohort.length && cohort.every(({ peer }) => peers.some(candidate => sameIntercomRoute(peer, candidate)));
  }
  function liveSnapshot(snapshot: readonly ManagedPeer[]): boolean {
    return !signal.aborted && snapshot === cohort && sameCohort(readPeers());
  }
  function report(entry: ManagedPeer, patch: Partial<ManagedLinkStatus>) {
    entry.status = { ...entry.status, ...patch };
    ports.observe(entry.peer, entry.status);
  }
  function transition(entry: ManagedPeer, event: LinkEvent): void {
    try { ports.transition?.({ peerId: entry.peer.machineId, ...event }); }
    catch { /* Diagnostics do not authorize or retire a link. */ }
  }
  function retire(entry: ManagedPeer, cause: LinkFailure, patch: Partial<ManagedLinkStatus> = {}): void {
    const attempt = entry.attempt;
    entry.attempt = undefined;
    attempt?.stop.abort();
    const refusal = JSON.stringify(cause);
    if (attempt) transition(entry, { event: "end", generation: attempt.link.generation, ...cause });
    else if (cause.stage !== "lifecycle" && entry.refusal !== refusal) transition(entry, { event: "refused", generation: null, ...cause });
    entry.refusal = refusal;
    report(entry, { state: "down", failure: null, topologyRefusal: null, ...patch });
  }
  function refuseTopology(entry: ManagedPeer, detail: TopologyFailure, dependency?: string, warnings = entry.status.warnings): void {
    retire(entry, { stage: "topology", failure: detail === "route-disconnected" ? detail : "topology-refusal", detail,
      ...(dependency === undefined ? {} : { dependency }) },
    { topologyRefusal: detail === "box-route-to-hub" ? detail : "topology-unavailable", warnings });
  }
  function expire(entry: ManagedPeer, now: number): void {
    if (entry.attempt && now >= entry.attempt.proof.expiresAt) {
      entry.retryAt = now;
      refuseTopology(entry, "proof-expired");
    }
  }
  function current(entry: ManagedPeer, link: NegotiatedLink): boolean {
    const attempt = entry.attempt;
    return !signal.aborted && attempt?.link === link && ports.now() < attempt.proof.expiresAt && sameCohort(readPeers());
  }
  async function localBroker(active: AbortSignal): Promise<LocalBrokerStatus> {
    try { return await ports.localBroker(active); }
    catch { return { kind: "unreachable" }; }
  }
  function retireBroker(entry: ManagedPeer, broker: LocalBrokerStatus): void {
    retire(entry, { stage: "hub-broker", failure: broker.kind === "ready" ? "broker-instance-changed" : "broker-unavailable" },
      { failure: broker.kind === "ready" ? "changed" : broker.kind === "unsupported" ? "upgrade-required" : "unreachable" });
  }
  function retirePin(entry: ManagedPeer, stage: "identity" | "route" | "probe", error: unknown): void {
    const code = errorCode(error);
    const failure = routeFailure(code) ?? (stage === "identity" ?
      code === "identity-command-timeout" ? code : "identity-pin-failed" : "route-unavailable");
    retire(entry, { stage, failure }, { failure: failure === "route-changed" ? "changed" :
      failure === "route-missing" ? "route-missing" : "unreachable" });
  }
  async function check(entry: ManagedPeer, link: NegotiatedLink): Promise<boolean> {
    expire(entry, ports.now());
    if (!current(entry, link)) return false;
    const { stop, proof } = entry.attempt!;
    const [pin, broker] = await Promise.all([
      capture(() => ports.checkPin(link.pin, stop.signal, proof.routes.get(entry.peer.machineId)!.fence)), localBroker(stop.signal),
    ]);
    expire(entry, ports.now());
    if (!current(entry, link)) return false;
    if (pin.ok && broker.kind === "ready" && broker.instanceId === link.hubBrokerInstanceId) return true;
    entry.retryAt = ports.now();
    if (!pin.ok) retirePin(entry, "route", pin.error);
    else retireBroker(entry, broker);
    return false;
  }
  function start(entry: ManagedPeer, link: NegotiatedLink, proof: TopologyProof): void {
    const stop = new AbortController(), attempt = { link, stop, proof };
    entry.attempt = attempt;
    entry.refusal = undefined;
    transition(entry, { event: "start", generation: link.generation, stage: "poll" });
    report(entry, { state: "connecting", failure: null });
    const endPoll = (cause: NegotiatedPollFailure) => {
      if (entry.attempt !== attempt) return;
      entry.retryAt = ports.now() + RETRY_MS;
      retire(entry, cause, { failure: cause.detail });
    };
    const worker = (async () => {
      const result = await capture(() => ports.poll(link, { signal: stop.signal, checkCurrent: () => check(entry, link),
        onReady() { if (current(entry, link)) report(entry, { state: "up", failure: null }); }, onFailure: endPoll }));
      endPoll(negotiatedPollFailure("poll", result.ok ? result.value : "unreachable"));
    })();
    workers.add(worker);
    void worker.then(() => workers.delete(worker));
  }

  async function prepareAudit(snapshot: readonly ManagedPeer[], startedAt: number): Promise<void> {
    const [hub, observed, broker] = await Promise.all([
      capture(() => ports.readHubCoreIds(signal)), capture(() => ports.readRoutes(snapshot.map(entry => entry.peer), signal)), localBroker(signal),
    ]);
    if (!liveSnapshot(snapshot)) return;
    if (!hub.ok || !hub.value.size || !observed.ok) {
      latestTopology = null;
      for (const entry of snapshot) {
        entry.retryAt = ports.now() + RETRY_MS;
        refuseTopology(entry, !hub.ok || !hub.value.size ? "hub-evidence-unavailable" : "route-unavailable");
      }
      return;
    }
    const hubCoreIds = new Set(hub.value), routes = indexRoutes(snapshot, observed.value);
    // Shared local observations are serialized, not the per-peer admissions.
    // A changed snapshot fences off unfinished work planned from older inputs.
    const key = JSON.stringify([[...hubCoreIds].sort(), [...observed.value]]);
    const topology: AuditTopology = latestTopology?.key === key ? latestTopology :
      { key, hubCoreIds, ready: routes.ready, refusals: new Map() };
    latestTopology = topology;
    const knownCores = new Set(routes.byCore.keys());
    const peers = new Map(snapshot.map(entry => [entry.peer.machineId, entry.peer]));
    async function readDirect(peerId: string): Promise<DirectRead> {
      const fence = routes.ready(peerId);
      if (!fence) return { kind: "failed", detail: routes.failure(peerId) };
      if (!hubCoreIds.has(fence.localCoreId)) return { kind: "failed", detail: "hub-evidence-unavailable" };
      const read = await capture(() => ports.readBoxMachines(peers.get(peerId)!, signal, fence));
      if (!read.ok) return { kind: "failed", detail: routeFailure(errorCode(read.error)) ?? "invalid-inventory" };
      if (read.value.kind === "timeout") return read.value;
      const inventory = readBoxTopology(read.value.bytes);
      const otherEnrolledCoreIds = new Set(knownCores);
      otherEnrolledCoreIds.delete(fence.coreId);
      return { kind: "read", inventory, verdict: checkLinkTopology({ hubCoreIds, otherEnrolledCoreIds, inventory }) };
    }
    const direct = new Map<string, Promise<DirectObservation>>();
    function directFor(peerId: string): Promise<DirectObservation> {
      const existing = direct.get(peerId);
      if (existing) return existing;
      const revision = ++readRevision, fence = routes.ready(peerId);
      const observed = readDirect(peerId).then(read => {
        const detail = directRefusal(read), latest = latestTopology, currentFence = latest?.ready(peerId);
        if (detail && latest && fence && currentFence && sameIntercomRouteFence(fence, currentFence) &&
            sameIds(hubCoreIds, latest.hubCoreIds) && liveSnapshot(snapshot)) {
          // A clear read must start after the last observed contradiction,
          // not merely return after it.
          const refusedAt = ++readRevision;
          latest.refusals.set(peerId, { revision: refusedAt, detail });
          for (const entry of snapshot) {
            const previous = entry.attempt?.proof.routes.get(peerId);
            if (previous && previous.revision < refusedAt && sameIntercomRouteFence(previous.fence, fence))
              refuseTopology(entry, detail, peerId === entry.peer.machineId ? undefined : peerId);
          }
        }
        return { read, revision };
      });
      direct.set(peerId, observed);
      return observed;
    }
    // Refuse an observed contradiction even if an older check is still busy.
    function refence(entry: ManagedPeer, proof: TopologyProof): void {
      const peerId = entry.peer.machineId;
      if (!sameIds(proof.hubCoreIds, hubCoreIds)) { refuseTopology(entry, "route-changed"); return; }
      for (const [dependency, previous] of proof.routes) {
        const observed = routes.ready(dependency);
        if (!observed || !sameIntercomRouteFence(previous.fence, observed)) {
          refuseTopology(entry, observed ? "route-changed" : routes.failure(dependency), dependency === peerId ? undefined : dependency);
          return;
        }
      }
      const mapped = routes.dependencies(peerId, routes.ready(peerId)!, proof.inventory);
      if (!mapped.ok) refuseTopology(entry, mapped.detail, mapped.dependency);
      else if (proof.routes.size !== mapped.byPeer.size) refuseTopology(entry, "route-changed");
    }
    async function audit(entry: ManagedPeer): Promise<void> {
      const peerId = entry.peer.machineId, prior = entry.attempt;
      const live = () => liveSnapshot(snapshot) && latestTopology === topology && entry.attempt === prior;
      const { read: own, revision: ownRevision } = await directFor(peerId);
      if (!live()) return;
      if (own.kind === "failed") { refuseTopology(entry, own.detail); return; }
      if (own.kind === "read" && !own.verdict.ok) {
        refuseTopology(entry, directRefusal(own)!, undefined, own.verdict.warnings);
        return;
      }
      const fence = routes.ready(peerId)!;
      const retained = own.kind === "timeout" ? prior?.proof.inventory : undefined;
      if (own.kind === "timeout" && !retained) { refuseTopology(entry, "topology-timeout"); return; }
      const inventory = own.kind === "read" ? own.inventory : retained!;
      const warnings = own.kind === "read" ? own.verdict.warnings : entry.status.warnings;
      const mapped = routes.dependencies(peerId, fence, inventory);
      if (!mapped.ok) { refuseTopology(entry, mapped.detail, mapped.dependency, warnings); return; }
      const dependencies = mapped.byPeer;
      let timeoutSource: string | undefined = own.kind === "timeout" ? peerId : undefined;
      const results = await Promise.all([...dependencies.keys()].filter(id => id !== peerId).map(async id => ({ id, ...await directFor(id) })));
      if (!live()) return;
      const hubRoute = results.find(({ read }) => read.kind === "read" && !read.verdict.ok && read.verdict.code === "box-route-to-hub");
      if (hubRoute) { refuseTopology(entry, "box-route-to-hub", hubRoute.id, warnings); return; }
      for (const { id, read } of results) {
        const detail = directRefusal(read);
        if (detail) { refuseTopology(entry, detail, id, warnings); return; }
        if (read.kind === "timeout") timeoutSource ??= id;
      }
      if (timeoutSource !== undefined) {
        // The entire old proof stays as-is, including its original deadline.
        // Never open a generation using cached evidence, or renew from a partial audit.
        if (!prior || entry.status.state !== "up" || !current(entry, prior.link) ||
            !sameIds(prior.proof.inventory.coreIds, inventory.coreIds) || prior.proof.routes.size !== dependencies.size ||
            [...dependencies.keys()].some(id => !prior.proof.routes.has(id))) {
          refuseTopology(entry, "topology-timeout", timeoutSource === peerId ? undefined : timeoutSource, warnings);
        } else if (await check(entry, prior.link) && live()) report(entry, {});
        return;
      }
      entry.status = { ...entry.status, warnings, topologyRefusal: null };
      if (broker.kind !== "ready" || prior && prior.link.hubBrokerInstanceId !== broker.instanceId) {
        retireBroker(entry, broker);
        return;
      }
      const proved = new Map<string, ProvedRoute>([[peerId, { fence, revision: ownRevision }]]);
      for (const { id, revision } of results) proved.set(id, { fence: dependencies.get(id)!, revision });
      const proof: TopologyProof = { expiresAt: startedAt + TOPOLOGY_RECHECK_MS, hubCoreIds, routes: proved, inventory };
      function admissible(): boolean {
        if (!live()) return false;
        if (ports.now() >= proof.expiresAt) { refuseTopology(entry, "proof-expired", undefined, warnings); return false; }
        for (const [id, route] of proof.routes) {
          const refused = topology.refusals.get(id);
          if (refused && refused.revision > route.revision) {
            refuseTopology(entry, refused.detail, id === peerId ? undefined : id, warnings);
            return false;
          }
        }
        return true;
      }
      if (!admissible()) return;
      const pinned = await capture(() => ports.pin(entry.peer, signal, fence));
      if (!admissible()) return;
      if (!pinned.ok) { retirePin(entry, "identity", pinned.error); return; }
      const pin = pinned.value;
      if (pin.coreId !== fence.coreId || !sameIntercomRoute(pin.handle, entry.peer)) {
        refuseTopology(entry, "route-changed", undefined, warnings);
        return;
      }
      if (prior) {
        if (!await check(entry, prior.link) || !admissible()) return;
        prior.proof = proof;
        report(entry, { warnings, topologyRefusal: null });
        return;
      }
      const generation = randomUUID();
      const probe = await capture(() => ports.probe(pin, generation, signal));
      if (!admissible()) return;
      if (!probe.ok || !probe.value.ok) {
        retire(entry, { stage: "probe", failure: "probe-refused" }, { failure: probe.ok && !probe.value.ok ? probe.value.code : "unreachable", warnings });
        return;
      }
      const [rechecked, liveBroker] = await Promise.all([capture(() => ports.checkPin(pin, signal, fence)), localBroker(signal)]);
      if (!admissible()) return;
      if (!rechecked.ok) { retirePin(entry, "probe", rechecked.error); return; }
      if (liveBroker.kind !== "ready" || liveBroker.instanceId !== broker.instanceId) { retireBroker(entry, liveBroker); return; }
      start(entry, { peer: entry.peer, pin, generation, brokerInstanceId: probe.value.brokerInstanceId, hubBrokerInstanceId: broker.instanceId }, proof);
    }
    for (const entry of snapshot) {
      expire(entry, ports.now());
      if (entry.attempt) refence(entry, entry.attempt.proof);
      if (audits.has(entry)) continue;
      const run = audit(entry).finally(() => {
        entry.retryAt = Math.max(entry.retryAt, ports.now() + RETRY_MS);
        audits.delete(entry);
      });
      audits.set(entry, run);
      void run.catch(() => { /* An incomplete audit cannot open a link. */ });
    }
  }
  async function refresh(): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    const next = readPeers();
    if (!sameCohort(next)) {
      for (const entry of cohort) retire(entry, { stage: "lifecycle", failure: "enrollment-changed" }, { failure: "changed" });
      cohort = next.map(peer => ({ peer: { ...peer }, retryAt: 0,
        status: { state: "connecting", failure: null, topologyRefusal: null, warnings: [] } }));
    }
    const now = ports.now();
    for (const entry of cohort) expire(entry, now);
    if (!preparing && cohort.some(entry => !audits.has(entry) && now >= entry.retryAt &&
      (!entry.attempt || now >= entry.attempt.proof.expiresAt - RECHECK_LEAD_MS))) {
      preparing = prepareAudit(cohort, now).finally(() => { preparing = null; });
    }
    await preparing;
    await Promise.all(audits.values());
  }
  return {
    currentLink(machineId) {
      const entry = cohort.find(candidate => candidate.peer.machineId === machineId);
      const link = entry?.attempt?.link;
      return link && entry.status.state === "up" && current(entry, link) ? link : null;
    },
    retireLink(link) {
      const entry = cohort.find(candidate => candidate.attempt?.link === link);
      if (entry) {
        entry.retryAt = ports.now();
        retire(entry, { stage: "lifecycle", failure: "generation-retired" }, { failure: "changed" });
      }
    },
    async checkCurrent(link) {
      const entry = cohort.find(candidate => candidate.peer.machineId === link.peer.machineId);
      return !!entry && entry.status.state === "up" && check(entry, link);
    },
    refresh,
    async stop() {
      lifetime.abort();
      for (const entry of cohort) retire(entry, { stage: "lifecycle", failure: "relay-stopping" }, { failure: "relay-stopping" });
      await Promise.allSettled([...workers, ...audits.values(), ...(preparing ? [preparing] : [])]);
    },
  };
}

const MAX_LINK_TRANSITIONS = 128;
const LINK_TRANSITION_BYTES = 64 * 1024;

/** One hub writer publishes a bounded history independently of link admission. */
function linkTransitionHistory(root: string) {
  const file = join(root, "roam", "intercom-link-transitions.json");
  let records: unknown[] | undefined;
  let queued: (LinkTransition & { observedAtMs: number })[] = [];
  let writing: Promise<void> | null = null;
  function publish(): void {
    if (writing) return;
    writing = (async () => {
      if (!records) {
        const prior = await readPrivateJson(file, undefined, LINK_TRANSITION_BYTES).catch(() => null);
        records = prior && typeof prior === "object" && "version" in prior && prior.version === 1 &&
          "records" in prior && Array.isArray(prior.records) ? prior.records.slice(-MAX_LINK_TRANSITIONS) : [];
      }
      while (queued.length) {
        records = [...records, ...queued].slice(-MAX_LINK_TRANSITIONS);
        queued = [];
        await writePrivateJson(file, { version: 1, records }, undefined, LINK_TRANSITION_BYTES).catch(() => {});
      }
    })().finally(() => { writing = null; if (queued.length) publish(); });
  }
  return {
    record(event: LinkTransition) {
      // Wall time labels the event for diagnosis. It is not read by the manager.
      queued.push({ ...event, observedAtMs: Date.now() });
      if (queued.length > MAX_LINK_TRANSITIONS) queued.shift();
      publish();
    },
    async drain() { while (writing) await writing; },
  };
}


export function startManagedIntercomLinks(root: string, hubId: string, localClock: Clock,
  dispatch?: (origin: PolledOrigin, operation: LinkOperation, signal: AbortSignal) => Promise<LinkResult>): ManagedIntercomLinks {
  const readConfig = () => {
    const config = readLocalIdentity(root);
    if (config.role !== "hub" || config.machineId !== hubId || config.hubMachineId !== hubId) throw new Error("Hub identity changed");
    return config;
  };
  readConfig();
  const readPeers = () => { try { return readManagedIntercomRoutes(root, readConfig()); } catch { return []; } };
  const connection = localHerdrConnection(root);
  const ports = createIntercomLinkTransport({ ...connection, get enrolled() { return readPeers(); } });
  const history = linkTransitionHistory(root);
  const service = createManagedIntercomLinks({ hubId, now: () => performance.now(), readPeers,
    readHubCoreIds: signal => readIntercomHubCoreIds(connection, signal), readRoutes: ports.readRoutes,
    pin: ports.pin, checkPin: ports.checkPin, readBoxMachines: ports.readBoxMachines,
    async localBroker(signal) {
      const { agentDir } = readV0Routes(root, readConfig());
      const ready = await requestLinkBroker(agentDir, { kind: "ready" }, signal);
      if (ready.kind === "ready") return { kind: "ready", instanceId: ready.brokerInstanceId };
      if (ready.kind === "refused" && ready.code === "unsupported") return { kind: "unsupported" };
      return { kind: "unreachable" };
    },
    probe: (pin, generation, signal) => probeLink(ports.transport, pin.handle, hubId, generation, signal),
    poll: (link, hooks) => runNegotiatedRelayPoll({ context: { machineId: link.peer.machineId, generation: link.generation },
      hubId, brokerInstanceId: link.brokerInstanceId, peer: link.pin.handle, transport: ports.transport, ...hooks,
      async forward(origin, operation, signal) {
        if (dispatch) return dispatch(origin, operation, signal);
        // Forwarding is added by the receiving hub. Do not select the legacy dispatcher.
        const kind = operation.kind === "lookup" || operation.kind === "roster" ? operation.kind : "deliver";
        return submissionFailure(hubId, origin.generation, operation.operationId, kind,
          operation.kind === "deliver" ? operation.message.id : null, "unsupported");
      },
    }),
    observe: (peer, view) => writeManagedLinkObservation(root, peer, view, Date.now()),
    transition: history.record,
  });
  let cancel: () => void, stopped = false;
  const tick = () => {
    if (stopped) return;
    void service.refresh().catch(() => { /* An incomplete audit cannot open a link. */ });
    cancel = localClock.later(1000, tick);
  };
  tick();
  return { ...service, exec: ports.transport.exec, async stop() {
    stopped = true; cancel(); await service.stop(); await history.drain();
  } };
}
