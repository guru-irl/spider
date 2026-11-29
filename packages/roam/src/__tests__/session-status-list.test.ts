import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, openDb, type Db } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import { DEFAULT_LIMITS, disabledIntercom, type RoamConfig } from "../contracts";
import { createV0Runtime } from "../relocate/runtime";
import { requestV0Services, serveV0Control } from "../relocate/service";
import * as stopStore from "../relocate/session-stop-store";
import type { RunningHome, SessionId, StoppedHome } from "../relocate/types";

const hub = "11111111-1111-4111-8111-111111111111";
const id = (n: number) => `session-${String(n).padStart(3, "0")}` as SessionId;
const frame = (request: unknown) => JSON.stringify({ version: 1, kind: "session-status", request }) + "\n";
const cleanups: (() => void | Promise<void>)[] = [];

type Row = {
  sessionId: string; name: string | null; machineId: string; homeEpoch: number;
  homeState: string; status: string | null; reason: string | null; observedAt: number | null;
};
type Reply = { version: number; kind?: string; error?: string; result: { rows: Row[]; truncated: boolean } };

afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function rootFixture() {
  const root = mkdtempSync(join(testTmpDir(), "s14-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("HC_SOCKET", join(root, "hc.sock"));
  vi.stubEnv("HC_SESSION", "status-list-fixture");
  return root;
}

function raw(file: string, data: string): Promise<Buffer> {
  return new Promise((done, reject) => {
    const socket = createConnection(file), chunks: Buffer[] = [];
    socket.on("connect", () => socket.write(data));
    socket.on("data", bytes => chunks.push(Buffer.from(bytes)));
    socket.on("end", () => done(Buffer.concat(chunks)));
    socket.on("error", reject);
  });
}
const decode = (bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as Reply;

async function fixture() {
  const root = rootFixture();
  const db = openDb(join(root, "spider.db")), project = openDb(join(root, "project.db"));
  migrate(db, "global", { machineId: hub, globalRoot: root });
  migrate(project, "worktree", { machineId: hub, globalRoot: root });
  db.exec("UPDATE roam_meta SET store_key='global', capture_enabled=1");
  db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('project',?,?,1,1)")
    .run(root, project.raw.name);
  const config: RoamConfig = { enabled: true, role: "hub", machineId: hub, hubMachineId: hub, peers: [], discoveryRoots: [],
    coreUnit: "fixture", syncMs: 120_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  const networkCalls: string[] = [];
  const unused = async () => { networkCalls.push("unexpected"); throw new Error("unexpected peer call"); };
  const runtime = createV0Runtime(root, { liveHub: true, openCore: () => ({ config, db, root, close: () => db.close() }),
    transport: { resolve: unused, bootstrapProbe: unused, exec: unused, read: unused, write: unused, run: unused } });
  cleanups.push(() => project.close(), () => runtime.close());
  const server = await serveV0Control(root, runtime.services);
  cleanups.push(() => server.close());
  return { root, db, project, networkCalls, file: join(root, "roam", "relocate.sock") };
}

function insertHome(db: Db, sessionId: SessionId, state: "running" | "stopped" = "running") {
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,7,NULL,100,?,NULL)")
    .run(sessionId, hub, state);
}

function saveConfirmedStop(db: Db, sessionId: SessionId) {
  const stopped: StoppedHome = { sessionId, machineId: hub, epoch: 7, moveId: null, updatedAt: 100, state: "stopped", destination: null };
  const expected: RunningHome = { ...stopped, epoch: 6, state: "running" };
  stopStore.createSessionStopStore(db).write({ action: "stop", operationId: `stop-${sessionId}`, expected, committed: stopped,
    mode: "graceful", displaced: [], contactReason: null, observations: [{ sessionId, machineId: hub, home: stopped,
      bootId: "fixture-boot", observedAt: 123, evidence: { kind: "confirmed", owner: null } }] });
}

function saveStarting(db: Db, sessionId: SessionId, reason: string) {
  const running: RunningHome = { sessionId, machineId: hub, epoch: 7, moveId: null, updatedAt: 100, state: "running", destination: null };
  const expected: StoppedHome = { ...running, epoch: 6, state: "stopped" };
  stopStore.createSessionStopStore(db).write({ action: "start", operationId: `start-${sessionId}`, expected,
    committed: running, observedAt: null, contactReason: reason });
}

it("caps cached rows and keeps a stopped session without a pane", async () => {
  const f = await fixture();
  f.db.raw.transaction(() => {
    for (let n = 0; n < 130; n++) insertHome(f.db, id(n), n === 0 ? "stopped" : "running");
    f.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('legacy-only',?,1,NULL,100)").run(hub);
    saveConfirmedStop(f.db, id(0));
    f.project.prepare("INSERT INTO sessions(id,name,started_at) VALUES (?, ?, 1)").run(id(1), "Readable name");
    f.project.prepare("INSERT INTO sessions(id,name,started_at) VALUES (?, ?, 1)").run(id(129), "Outside this page");
  })();
  f.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('missing',?,?,1,1)")
    .run(f.root, join(f.root, "missing.db"));

  const firstFrame = decode(await raw(f.file, frame({ limit: 1 })));
  expect(firstFrame).toMatchObject({ version: 1, kind: "session-status" });
  expect(firstFrame.result.rows).toHaveLength(1);
  expect(firstFrame.result.truncated).toBe(true);
  expect(firstFrame.result.rows[0]).toEqual({ sessionId: id(0), name: null, machineId: hub, homeEpoch: 7,
    homeState: "stopped", status: "stopped", reason: null, observedAt: 123 });

  const cappedFrame = decode(await raw(f.file, frame({ limit: 130 })));
  expect(cappedFrame.kind).toBe("session-status");
  const capped = cappedFrame.result;
  expect(capped.rows).toHaveLength(128);
  expect(capped.truncated).toBe(true);
  expect(capped.rows.map(row => row.sessionId)).toEqual(Array.from({ length: 128 }, (_, n) => id(n)));
  expect(capped.rows).toContainEqual(expect.objectContaining({ sessionId: id(0), name: null, status: "stopped" }));
  expect(capped.rows).toContainEqual(expect.objectContaining({ sessionId: id(1), name: "Readable name" }));
  expect(capped.rows.some(row => row.sessionId === "legacy-only")).toBe(false);
  expect(capped.rows.every(row => Object.keys(row).sort().join(",") ===
    "homeEpoch,homeState,machineId,name,observedAt,reason,sessionId,status")).toBe(true);

  const client = requestV0Services(f.root);
  expect(typeof client.sessionStatuses).toBe("function");
  expect(await client.sessionStatuses({ limit: 130 })).toEqual(capped);
  expect(await client.sessionStatus({ sessionId: id(0) })).toMatchObject({ homeState: "stopped", status: "stopped" });
  const invalid = [{ limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: Number.MAX_SAFE_INTEGER + 1 },
    { limit: "1" }, { limit: null }, { limit: 1, sessionId: id(0) }, { limit: 1, extra: true }, {}];
  for (const request of invalid) expect(decode(await raw(f.file, frame(request))).error).toBe("invalid-arguments");
  expect(f.networkCalls).toEqual([]);
});

it("bounds the cached reader independently of the socket", async () => {
  const f = await fixture();
  for (let n = 0; n < 130; n++) insertHome(f.db, id(n));
  expect(typeof stopStore.readCachedSessionStatuses).toBe("function");
  const result = stopStore.readCachedSessionStatuses(f.db, Number.MAX_SAFE_INTEGER, 1_000);
  expect(result.rows).toHaveLength(128);
  expect(result.truncated).toBe(true);
  for (const limit of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    expect(() => stopStore.readCachedSessionStatuses(f.db, limit, 1_000)).toThrow();
  }
  expect(f.networkCalls).toEqual([]);
});

it("enforces the requested and server limits on a list handler's reply", async () => {
  const root = rootFixture();
  const unused = async () => { throw new Error("unexpected legacy call"); };
  const rows = Array.from({ length: 130 }, (_, n) => ({ sessionId: id(n), name: null, machineId: hub,
    homeEpoch: 7, homeState: "running" as const, status: null, reason: null, observedAt: null }));
  const server = await serveV0Control(root, { sync: unused, relocate: unused, setHome: unused,
    sessionStatuses: async () => ({ rows, truncated: false }) });
  cleanups.push(() => server.close());
  const file = join(root, "roam", "relocate.sock");
  const capped = decode(await raw(file, frame({ limit: 130 })));
  expect(capped.kind).toBe("session-status");
  expect(capped.result.rows).toHaveLength(128);
  expect(capped.result.truncated).toBe(true);
  const single = decode(await raw(file, frame({ limit: 1 })));
  expect(single.result.rows).toHaveLength(1);
  expect(single.result.truncated).toBe(true);
});

it("marks only a genuinely incomplete cached list as truncated", async () => {
  const f = await fixture();
  insertHome(f.db, id(0)); insertHome(f.db, id(1));
  f.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('legacy-only',?,1,NULL,100)").run(hub);
  const full = decode(await raw(f.file, frame({ limit: 2 })));
  expect(full.kind).toBe("session-status");
  expect(full.result).toMatchObject({ truncated: false, rows: [{ sessionId: id(0) }, { sessionId: id(1) }] });
  expect(decode(await raw(f.file, frame({ limit: 1 }))).result).toMatchObject({ truncated: true, rows: [{ sessionId: id(0) }] });
  expect(f.networkCalls).toEqual([]);
});

it("looks up names only for selected home IDs and tolerates unreadable metadata", async () => {
  const f = await fixture();
  insertHome(f.db, id(0)); insertHome(f.db, id(1));
  const limited = openDb(join(f.root, "limited.db"));
  limited.exec(`CREATE TABLE names(id TEXT PRIMARY KEY, name TEXT);
    CREATE VIEW sessions AS SELECT id, CASE WHEN id='session-001' THEN json_extract('invalid json', '$') ELSE name END AS name FROM names;`);
  limited.prepare("INSERT INTO names VALUES (?, 'Selected name'), (?, 'Outside page')").run(id(0), id(1));
  limited.close();
  const corrupt = join(f.root, "unreadable.db");
  writeFileSync(corrupt, "not a database");
  const register = f.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)");
  register.run("limited", f.root, join(f.root, "limited.db"));
  register.run("unreadable", f.root, corrupt);
  const reply = decode(await raw(f.file, frame({ limit: 1 })));
  expect(reply.kind).toBe("session-status");
  expect(reply.result).toMatchObject({ truncated: true, rows: [{ sessionId: id(0), name: "Selected name" }] });
  expect(f.networkCalls).toEqual([]);
});

it("trims whole rows to the encoded socket budget for escaped multibyte names and reasons", async () => {
  const f = await fixture();
  const name = '界\\"\n'.repeat(4_000), reason = 'Pending 界 \\" '.repeat(3_500);
  for (let n = 0; n < 18; n++) {
    insertHome(f.db, id(n));
    f.project.prepare("INSERT INTO sessions(id,name,started_at) VALUES (?, ?, 1)").run(id(n), name);
    saveStarting(f.db, id(n), reason);
  }
  const bytes = await raw(f.file, frame({ limit: 128 }));
  const reply = decode(bytes);
  expect(reply.kind).toBe("session-status");
  expect(bytes.byteLength).toBeLessThanOrEqual(1_048_576);
  expect(reply.result.truncated).toBe(true);
  expect(reply.result.rows.length).toBeGreaterThan(0);
  expect(reply.result.rows.length).toBeLessThan(18);
  for (const row of reply.result.rows) expect(row).toMatchObject({ name, reason, status: "starting" });
  const received = await requestV0Services(f.root).sessionStatuses({ limit: 128 });
  expect(received).toEqual(reply.result);
  expect(f.networkCalls).toEqual([]);
});

it("returns an empty truncated list when a single row exceeds the reply budget", async () => {
  const f = await fixture();
  insertHome(f.db, id(0));
  saveStarting(f.db, id(0), "界".repeat(400_000));
  const bytes = await raw(f.file, frame({ limit: 1 }));
  const reply = decode(bytes);
  expect(reply.kind).toBe("session-status");
  expect(bytes.byteLength).toBeLessThanOrEqual(1_048_576);
  expect(reply.result).toEqual({ rows: [], truncated: true });
});

it("refuses the list when the server has no list handler", async () => {
  const root = rootFixture();
  const unused = async () => { throw new Error("unexpected legacy call"); };
  const server = await serveV0Control(root, { sync: unused, relocate: unused, setHome: unused });
  cleanups.push(() => server.close());
  expect(decode(await raw(join(root, "roam", "relocate.sock"), frame({ limit: 1 }))).error).toBe("unsupported-control");
});

const validRow: Row = { sessionId: id(0), name: "name", machineId: hub, homeEpoch: 7,
  homeState: "running", status: null, reason: null, observedAt: null };
it.each([
  ["non-array rows", { rows: null, truncated: false }],
  ["non-boolean truncation", { rows: [validRow], truncated: 0 }],
  ["too many rows", { rows: [validRow, { ...validRow, sessionId: id(1) }], truncated: false }],
  ["unmanaged home", { rows: [{ ...validRow, homeState: null, machineId: null, homeEpoch: null }], truncated: false }],
  ["invalid name", { rows: [{ ...validRow, name: 7 }], truncated: false }],
  ["private field", { rows: [{ ...validRow, file: "/private" }], truncated: false }],
  ["inconsistent status", { rows: [{ ...validRow, status: "stopped", observedAt: null }], truncated: false }],
] as const)("rejects a malformed list reply with %s", async (_label, result) => {
  const root = rootFixture(), dir = join(root, "roam"), file = join(dir, "relocate.sock");
  mkdirSync(dir, { mode: 0o700 });
  const server = createServer(socket => socket.once("data", () => socket.end(JSON.stringify({ version: 1, kind: "session-status", result }) + "\n")));
  await new Promise<void>(done => server.listen(file, done)); chmodSync(file, 0o600);
  cleanups.push(() => new Promise<void>(done => server.close(() => done())));
  const client = requestV0Services(root);
  expect(typeof client.sessionStatuses).toBe("function");
  await expect(client.sessionStatuses({ limit: 1 })).rejects.toThrow();
});
