import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { DEFAULT_LIMITS, disabledIntercom } from "@spider/roam/contracts";
import { prerequisiteDiagnostics } from "@spider/roam/inventory";
import { healthyInventory } from "@spider/roam/__tests__/bootstrap-fixture";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { publishAwayHomeFence, readAwayHomeFence } from "@spider/roam/relocate/away-home";
import type { RelocateId, SessionId } from "@spider/roam/relocate/types";
import { buildIntercom } from "../../../../scripts/build-intercom.mjs";
import { INTERCOM_LINK_FEATURE, type EndpointPin, type PinnedEndpoint, type RosterRow } from "../roam-link.js";
import { V0_INTERCOM_FEATURE } from "../roam-v0.js";
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from "../test-support.js";
import { createMessageReader, writeMessage } from "./framing.js";
import { inspectIntercomLocalPin, intercomGlobalRoot, readIntercomLocalPin } from "./resident-admission.js";
import { parseLinkBrokerRequest } from "./protocol.js";

const MACHINE = "11111111-1111-4111-8111-111111111111" as MachineId;
const OTHER = "22222222-2222-4222-8222-222222222222" as MachineId;
const SCOPE = "scope-1";
const root = mkdtempSync(join(testTmpDir(), "pin-root-"));
const agentDir = mkdtempSync(join(testTmpDir(), "pin-agent-"));
const buildDir = mkdtempSync(join(testTmpDir(), "pin-build-"));
const db = openDb(join(root, "spider.db"));
const sockets: net.Socket[] = [];
let broker: ReturnType<typeof startTestBroker>;

function connection(dir = agentDir): { socket: net.Socket; send(value: unknown): void; take(...types: string[]): Promise<Record<string, unknown>> } {
  const socket = net.connect(join(dir, "intercom", "broker.sock"));
  sockets.push(socket);
  const frames: Record<string, unknown>[] = [];
  socket.on("error", () => {});
  socket.on("data", createMessageReader(value => frames.push(value as Record<string, unknown>), error => socket.destroy(error)));
  return {
    socket,
    send(value) { writeMessage(socket, value); },
    async take(...types) {
      return vi.waitFor(() => {
        const index = frames.findIndex(frame => typeof frame.type === "string" && types.includes(frame.type));
        if (index < 0) throw new Error(`Missing broker frame: ${types.join(" or ")}`);
        return frames.splice(index, 1)[0];
      }, { timeout: 3000, interval: 5 });
    },
  };
}

async function register(id: string, options: { scope?: string | null; name?: string; epoch?: number; feature?: boolean; liveId?: string; fallback?: boolean; agentDir?: string } = {}) {
  const peer = connection(options.agentDir);
  const scope = options.scope === undefined ? SCOPE : options.scope;
  peer.send({ type: "register", sessionId: options.liveId ?? `live-${id}`, ...(scope === null ? {} : { scopeId: scope }),
    features: options.feature === false ? [] : [INTERCOM_LINK_FEATURE], session: {
      address: { sessionId: id, scopeId: scope }, ...(options.name ? { name: options.name } : {}),
      ...(options.fallback ? { runtimeFallbackAlias: true } : {}),
      ...(options.epoch === undefined ? {} : { v0HomeEpoch: options.epoch }),
      cwd: "/fixture", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1,
    } });
  await peer.take("registered");
  return peer;
}

async function request(op: Record<string, unknown>, dir = agentDir): Promise<Record<string, unknown>> {
  const peer = connection(dir);
  try {
    peer.send({ type: "health", requestId: "health" });
    const health = await peer.take("health_ok");
    if (!Array.isArray(health.features) || !health.features.includes(INTERCOM_LINK_FEATURE))
      return { kind: "refused", code: "unsupported" };
    peer.send({ type: "roam_link", requestId: "request", deadlineMs: 1500, ...op });
    const { type: _type, requestId: _requestId, ...result } = await peer.take("roam_link_result");
    return result;
  } finally { peer.socket.destroy(); }
}

async function lookup(id: string, scopeId: string | null = SCOPE): Promise<RosterRow[]> {
  const result = await request({ kind: "lookup", scopeId, selector: { by: "id", value: id } });
  expect(result.kind).toBe("matches");
  return result.rows as RosterRow[];
}

function endpoint(row: RosterRow, scopeId = SCOPE): PinnedEndpoint {
  return { machineId: MACHINE, scopeId, sessionId: row.sessionId, endpointEpoch: row.endpointEpoch, pin: row.pin };
}

async function linkClient() {
  const api = await vi.importActual<typeof import("./roam-link-client.js")>("./roam-link-client.js").catch(() => undefined);
  expect(api?.requestLinkBroker).toBeTypeOf("function");
  return api!.requestLinkBroker;
}

