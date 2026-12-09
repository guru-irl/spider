import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import * as child from "node:child_process";
import * as hc from "@spider/herdr/client/hc";
import * as argvClient from "@spider/herdr/client/argv-client";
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
import { createIntercomLinkTransport, readIntercomHubCoreIds } from "../transport";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof child>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const hubId = "11111111-1111-4111-8111-111111111111";
const peer = (name: string): Peer => ({ machineId: name, alias: name, node: "/node", pi: "/pi", cli: "/spider", core: "/hc",
  globalRoot: "/box", agentDir: "/agent" });
const a = peer("alpha"), b = peer("beta"), c = peer("gamma");
const broker = (id: string) => `broker-${id}`;

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fixture(peers: Peer[] = [a, b]) {
  vi.useFakeTimers({ now: 0 });
  const inventory = new Map<string, unknown>();
  const old = new Set<string>();
  const calls: string[] = [];
  const observations: unknown[] = [];
  const polls = new Map<string, (code: string) => void>();
  let publication = peers, localSupported = true;
  const actualCores = new Map<string, string>();
  const linkPorts: ManagedIntercomPorts = {
    hubId, now: Date.now,
    readPeers: () => publication,
    async readHubCoreIds() { return new Set(["hub-default", "hub-other-namespace"]); },
    async pin(peer) { return { handle: { ...peer }, coreId: actualCores.get(peer.machineId) ?? `core-${peer.machineId}` }; },
    async readBoxMachines(pin) { return inventory.get(pin.handle.machineId) ?? { machines: [] }; },
    async checkPin(pin) { return pin.coreId === (actualCores.get(pin.handle.machineId) ?? `core-${pin.handle.machineId}`) ? "same" : "changed"; },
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
    observe(peer, status) { observations.push({ id: peer.machineId, ...status }); },
  };
  const service = createManagedIntercomLinks(linkPorts);
  return { service, calls, observations, inventory, old, polls, linkPorts,
    setPeers: (p: Peer[]) => { publication = p; }, useUnsupportedLocalBroker: () => { localSupported = false; }, actualCores };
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

it("keeps healthy links up with one unreachable box and an unknown core", async () => {
  const d = peer("delta"), f = fixture([a, b, c, d]);
  const pin = f.linkPorts.pin;
  f.linkPorts.pin = async (peer, signal) => {
    if (peer.machineId === b.machineId) throw new Error("unknown core");
    if (peer.machineId === c.machineId) throw new Error("offline");
    return pin(peer, signal);
  };
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }, { id: "core-gamma" }, { id: "unaccounted-core" }] });
  f.inventory.set(d.machineId, { machines: [{ id: "core-gamma" }, { id: "unaccounted-core" }] });
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    expect(f.service.currentLink(d.machineId)).not.toBeNull();
    expect(f.service.currentLink(b.machineId)).toBeNull();
    expect(f.service.currentLink(c.machineId)).toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: a.machineId, state: "up", topologyRefusal: null }));
    expect(f.observations).toContainEqual(expect.objectContaining({ id: c.machineId, state: "down", failure: "unreachable", topologyRefusal: null }));
  } finally { await f.service.stop(); }
});

it("reopens a link to a box that lists a previously safe neighbour that is now unreachable", async () => {
  const f = fixture([a, b, c]);
  const pin = f.linkPorts.pin;
  let offline = false;
  f.linkPorts.pin = async (peer, signal) => {
    if (offline && peer.machineId === b.machineId) throw new Error("offline");
    return pin(peer, signal);
  };
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    const first = f.service.currentLink(a.machineId);
    expect(first).not.toBeNull();
    offline = true;
    f.polls.get(b.machineId)!("unreachable");
    f.polls.get(a.machineId)!("unreachable");
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.service.currentLink(b.machineId)).toBeNull();
    const reopened = f.service.currentLink(a.machineId);
    expect(reopened).not.toBeNull();
    expect(reopened!.generation).not.toBe(first!.generation);
    expect(f.observations.filter(row => (row as { id: string }).id === a.machineId).at(-1))
      .toMatchObject({ state: "up", topologyRefusal: null, warnings: [{ code: "box-route-to-box", coreId: "core-beta" }] });
  } finally { await f.service.stop(); }
});

