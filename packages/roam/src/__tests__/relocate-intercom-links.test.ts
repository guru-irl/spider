import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import * as child from "node:child_process";
import * as hc from "@spider/herdr/client/hc";
import * as argvClient from "@spider/herdr/client/argv-client";
import { HerdrError } from "@spider/herdr/client/parse";
import type { ManagedLinkStatus } from "@spider/intercom/broker/relay-observations";
import { createReplica } from "@spider/db-core/testutil";
import { openDb } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import { INTERCOM_LINK_FEATURE } from "@spider/intercom/roam-link";
import { DEFAULT_LIMITS, disabledIntercom, type Peer, type RoamConfig } from "../contracts";
import { localRelayDiagnostics } from "../local-diagnostics";
import { startV0Hub } from "../relocate/runtime";
import { readManagedIntercomRoutes } from "../relocate/intercom-routes";
import { readLocalIdentity } from "../runtime";
import { openJournal } from "../journal";
import { revokeMachine } from "../revocation";
import { createManagedIntercomLinks, type ManagedIntercomPorts } from "../relocate/relay-service";
import { probeLink } from "../relocate/relay-poll";
import { createIntercomLinkTransport, readIntercomHubCoreIds, type IntercomRouteObservation } from "../transport";
import { deferred } from "./relocate-fakes";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof child>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const hubId = "11111111-1111-4111-8111-111111111111";
const peer = (name: string): Peer => ({ machineId: name, alias: `${name}.invalid`, node: "/node", pi: "/pi", cli: "/spider", core: "/hc",
  globalRoot: "/box", agentDir: "/agent" });
const a = peer("alpha"), b = peer("beta"), c = peer("gamma"), d = peer("delta");
const broker = (id: string) => `broker-${id}`;
const hour = 60 * 60 * 1000;
const timeout = () => new HerdrError("cli-timeout", "fixture deadline");
const identityTimeout = () => new HerdrError("identity-command-timeout", "fixture identity deadline");

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fixture(peers: Peer[] = [a, b]) {
  const inventory = new Map<string, unknown>();
  const old = new Set<string>();
  const pinErrors = new Map<string, HerdrError>();
  const unknownRoutes = new Set<string>(), disconnectedRoutes = new Set<string>();
  const calls: string[] = [];
  const observations: unknown[] = [];
  const statuses = new Map<string, ManagedLinkStatus>();
  const transitions: unknown[] = [];
  const nextDown = new Map<string, () => void>();
  const polls = new Map<string, (code: string) => void>();
  let now = 0, publication = peers, localSupported = true;
  const actualCores = new Map<string, string>(), namespaces = new Map<string, string>();
  const hubCores = new Set(["hub-default", "hub-other-namespace", "hub-stopped"]);
  const coreId = (id: string) => actualCores.get(id) ?? `core-${id}`;
  const linkPorts: ManagedIntercomPorts & { transition(event: unknown): void } = {
    hubId, now: () => now,
    readPeers: () => publication,
    async readHubCoreIds() { return new Set(hubCores); },
    async readRoutes(peers) {
      return new Map(peers.map(({ machineId }): [string, IntercomRouteObservation] => {
        if (unknownRoutes.has(machineId)) return [machineId, { kind: "unavailable", code: "machine-not-found", coreIds: [], complete: false }];
        if (disconnectedRoutes.has(machineId)) return [machineId, { kind: "unavailable", code: "machine-disconnected",
          coreIds: [coreId(machineId)], complete: true }];
        return [machineId, { kind: "connected", fence: { localCoreId: "hub-default", coreId: coreId(machineId),
          namespace: namespaces.get(machineId) ?? "default" } }];
      }));
    },
    async pin(peer, _signal, fence) {
      const denied = pinErrors.get(peer.machineId);
      if (denied) throw denied;
      if (fence.coreId !== coreId(peer.machineId) || fence.namespace !== (namespaces.get(peer.machineId) ?? "default"))
        throw new HerdrError("core-changed", "fixture route changed");
      return { handle: { ...peer }, coreId: fence.coreId };
    },
    async readBoxMachines(peer) {
      const value = inventory.get(peer.machineId) ?? { machines: [] };
      if (value instanceof HerdrError && value.code === "cli-timeout") return { kind: "timeout" };
      if (value instanceof Error) throw value;
      return { kind: "inventory", bytes: Buffer.from(JSON.stringify(value)) };
    },
    async checkPin(pin, _signal, fence) {
      const id = pin.handle.machineId;
      if (disconnectedRoutes.has(id)) throw new HerdrError("machine-disconnected", "fixture route disconnected");
      if (unknownRoutes.has(id)) throw new HerdrError("machine-not-found", "fixture route missing");
      if (pin.coreId !== coreId(id) || fence.namespace !== (namespaces.get(id) ?? "default"))
        throw new HerdrError("core-changed", "fixture route changed");
    },
    async localBroker() { return localSupported ? { kind: "ready", instanceId: broker("hub") } : { kind: "unsupported" }; },
    async probe(pin) {
      const id = pin.handle.machineId;
      calls.push(`probe ${id}`);
      if (old.has(id)) return { ok: false, code: "upgrade-required" };
      return { ok: true, brokerInstanceId: broker(id) };
    },
    async poll(link, { signal, onReady }) {
      calls.push(`poll ${link.peer.machineId}`);
      onReady();
      return new Promise(resolve => {
        polls.set(link.peer.machineId, resolve);
        signal.addEventListener("abort", () => resolve("relay-stopping"), { once: true });
      });
    },
    observe(peer, status) {
      observations.push({ id: peer.machineId, ...status });
      statuses.set(peer.machineId, status);
      if (status.state === "down") { nextDown.get(peer.machineId)?.(); nextDown.delete(peer.machineId); }
    },
    transition(event) { transitions.push(event); },
  };
  const service = createManagedIntercomLinks(linkPorts);
  return { service, calls, observations, inventory, old, polls, linkPorts, statuses, transitions, pinErrors, hubCores,
    unknownRoutes, disconnectedRoutes, namespaces, actualCores,
    nextDown: (peerId: string) => { const event = deferred(); nextDown.set(peerId, event.resolve); return event.promise; },
    advance: (ms: number) => { now += ms; },
    setPeers: (p: Peer[]) => { publication = p; }, useUnsupportedLocalBroker: () => { localSupported = false; } };
}