async function fakeBroker(onFrame: (socket: net.Socket, frame: Record<string, unknown>) => void) {
  const dir = mkdtempSync(join(testTmpDir(), "pin-fake-"));
  mkdirSync(join(dir, "intercom"), { mode: 0o700 });
  const path = join(dir, "intercom", "broker.sock");
  const server = net.createServer(socket => {
    socket.on("error", () => {});
    socket.on("data", createMessageReader(value => onFrame(socket, value as Record<string, unknown>), () => socket.destroy()));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
  chmodSync(path, 0o600);
  return { dir, async close() {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  } };
}
function fakeHealth(socket: net.Socket, frame: Record<string, unknown>, feature = true, instance = true) {
  writeMessage(socket, { type: "health_ok", requestId: frame.requestId, protocol: "pi-intercom", version: 1,
    implementation: "spider", features: feature ? [INTERCOM_LINK_FEATURE] : [], ...(instance ? { brokerInstanceId: "instance-1" } : {}) });
}

beforeAll(async () => {
  migrate(db, "global", { machineId: MACHINE, globalRoot: root });
  db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({
    enabled: true, role: "hub", machineId: MACHINE, hubMachineId: MACHINE, peers: [], discoveryRoots: [],
    coreUnit: "core", syncMs: 10_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom(),
  }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: MACHINE }), { mode: 0o600 });
  await buildIntercom(buildDir);
  broker = startTestBroker(process.execPath, [join(buildDir, "broker.mjs")], {
    env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: agentDir, SPIDER_GLOBAL_ROOT: root },
    stdio: ["ignore", "pipe", "pipe"],
  }, "suite");
  const [line] = await once(broker.stdout!, "data");
  expect(String(line)).toContain("Intercom broker started");
}, 30_000);

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  db.prepare("DELETE FROM session_homes").run();
  db.prepare("DELETE FROM roam_cursors WHERE peer_machine=''").run();
  db.prepare("UPDATE roam_meta SET machine_id=?, store_key='global' WHERE id=1").run(MACHINE);
  rmSync(join(root, "roam", "away-homes"), { recursive: true, force: true });
});
afterAll(async () => {
  if (broker) await stopTestBroker(broker);
  db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(buildDir, { recursive: true, force: true });
});

it("negotiates the private broker client before looking up and rechecking an endpoint", async () => {
  const requestLinkBroker = await linkClient();
  await register("client-target", { name: "Client target" });
  expect(await requestLinkBroker(agentDir, { kind: "ready" }))
    .toEqual({ kind: "ready", brokerInstanceId: expect.any(String) });
  const found = await requestLinkBroker(agentDir, {
    kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "client-target" },
  });
  expect(found).toMatchObject({ kind: "matches", rows: [{ sessionId: "client-target", pin: { kind: "resident" } }] });
  if (found.kind !== "matches") throw new Error("Expected a live match");
  expect(await requestLinkBroker(agentDir, { kind: "recheck", endpoint: endpoint(found.rows[0]) })).toEqual({ kind: "checked" });
});

it("does not submit to an old broker or trust readiness without an instance ID", async () => {
  const requestLinkBroker = await linkClient();
  for (const [feature, instance] of [[false, true], [true, false]] as const) {
    let submissions = 0;
    const fake = await fakeBroker((socket, frame) => {
      if (frame.type === "health") fakeHealth(socket, frame, feature, instance);
      else submissions++;
    });
    try {
      expect(await requestLinkBroker(fake.dir, { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "anything" } }))
        .toEqual({ kind: "refused", code: "unsupported" });
      expect(submissions).toBe(0);
    } finally { await fake.close(); }
  }
  expect(await requestLinkBroker(".", { kind: "ready" })).toEqual({ kind: "refused", code: "unauthorized" });
  const unsafe = await fakeBroker((socket, frame) => { if (frame.type === "health") fakeHealth(socket, frame); });
  try {
    chmodSync(join(unsafe.dir, "intercom"), 0o755);
    expect(await requestLinkBroker(unsafe.dir, { kind: "ready" })).toEqual({ kind: "refused", code: "unauthorized" });
    chmodSync(join(unsafe.dir, "intercom"), 0o700);
    chmodSync(join(unsafe.dir, "intercom", "broker.sock"), 0o666);
    expect(await requestLinkBroker(unsafe.dir, { kind: "ready" })).toEqual({ kind: "refused", code: "unauthorized" });
  } finally { await unsafe.close(); }
});

it("does not submit a pinned operation to a replacement broker instance", async () => {
  const requestLinkBroker = await linkClient();
  let submissions = 0;
  const fake = await fakeBroker((socket, frame) => {
    if (frame.type === "health") fakeHealth(socket, frame);
    else { submissions++; writeMessage(socket, { type: "roam_link_result", requestId: frame.requestId, kind: "matches", rows: [] }); }
  });
  try {
    expect(await requestLinkBroker(fake.dir, { kind: "lookup", scopeId: SCOPE,
      selector: { by: "id", value: "anything" }, expectedBrokerInstanceId: "previous-instance" }))
      .toEqual({ kind: "refused", code: "changed" });
    expect(submissions).toBe(0);
  } finally { await fake.close(); }
});