it("refuses only boxes whose pins share a core ID", async () => {
  const f = fixture([a, b, c]);
  f.actualCores.set(c.machineId, "core-beta");
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    expect(f.service.currentLink(b.machineId)).toBeNull();
    expect(f.service.currentLink(c.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("refuses active links when their pins become duplicate cores", async () => {
  const f = fixture([a, b, c]);
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    expect(f.service.currentLink(b.machineId)).not.toBeNull();
    expect(f.service.currentLink(c.machineId)).not.toBeNull();
    f.actualCores.set(c.machineId, "core-beta");
    f.polls.get(c.machineId)!("unreachable");
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    expect(f.service.currentLink(b.machineId)).toBeNull();
    expect(f.service.currentLink(c.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("remembers a neighbour's hub route while the neighbour is unreachable, then clears it on a safe verdict", async () => {
  const f = fixture([a, b, c]);
  const pin = f.linkPorts.pin;
  let offline = false;
  f.linkPorts.pin = async (peer, signal) => {
    if (offline && peer.machineId === b.machineId) throw new Error("offline");
    return pin(peer, signal);
  };
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  f.inventory.set(b.machineId, { machines: [{ id: "hub-default" }] });
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: a.machineId, topologyRefusal: "box-route-to-hub" }));
    expect(f.service.currentLink(c.machineId)).not.toBeNull();
    f.inventory.set(b.machineId, { machines: [{ name: "unknown" }] });
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.observations.filter(row => (row as { id: string }).id === a.machineId).at(-1))
      .toMatchObject({ topologyRefusal: "box-route-to-hub" });
    offline = true;
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.observations.filter(row => (row as { id: string }).id === a.machineId).at(-1))
      .toMatchObject({ topologyRefusal: "box-route-to-hub" });
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    offline = false;
    f.inventory.set(b.machineId, { machines: [] });
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    expect(f.service.currentLink(b.machineId)).not.toBeNull();
  } finally { await f.service.stop(); }
});

it.each(["verified safe", "expired"])("keeps refusing an orphaned core until its evidence is %s", async reason => {
  const f = fixture([a, b]);
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  f.inventory.set(b.machineId, { machines: [{ id: "hub-default" }] });
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    f.actualCores.set(b.machineId, "replacement");
    f.inventory.set(b.machineId, { machines: [{ name: "unknown" }] });
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    f.setPeers([a]);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    if (reason === "expired") {
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 5000);
    } else {
      f.setPeers([a, c]);
      f.actualCores.set(c.machineId, "core-beta");
    }
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
  } finally { await f.service.stop(); }
});

it("uses the last readable box routes to refuse an active link when a neighbour gains a hub route", async () => {
  const f = fixture([a, b]);
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    const read = f.linkPorts.readBoxMachines;
    f.linkPorts.readBoxMachines = async (pin, signal) => {
      if (pin.handle.machineId === a.machineId) throw new Error("inventory unavailable");
      return read(pin, signal);
    };
    f.inventory.set(b.machineId, { machines: [{ id: "hub-default" }] });
    f.polls.get(b.machineId)!("unreachable");
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: a.machineId, topologyRefusal: "box-route-to-hub" }));
  } finally { await f.service.stop(); }
});

