import { createConnection, createServer } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testTmpDir } from "@spider/intercom/test-support";
import { migrate, openDb, openDbReadOnly } from "@spider/db-core";
import { applicationFiles, snapshotDatabase } from "./relocate-check-snapshot";
import { main } from "../cli";
import * as runtime from "../runtime";
import { runV0Agent } from "../relocate/runtime";
import { DEFAULT_LIMITS, disabledIntercom, type RoamConfig } from "../contracts";
import { parseV0Control, runV0Control } from "../relocate/cli";
import { requestV0Services, serveV0Control, type V0HubControlServices, type V0PlacementControlServices } from "../relocate/service";

const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const config: RoamConfig = { enabled: true, role: "hub", machineId: hub, hubMachineId: hub,
  peers: [{ machineId: box, alias: "box.invalid", node: "/node", pi: "/pi", cli: "/spider", core: "/core", globalRoot: "/root" }],
  discoveryRoots: [], coreUnit: "core", syncMs: 10_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("parses check explicitly and never accepts unknown trailing flags", () => {
  expect(parseV0Control(["roam", "relocate", "session", "--check"])).toEqual({ kind: "relocate", session: "session", check: true });
  expect(parseV0Control(["roam", "relocate", "session", "box.invalid", "--check"])).toEqual({ kind: "relocate", session: "session", machine: "box.invalid", check: true });
  expect(parseV0Control(["roam", "relocate", "session", "box.invalid", "--check", "--json"])).toEqual({ kind: "relocate", session: "session", machine: "box.invalid", check: true });
  expect(parseV0Control(["roam", "relocate", "session", "box.invalid", "--check", "--force"])).toBeNull();
});

it("dispatches only the check and tells the user what remains unverified", async () => {
  const relocate = vi.fn(), check = vi.fn(async () => ({ ok: true as const, value: {
    sessionId: "session", sourceMachine: hub, destinationMachine: box, folder: "/box/project",
    policy: { freeBytes: "9000", floorBytes: 1000 }, stores: { linked: 1, new: 1 },
    checked: ["Source and destination are reachable."], notChecked: ["Destination folder and store join."] } }));
  const services = { relocate, relocateCheck: check, setHome: vi.fn() } as unknown as V0PlacementControlServices;
  const out: string[] = [], err: string[] = [];
  const result = await runV0Control({ kind: "relocate", session: "session", machine: "box.invalid", check: true } as never,
    config, [{ id: "session", name: null }], services, { out: text => out.push(text), err: text => err.push(text), confirmation: async () => null });
  expect(result).toBe(0);
  expect(check).toHaveBeenCalledOnce();
  expect(relocate).not.toHaveBeenCalled();
  expect(out.join("")).toContain("Destination folder and store join.");
  expect(out.join("")).toMatch(/policy approved, 9000 bytes free \(floor 1000\).*stores 1 linked, 1 to join/i);
  expect(out.join("")).toMatch(/not checked/i);
  expect(err).toEqual([]);
});

it("checks every configured machine, including a refusal, without starting a move", async () => {
  const relocate = vi.fn();
  const check = vi.fn(async ({ destinationMachine }: { destinationMachine: string }) => destinationMachine === hub
    ? { ok: true as const, value: { sessionId: "session", sourceMachine: box, destinationMachine: hub,
      folder: "/home/me/project", sourceState: "running", writers: ["subagent run worker"], checked: [], notChecked: ["Transfers."] } }
    : { ok: false as const, refusal: { code: "destination-unreachable", message: "The box is offline.", nextStep: "Connect the box." } });
  const services = { relocate, relocateCheck: check, setHome: vi.fn() } as unknown as V0PlacementControlServices;
  const out: string[] = [], err: string[] = [];
  const result = await runV0Control({ kind: "relocate", session: "session", check: true } as never, config,
    [{ id: "session", name: null }], services, { out: text => out.push(text), err: text => err.push(text), confirmation: async () => null });
  expect(result).toBe(1);
  expect(check.mock.calls.map(([r]) => r.destinationMachine)).toEqual([hub, box]);
  expect(relocate).not.toHaveBeenCalled();
  expect(out.join("")).toMatch(/mac: no obstacle found, folder \/home\/me\/project.*running.*wait for subagent run worker/i);
  expect(out.join("")).toMatch(/box\.invalid:.*offline.*Connect the box/i);
  expect(out.join("")).toMatch(/not checked.*Transfers/i);
  expect(err).toEqual([]);
});

it("lists configured machines excluded from dispatch without contacting them", async () => {
  const blocked = { ...config, peerPolicySha256: "0".repeat(64) };
  const check = vi.fn(async () => ({ ok: true as const, value: { sessionId: "session", sourceMachine: hub,
    destinationMachine: hub, folder: "/hub/project", checked: [], notChecked: ["Transfers."] } }));
  const services = { relocate: vi.fn(), relocateCheck: check, setHome: vi.fn() } as unknown as V0PlacementControlServices;
  const out: string[] = [];
  const result = await runV0Control({ kind: "relocate", session: "session", check: true }, blocked,
    [{ id: "session", name: null }], services, { out: text => out.push(text), err: () => {}, confirmation: async () => null }, { json: true });
  expect(result).toBe(1);
  expect(check).toHaveBeenCalledOnce();
  const parsed = JSON.parse(out.join(""));
  expect(parsed.results.map((item: { machine: string }) => item.machine)).toEqual([hub, box]);
  expect(parsed.results[1]).toMatchObject({ label: "box.invalid", result: { ok: false, refusal: { code: "machine-not-found" } } });
});

it("looks up a session for check without opening a writable roaming core", async () => {
  const root = mkdtempSync(join(testTmpDir(), "check-catalog-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  mkdirSync(join(root, "agent", "sessions"), { recursive: true });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify(config), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: hub }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  try { migrate(db, "global", { machineId: hub, globalRoot: root });
    db.prepare("INSERT INTO roam_locations(session_id,stores_json) VALUES ('session','[]')").run();
  } finally { db.close(); }
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
  const writable = vi.spyOn(runtime, "openLocalCore").mockImplementation(() => { throw new Error("writable core used"); });
  const services = { relocate: vi.fn(), setHome: vi.fn(), relocateCheck: vi.fn(async () => ({ ok: true as const,
    value: { sessionId: "session", sourceMachine: hub, destinationMachine: box, folder: "/box/project", checked: ["Home read."], notChecked: ["Folder not checked."] } })) } as unknown as V0PlacementControlServices;
  const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "relocate", "session", "box.invalid", "--check"],
    { out: text => out.push(text), err: text => err.push(text) }, { v0: { services } })).toBe(0);
  expect(writable).not.toHaveBeenCalled();
  expect(services.relocate).not.toHaveBeenCalled();
});