it("rejects uncorrelated, extra-field, and non-advancing broker replies", async () => {
  const requestLinkBroker = await linkClient();
  const row = { sessionId: "alpha", endpointEpoch: "epoch", pin: { kind: "resident" } };
  for (const kind of ["wrong-request", "extra-row", "non-advancing", "unsorted", "oversize"] as const) {
    const fake = await fakeBroker((socket, frame) => {
      if (frame.type === "health") { fakeHealth(socket, frame); return; }
      const rows = kind === "extra-row" ? [{ ...row, cwd: "/secret" }] : kind === "unsorted"
        ? [{ ...row, sessionId: "charlie" }, { ...row, sessionId: "bravo" }] : kind === "oversize" ? Array(5000).fill(row) : [row];
      writeMessage(socket, { type: "roam_link_result", requestId: kind === "wrong-request" ? "someone-else" : frame.requestId,
        kind: "page", rows, nextCursor: kind === "non-advancing" ? "alpha" : null, complete: kind !== "non-advancing" });
      socket.end();
    });
    try {
      const result = await requestLinkBroker(fake.dir, { kind: "rosterPage", scopeId: SCOPE,
        ...(kind === "non-advancing" ? { cursor: "alpha" } : {}) });
      expect(result).toMatchObject({ kind: "refused" });
    } finally { await fake.close(); }
  }
});

it("reports an uncorrelated submission receipt as unknown after sending a delivery", async () => {
  const requestLinkBroker = await linkClient();
  const from = { machineId: MACHINE, scopeId: SCOPE, sessionId: "sender", endpointEpoch: "sender-epoch", pin: { kind: "resident" as const } };
  const target = { machineId: OTHER, scopeId: SCOPE, sessionId: "target", endpointEpoch: "target-epoch", pin: { kind: "resident" as const } };
  const operation = { kind: "deliver" as const, delivery: "send" as const, from, target, toMachineId: OTHER,
    generation: "generation", operationId: "operation", message: { id: "message", text: "hello", timestamp: 1 } };
  let submitted = false;
  const fake = await fakeBroker((socket, frame) => {
    if (frame.type === "health") { fakeHealth(socket, frame); return; }
    submitted = frame.kind === "submitLink";
    writeMessage(socket, { type: "roam_link_result", requestId: frame.requestId, kind: "submitted", result: {
      kind: "result", for: "deliver", operationId: "different-operation", machineId: OTHER,
      generation: operation.generation, outcome: { kind: "socket_delivered", id: operation.message.id },
    } });
  });
  try {
    const result = await requestLinkBroker(fake.dir, { kind: "submitLink", hubId: OTHER, operation, remainingMs: 10_000 });
    expect(submitted).toBe(true);
    expect(result).toEqual({ kind: "submitted", result: { kind: "result", for: "deliver", operationId: "operation", machineId: OTHER,
        generation: "generation", outcome: { kind: "unknown", id: "message" } } });
  } finally { await fake.close(); }
});

it("stops an empty incomplete page after a cursor rather than restarting", async () => {
  const requestLinkBroker = await linkClient();
  const fake = await fakeBroker((socket, frame) => {
    if (frame.type === "health") fakeHealth(socket, frame);
    else writeMessage(socket, { type: "roam_link_result", requestId: frame.requestId, kind: "page", rows: [], nextCursor: null, complete: false });
  });
  try {
    expect(await requestLinkBroker(fake.dir, { kind: "rosterPage", scopeId: SCOPE, cursor: "alpha" }))
      .toEqual({ kind: "refused", code: "incomplete" });
    expect(await requestLinkBroker(fake.dir, { kind: "rosterPage", scopeId: SCOPE }))
      .toEqual({ kind: "page", rows: [], nextCursor: null, complete: false });
  } finally { await fake.close(); }
});

it("honors a short deadline and a caller abort during health negotiation", async () => {
  const requestLinkBroker = await linkClient();
  let submissions = 0;
  const fake = await fakeBroker((_socket, frame) => { if (frame.type !== "health") submissions++; });
  try {
    expect(await requestLinkBroker(fake.dir, { kind: "lookup", scopeId: SCOPE,
      selector: { by: "id", value: "anything" }, deadlineMs: 40 })).toEqual({ kind: "refused", code: "unreachable" });
    const abort = new AbortController(); abort.abort();
    expect(await requestLinkBroker(fake.dir, { kind: "ready" }, abort.signal)).toEqual({ kind: "refused", code: "unreachable" });
    expect(submissions).toBe(0);
  } finally { await fake.close(); }
});

it("does not contact the broker after the local deadline has already elapsed", async () => {
  const requestLinkBroker = await linkClient();
  let healthChecks = 0;
  const fake = await fakeBroker((socket, frame) => { if (frame.type === "health") { healthChecks++; fakeHealth(socket, frame); } });
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(2500);
  try {
    expect(await requestLinkBroker(fake.dir, { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "anything" } }))
      .toEqual({ kind: "refused", code: "unreachable" });
    expect(healthChecks).toBe(0);
  } finally { clock.mockRestore(); await fake.close(); }
});

