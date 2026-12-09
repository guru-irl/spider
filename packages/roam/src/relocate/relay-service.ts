import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { submissionFailure } from "@spider/intercom/broker/relay-links";
import type { LinkGeneration, LinkOperation, LinkResult } from "@spider/intercom/roam-link";
import { checkLinkTopology, TOPOLOGY_RECHECK_MS, type TopologyVerdict } from "./intercom-topology";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { invokeCli } from "@spider/herdr/client/hc";
import { object, parseCore } from "@spider/herdr/client/parse";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { readManagedLinkObservation, writeManagedLinkObservation, writeRelayObservation, type ManagedLinkStatus } from "@spider/intercom/broker/relay-observations";
import { RELAY_POLL_CALL_MS, type RelayPeer } from "@spider/intercom/relay-protocol";
import { DEFAULT_LIMITS, type Clock, type Peer, type Transport } from "../contracts";
import { readLocalIdentity } from "../runtime";
import { createIntercomLinkTransport, createTransport, readIntercomHubCoreIds, type IntercomRoutePin } from "../transport";
import { createV0RelayForwarder } from "./intercom";
import { isV0Alias, readManagedIntercomRoutes, readV0Routes, sameIntercomRoute } from "./intercom-routes";
import { localHerdrConnection } from "./local";
import { observeV0HerdrRoutes, probeLink, runNegotiatedRelayPoll, runRelayPollLoop, type PolledOrigin, type ProbeOutcome } from "./relay-poll";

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

export interface ManagedIntercomPorts {
  hubId: string;
  now(): number;
  readPeers(): readonly Peer[];
  readHubCoreIds(signal: AbortSignal): Promise<ReadonlySet<string>>;
  pin(peer: Peer, signal: AbortSignal): Promise<IntercomRoutePin>;
  checkPin(pin: IntercomRoutePin, signal: AbortSignal): Promise<boolean>;
  readBoxMachines(pin: IntercomRoutePin, signal: AbortSignal): Promise<unknown>;
  localBroker(signal: AbortSignal): Promise<LocalBrokerStatus>;
  probe(pin: IntercomRoutePin, generation: LinkGeneration, signal: AbortSignal): Promise<ProbeOutcome>;
  poll(link: NegotiatedLink, ports: { signal: AbortSignal; checkCurrent(): Promise<boolean>; onReady(): void }): Promise<string>;
  observe(peer: Peer, status: ManagedLinkStatus): void;
}
export interface ManagedIntercomLinks {
  currentLink(machineId: string): NegotiatedLink | null;
  checkCurrent(link: NegotiatedLink): Promise<boolean>;
  refresh(): Promise<void>;
  retireLink?(link: NegotiatedLink): void;
  exec?: Transport["exec"];
  stop(): Promise<void>;
}
interface ManagedPeer {
  peer: Peer;
  status: ManagedLinkStatus;
  checkedUntil: number;
  retryAt: number;
  attempt?: { link: NegotiatedLink; stop: AbortController };
}
const RETRY_MS = 5000;
const RECHECK_LEAD_MS = 60 * 60 * 1000;