it("one new box and one old box negotiate independently", async () => {
  const f = fixture();
  f.old.add(b.machineId);
  try {
    await f.service.refresh();
    expect(f.calls.filter(call => call.endsWith(b.machineId))).toEqual(["probe beta"]);
    expect(f.service.currentLink(a.machineId)).toMatchObject({ generation: expect.any(String), brokerInstanceId: broker(a.machineId) });
    expect(f.service.currentLink(b.machineId)).toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: b.machineId, failure: "upgrade-required" }));
  } finally { await f.service.stop(); }
});

it("keeps an unrelated link up when another identity pin times out", async () => {
  const f = fixture([a, b, c]);
  f.inventory.set(a.machineId, { machines: [{ id: "outside-enrollment" }] });
  try {
    await f.service.refresh();
    const active = f.service.currentLink(a.machineId);
    expect(active).not.toBeNull();
    f.pinErrors.set(b.machineId, identityTimeout());
    f.old.add(c.machineId);
    f.advance(23 * hour);
    await f.service.refresh();
    expect(f.statuses.get(b.machineId)?.state).toBe("down");
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "up", topologyRefusal: null });
    expect(f.service.currentLink(a.machineId)).toBe(active);
    expect(f.calls.filter(call => call === `probe ${a.machineId}`)).toHaveLength(1);
  } finally { await f.service.stop(); }
});

it("admits a healthy probe while an unrelated identity read is still held", async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture();
  const pin = f.linkPorts.pin, entered = deferred(), release = deferred();
  f.linkPorts.pin = async (...args) => {
    if (args[0].machineId === b.machineId) {
      entered.resolve();
      await release.promise;
      throw identityTimeout();
    }
    return pin(...args);
  };
  const audit = f.service.refresh();
  let retry: Promise<void> | undefined, stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    release.resolve();
    try { await Promise.allSettled([audit, ...(retry ? [retry] : [])]); }
    finally { await f.service.stop(); }
  })();
  onTestFinished(stop);
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.statuses.get(a.machineId)?.state).toBe("up");
    expect(f.calls).toContain(`probe ${a.machineId}`);
    const first = f.service.currentLink(a.machineId);
    expect(first).not.toBeNull();

    const down = f.nextDown(a.machineId);
    f.polls.get(a.machineId)!("unreachable");
    await down;
    f.advance(5000);
    retry = f.service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.statuses.get(a.machineId)?.state).toBe("up");
    expect(f.service.currentLink(a.machineId)?.generation).not.toBe(first?.generation);
  } finally { await stop(); }
});