it("old_epoch_and_legacy_home_are_not_resident", async () => {
  await register("resident", { name: "Resident" });
  const [match] = await lookup("resident");
  expect(match.pin).toEqual({ kind: "resident" } satisfies EndpointPin);
  expect(await request({ kind: "recheck", endpoint: endpoint(match) })).toEqual({ kind: "checked" });

  await register("resident", { name: "Resident" });
  expect(await request({ kind: "recheck", endpoint: endpoint(match) })).toMatchObject({ kind: "refused", code: "changed" });

  const [fresh] = await lookup("resident");
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?, ?, 1, NULL, 1, 'running', NULL)")
    .run("resident", MACHINE);
  expect(await request({ kind: "recheck", endpoint: endpoint(fresh) })).toMatchObject({ kind: "refused", code: "changed" });
  expect(await lookup("resident")).toEqual([]);
  db.prepare("UPDATE session_homes SET state=NULL WHERE session_id='resident'").run();
  expect(await lookup("resident")).toEqual([]);
});

it("lists each eligible child in its exact scope and excludes old registrations", async () => {
  const child = await register("child", { name: "Child", liveId: "child-runtime" });
  await register("unnamed");
  await register("other", { name: "Other", scope: "scope-2" });
  await register("old", { name: "Old", feature: false });
  await register("fallback", { name: "generated", fallback: true });
  await register("unscoped", { scope: null });
  const page = await request({ kind: "rosterPage", scopeId: SCOPE });
  expect(page).toEqual({ kind: "page", complete: true, nextCursor: null, rows: [
    { sessionId: "child", name: "Child", endpointEpoch: expect.any(String), pin: { kind: "resident" } },
    { sessionId: "fallback", endpointEpoch: expect.any(String), pin: { kind: "resident" } },
    { sessionId: "unnamed", endpointEpoch: expect.any(String), pin: { kind: "resident" } },
  ] });
  const rows = page.rows as RosterRow[];
  expect(Object.keys(rows[0]).sort()).toEqual(["endpointEpoch", "name", "pin", "sessionId"]);
  expect(await lookup("child-runtime")).toEqual([]);
  expect(await lookup("other")).toEqual([]);
  expect(await lookup("old")).toEqual([]);
  expect(await lookup("other", "scope-2")).toHaveLength(1);
  expect(await lookup("unscoped")).toEqual([]);
  expect(await lookup("unscoped", null)).toMatchObject([{ sessionId: "unscoped", pin: { kind: "resident" } }]);
  expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "name", value: "cHILD" } }))
    .toMatchObject({ kind: "matches", rows: [{ sessionId: "child" }] });
  expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "name", value: "generated" } }))
    .toEqual({ kind: "matches", rows: [] });
  child.socket.destroy();
  await vi.waitFor(async () => expect(await lookup("child")).toEqual([]));
});

it("lists safe rows when a name or ID violates link Unicode rules", async () => {
  await register("bidi-name", { name: "ops\u202egpj.exe" });
  await register("invalid-\ud800", { name: "Invalid ID" });
  await register("healthy", { name: "Healthy" });
  expect(await request({ kind: "rosterPage", scopeId: SCOPE })).toEqual({ kind: "page", complete: true, nextCursor: null, rows: [
    { sessionId: "bidi-name", endpointEpoch: expect.any(String), pin: { kind: "resident" } },
    { sessionId: "healthy", name: "Healthy", endpointEpoch: expect.any(String), pin: { kind: "resident" } },
  ] });
});

it("updates explicit name lookup without changing the live endpoint pin", async () => {
  const peer = await register("renamed", { name: "Before" });
  const [before] = await lookup("renamed");
  peer.send({ type: "presence", name: "After" });
  peer.send({ type: "list", requestId: "presence-barrier" });
  await peer.take("sessions");
  expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "name", value: "Before" } }))
    .toEqual({ kind: "matches", rows: [] });
  expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "name", value: "After" } }))
    .toEqual({ kind: "matches", rows: [{ ...before, name: "After" }] });
  expect(await request({ kind: "recheck", endpoint: endpoint(before) })).toEqual({ kind: "checked" });
});

