import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, type Db } from "@spider/db-core";
import type { Peer, Transport } from "@spider/roam/contracts";
import { guardV0PeerTransport } from "@spider/roam/relocate/remote";
import { readLocalIdentity } from "@spider/roam/runtime";
import * as runtime from "@spider/roam/relocate/runtime";
import * as maintenance from "@spider/roam/maintenance-hub";
import { createSync } from "@spider/roam/sync";
import { isUsageRequest, type UsageRequest } from "@spider/roam/usage-contract";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrateUsageLedger } from "../../usage/migrate.js";
import { maintainUsageExport } from "../../usage/usage-export-writer.js";
import { importedUsageFacts, usageImportCoverage, type UsagePeer } from "../../usage/usage-import.js";
import { readUsagePolicy } from "../../usage/usage-policy.js";
import { main } from "../cli-main";
import { createUsagePull } from "../usage-sync";

const hubId = "00000000-0000-4000-8000-000000000001";
const boxId = "00000000-0000-4000-8000-000000000002";
const otherId = "00000000-0000-4000-8000-000000000003";
const first: UsageRequest = { version: 1, kind: "usage", mode: "snapshot", source: null, generation: null, through: null, after: null };
const json = (file: string, value: unknown) => {
  writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.new`, file);
};
function machine(machineId: string, peers: Peer[] = []) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-wire-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const roam = join(root, "roam");
  mkdirSync(roam, { mode: 0o700 });
  const identity = { machineId, hubMachineId: hubId };
  const config = (extra = {}) => json(join(roam, "config.json"), { ...identity, enabled: true,
    role: machineId === hubId ? "hub" : "box", coreUnit: "fixture.service", peers, ...extra });
  const file = join(root, "usage-policy.json");
  const policy = (extra = {}) => json(file, { version: 1, ...identity, ...extra });
  json(join(roam, "machine.json"), { machineId });
  config();
  return { root, roam, file, policy, config, usage: join(root, "usage.db") };
}
function database(file: string) {
  const db = openDb(file, { checkpointOnClose: false });
  onTestFinished(() => db.close());
  db.pragma("synchronous = OFF");
  return db;
}
function ledger(file: string) {
  const db = database(file);
  migrateUsageLedger(db);
  return db;
}
function publish(db: Db) {
  for (let i = 0; i < 10; i++) if (maintainUsageExport(db, 50)) return;
  throw new Error("Fixture export incomplete");
}
async function invoke(root: string, stdin: Buffer, argv: readonly string[] = ["roam", "agent", "--v0"], explicit = true) {
  const out: string[] = [], err: string[] = [];
  const code = await main(explicit ? ["--global-root", root, ...argv] : argv,
    { out: text => out.push(text), err: text => err.push(text) }, { stdin });
  expect({ code, err }).toEqual({ code: 0, err: [] });
  return Buffer.from(out.join(""));
}
function source(machineId = boxId) {
  const box = machine(machineId);
  box.policy({ export: true });
  const db = ledger(box.usage);
  db.exec("INSERT INTO sessions(id,name,name_source,name_order) VALUES ('private-id','private-title','name',0)");
  publish(db);
  const agent = db.prepare("SELECT ? AS peer, collector AS source, generation FROM usage_source").get(machineId) as UsagePeer;
  const peer: Peer = { machineId, alias: machineId === boxId ? "box.invalid" : "other.invalid", globalRoot: box.root, node: "/fixture/node",
    cli: "/fixture/cli", core: "/fixture/core", pi: "/fixture/pi" };
  return { box, agent, peer, db };
}

it("exports only the versioned private request from an opted-in matching box without opening the roaming stores", async () => {
  const { box, db } = source();
  const request = async (value: unknown = first, explicit = true) => {
    const bytes = await invoke(box.root, Buffer.from(JSON.stringify(value)), undefined, explicit);
    expect(bytes.toString()).not.toMatch(/private-id|private-title|usage.db/);
    return JSON.parse(bytes.toString()).value;
  };
  const before = db.pragma("data_version");
  expect(await request()).toMatchObject({ ok: true, mode: "snapshot", complete: true,
    changes: expect.arrayContaining([expect.objectContaining({ kind: "session" })]) });
  expect(db.pragma("data_version")).toBe(before);
  expect(await request({ ...first, hubMachineId: hubId })).toMatchObject({ ok: false, error: "unsupported" });
  expect(await request({ ...first, version: 2 })).toMatchObject({ ok: false, error: "unsupported" });
  expect(await request(first, false)).toMatchObject({ ok: false });
  box.config({ enabled: false });
  expect(await request()).toMatchObject({ ok: false });
  box.config();
  box.policy({ export: true, machineId: otherId });
  expect(await request()).toMatchObject({ ok: false });
  box.policy({ export: true, hubMachineId: otherId });
  expect(await request()).toMatchObject({ ok: false });
  box.policy({ export: true });
  json(join(box.roam, "maintenance.json"), { version: 1, run: otherId });
  expect(await request()).toMatchObject({ ok: false });
  expect(existsSync(join(box.root, "spider.db"))).toBe(false);
  expect(existsSync(join(box.roam, "journal.db"))).toBe(false);
});

it("defaults off and never creates or upgrades a missing, old or unrelated usage file", async () => {
  const box = machine(boxId);
  const page = async () => JSON.parse((await invoke(box.root, Buffer.from(JSON.stringify(first)))).toString()).value;
  expect(await page()).toMatchObject({ ok: false, error: "disabled" });
  box.policy({ export: true });
  expect(await page()).toMatchObject({ ok: false, error: "not-ready" });
  expect(existsSync(box.usage)).toBe(false);
  const db = database(box.usage);
  db.pragma("user_version = 8");
  expect(await page()).toMatchObject({ ok: false, error: "not-ready" });
  expect(db.pragma("user_version")).toBe(8);
  expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
  const hub = machine(hubId);
  hub.policy({ export: true });
  publish(ledger(hub.usage));
  expect(JSON.parse((await invoke(hub.root, Buffer.from(JSON.stringify(first)))).toString()).value.ok).toBe(false);
});

it("reads only private policy, including local display labels when roaming is unavailable", () => {
  const box = machine(boxId);
  expect(readUsagePolicy(box.root)).toEqual({ agents: [], aliases: new Map(), export: false, capture: false });
  json(box.file, { version: 1, aliases: { "sample.invalid": "Local" } });
  expect(readUsagePolicy(box.root).aliases.get("sample.invalid")).toBe("Local");
  box.policy({ export: true });
  expect(readUsagePolicy(box.root)).toMatchObject({ export: true, capture: true });
  json(join(box.roam, "maintenance.json"), { version: 1, run: otherId });
  expect(readUsagePolicy(box.root)).toMatchObject({ export: false, capture: true });
  rmSync(join(box.roam, "maintenance.json"));
  chmodSync(box.file, 0o644);
  expect(readUsagePolicy(box.root).export).toBe(false);
  chmodSync(box.file, 0o600);
  json(join(box.roam, "machine.json"), { machineId: otherId });
  expect(readUsagePolicy(box.root).export).toBe(false);
});

function fixture(second?: "online" | "offline") {
  vi.useFakeTimers({ toFake: ["performance"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { box, peer, agent, db: boxDb } = source();
  const online = second === "online" ? source(otherId) : undefined;
  const other = online?.peer ?? { ...peer, alias: "other.invalid", machineId: otherId };
  const hub = machine(hubId, second ? [peer, other] : [peer]);
  const db = ledger(hub.usage);
  const journal = database(join(hub.roam, "journal.db"));
  journal.exec("CREATE TABLE roam_operations(id TEXT); CREATE TABLE roam_machine_revocations(machine_id TEXT PRIMARY KEY)");
  const otherAgent = online?.agent ?? { ...agent, peer: otherId, source: "b".repeat(32) };
  const agents = second ? [agent, otherAgent] : [agent];
  hub.policy({ agents });
  const calls: string[] = [];
  const unused = (): never => { throw new Error("Unexpected transport or store operation"); };
  // The real transport accepts only the exact handle returned by resolve.
  const handles = new WeakSet<Peer>();
  const transport = guardV0PeerTransport(() => ({ bootstrapProbe: unused, run: unused, read: unused, write: unused,
    async resolve(target) {
      const handle = Object.freeze({ ...target });
      handles.add(handle);
      return handle;
    },
    async exec(target, argv, options) {
      if (!handles.has(target)) throw new Error("Unresolved route");
      calls.push(target.machineId);
      if (!online && target.machineId === otherId) throw new Error("offline");
      if (!options.stdin || !isUsageRequest(JSON.parse(options.stdin.toString()))) throw new Error("Unrecognized request");
      const bytes = await invoke(target.globalRoot, options.stdin, argv);
      if (bytes.length > options.maxBytes) throw new Error("Oversized response");
      return bytes;
    },
  }), target => { if (target.machineId !== boxId && target.machineId !== otherId) unused(); });
  const config = readLocalIdentity(hub.root);
  const pull = createUsagePull(hub.root);
  const cycle = (wire: Transport = transport) => pull(config, wire, () => true);
  const sessions = () => importedUsageFacts(db, [agent], "session");
  return { box, boxDb, online, hub, db, journal, agent, otherAgent, calls, cycle, sessions, config, transport, pull, unused };
}

const smallPages = { limits: { replyBytes: 550, chunkBytes: 100, manifestBytes: 100 } };

it("continues to another peer when saving a reply meets a database write lock", async () => {
  const f = fixture("online");
  let locked = false;
  onTestFinished(() => { if (locked) f.db.exec("ROLLBACK"); });
  await f.pull(f.config, { ...f.transport, async exec(...args) {
    const bytes = await f.transport.exec(...args);
    if (args[0].machineId === boxId) { f.db.exec("BEGIN IMMEDIATE"); locked = true; }
    return bytes;
  } }, peer => {
    if (peer.machineId === otherId && locked) { f.db.exec("ROLLBACK"); locked = false; }
    return true;
  });
  expect(f.calls).toEqual([boxId, otherId]);
  expect(f.sessions()).toEqual([]);
  expect(importedUsageFacts(f.db, [f.otherAgent], "session")).toHaveLength(1);
  await f.cycle();
  expect(f.sessions()).toHaveLength(1);
});

it("pulls each peer before continuing either snapshot and publishes both in one serial cycle", async () => {
  const f = fixture("online");
  f.box.config(smallPages);
  f.online!.box.config(smallPages);
  let active = 0, peak = 0;
  await f.cycle({ ...f.transport, async exec(...args) {
    peak = Math.max(peak, ++active);
    try { return await f.transport.exec(...args); } finally { active--; }
  } });
  expect(f.calls).toEqual([boxId, otherId, boxId, otherId]);
  expect(peak).toBe(1);
  expect(importedUsageFacts(f.db, [f.agent, f.otherAgent], "session").map(row => row.peer)).toEqual([boxId, otherId]);
  expect(f.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);
  expect(f.db.prepare("SELECT count(*) FROM usage_export_queue").pluck().get()).toBe(0);
});

it("retries offline peers only on the next cycle and skips forgotten peers", async () => {
  const f = fixture("offline");
  f.box.config(smallPages);
  await f.cycle();
  expect(f.calls).toEqual([boxId, otherId, boxId]);
  expect(usageImportCoverage(f.db, f.otherAgent, 0).failure).toBe("offline");
  expect(f.sessions()).toHaveLength(1);
  await f.cycle();
  expect(f.calls.slice(3).sort()).toEqual([boxId, otherId]);
  f.journal.prepare("INSERT INTO roam_machine_revocations VALUES (?)").run(otherId);
  expect(readUsagePolicy(f.hub.root).agents).toEqual([f.agent]);
  await f.cycle();
  expect(f.calls.slice(5)).toEqual([boxId]);
  f.hub.config({ enabled: false });
  await f.cycle();
  expect(readUsagePolicy(f.hub.root).agents).toEqual([]);
  expect(f.calls).toHaveLength(6);
});

it("bounds a busy peer to eight pages and resumes its unpublished snapshot next cycle", async () => {
  const f = fixture();
  // A middle page needs both cursors (566 bytes with one session).
  f.box.config({ limits: { ...smallPages.limits, replyBytes: 600 } });
  const insert = f.boxDb.prepare("INSERT INTO sessions(id,name,name_source,name_order) VALUES (?,'sample','name',0)");
  for (let i = 0; i < 8; i++) insert.run(`session-${i}`);
  publish(f.boxDb);
  await f.cycle();
  expect(f.calls).toHaveLength(8);
  expect(f.sessions()).toEqual([]);
  await f.cycle();
  expect(f.sessions()).toHaveLength(9);
});

it("shares the control budget across resolve and exec and gives the next peer first turn after expiry", async () => {
  const f = fixture("online");
  const config = { ...f.config, limits: { ...f.config.limits, controlMs: 1000 } };
  const budgets: (number | undefined)[] = [];
  await f.pull(config, { ...f.transport, async resolve(target, options) {
    budgets.push(options?.timeoutMs);
    vi.advanceTimersByTime(400);
    return f.transport.resolve(target, options);
  }, async exec(target, argv, options) {
    budgets.push(options.timeoutMs);
    const reply = await f.transport.exec(target, argv, options);
    vi.advanceTimersByTime(600);
    return reply;
  } }, () => true);
  expect(budgets).toEqual([1000, 600]);
  expect(f.calls).toEqual([boxId]);
  await f.cycle();
  expect(f.calls.slice(1)).toEqual([otherId, boxId]);
});

it("limits a slow page and continues to a healthy peer without retrying the timeout", async () => {
  const f = fixture("online");
  const timeouts: number[] = [];
  await f.cycle({ ...f.transport, async exec(target, argv, options) {
    timeouts.push(options.timeoutMs);
    if (target.machineId === boxId) {
      vi.advanceTimersByTime(options.timeoutMs);
      throw Object.assign(new Error("Timed out"), { code: "cli-timeout" });
    }
    return f.transport.exec(target, argv, options);
  } });
  expect(timeouts).toEqual([10_000, 10_000]);
  expect(usageImportCoverage(f.db, f.agent, 0).failure).toBe("timeout");
  expect(importedUsageFacts(f.db, [f.otherAgent], "session")).toHaveLength(1);
});

it("never executes after resolution spends the cycle budget", async () => {
  const f = fixture("online");
  await f.cycle({ ...f.transport, async resolve(target) {
    vi.advanceTimersByTime(f.config.limits.controlMs);
    return f.transport.resolve(target);
  } });
  expect(f.calls).toEqual([]);
  await f.cycle();
  expect(f.calls).toEqual([otherId, boxId]);
});

it("rechecks admission for a continuation and lets other peers finish", async () => {
  const f = fixture("online");
  f.box.config(smallPages);
  await f.pull(f.config, f.transport, peer => {
    if (peer.machineId === boxId && f.calls.includes(otherId)) throw new Error("No longer admitted");
    return true;
  });
  expect(f.calls).toEqual([boxId, otherId]);
  expect(f.sessions()).toEqual([]);
  expect(importedUsageFacts(f.db, [f.otherAgent], "session")).toHaveLength(1);
  await f.cycle();
  expect(f.sessions()).toHaveLength(1);
});

it("keeps the original pause generation across the whole round", async () => {
  const f = fixture("online");
  f.box.config(smallPages);
  await f.cycle({ ...f.transport, async exec(...args) {
    const bytes = await f.transport.exec(...args);
    if (f.calls.length === 2) json(join(f.hub.roam, "maintenance-generation.json"), { version: 1, generation: 1 });
    return bytes;
  } });
  expect(f.calls).toEqual([boxId, otherId]);
  expect(importedUsageFacts(f.db, [f.agent, f.otherAgent], "session")).toEqual([]);
});

it("rejects a response when the hub acquires the remote collector during the call", async () => {
  const f = fixture();
  await f.cycle({ ...f.transport, async exec(...args) {
    const bytes = await f.transport.exec(...args);
    f.db.prepare("UPDATE usage_source SET collector=?").run(f.agent.source);
    return bytes;
  } });
  expect(f.calls).toEqual([boxId]);
  expect(f.sessions()).toEqual([]);
});

it("skips a peer sharing the hub collector without blocking the rest of the round", async () => {
  const f = fixture("online");
  f.db.prepare("UPDATE usage_source SET collector=?").run(f.agent.source);
  await f.cycle();
  expect(f.calls).toEqual([otherId]);
  expect(f.sessions()).toEqual([]);
  expect(importedUsageFacts(f.db, [f.otherAgent], "session")).toHaveLength(1);
});

it("rejects a changed policy, route or maintenance generation before publication and retains the last good image", async () => {
  const f = fixture();
  const change = (fn: () => void) => f.cycle({ ...f.transport, async exec(...args) {
    const bytes = await f.transport.exec(...args); fn(); return bytes;
  } });
  await change(() => f.hub.policy({ agents: [] }));
  expect(f.sessions()).toEqual([]);
  f.hub.policy({ agents: [f.agent] });
  await change(() => f.hub.config({ peers: [] }));
  expect(f.sessions()).toEqual([]);
  f.hub.config();
  await change(() => json(join(f.hub.roam, "maintenance-generation.json"), { version: 1, generation: 1 }));
  expect(f.sessions()).toEqual([]);
  await f.cycle();
  expect(f.sessions()).toHaveLength(1);
  await f.cycle({ ...f.transport, async exec() { return Buffer.from('{"ok":true,"value":{"version":0}}'); } });
  expect(f.sessions()).toHaveLength(1);
  expect(usageImportCoverage(f.db, f.agent, 0).failure).not.toBeNull();
  f.hub.config({ peerPolicySha256: "a".repeat(64) });
  await f.cycle();
  expect(f.calls).toHaveLength(4);
});

it("keeps one pull in flight and drains a stopped cycle without publishing its late reply", async () => {
  const f = fixture(), fail = f.unused;
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const entered = gate(), release = gate();
  const wire: Transport = { ...f.transport, async exec(...args) {
    const bytes = await f.transport.exec(...args); entered.resolve(); await release.promise; return bytes;
  } };
  const timers: (() => void)[] = [];
  const sync = createSync({ config: { ...f.config, peers: [] }, globalDb: f.db, transport: wire,
    journal: { begin: fail, lookupOperation: fail, record: fail, read: fail },
    stores: { head: fail, list: fail, cursor: fail, accept: fail, export: fail },
    clock: { now: () => 0, later(_, fn) { timers.push(fn); return () => {}; } },
    onHubPull: active => f.pull(f.config, wire, () => active()),
  });
  onTestFinished(async () => { release.resolve(); sync.stop(); await sync.drain(); });
  sync.start();
  timers.shift()!();
  expect(await Promise.race([entered.promise.then(() => true), sync.drain().then(() => false)])).toBe(true);
  timers.shift()!();
  sync.stop();
  const draining = sync.drain();
  sync.start(); // Restart must not reauthorize the outstanding response.
  release.resolve();
  await draining;
  expect(f.calls).toEqual([boxId]);
  expect(f.sessions()).toEqual([]);
});

it("keeps running the other hub work while a pull hangs", async () => {
  const f = fixture(), fail = f.unused;
  let release!: () => void, pulls = 0, cycles = 0;
  const hung = new Promise<void>(done => { release = done; });
  const timers: (() => void)[] = [];
  const sync = createSync({ config: { ...f.config, peers: [] }, globalDb: f.db, transport: f.transport,
    journal: { begin: fail, lookupOperation: fail, record: fail, read: fail },
    stores: { head: fail, list: fail, cursor: fail, accept: fail, export: fail },
    clock: { now: () => 0, later(_, fn) { timers.push(fn); return () => {}; } },
    async onHubCycle() { cycles++; },
    async onHubPull() { pulls++; await hung; },
  });
  onTestFinished(async () => { release(); sync.stop(); await sync.drain(); });
  sync.start();
  for (const expected of [1, 2, 3]) {
    timers.shift()!();
    await new Promise(done => setImmediate(done));
    expect([cycles, pulls]).toEqual([expected, 1]);
  }
});

it("skips only a peer whose admission throws from the start", async () => {
  const f = fixture("online");
  await f.pull(f.config, f.transport, peer => {
    if (peer.machineId === boxId) throw new Error("Not admitted");
    return true;
  });
  expect(f.calls).toEqual([otherId]);
  expect(importedUsageFacts(f.db, [f.otherAgent], "session")).toHaveLength(1);
});

it("requires the resolved target to remain identical and authorized before executing the command", async () => {
  const f = fixture();
  await f.cycle({ ...f.transport, async resolve(target) { return f.transport.resolve({ ...target, alias: "changed.invalid" }); } });
  expect(f.calls).toEqual([]);
  await f.cycle({ ...f.transport, async resolve(target) {
    const handle = await f.transport.resolve(target);
    f.hub.config({ peers: [{ ...target, globalRoot: "/fixture/replaced" }] });
    return handle;
  } });
  expect(f.calls).toEqual([]);
  f.hub.config();
  await f.cycle();
  expect(f.sessions()).toHaveLength(1);
});

it("wires the default live hub pull and preserves explicit CLI overrides", async () => {
  const f = fixture();
  onTestFinished(() => { vi.restoreAllMocks(); });
  // No service or lock: capture the production callback before startup.
  vi.spyOn(maintenance, "startMaintenanceHub").mockImplementation((_root, start) => start());
  const start = vi.spyOn(runtime, "startV0Hub").mockRejectedValue(new Error("fixture"));
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.hub.root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const io = { out() {}, err() {} };
  expect(await main(["roam", "hub-v0"], io)).toBe(1);
  expect(start).toHaveBeenCalledOnce();
  const injected = start.mock.calls[0][1]?.pullUsage;
  expect(injected).toBeTypeOf("function");
  await injected?.(f.config, f.transport, () => true);
  expect(f.sessions()).toHaveLength(1);
  const hub = vi.fn(async () => { throw new Error("fixture"); });
  expect(await main(["roam", "hub-v0"], io, { v0: { hub } })).toBe(1);
  expect(hub).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  const agent = vi.fn(async () => ({ ok: true as const, value: { version: 1 } }));
  expect(await main(["--global-root", f.box.root, "roam", "agent", "--v0"], io,
    { stdin: Buffer.from(JSON.stringify(first)), v0: { agent } })).toBe(0);
  expect(agent).toHaveBeenCalledWith(first, f.box.root);
});

it("refuses a substituted database, a malformed enrollment and duplicate streams", async () => {
  const f = fixture();
  const substitute = machine(boxId);
  substitute.policy({ export: true });
  symlinkSync(f.box.usage, substitute.usage);
  const reply = await invoke(substitute.root, Buffer.from(JSON.stringify(first)));
  expect(JSON.parse(reply.toString()).value.ok).toBe(false);
  for (const agents of [[{ ...f.agent, generation: "unverified" }], [f.agent, { ...f.agent, peer: otherId }]]) {
    f.hub.policy({ agents });
    expect(readUsagePolicy(f.hub.root).agents).toEqual([]);
    await f.cycle();
  }
  expect(f.calls).toEqual([]);
});

it("does not initiate a pull against a missing or old hub ledger", async () => {
  const f = fixture();
  const hub = machine(hubId, [...f.config.peers]);
  database(join(hub.roam, "journal.db")).exec("CREATE TABLE roam_operations(id TEXT)");
  hub.policy({ agents: [f.agent] });
  const pull = createUsagePull(hub.root);
  await pull(f.config, f.transport, () => true);
  expect(existsSync(hub.usage)).toBe(false);
  const db = database(hub.usage);
  db.pragma("user_version = 9");
  await pull(f.config, f.transport, () => true);
  expect(db.pragma("user_version")).toBe(9);
  expect(f.calls).toEqual([]);
});

it("does not retag or exchange a ledger already bound to a different machine", async () => {
  const { db, box } = source();
  db.prepare("UPDATE usage_source SET machine=?").run(otherId);
  publish(db);
  const reply = await invoke(box.root, Buffer.from(JSON.stringify(first)));
  expect(JSON.parse(reply.toString()).value.ok).toBe(false);
  expect(db.prepare("SELECT machine FROM usage_source").pluck().get()).toBe(otherId);
  const f = fixture();
  f.db.prepare("UPDATE usage_source SET machine=?").run(otherId);
  await f.cycle();
  expect(f.calls).toEqual([]);
  expect(f.db.prepare("SELECT machine FROM usage_source").pluck().get()).toBe(otherId);
});