it("admits the target when its neighbor's identity pin times out but the neighbor's inventory is clear", async () => {
  const f = fixture();
  f.pinErrors.set(b.machineId, identityTimeout());
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "up", topologyRefusal: null,
      warnings: [{ code: "box-route-to-box", coreId: "core-beta" }] });
    expect(f.service.currentLink(b.machineId)).toBeNull();
    expect(f.calls.filter(call => call.startsWith("probe "))).toEqual([`probe ${a.machineId}`]);
  } finally { await f.service.stop(); }
});

it.each([
  { name: "unreadable", inventory: timeout(), refusal: "topology-unavailable" },
  { name: "hub-routed", inventory: { machines: [{ id: "hub-stopped", state: "disconnected" }] }, refusal: "box-route-to-hub" },
])("a $name neighbor blocks only targets that route to it, even if its identity pin would time out", async ({ inventory, refusal }) => {
  const f = fixture([a, b, c]);
  f.pinErrors.set(b.machineId, identityTimeout());
  f.inventory.set(b.machineId, inventory);
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta", state: "disconnected" }] });
  try {
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "down", topologyRefusal: refusal,
      warnings: [{ code: "box-route-to-box", coreId: "core-beta" }] });
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.statuses.get(c.machineId)).toMatchObject({ state: "up", topologyRefusal: null });
    expect(f.calls.filter(call => call.startsWith("probe "))).toEqual([`probe ${c.machineId}`]);
  } finally { await f.service.stop(); }
});

it("a newer dependency refusal prevents an admission that is still pinning", async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture([a, b, c]);
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  f.old.add(c.machineId);
  const pin = f.linkPorts.pin, entered = deferred(), release = deferred();
  f.linkPorts.pin = async (...args) => {
    if (args[0].machineId === a.machineId) { entered.resolve(); await release.promise; }
    return pin(...args);
  };
  const retryDue = f.nextDown(c.machineId);
  const first = f.service.refresh();
  let second: Promise<void> | undefined, stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    release.resolve();
    try { await Promise.allSettled([first, ...(second ? [second] : [])]); }
    finally { await f.service.stop(); }
  })();
  onTestFinished(stop);
  try {
    await Promise.all([entered.promise, retryDue]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.statuses.get(b.machineId)?.state).toBe("up");
    const bDown = f.nextDown(b.machineId);
    f.inventory.set(b.machineId, { machines: [{ id: "hub-other-namespace" }] });
    f.old.delete(c.machineId);
    f.advance(5000);
    second = f.service.refresh();
    await bDown;
    release.resolve();
    await Promise.all([first, second]);
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "down", topologyRefusal: "box-route-to-hub" });
    expect(f.calls).not.toContain(`probe ${a.machineId}`);
    expect(f.statuses.get(c.machineId)?.state).toBe("up");
  } finally { await stop(); }
});

it("refuses an unclassified edge when some enrolled route IDs are missing", async () => {
  const f = fixture([a, b, c]);
  f.unknownRoutes.add(b.machineId);
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "down", topologyRefusal: "topology-unavailable" });
    expect(f.statuses.get(c.machineId)?.state).toBe("up");
    expect(f.calls.filter(call => call.startsWith("probe "))).toEqual([`probe ${c.machineId}`]);
  } finally { await f.service.stop(); }
});

it("does not mistake a known disconnected route for an unrelated edge", async () => {
  const f = fixture([a, b, c]);
  f.disconnectedRoutes.add(b.machineId);
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "down", topologyRefusal: "topology-unavailable",
      warnings: [{ code: "box-route-to-box", coreId: "core-beta" }] });
    expect(f.statuses.get(c.machineId)?.state).toBe("up");
    expect(f.calls.filter(call => call.startsWith("probe "))).toEqual([`probe ${c.machineId}`]);
  } finally { await f.service.stop(); }
});