it("uses the last hub core list to detect a loop but not to open or renew a link", async () => {
  const f = fixture([a, b]);
  try {
    await f.service.refresh();
    const healthy = f.service.currentLink(a.machineId);
    expect(healthy).not.toBeNull();
    f.linkPorts.readHubCoreIds = async () => { throw new Error("inventory unavailable"); };
    f.inventory.set(b.machineId, { machines: [{ id: "hub-default" }] });
    f.setPeers([a, b, c]);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(healthy);
    expect(f.service.currentLink(b.machineId)).toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: b.machineId, topologyRefusal: "box-route-to-hub" }));
    expect(f.service.currentLink(c.machineId)).toBeNull();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("renegotiates only the peer whose helper changed and retires a revoked route", async () => {
  const f = fixture([a, b]);
  try {
    await f.service.refresh();
    const first = f.service.currentLink(a.machineId)!, second = f.service.currentLink(b.machineId)!;
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    f.setPeers([a, { ...b, cli: "/new-helper" }]);
    expect(f.service.currentLink(a.machineId)).toBe(first);
    expect(f.service.currentLink(b.machineId)).toBeNull();
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(first);
    expect(f.service.currentLink(b.machineId)?.generation).toEqual(expect.any(String));
    expect(f.service.currentLink(b.machineId)?.generation).not.toBe(second.generation);
    f.setPeers([a]);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(first);
    expect(f.service.currentLink(b.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("keeps an established link on a transient route read error but not an unsafe publication", async () => {
  const f = fixture([a]);
  try {
    await f.service.refresh();
    const link = f.service.currentLink(a.machineId);
    expect(link).not.toBeNull();
    f.linkPorts.readPeers = () => { throw Object.assign(new Error("read interrupted"), { code: "EINTR" }); };
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(link);
    f.linkPorts.readPeers = () => { throw new Error("Unsafe intercom configuration"); };
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("does not refuse a healthy box because its pinned neighbour has an incomplete inventory", async () => {
  const f = fixture([a, b]);
  f.inventory.set(a.machineId, { machines: [{ id: "core-beta" }] });
  f.inventory.set(b.machineId, { machines: [{ name: "unknown" }] });
  try {
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).not.toBeNull();
    expect(f.service.currentLink(b.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("requires a broker to open a link but keeps the generation through a failed readiness check", async () => {
  const f = fixture([a]);
  const broker = f.linkPorts.localBroker;
  try {
    f.linkPorts.localBroker = async () => { throw new Error("broker has stopped"); };
    await f.service.refresh();
    expect(f.observations.at(-1)).toMatchObject({ failure: "unreachable" });
    f.linkPorts.localBroker = broker;
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    const link = f.service.currentLink(a.machineId)!;
    expect(link).not.toBeNull();
    f.linkPorts.localBroker = async () => { throw new Error("broker has stopped"); };
    expect(await f.service.checkCurrent(link)).toBe(true);
    expect(f.service.currentLink(a.machineId)).toBe(link);
    f.linkPorts.localBroker = async () => ({ kind: "ready", instanceId: "replacement" });
    expect(await f.service.checkCurrent(link)).toBe(false);
    expect(f.service.currentLink(a.machineId)).toBeNull();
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
    expect(f.observations.at(-1)).toMatchObject({ id: a.machineId, failure: "changed" });
    expect(f.service.currentLink(a.machineId)).toBeNull();
    f.setPeers([b]);
    await f.service.refresh();
    expect(await f.service.checkCurrent(active)).toBe(false);
    expect(f.service.currentLink(a.machineId)).toBeNull();
  } finally { await f.service.stop(); }
});

it("keeps a link through an inconclusive pin check but retires it on a confirmed change", async () => {
  const f = fixture([a]);
  try {
    await f.service.refresh();
    const active = f.service.currentLink(a.machineId)!;
    vi.spyOn(f.linkPorts, "checkPin").mockResolvedValueOnce("unknown").mockResolvedValueOnce("changed");
    expect(await f.service.checkCurrent(active)).toBe(true);
    expect(f.service.currentLink(a.machineId)).toBe(active);
    expect(await f.service.checkCurrent(active)).toBe(false);
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.observations.at(-1)).toMatchObject({ failure: "changed" });
  } finally { await f.service.stop(); }
});

it("audits before the daily deadline and renews the same healthy generation", async () => {
  const f = fixture([a]);
  const audit = vi.spyOn(f.linkPorts, "readBoxMachines");
  try {
    await f.service.refresh();
    const link = f.service.currentLink(a.machineId);
    expect(link).not.toBeNull();
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
    await f.service.refresh();
    expect(audit).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(link);
    expect(f.calls).toEqual([`probe ${a.machineId}`, `poll ${a.machineId}`]);
  } finally { await f.service.stop(); }
});

it("rechecks on reopening and expires an unrenewed topology proof", async () => {
  const f = fixture([a]);
  try {
    await f.service.refresh();
    const before = f.service.currentLink(a.machineId)!;
    f.polls.get(a.machineId)!("unreachable");
    await vi.advanceTimersByTimeAsync(5000);
    await f.service.refresh();
    const reopened = f.service.currentLink(a.machineId)!;
    expect(reopened.generation).not.toBe(before.generation);
    f.inventory.set(a.machineId, { machines: [{ name: "unrelated" }] });
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(reopened);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 1);
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBe(reopened);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.service.currentLink(a.machineId)).toBeNull();
    await f.service.refresh();
    expect(f.service.currentLink(a.machineId)).toBeNull();
    expect(f.observations).toContainEqual(expect.objectContaining({ id: a.machineId, topologyRefusal: "topology-unavailable" }));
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

it("reads machine inventory from the route's actual pinned namespace and refuses a different core", async () => {
  const signal = new AbortController().signal;
  let remoteCore = "box-core", advertisedCore = "box-core";
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => argv[0] === "server"
    ? { version: "0.1.16", core: { id: "local-core" } }
    : { machines: [{ id: advertisedCore, name: a.alias, session: "box-namespace", state: "connected" }] });
  const calls: string[][] = [];
  const exec = async (_on: string, argv: readonly string[]) => {
    calls.push([...argv]);
    if (argv[0] === "cat") return Buffer.from(JSON.stringify({ machineId: a.machineId }));
    return Buffer.from(JSON.stringify(argv.includes("server")
      ? { version: "0.1.16", core: { id: remoteCore } } : { machines: [] }));
  };
  vi.spyOn(argvClient, "createArgvClient").mockReturnValue({ exec, run: async () => ({ terminal: "unused" }) });
  const transport = createIntercomLinkTransport({ binary: "/hc", env: { HC_SOCKET: "/fixture.sock" }, enrolled: [a] });
  const pin = await transport.pin(a, signal);
  expect(JSON.parse((await transport.readBoxMachines(pin, signal)).toString())).toEqual({ machines: [] });
  const prefix = ["/usr/bin/env", "HC_SESSION=box-namespace", "/hc"];
  expect(calls.slice(1)).toEqual([[...prefix, "server", "status", "--json"], [...prefix, "machine", "ls", "--json"],
    [...prefix, "server", "status", "--json"]]);
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const aborter = new AbortController();
    setTimeout(() => aborter.abort(), ms);
    return aborter.signal;
  });
  let statusStarted!: () => void;
  const started = new Promise<void>(resolve => { statusStarted = resolve; });
  vi.mocked(hc.invokeCli).mockImplementationOnce(async (_binary, _argv, _env, _maxBytes, _input, options) => {
    statusStarted();
    return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("probe timed out")), { once: true }));
  });
  const pending = transport.checkPin(pin, signal);
  await started;
  await vi.runAllTimersAsync();
  expect(await pending).toBe("unknown");
  expect(await transport.checkPin(pin, signal)).toBe("same");
  advertisedCore = "replacement";
  expect(await transport.checkPin(pin, signal)).toBe("changed");
  await vi.runAllTimersAsync();
  advertisedCore = "box-core";
  remoteCore = "unexpected-core";
  // The preflight probes a different core, so the inventory command never runs.
  await expect(transport.readBoxMachines(pin, signal)).rejects.toMatchObject({ code: "core-changed" });
  expect(calls.slice(4)).toEqual([[...prefix, "server", "status", "--json"]]);
  advertisedCore = "replacement";
  await expect(transport.transport.exec(pin.handle, ["roam", "observe"], { timeoutMs: 1000, maxBytes: 1024 }))
    .rejects.toMatchObject({ code: "core-changed" });
  expect(calls).toHaveLength(5);
  advertisedCore = "box-core";
  expect(await transport.checkPin(pin, signal)).toBe("changed");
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