it("answers a peer check without creating a runtime or database", async () => {
  const root = mkdtempSync(join(testTmpDir(), "check-peer-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ ...config, role: "box", machineId: box, peers: [] }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: box }), { mode: 0o600 });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  const result = await runV0Agent({ version: 1, kind: "check-hello" }, root);
  expect(result).toMatchObject({ ok: true, value: { version: 1, machineId: box, checkReadOnly: 1, contextOnlyMove: 1, relayMove: 1 } });
  expect((await import("node:fs")).readdirSync(root).sort()).toEqual(["roam"]);
  expect((await import("node:fs")).readdirSync(join(root, "roam")).sort()).toEqual(["config.json", "machine.json"]);
});

it("runs a detailed peer check without opening a writable runtime", async () => {
  const root = mkdtempSync(join(testTmpDir(), "check-detail-peer-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ ...config, role: "box", machineId: box, peers: [] }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: box }), { mode: 0o600 });
  const file = join(root, "spider.db"), db = openDb(file);
  let beforeDb: ReturnType<typeof snapshotDatabase>;
  try { migrate(db, "global", { machineId: box, globalRoot: root }); beforeDb = snapshotDatabase(db); } finally { db.close(); }
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  const writable = vi.spyOn(runtime, "openLocalCore").mockImplementation(() => { throw new Error("writable core used"); });
  const before = applicationFiles(root);
  const result = await runV0Agent({ version: 1, kind: "check-source", hubMachineId: hub, sessionId: "session", home: null }, root);
  expect(result).toMatchObject({ ok: false });
  expect(writable).not.toHaveBeenCalled();
  expect(applicationFiles(root)).toEqual(before);
  expect(applicationFiles(join(root, "roam"))).toEqual(["config.json", "machine.json"]);
  const after = openDbReadOnly(file)!;
  try { expect(snapshotDatabase(after)).toEqual(beforeDb); } finally { after.close(); }
});

it("routes only a valid check over the hub socket", async () => {
  const root = mkdtempSync(join(testTmpDir(), "check-socket-")); roots.push(root);
  const value = { sessionId: "session", sourceMachine: hub, destinationMachine: box, folder: "/box/project",
    sourceState: "running", writers: ["subagent run worker"], policy: { freeBytes: "9000", floorBytes: 1000 },
    stores: { linked: 1, new: 1 }, checked: ["Home read."], notChecked: ["Store joins."] };
  const relocate = vi.fn(), check = vi.fn(async () => ({ ok: true as const, value }));
  const services = { sync: vi.fn(), setHome: vi.fn(), relocate, relocateCheck: check } as unknown as V0HubControlServices;
  const server = await serveV0Control(root, services);
  try {
    expect(await requestV0Services(root).relocateCheck!({ sessionId: "session" as never, destinationMachine: box })).toEqual({ ok: true, value });
    const socket = createConnection(join(root, "roam", "relocate.sock"));
    socket.write(JSON.stringify({ version: 1, kind: "relocate-check", request: { sessionId: "session", destinationMachine: box, extra: true } }) + "\n");
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk);
    expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({ version: 1, error: "invalid-arguments" });
    expect(check).toHaveBeenCalledOnce();
    expect(relocate).not.toHaveBeenCalled();
  } finally { await server.close(); }
});

it("shows stopped relay recovery guidance through the hub socket", async () => {
  const root = mkdtempSync(join(testTmpDir(), "relay-notice-socket-")); roots.push(root);
  const home = { sessionId: "session", machineId: box, state: "stopped", epoch: 3, moveId: "v0-11111111-1111-4111-8111-111111111111", updatedAt: 1, destination: null };
  const stop = { sessionId: "session", machineId: box, homeEpoch: 3, homeState: "stopped", status: "stopped", reason: null, observedAt: 2 };
  const resumeNotice = "After Stop is confirmed, run spider roam start session.";
  const services = { sync: vi.fn(), setHome: vi.fn(), relocate: vi.fn(async () => ({ ok: true, value: {
    home, moveId: home.moveId, disposition: "relocated", stop, resumeNotice } })) } as unknown as V0HubControlServices;
  const server = await serveV0Control(root, services);
  try {
    const out: string[] = [];
    const result = await runV0Control({ kind: "relocate", session: "session", machine: "box.invalid" }, config,
      [{ id: "session", name: null }], requestV0Services(root),
      { out: text => out.push(text), err: () => {}, confirmation: async () => null });
    expect(result).toBe(0);
    expect(out.join("")).toContain(resumeNotice);
  } finally { await server.close(); }
});

it("sends a distinct operation to an old hub and never sends relocate", async () => {
  const root = mkdtempSync(join(testTmpDir(), "check-old-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const received: unknown[] = [];
  const server = createServer(socket => socket.once("data", bytes => {
    received.push(JSON.parse(bytes.toString()));
    socket.end(JSON.stringify({ version: 1, error: "invalid-arguments" }) + "\n");
  }));
  await new Promise<void>(done => server.listen(join(root, "roam", "relocate.sock"), done));
  chmodSync(join(root, "roam", "relocate.sock"), 0o600);
  try {
    await expect((requestV0Services(root) as unknown as { relocateCheck(request: unknown): Promise<unknown> }).relocateCheck({ sessionId: "session", destinationMachine: box })).rejects.toThrow();
    const out: string[] = [], err: string[] = [];
    const result = await runV0Control({ kind: "relocate", session: "session", machine: "box.invalid", check: true },
      config, [{ id: "session", name: null }], requestV0Services(root),
      { out: text => out.push(text), err: text => err.push(text), confirmation: async () => null });
    expect(result).toBe(1);
    expect(out.join("")).toMatch(/update Spider on the hub/i);
    expect(received).toEqual(Array(2).fill({ version: 1, kind: "relocate-check", request: { sessionId: "session", destinationMachine: box } }));
  } finally { await new Promise<void>(done => server.close(() => done())); }
});