it("refuses an ambiguous core mapping without blocking a target that does not use it", async () => {
  const f = fixture([a, b, c, d]);
  f.actualCores.set(a.machineId, "core-beta");
  f.inventory.set(d.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    for (const peer of [a, b, d]) {
      expect(f.service.currentLink(peer.machineId)).toBeNull();
      expect(f.statuses.get(peer.machineId)).toMatchObject({ state: "down", topologyRefusal: "topology-unavailable" });
    }
    expect(f.statuses.get(c.machineId)?.state).toBe("up");
    expect(f.calls.filter(call => call.startsWith("probe "))).toEqual([`probe ${c.machineId}`]);
  } finally { await f.service.stop(); }
});

it("reports a failed local broker check as unreachable", async () => {
  const f = fixture([a]);
  const broker = f.linkPorts.localBroker;
  try {
    f.linkPorts.localBroker = async () => { throw new Error("broker has stopped"); };
    await f.service.refresh();
    expect(f.observations.at(-1)).toMatchObject({ failure: "unreachable" });
    f.linkPorts.localBroker = broker;
    f.advance(5000);
    await f.service.refresh();
    const link = f.service.currentLink(a.machineId)!;
    expect(link).not.toBeNull();
    f.linkPorts.localBroker = async () => { throw new Error("broker has stopped"); };
    expect(await f.service.checkCurrent(link)).toBe(false);
    expect(f.observations.at(-1)).toMatchObject({ failure: "unreachable" });
  } finally { await f.service.stop(); }
});

it("does not start any box poll if the local broker has not upgraded", async () => {
  const f = fixture();
  f.useUnsupportedLocalBroker();
  try {
    await f.service.refresh();
    expect(f.calls).toEqual([]);
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: a.machineId, failure: "upgrade-required" }));
  } finally { await f.service.stop(); }
});

it("refuses direct and one-hop routes to any hub namespace, retaining the box warning", async () => {
  const f = fixture([a, b, c]);
  f.inventory.set(a.machineId, { machines: [{ id: "hub-other-namespace", state: "disconnected" }] });
  f.inventory.set(b.machineId, { machines: [{ id: "core-alpha" }] });
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.service.currentLink(b.machineId)).toBeNull();
    expect(f.service.currentLink(c.machineId)).not.toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: b.machineId, topologyRefusal: "box-route-to-hub",
      warnings: [{ code: "box-route-to-box", coreId: "core-alpha" }] }));
    expect(f.calls).toEqual(["probe gamma", "poll gamma"]);
  } finally { await f.service.stop(); }
});

it("rejects an active generation on pin change and drops a revoked route without waiting for a poll result", async () => {
  const f = fixture();
  try {
    await f.service.refresh();
    const active = f.service.currentLink(a.machineId)!;
    f.actualCores.set(a.machineId, "new-core");
    expect(await f.service.checkCurrent(active)).toBe(false);
    expect(f.service.currentLink(a.machineId)).toBeNull();
    f.setPeers([b]);
    await f.service.refresh();
    expect(await f.service.checkCurrent(active)).toBe(false);
    expect(f.service.currentLink(a.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("audits before the daily deadline and renews the same healthy generation", async () => {
  const f = fixture([a]);
  try {
    await f.service.refresh();
    const link = f.service.currentLink(a.machineId);
    expect(link).not.toBeNull();
    f.advance(23 * hour);
    await f.service.refresh();
    f.advance(hour);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(link);
    expect(f.calls).toEqual([`probe ${a.machineId}`, `poll ${a.machineId}`]);
  } finally { await f.service.stop(); }
});

it("retains exactly the existing proof after a neighbor topology timeout", async () => {
  const f = fixture();
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    const active = f.service.currentLink(a.machineId)!;
    expect(active).not.toBeNull();
    f.inventory.set(b.machineId, timeout());
    f.pinErrors.set(b.machineId, identityTimeout());
    f.advance(23 * hour);
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)?.state).toBe("up");
    expect(f.service.currentLink(a.machineId)).toBe(active);
    f.advance(hour - 1);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(active);
    f.advance(1);
    expect(f.service.currentLink(a.machineId)).toBeNull();
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "down", topologyRefusal: "topology-unavailable" });
    expect(f.calls.filter(call => call === `probe ${a.machineId}`)).toHaveLength(1);
  } finally { await f.service.stop(); }
});