it("requires a running local home and the same epoch in the live registration", async () => {
  for (const id of ["homed", "stale", "away", "moving"]) await register(id, { epoch: id === "stale" ? 2 : 3 });
  await register("missing-registration-epoch");
  await register("stale-registration", { epoch: 3 });
  const insert = db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?, ?, ?, ?, 1, ?, ?)");
  insert.run("homed", MACHINE, 3, null, "running", null);
  insert.run("stale", MACHINE, 3, null, "running", null);
  insert.run("away", OTHER, 3, null, "running", null);
  insert.run("moving", MACHINE, 3, "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "moving", OTHER);
  insert.run("missing-registration-epoch", MACHINE, 3, null, "running", null);
  const [match] = await lookup("homed");
  expect(match.pin).toEqual({ kind: "homed", homeEpoch: 3 });
  expect(await request({ kind: "recheck", endpoint: endpoint(match) })).toEqual({ kind: "checked" });
  for (const id of ["stale", "away", "moving", "missing-registration-epoch", "stale-registration"]) expect(await lookup(id)).toEqual([]);
  expect(await request({ kind: "recheck", endpoint: { ...endpoint(match), machineId: OTHER } }))
    .toMatchObject({ kind: "refused", code: "changed" });
  expect(await request({ kind: "recheck", endpoint: { ...endpoint(match), pin: { kind: "resident" } } }))
    .toMatchObject({ kind: "refused", code: "changed" });
  db.prepare("UPDATE session_homes SET epoch=4 WHERE session_id='homed'").run();
  expect(await request({ kind: "recheck", endpoint: endpoint(match) })).toMatchObject({ kind: "refused", code: "changed" });
});

it("does not list a virgin-local hub session after an interrupted first move", async () => {
  await register("virgin-local");
  await register("healthy-virgin-peer");
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?, ?, 1, NULL, 1, 'running', NULL)")
    .run("virgin-local", MACHINE);
  expect(await lookup("virgin-local")).toEqual([]);
  expect(await request({ kind: "rosterPage", scopeId: SCOPE })).toMatchObject({ kind: "page", complete: true, rows: [{ sessionId: "healthy-virgin-peer" }] });
});

it("refuses an away-home fence, known-managed marker, wrong identity, and unreadable catalog", async () => {
  for (const id of ["fenced", "marked", "normal"]) await register(id);
  await publishAwayHomeFence(root, "fenced" as SessionId, {
    machineId: OTHER, epoch: 3, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId,
  });
  writeLocal(db, "relocate-managed", "marked", { synthetic: true });
  expect(await lookup("fenced")).toEqual([]);
  expect(await lookup("marked")).toEqual([]);
  expect(await lookup("normal")).toHaveLength(1);
  db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(OTHER);
  expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "normal" } }))
    .toMatchObject({ kind: "refused", code: "home-unreadable" });
  db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(MACHINE);
  writeFileSync(join(root, "roam", "machine.json"), "not-json", { mode: 0o600 });
  try {
    expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "normal" } }))
      .toMatchObject({ kind: "refused", code: "home-unreadable" });
  }
  finally { writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: MACHINE }), { mode: 0o600 }); }
});

it("does not accept a wire-supplied root, machine, or malformed endpoint", async () => {
  await register("target");
  const [row] = await lookup("target");
  for (const op of [
    { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "target" }, root: "/outside" },
    { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "target" }, machineId: OTHER },
    { kind: "rosterPage", scopeId: SCOPE, cursor: "" },
    { kind: "rosterPage", scopeId: SCOPE, maxBytes: 255 },
    { kind: "recheck", endpoint: { ...endpoint(row), extra: "untrusted" } },
  ]) expect(await request(op)).toEqual({ kind: "refused", code: "invalid" });
});

it("never guesses between duplicate live registrations of the same scoped session", async () => {
  await register("duplicate", { liveId: "runtime-one" });
  await register("duplicate", { liveId: "runtime-two" });
  expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "duplicate" } }))
    .toEqual({ kind: "refused", code: "incomplete" });
  expect(await request({ kind: "rosterPage", scopeId: SCOPE })).toEqual({ kind: "refused", code: "incomplete" });
});

it("excludes a damaged fence without hiding healthy peers", async () => {
  await register("damaged-fence");
  await register("healthy-fence-peer");
  await publishAwayHomeFence(root, "damaged-fence" as SessionId, {
    machineId: OTHER, epoch: 3, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId,
  });
  const file = join(root, "roam", "away-homes", `${createHash("sha256").update("damaged-fence").digest("hex")}.json`);
  expect(await readAwayHomeFence(root, "damaged-fence" as SessionId))
    .toEqual({ machineId: OTHER, epoch: 3, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  const valid = JSON.stringify({ version: 1, machineId: OTHER, epoch: 3, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  const assertPeer = async () => {
    expect(await lookup("damaged-fence")).toEqual([]);
    expect(await request({ kind: "rosterPage", scopeId: SCOPE })).toMatchObject({ kind: "page", complete: true, rows: [{ sessionId: "healthy-fence-peer" }] });
  };
  writeFileSync(file, "not-json");
  await expect(readAwayHomeFence(root, "damaged-fence" as SessionId)).rejects.toThrow();
  await assertPeer();
  writeFileSync(file, valid);
  chmodSync(file, 0o644);
  await assertPeer();
  chmodSync(file, 0o600);
  linkSync(file, `${file}.link`);
  await assertPeer();
});

it("ignores away-home directory mode on Windows but keeps the fence", async () => {
  await publishAwayHomeFence(root, "windows-fenced" as SessionId, {
    machineId: OTHER, epoch: 3, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId,
  });
  const directory = join(root, "roam", "away-homes");
  const file = join(directory, `${createHash("sha256").update("windows-fenced").digest("hex")}.json`);
  chmodSync(directory, 0o755);
  chmodSync(file, 0o644);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    if (platform.value !== "win32")
      expect(await inspectIntercomLocalPin(root, "windows-healthy", MACHINE)).toEqual({ kind: "unavailable" });
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    expect(await inspectIntercomLocalPin(root, "windows-healthy", MACHINE)).toEqual({ kind: "pinned", pin: { kind: "resident" } });
    expect(await inspectIntercomLocalPin(root, "windows-fenced", MACHINE)).toEqual({ kind: "excluded" });
  } finally { Object.defineProperty(process, "platform", platform); chmodSync(directory, 0o700); chmodSync(file, 0o600); }
});

it("refuses a global catalog in a directory another user could replace", async () => {
  await register("unsafe-root");
  expect(await lookup("unsafe-root")).toHaveLength(1);
  chmodSync(root, 0o777);
  try {
    expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "unsafe-root" } }))
      .toEqual({ kind: "refused", code: "home-unreadable" });
  } finally { chmodSync(root, 0o700); }
});