/** Each cohort audit checks direct refusals before permitting any one-hop route. */
export function createManagedIntercomLinks(ports: ManagedIntercomPorts): ManagedIntercomLinks {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let cohort: ManagedPeer[] = [];
  const lastTopology = new Map<string, { coreId: string; verdict: TopologyVerdict }>();
  let refreshing: Promise<void> | null = null;
  const workers = new Set<Promise<void>>();
  const safely = async <T>(run: () => Promise<T>): Promise<T | null> => { try { return await run(); } catch { return null; } };
  function readPeers(): readonly Peer[] { try { return ports.readPeers(); } catch { return []; } }
  function sameCohort(peers: readonly Peer[]): boolean {
    return peers.length === cohort.length && cohort.every(({ peer }) => peers.some(candidate => sameIntercomRoute(peer, candidate)));
  }
  function report(entry: ManagedPeer, patch: Partial<ManagedLinkStatus>) {
    entry.status = { ...entry.status, ...patch };
    ports.observe(entry.peer, entry.status);
  }
  function retire(entry: ManagedPeer, failure: string | null, topologyRefusal = entry.status.topologyRefusal): void {
    const attempt = entry.attempt;
    entry.attempt = undefined;
    attempt?.stop.abort();
    report(entry, { state: "down", failure, topologyRefusal });
  }
  function current(entry: ManagedPeer, link: NegotiatedLink): boolean {
    return !signal.aborted && entry.attempt?.link === link && ports.now() < entry.checkedUntil && sameCohort(readPeers());
  }
  async function localBroker(active: AbortSignal): Promise<LocalBrokerStatus> {
    try { return await ports.localBroker(active); }
    catch { return { kind: "unreachable" }; }
  }
  function localBrokerFailure(broker: LocalBrokerStatus): string {
    return broker.kind === "unsupported" ? "upgrade-required" : broker.kind === "unreachable" ? "unreachable" : "changed";
  }
  async function check(entry: ManagedPeer, link: NegotiatedLink): Promise<boolean> {
    if (!current(entry, link)) return false;
    const active = entry.attempt!.stop.signal;
    const [pin, broker] = await Promise.all([
      safely(() => ports.checkPin(link.pin, active)), localBroker(active),
    ]);
    if (!current(entry, link)) return false;
    if (pin && broker.kind === "ready" && broker.instanceId === link.hubBrokerInstanceId) return true;
    entry.retryAt = ports.now();
    retire(entry, localBrokerFailure(broker));
    return false;
  }
  function start(entry: ManagedPeer, link: NegotiatedLink): void {
    const stop = new AbortController(), attempt = { link, stop };
    entry.attempt = attempt;
    report(entry, { state: "connecting", failure: null });
    const worker = (async () => {
      const failure = await safely(() => ports.poll(link, { signal: stop.signal, checkCurrent: () => check(entry, link),
        onReady() { if (current(entry, link)) report(entry, { state: "up", failure: null }); } }));
      if (entry.attempt === attempt) {
        entry.retryAt = ports.now() + RETRY_MS;
        retire(entry, failure ?? "unreachable");
      }
    })();
    workers.add(worker);
    void worker.then(() => workers.delete(worker));
  }
  async function audit(snapshot: readonly ManagedPeer[], startedAt: number): Promise<void> {
    const [hubIds, broker, ...pins] = await Promise.all([
      safely(() => ports.readHubCoreIds(signal)), localBroker(signal),
      ...snapshot.map(entry => safely(() => ports.pin(entry.peer, signal))),
    ]);
    const knownCores = snapshot.map((entry, index) => pins[index]?.coreId ?? lastTopology.get(entry.peer.machineId)?.coreId);
    const validCoreIds = pins.flatMap(pin => pin ? [pin.coreId] : []);
    const duplicates = new Set(validCoreIds.filter((id, index) => validCoreIds.indexOf(id) !== index));
    const verdicts = await Promise.all(snapshot.map(async (_entry, index): Promise<TopologyVerdict> => {
      const pin = pins[index];
      return checkLinkTopology({ hubCoreIds: hubIds ?? new Set(),
        otherEnrolledCoreIds: new Set(knownCores.filter((id): id is string => !!id && id !== pin?.coreId)),
        readBoxMachines: () => pin ? ports.readBoxMachines(pin, signal) : Promise.resolve(null) });
    }));
    if (signal.aborted || snapshot !== cohort || !sameCohort(readPeers())) return;
    const enrolled = new Set(snapshot.map(entry => entry.peer.machineId));
    for (const id of lastTopology.keys()) if (!enrolled.has(id)) lastTopology.delete(id);
    snapshot.forEach((entry, index) => {
      const pin = pins[index], verdict = verdicts[index], previous = lastTopology.get(entry.peer.machineId);
      if (!pin) return;
      // An unreadable inventory cannot erase positive evidence for the same core.
      if (!verdict.ok && verdict.code === "topology-unavailable" && previous?.coreId === pin.coreId &&
        !previous.verdict.ok && previous.verdict.code === "box-route-to-hub") return;
      lastTopology.set(entry.peer.machineId, { coreId: pin.coreId, verdict });
    });
    const hubRouteCores = new Set([...lastTopology.values()].flatMap(({ coreId, verdict }) =>
      !verdict.ok && verdict.code === "box-route-to-hub" ? [coreId] : []));
    await Promise.all(snapshot.map(async (entry, index) => {
      const direct = verdicts[index], pin = pins[index];
      const refusesHub = direct.warnings.some(warning => hubRouteCores.has(warning.coreId));
      const duplicateCore = !!pin && duplicates.has(pin.coreId);
      const topologyRefusal = !direct.ok && direct.code === "box-route-to-hub" || refusesHub ? "box-route-to-hub"
        : duplicateCore || !direct.ok || !pin ? "topology-unavailable" : null;
      const now = ports.now();
      entry.retryAt = now + RETRY_MS;
      if (entry.attempt && now >= entry.checkedUntil) retire(entry, null, "topology-unavailable");
      const old = entry.attempt?.link;
      const unchanged = old && pin && sameIntercomRoute(old.pin.handle, pin.handle) &&
        old.pin.coreId === pin.coreId && broker.kind === "ready" && old.hubBrokerInstanceId === broker.instanceId;
      // An inconclusive early audit does not replace a still-valid proof. A
      // conflicting route, duplicate core, or changed pin is not inconclusive.
      if (topologyRefusal === "topology-unavailable" && unchanged && !duplicateCore) return;
      entry.status = { ...entry.status, warnings: direct.warnings, topologyRefusal };
      if (topologyRefusal || !pin) { retire(entry, null, topologyRefusal); return; }
      if (broker.kind !== "ready") { retire(entry, localBrokerFailure(broker)); return; }
      entry.checkedUntil = startedAt + TOPOLOGY_RECHECK_MS;
      if (unchanged) {
        report(entry, {});
        return;
      }
      if (old) retire(entry, "changed");
      const generation = randomUUID();
      const probe = await safely(() => ports.probe(pin, generation, signal));
      if (signal.aborted || snapshot !== cohort || !sameCohort(readPeers())) return;
      if (!probe?.ok) { retire(entry, probe?.code ?? "unreachable"); return; }
      start(entry, { peer: entry.peer, pin, generation, brokerInstanceId: probe.brokerInstanceId, hubBrokerInstanceId: broker.instanceId });
    }));
  }
  function refresh(): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    const next = readPeers(), changed = !sameCohort(next);
    if (changed) {
      for (const entry of cohort) retire(entry, "changed");
      cohort = next.map(peer => ({ peer: { ...peer }, checkedUntil: 0, retryAt: 0,
        status: { state: "connecting", failure: null, topologyRefusal: null, warnings: [] } }));
    }
    const now = ports.now();
    for (const entry of cohort) if (entry.attempt && now >= entry.checkedUntil) {
      retire(entry, null, "topology-unavailable");
      entry.retryAt = now;
    }
    if (!refreshing && cohort.some(entry => now >= entry.retryAt &&
      (!entry.attempt || now >= entry.checkedUntil - RECHECK_LEAD_MS))) {
      refreshing = audit(cohort, now).finally(() => { refreshing = null; });
    }
    return refreshing ?? Promise.resolve();
  }
  return {
    currentLink(machineId) {
      const entry = cohort.find(candidate => candidate.peer.machineId === machineId);
      const link = entry?.attempt?.link;
      return link && entry.status.state === "up" && current(entry, link) ? link : null;
    },
    retireLink(link) {
      const entry = cohort.find(candidate => candidate.attempt?.link === link);
      if (entry) { entry.retryAt = ports.now(); retire(entry, "changed"); }
    },
    async checkCurrent(link) {
      const entry = cohort.find(candidate => candidate.peer.machineId === link.peer.machineId);
      return !!entry && entry.status.state === "up" && check(entry, link);
    },
    refresh,
    async stop() {
      lifetime.abort();
      for (const entry of cohort) retire(entry, "relay-stopping");
      await Promise.allSettled([...workers, ...(refreshing ? [refreshing] : [])]);
    },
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
  const service = createManagedIntercomLinks({ hubId, now: () => performance.now(), readPeers,
    readHubCoreIds: signal => readIntercomHubCoreIds(connection, signal), pin: ports.pin, checkPin: ports.checkPin, readBoxMachines: ports.readBoxMachines,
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
  });
  let cancel: () => void, stopped = false;
  const tick = () => {
    if (stopped) return;
    void service.refresh().catch(() => { /* An incomplete audit cannot open a link. */ });
    cancel = localClock.later(1000, tick);
  };
  tick();
  return { ...service, exec: ports.transport.exec, stop() { stopped = true; cancel(); return service.stop(); } };
}