it.each(["core", "namespace", "hub-ID set", "ambiguous mapping", "malformed inventory"])(
  "does not keep a proof across a changed %s", async changed => {
    const f = fixture([a, b, c]);
    f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
    try {
      await f.service.refresh();
      expect(f.service.currentLink(a.machineId)).not.toBeNull();
      f.inventory.set(b.machineId, timeout());
      switch (changed) {
        case "core":
          f.actualCores.set(b.machineId, "replacement-core");
          f.inventory.set(a.machineId, { machines: [{ id: "replacement-core" }] });
          break;
        case "namespace": f.namespaces.set(b.machineId, "replacement"); break;
        case "hub-ID set": f.hubCores.add("new-local-core"); break;
        case "ambiguous mapping": f.actualCores.set(c.machineId, "core-beta"); break;
        case "malformed inventory": f.inventory.set(b.machineId, { machines: [{}] }); break;
      }
      f.advance(23 * hour);
      await f.service.refresh();
      expect(f.service.currentLink(a.machineId)).toBeNull();
      expect(f.statuses.get(a.machineId)).toMatchObject({ state: "down", topologyRefusal: "topology-unavailable" });
      expect(f.calls.filter(call => call === `probe ${a.machineId}`)).toHaveLength(1);
    } finally { await f.service.stop(); }
  });

it("does not reuse a timed-out proof to open a new generation after a poll ends", async () => {
  const f = fixture();
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    f.inventory.set(b.machineId, timeout());
    const down = f.nextDown(a.machineId);
    f.polls.get(a.machineId)!("unreachable");
    await down;
    expect(f.statuses.get(a.machineId)?.state).toBe("down");
    f.advance(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.calls.filter(call => call === `probe ${a.machineId}`)).toHaveLength(1);
    f.inventory.delete(b.machineId);
    f.advance(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    expect(f.calls.filter(call => call === `probe ${a.machineId}`)).toHaveLength(2);
  } finally { await f.service.stop(); }
});

it("records identity timeout and its generation when an established pin fails", async () => {
  const f = fixture([a]);
  try {
    await f.service.refresh();
    const active = f.service.currentLink(a.machineId)!;
    expect(active).not.toBeNull();
    f.pinErrors.set(a.machineId, identityTimeout());
    f.advance(23 * hour);
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)?.state).toBe("down");
    expect(f.transitions).toContainEqual(expect.objectContaining({ event: "start", peerId: a.machineId, generation: active.generation }));
    expect(f.transitions).toContainEqual(expect.objectContaining({ event: "end", peerId: a.machineId, generation: active.generation,
      stage: "identity", failure: "identity-command-timeout" }));
  } finally { await f.service.stop(); }
});

it("records which dependency's topology ended a generation", async () => {
  const f = fixture();
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    const active = f.service.currentLink(a.machineId)!;
    expect(active).not.toBeNull();
    f.inventory.set(b.machineId, { machines: [{ id: "hub-other-namespace" }] });
    f.advance(23 * hour);
    await f.service.refresh();
    expect(f.statuses.get(a.machineId)).toMatchObject({ state: "down", topologyRefusal: "box-route-to-hub" });
    expect(f.transitions).toContainEqual(expect.objectContaining({ event: "end", peerId: a.machineId, generation: active.generation,
      stage: "topology", failure: "topology-refusal", dependency: b.machineId }));
  } finally { await f.service.stop(); }
});