it("never creates an absent or corrupt local catalog to claim residency", async () => {
  const absent = join(root, "no-catalog");
  expect(await readIntercomLocalPin(absent, "session", MACHINE)).toBeNull();
  expect(existsSync(absent)).toBe(false);
  expect(intercomGlobalRoot({ SPIDER_GLOBAL_ROOT: "relative" })).toBeNull();
  expect(intercomGlobalRoot({ SPIDER_GLOBAL_ROOT: root })).toBe(root);
  expect(await readIntercomLocalPin(root, "session", OTHER)).toBeNull();
  const corrupt = mkdtempSync(join(testTmpDir(), "pin-corrupt-"));
  try {
    mkdirSync(join(corrupt, "roam"), { mode: 0o700 });
    for (const file of ["config.json", "machine.json"])
      writeFileSync(join(corrupt, "roam", file), readFileSync(join(root, "roam", file)), { mode: 0o600 });
    const database = join(corrupt, "spider.db");
    writeFileSync(database, "not a SQLite database", { mode: 0o600 });
    expect(await readIntercomLocalPin(corrupt, "session", MACHINE)).toBeNull();
    expect(readFileSync(database, "utf8")).toBe("not a SQLite database");
  } finally { rmSync(corrupt, { recursive: true, force: true }); }
});

it.each([
  { version: "22.18.0", sqlite: true, ready: false },
  { version: "22.19.0", sqlite: true, ready: false },
  { version: "22.23.4", sqlite: true, ready: true },
  { version: "22.23.4", sqlite: false, ready: false },
  { version: "26.4.0", sqlite: true, ready: true },
  { version: "26.4.1", sqlite: true, ready: false },
])("advertises readiness only for a supported Node and built-in SQLite ($version, $sqlite)", async ({ version, sqlite, ready }) => {
  if (sqlite) expect(prerequisiteDiagnostics({ ...healthyInventory(), nodeVersion: version })).toHaveLength(ready ? 0 : 1);
  const dir = mkdtempSync(join(testTmpDir(), "pin-version-"));
  const preload = `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} });
    const get = process.getBuiltinModule.bind(process);
    process.getBuiltinModule = id => id === "node:sqlite" && ${JSON.stringify(!sqlite)} ? undefined : get(id);
    await import(${JSON.stringify(pathToFileURL(join(buildDir, "broker.mjs")).href)});`;
  const versioned = startTestBroker(process.execPath, ["--input-type=module", "-e", preload], {
    env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: dir, SPIDER_GLOBAL_ROOT: root },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const [line] = await once(versioned.stdout!, "data");
    expect(String(line)).toContain("Intercom broker started");
    const peer = connection(dir);
    peer.send({ type: "health", requestId: "health" });
    const health = await peer.take("health_ok");
    expect(health.features).toContain(V0_INTERCOM_FEATURE);
    expect((health.features as string[]).includes(INTERCOM_LINK_FEATURE)).toBe(ready);
    const requestLinkBroker = await linkClient();
    expect(await requestLinkBroker(dir, { kind: "ready" })).toMatchObject(ready
      ? { kind: "ready", brokerInstanceId: expect.any(String) }
      : { kind: "refused", code: "unsupported" });
  } finally { await stopTestBroker(versioned); rmSync(dir, { recursive: true, force: true }); }
});