it("accepts only a correlated read-only probe with both running capabilities", async () => {
  const argv: string[][] = [];
  const transport = { async exec(_peer: Peer, args: readonly string[], options: { stdin?: Buffer }) {
    argv.push([...args]);
    const { generation, operationId } = JSON.parse(options.stdin!.toString());
    return Buffer.from(`${JSON.stringify({ kind: "probe-ready", generation, operationId, machineId: a.machineId,
      helperFeature: INTERCOM_LINK_FEATURE, brokerFeature: "old", brokerInstanceId: broker(a.machineId) })}\n`);
  } };
  expect(await probeLink(transport, a, hubId, "gen", new AbortController().signal)).toEqual({ ok: false, code: "upgrade-required" });
  expect(argv).toEqual([["roam", "agent", "--v0", "intercom-link", "probe", hubId]]);
});


it("collects selected, custom-socket and stopped hub namespaces without starting cores", async () => {
  const home = mkdtempSync(join(testTmpDir(), "hcores-"));
  const selected = join(home, "default.sock"), custom = join(home, "other.sock");
  const env = { HOME: home, HC_SOCKET: selected };
  const args: unknown[] = [];
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv, scoped) => {
    args.push([argv, scoped.HC_SOCKET]);
    return { version: "0.1.16", core: { id: scoped.HC_SOCKET === selected ? "main-core" : "custom-core" } };
  });
  try {
    const state = join(home, ".local", "state", "herdr-core", "stopped");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, "core.json"), '{"id":"stopped-core"}', { mode: 0o600 });
    expect(await readIntercomHubCoreIds({ binary: "/hc", env }, new AbortController().signal, async () => [custom])).toEqual(
      new Set(["main-core", "custom-core", "stopped-core"]));
    expect(args).toEqual([[["server", "status", "--json"], selected], [["server", "status", "--json"], custom]]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it.each([
  { name: "success", error: null, stdout: "", stderr: "", want: "ok" },
  { name: "no matches", error: Object.assign(new Error("no matches"), { code: 1 }), stdout: "", stderr: "", want: "ok" },
  { name: "partial output", error: Object.assign(new Error("partial"), { code: 1 }), stdout: "p100", stderr: "", want: "error" },
  { name: "diagnostic", error: Object.assign(new Error("lsof failed"), { code: 1 }), stdout: "", stderr: "error", want: "error" },
  { name: "command failure", error: Object.assign(new Error("could not execute"), { code: "ENOENT" }), stdout: "", stderr: "", want: "error" },
])("inventories exact lsof command names and handles $name", async ({ error, stdout, stderr, want }) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const home = mkdtempSync(join(testTmpDir(), "lsof-"));
  vi.spyOn(hc, "invokeCli").mockResolvedValue({ version: "0.1.16", core: { id: "selected-core" } });
  const run = vi.mocked(child.execFile).mockImplementationOnce((...args) => {
    const reply = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void;
    queueMicrotask(() => reply(error, stdout, stderr));
    return {} as child.ChildProcess;
  });
  run.mockClear();
  try {
    const cores = readIntercomHubCoreIds({ binary: "/bin/hc.custom", env: { HOME: home, HC_SOCKET: join(home, "core.sock") } },
      new AbortController().signal);
    if (want === "ok") await expect(cores).resolves.toEqual(new Set(["selected-core"]));
    else await expect(cores).rejects.toThrow(error!);
    const [binary, args] = run.mock.calls[0];
    expect(binary).toBe("/usr/sbin/lsof");
    expect(args).toEqual(["-nP", "-a", "-u", String(process.getuid?.()), "-c", "/^(herdr-core|hc|hc\\.custom)$/", "-U", "-F0n"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
    rmSync(home, { recursive: true, force: true });
  }
});

it("inventories a running core while an idle hc client has no Unix socket", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const home = mkdtempSync(join(testTmpDir(), "lsof-")), running = join(home, "running.sock");
  const server = createServer().listen(running);
  await once(server, "listening");
  // As lsof does: exit 1 when any command search item lists no file, even
  // with output for the others.
  const processes = [{ command: "herdr-core", sockets: [running] }, { command: "hc", sockets: [] }];
  vi.mocked(child.execFile).mockImplementationOnce((...args) => {
    const argv = args[1] as string[], reply = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void;
    const items = argv.flatMap((arg, index) => argv[index - 1] === "-c" ? [new RegExp(arg.slice(1, -1))] : []);
    const listed = processes.filter(({ command, sockets }) => sockets.length && items.some(item => item.test(command)));
    const missing = items.some(item => !listed.some(({ command }) => item.test(command)));
    const stdout = listed.map(({ sockets }, index) => `p${100 + index}\0${sockets.map(path => `n${path}\0`).join("")}`).join("\n");
    queueMicrotask(() => reply(missing ? Object.assign(new Error("lsof"), { code: 1 }) : null, stdout, ""));
    return {} as child.ChildProcess;
  });
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, _argv, scoped) =>
    ({ version: "0.1.16", core: { id: scoped.HC_SOCKET === running ? "running-core" : "selected-core" } }));
  try {
    await expect(readIntercomHubCoreIds({ binary: "/bin/hc", env: { HOME: home, HC_SOCKET: join(home, "core.sock") } },
      new AbortController().signal)).resolves.toEqual(new Set(["selected-core", "running-core"]));
  } finally {
    server.close();
    Object.defineProperty(process, "platform", platform);
    rmSync(home, { recursive: true, force: true });
  }
});