it("advertises a broker instance ID distinct from its endpoint credential", async () => {
  const dir = mkdtempSync(join(testTmpDir(), "pin-instance-"));
  const stateId = "00000000-0000-4000-8000-000000000001";
  const preload = `import crypto from "node:crypto";
    import { syncBuiltinESMExports } from "node:module";
    let next = 0;
    crypto.randomUUID = () => "00000000-0000-4000-8000-" + String(++next).padStart(12, "0");
    syncBuiltinESMExports();
    await import(${JSON.stringify(pathToFileURL(join(buildDir, "broker.mjs")).href)});`;
  const tcpDir = mkdtempSync(join(testTmpDir(), "pin-credential-"));
  const tcp = startTestBroker(process.execPath, ["--input-type=module", "-e", `Object.defineProperty(process, "platform", { value: "win32" }); ${preload}`], {
    env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: tcpDir, SPIDER_GLOBAL_ROOT: root, PI_INTERCOM_TRANSPORT: "tcp" }, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const [line] = await once(tcp.stdout!, "data");
    expect(String(line)).toContain("Intercom broker started");
    expect(JSON.parse(readFileSync(join(tcpDir, "intercom", "broker.port.json"), "utf8")).stateId).toBe(stateId);
  } finally { await stopTestBroker(tcp); rmSync(tcpDir, { recursive: true, force: true }); }
  const child = startTestBroker(process.execPath, ["--input-type=module", "-e", preload], {
    env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: dir, SPIDER_GLOBAL_ROOT: root }, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const [line] = await once(child.stdout!, "data");
    expect(String(line)).toContain("Intercom broker started");
    const peer = connection(dir);
    peer.send({ type: "health", requestId: "health" });
    const health = await peer.take("health_ok");
    expect(health.brokerInstanceId).toBeTypeOf("string");
    expect(health.brokerInstanceId).not.toBe(stateId);
  } finally { await stopTestBroker(child); rmSync(dir, { recursive: true, force: true }); }
});

it("retires broker readiness and live pins across a broker restart", async () => {
  const dir = mkdtempSync(join(testTmpDir(), "pin-restart-"));
  const requestLinkBroker = await linkClient();
  const launch = async () => {
    const child = startTestBroker(process.execPath, [join(buildDir, "broker.mjs")], {
      env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: dir, SPIDER_GLOBAL_ROOT: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [line] = await once(child.stdout!, "data");
    expect(String(line)).toContain("Intercom broker started");
    return child;
  };
  let child = await launch();
  try {
    await register("restart-resident", { agentDir: dir });
    const before = await requestLinkBroker(dir, { kind: "ready" });
    const found = await requestLinkBroker(dir, { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "restart-resident" } });
    if (before.kind !== "ready" || found.kind !== "matches") throw new Error("Expected a ready broker and live match");
    await stopTestBroker(child);
    child = await launch();
    await register("restart-resident", { agentDir: dir });
    const after = await requestLinkBroker(dir, { kind: "ready" });
    expect(after.kind).toBe("ready");
    if (after.kind !== "ready") throw new Error("Expected a ready replacement broker");
    expect(after.brokerInstanceId).not.toBe(before.brokerInstanceId);
    expect(await requestLinkBroker(dir, { kind: "recheck", endpoint: endpoint(found.rows[0]), expectedBrokerInstanceId: before.brokerInstanceId }))
      .toEqual({ kind: "refused", code: "changed" });
    expect(await requestLinkBroker(dir, { kind: "recheck", endpoint: endpoint(found.rows[0]), expectedBrokerInstanceId: after.brokerInstanceId }))
      .toEqual({ kind: "refused", code: "changed" });
  } finally { await stopTestBroker(child); rmSync(dir, { recursive: true, force: true }); }
});

it("reads a live resident through the selected Node executable", async () => {
  const dir = mkdtempSync(join(testTmpDir(), "pin-runtime-"));
  const node = process.env.SPIDER_INTERCOM_TEST_NODE || process.execPath;
  const asVersion = process.env.SPIDER_INTERCOM_TEST_NODE_AS;
  const preload = `${asVersion ? `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(asVersion)} });` : ""}
    await import(${JSON.stringify(pathToFileURL(join(buildDir, "broker.mjs")).href)});`;
  const child = startTestBroker(node, ["--input-type=module", "-e", preload], {
    env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: dir, SPIDER_GLOBAL_ROOT: root },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const [line] = await once(child.stdout!, "data");
    expect(String(line)).toContain("Intercom broker started");
    await register("runtime-resident", { agentDir: dir });
    const requestLinkBroker = await linkClient();
    expect(await requestLinkBroker(dir, { kind: "ready" })).toMatchObject({ kind: "ready" });
    expect(await requestLinkBroker(dir, { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "runtime-resident" } }))
      .toMatchObject({ kind: "matches", rows: [{ sessionId: "runtime-resident", pin: { kind: "resident" } }] });
  } finally { await stopTestBroker(child); rmSync(dir, { recursive: true, force: true }); }
});

it("reports an incomplete page when its monotonic call deadline expires", async () => {
  const dir = mkdtempSync(join(testTmpDir(), "pin-clock-"));
  const preload = `let now = 0;
    Object.defineProperty(globalThis.performance, "now", { value: () => { now += 100; return now; } });
    await import(${JSON.stringify(pathToFileURL(join(buildDir, "broker.mjs")).href)});`;
  const clocked = startTestBroker(process.execPath, ["--input-type=module", "-e", preload], {
    env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: dir, SPIDER_GLOBAL_ROOT: root },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const [line] = await once(clocked.stdout!, "data");
    expect(String(line)).toContain("Intercom broker started");
    await register("deadline", { agentDir: dir });
    expect(await request({ kind: "rosterPage", scopeId: SCOPE, deadlineMs: 150 }, dir))
      .toEqual({ kind: "page", rows: [], nextCursor: null, complete: false });
    expect(await request({ kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "deadline" }, deadlineMs: 150 }, dir))
      .toEqual({ kind: "refused", code: "incomplete" });
  } finally { await stopTestBroker(clocked); rmSync(dir, { recursive: true, force: true }); }
});