it("reads topology in the pinned namespace even when the identity command times out", async () => {
  const signal = new AbortController().signal;
  let remoteCore = "box-core";
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => argv[0] === "server"
    ? { version: "0.1.16", core: { id: "local-core" } }
    : { machines: [{ id: "box-core", name: a.alias, session: "box-namespace", state: "connected" }] });
  vi.spyOn(argvClient, "createArgvClient").mockReturnValue({
    async exec(_on, argv) {
      if (argv[0] === "cat") throw timeout();
      const correctNamespace = argv[1] === "HC_SESSION=box-namespace";
      return Buffer.from(JSON.stringify(argv.includes("server")
        ? { version: "0.1.16", core: { id: correctNamespace ? remoteCore : "default-core" } } : { machines: [] }));
    },
    async run() { throw new Error("unexpected launch"); },
  });
  const transport = createIntercomLinkTransport({ binary: "/hc", env: { HC_SOCKET: "/fixture.sock" }, enrolled: [a] });
  const route = (await transport.readRoutes([a], signal)).get(a.machineId);
  expect(route?.kind).toBe("connected");
  if (route?.kind !== "connected") throw new Error("fixture route unavailable");
  await expect(transport.pin(a, signal, route.fence)).rejects.toMatchObject({ code: "identity-command-timeout" });
  await expect(transport.readBoxMachines(a, signal, route.fence)).resolves.toEqual({ kind: "inventory", bytes: Buffer.from('{"machines":[]}') });
  remoteCore = "unexpected-core";
  await expect(transport.readBoxMachines(a, signal, route.fence)).rejects.toMatchObject({ code: "core-changed" });
});


it.each([
  { name: "namespace changes", namespace: "replacement", state: "connected", error: "core-changed", timedOut: false },
  { name: "route disconnects after the inventory times out", namespace: "fixture", state: "disconnected", error: "machine-disconnected", timedOut: true },
])("refuses topology evidence when the $name", async ({ namespace, state, error, timedOut }) => {
  const signal = new AbortController().signal;
  let current = { session: "fixture", state: "connected" };
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => argv[0] === "server"
    ? { version: "0.1.16", core: { id: "local-core" } }
    : { machines: [{ id: "box-core", name: a.alias, ...current }] });
  vi.spyOn(argvClient, "createArgvClient").mockReturnValue({
    async exec(_on, argv) {
      if (argv[0] === "cat") return Buffer.from(JSON.stringify({ machineId: a.machineId }));
      if (argv.includes("server")) return Buffer.from('{"version":"0.1.16","core":{"id":"box-core"}}');
      current = { session: namespace, state };
      if (timedOut) throw timeout();
      return Buffer.from('{"machines":[]}');
    },
    async run() { throw new Error("unexpected launch"); },
  });
  const transport = createIntercomLinkTransport({ binary: "/hc", env: { HC_SOCKET: "/fixture.sock" }, enrolled: [a] });
  const route = (await transport.readRoutes([a], signal)).get(a.machineId);
  expect(route?.kind).toBe("connected");
  if (route?.kind !== "connected") throw new Error("fixture route unavailable");
  await expect(transport.readBoxMachines(a, signal, route.fence)).rejects.toMatchObject({ code: error });
});