it("honors the page byte cap even for a long private correlation ID", async () => {
  const boundaryId = "漢".repeat(48);
  const boundary = { type: "roam_link", requestId: boundaryId, kind: "rosterPage", deadlineMs: 1500, scopeId: SCOPE, maxBytes: 256 };
  expect(parseLinkBrokerRequest(boundary)).not.toBeNull();
  const page = await request(boundary);
  expect(Buffer.byteLength(JSON.stringify({ type: "roam_link_result", requestId: boundaryId, ...page }), "utf8") + 4).toBeLessThanOrEqual(256);
  const requestId = "漢".repeat(64);
  const op = { type: "roam_link", requestId, kind: "rosterPage", deadlineMs: 1500, scopeId: SCOPE, maxBytes: 256 };
  if (parseLinkBrokerRequest(op)) {
    const result = await request(op);
    expect(Buffer.byteLength(JSON.stringify({ type: "roam_link_result", requestId, ...result }), "utf8") + 4).toBeLessThanOrEqual(256);
  } else {
    expect(parseLinkBrokerRequest(op)).toBeNull();
  }
});

it("returns ordered byte-bounded pages with an exclusive cursor and rejects invalid cursors", async () => {
  for (const id of ["zeta", "alpha", "gamma", "beta", "delta"])
    await register(id, { name: id.repeat(5) + "🦊".repeat(12) + '"'.repeat(10) });
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let count = 0; count < 10; count++) {
    const result = await request({ kind: "rosterPage", scopeId: SCOPE, maxBytes: 430, ...(cursor ? { cursor } : {}) });
    expect(result.kind).toBe("page");
    expect(Buffer.byteLength(JSON.stringify({ type: "roam_link_result", requestId: "request", ...result })) + 4).toBeLessThanOrEqual(430);
    const rows = result.rows as RosterRow[];
    seen.push(...rows.map(row => row.sessionId));
    if (result.complete) { expect(result.nextCursor).toBeNull(); break; }
    expect(typeof result.nextCursor).toBe("string");
    expect(String(result.nextCursor) > (cursor ?? "")).toBe(true);
    cursor = result.nextCursor as string;
  }
  expect(seen).toEqual(["alpha", "beta", "delta", "gamma", "zeta"]);
  expect(await request({ kind: "rosterPage", scopeId: SCOPE, cursor: "bad\ncursor" }))
    .toMatchObject({ kind: "refused", code: "invalid" });
  const tooSmall = await request({ kind: "rosterPage", scopeId: SCOPE, maxBytes: 256 });
  expect(tooSmall).toMatchObject({ kind: "page", rows: [], complete: false, nextCursor: null });
});


it.each([true, false])("refuses broker-only negotiated ask metadata from a session socket (%s)", async linkAsk => {
  const sender = await register("marker-sender");
  await register("marker-recipient");
  sender.send({ type: "send", to: "live-marker-recipient", message: {
    id: "local-ask", timestamp: 1, content: { text: "not a negotiated ask" }, expectsReply: true, remainingMs: 1000, linkAsk,
  } });
  expect(await sender.take("delivery_failed", "delivered")).toMatchObject({ code: "E_INVALID_MESSAGE" });
});

it("routes only production client registrations with the host flag", async () => {
  const { IntercomClient } = await import("./client.js");
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousScope = process.env.PI_INTERCOM_SCOPE_ID;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_INTERCOM_SCOPE_ID = SCOPE;
  const optedIn = new IntercomClient(), old = new IntercomClient();
  try {
    const registration = { cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 };
    await optedIn.connect({ ...registration, name: "Production child", address: { scopeId: SCOPE, sessionId: "production-child" } },
      "production-runtime-id", { intercomLink: true });
    await old.connect({ ...registration, name: "Production old", address: { scopeId: SCOPE, sessionId: "production-old" } }, "production-old");
    expect(await lookup("production-old")).toEqual([]);
    expect(await lookup("production-runtime-id")).toEqual([]);
    expect(await lookup("production-child", "different-scope")).toEqual([]);
    expect(await lookup("production-child")).toEqual([{ sessionId: "production-child", name: "Production child",
      endpointEpoch: expect.any(String), pin: { kind: "resident" } }]);
  } finally {
    await Promise.all([optedIn.disconnect(), old.disconnect()]);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousScope === undefined) delete process.env.PI_INTERCOM_SCOPE_ID;
    else process.env.PI_INTERCOM_SCOPE_ID = previousScope;
  }
});