const hubConfig: RoamConfig = { enabled: true, role: "hub", machineId: hubId, hubMachineId: hubId, peers: [], discoveryRoots: [],
  coreUnit: "launchd", syncMs: 10000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };

it("runs the negotiated manager only for the lifetime of the locked hub", async () => {
  const local = createReplica("global", hubId), root = mkdtempSync(join(process.cwd(), ".spider/scratch/i"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  vi.stubEnv("HC_SOCKET", join(root, "hc.sock"));
  vi.stubEnv("HC_SESSION", "hub-test");
  const service = { refresh: vi.fn(async () => {}), stop: vi.fn(async () => {}), currentLink: () => null, checkCurrent: async () => false };
  const start = vi.fn(() => service);
  try {
    const running = await startV0Hub(root, { openCore: () => ({ root, db: local.db, config: { ...hubConfig, enabled: false }, close() {} }),
      startIntercomLinks: start });
    try {
      expect(start).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledWith(root, hubId, expect.objectContaining({ later: expect.any(Function) }), expect.any(Function));
      expect(running.intercomLinks).toBe(service);
      expect(service.stop).not.toHaveBeenCalled();
    } finally { await running.stop(); }
    expect(service.stop).toHaveBeenCalledOnce();
  } finally { local.close(); rmSync(root, { recursive: true, force: true }); }
});

it("reports a failed manager start in doctor and clears the row on a successful restart", async () => {
  const local = createReplica("global", hubId), root = mkdtempSync(join(process.cwd(), ".spider/scratch/i"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  vi.stubEnv("HC_SOCKET", join(root, "hc.sock"));
  vi.stubEnv("HC_SESSION", "hub-test");
  const openCore = () => ({ root, db: local.db, config: { ...hubConfig, enabled: false }, close() {} });
  const reason = expect.stringContaining("intercom-links-unavailable");
  const row = expect.objectContaining({ severity: "warning", reason });
  try {
    const failed = await startV0Hub(root, { openCore, startIntercomLinks() { throw new Error("fixture start failure"); } });
    try {
      expect(failed.intercomLinks).toBeNull();
      expect(localRelayDiagnostics(root, hubConfig)).toContainEqual(row);
    } finally { await failed.stop(); }
    const healthy = await startV0Hub(root, { openCore, startIntercomLinks: () => ({
      refresh: async () => {}, stop: async () => {}, currentLink: () => null, checkCurrent: async () => false,
    }) });
    try { expect(localRelayDiagnostics(root, hubConfig)).not.toContainEqual(row); }
    finally { await healthy.stop(); }
  } finally { local.close(); rmSync(root, { recursive: true, force: true }); }
});

it("uses both route formats, exact enrollment and revocations rather than the legacy link list", () => {
  const root = mkdtempSync(join(testTmpDir(), "pub-link-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  const peer = { ...a, machineId: "22222222-2222-4222-8222-222222222222" };
  const config = { ...hubConfig, peers: [peer] };
  const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
  try {
    for (const dir of ["herdr", "roam", "agent"]) mkdirSync(join(root, dir), { mode: 0o700 });
    write("roam/config.json", config);
    write("roam/machine.json", { machineId: hubId });
    write("herdr/config.json", { mode: "core-only", core: { binary: "/hc", config: join(root, "core.toml") }, globalRoot: root,
      agentDirectory: join(root, "agent"), shellRc: join(root, "shell.rc"), machines: [] });
    for (const version of [1, 2]) {
      write("roam/intercom-v0.json", { version, sendTo: [peer], acceptFrom: [] });
      expect(readManagedIntercomRoutes(root, readLocalIdentity(root))).toEqual([peer]);
    }
    write("roam/config.json", { ...config, peers: [{ ...peer, cli: "/different-cli" }] });
    expect(readManagedIntercomRoutes(root, readLocalIdentity(root))).toEqual([]);
    write("roam/config.json", config);
    const file = join(root, "roam", "journal.db");
    openJournal(file);
    const db = openDb(file);
    try { revokeMachine(db, peer.machineId); } finally { db.close(); }
    expect(readManagedIntercomRoutes(root, readLocalIdentity(root))).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
