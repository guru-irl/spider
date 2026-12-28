import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { buildFixture } from "../../../../scripts/test-bundle";
import { buildRoamFixture } from "../../../../scripts/test-bundle-fixtures.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import * as storeLinks from "@spider/db-core/roam/store-links";
import { linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { canonicalScopedJson, scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { assertPlannedStore, assertStoreMayCreate, isUnprovedSeed, readBinding, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, nativeInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { transfer } from "../../../db-core/src/__tests__/roam-apply-fixture";
import { handleAgentOperation } from "../agent";
import { DEFAULT_LIMITS, disabledIntercom, type AgentPorts, type Peer, type RoamConfig, type Transport } from "../contracts";
import { backupStores, collectStores, convertStores } from "../deploy-min-data";
import { openJournal } from "../journal";
import { sealedThrough } from "../ledger-upgrade-sync";
import { createStorePort } from "../stores";
import { joinUnplannedStore } from "../unplanned-join";
import { receiveUnplannedJoin } from "../unplanned-receive";
import { assertLedgerArrival } from "../relocate/ledger-gate";
import type { RelocateId, SessionId } from "../relocate/types";

const KEY = "repo:fixture-repo" as const;
const WORK = "worktree:fixture-repo:fixture-workspace" as const;
const peer: Peer = { machineId: BOX, alias: "box.fixture.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/global" };
const config = (machineId: string, role: "hub" | "box"): RoamConfig => ({ enabled: true, role, machineId, hubMachineId: HUB,
  peers: role === "hub" ? [peer] : [], discoveryRoots: [], coreUnit: "fixture", syncMs: 10000,
  limits: { ...DEFAULT_LIMITS }, intercom: disabledIntercom() });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fleet(withForeignRun = false) {
  vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.SPIDER_GLOBAL_ROOT!);
  const { sources: [hub], control } = nativeInput(true);
  chmodSync(join(hub.globalRoot, "roam"), 0o700);
  const global = openDb(join(hub.globalRoot, "spider.db"));
  global.exec("UPDATE roam_meta SET capture_enabled=1"); global.close();
  const old = openDb(hub.repos[0].path);
  old.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(KEY);
  old.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('old','insight','old memory','active','user',1)");
  expect(old.prepare("SELECT schema_version FROM roam_changes WHERE entity='memory'").pluck().get()).toBe(14);
  old.close();
  const work = openDb(hub.projects[0].path);
  work.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'orphan',1,'held',1,0)").run("f".repeat(32));
  if (withForeignRun) {
    work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,?,?,?,?)").run("old-run", "another-agent", "worker", "done", HUB);
    work.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES (?,?,?,?,?)")
      .run("a".repeat(32), "old-run", "another-agent", 1, "note");
  }
  work.close();
  const box = createReplica("global", BOX);
  box.db.exec("UPDATE roam_meta SET capture_enabled=1"); box.db.close();
  renameSync(join(box.root, "store.db"), join(box.root, "spider.db"));
  mkdirSync(join(box.root, "roam"), { mode: 0o700 });
  const dir = join(box.root, "deploy"); mkdirSync(dir);
  const hubPart = collectStores(hub.globalRoot, control, HUB, backupStores(hub.globalRoot, control, false), false);
  const boxPart = collectStores(box.root, dir, BOX, backupStores(box.root, dir, false), false);
  const parts = [hubPart, boxPart];
  const homes = parts.flatMap(part => convertStores(parts, part.machine, "fixture", null));
  for (const part of parts) convertStores(parts, part.machine, "fixture", homes);
  const hubDb = openDb(join(hub.globalRoot, "spider.db")), boxDb = openDb(join(box.root, "spider.db"));
  const source = openDb(hub.repos[0].path);
  const meta = source.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string };
  const stat = statSync(source.raw.name, { bigint: true });
  linkVerifiedStore(hubDb, { key: KEY, file: source.raw.name, storage: "native", machineId: HUB,
    streamId: meta.stream_id, dev: String(stat.dev), ino: String(stat.ino) });
  const boxConfig = config(BOX, "box"), adapter = createStorePort(boxConfig, boxDb);
  const journal = openJournal(join(box.root, "operations", "journal.db"));
  const ports: AgentPorts = { config: boxConfig, root: join(box.root, "roam", "staging"), journal, openStore: adapter.openStore };
  const transport = {
    async resolve(p: Peer) { return p; },
    async exec(_p: Peer, argv: readonly string[], options: { stdin?: Buffer }) {
      if (argv[0] !== "roam" || argv[1] !== "agent") throw new Error("unexpected command");
      if (argv[2] === "--v0") {
        expect(JSON.parse(options.stdin!.toString())).toEqual({ version: 1, kind: "hello" });
        return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, machineId: BOX, pi: true, spider: true, sessionFilterV1: 1, repoMemoryStartV1: true } }));
      }
      return Buffer.from(JSON.stringify(await handleAgentOperation(JSON.parse(argv[2]), ports)));
    },
  } as unknown as Transport;
  const close = () => { adapter.close(); source.close(); boxDb.close(); hubDb.close(); };
  return { hub, box, hubDb, boxDb, boxConfig, source, adapter, ports, transport, close, hubConfig: config(HUB, "hub") };
}

function registerOldProject(f: ReturnType<typeof fleet>, name: string) {
  const project = join(f.box.root, name), dir = join(project, ".spider");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const work = createReplica("worktree", BOX), repo = createReplica("repo", BOX);
  work.db.prepare("UPDATE roam_meta SET store_key=?").run("worktree:older-project:old-workspace");
  repo.db.prepare("UPDATE roam_meta SET store_key=?").run("repo:older-project");
  work.db.close(); repo.db.close();
  const workFile = join(dir, "project.db"), repoFile = join(dir, "repo.db");
  renameSync(join(work.root, "store.db"), workFile);
  renameSync(join(repo.root, "store.db"), repoFile);
  f.boxDb.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
    .run(project, project, workFile);
  return { project, workFile, repoFile };
}

it("refuses an old peer before creating a sealed repo receiver", async () => {
  const f = fleet();
  try {
    const source = () => f.source.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
    const before = source();
    const transport: Transport = { ...f.transport, async exec(peer, argv, options) {
      const bytes = await f.transport.exec(peer, argv, options);
      if (argv[2] !== "--v0") return bytes;
      const reply = JSON.parse(bytes.toString());
      delete reply.value.repoMemoryStartV1;
      return Buffer.from(JSON.stringify(reply));
    } };
    await expect(joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY,
      transport, operationId: "old-peer" })).rejects.toThrow(/has to be updated first/);
    expect(source()).toEqual(before);
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    expect(f.hubDb.prepare("SELECT peer_stream FROM roam_cursors WHERE peer_stream LIKE 'spider-local:unplanned-pair:%'").all()).toEqual([]);
  } finally { f.close(); }
}, 60_000);

it("joins both stores beside a different registered v14 project, but refuses matching keys", async () => {
  const f = fleet(), work = openDb(f.hub.projects[0].path);
  try {
    const old = registerOldProject(f, "older-project");
    for (const [file, key, original] of [[old.repoFile, KEY, "repo:older-project"],
      [old.workFile, WORK, "worktree:older-project:old-workspace"]] as const) {
      const registered = openDb(file);
      try {
        expect(Number(registered.pragma("user_version"))).toBe(14);
        registered.prepare("UPDATE roam_meta SET store_key=?").run(key);
        expect(() => assertStoreMayCreate(f.boxDb, key, { hubSaysUnplanned: true })).toThrow("Registered store is present or unfinished");
        expect(readStoreLink(f.boxDb, key)).toBeUndefined();
        registered.prepare("UPDATE roam_meta SET store_key=?").run(original);
      } finally { registered.close(); }
    }
    for (const key of [KEY, WORK] as const) {
      expect(() => assertStoreMayCreate(f.boxDb, key, { hubSaysUnplanned: true })).not.toThrow();
    }
    assignStoreKey(work, WORK);
    const streamId = work.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = statSync(work.raw.name, { bigint: true });
    linkVerifiedStore(f.hubDb, { key: WORK, file: work.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
    for (const key of [KEY, WORK] as const) {
      await joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key,
        transport: f.transport, operationId: `join-older-${key === KEY ? "repo" : "work"}` });
      expect(readStoreLink(f.boxDb, key)?.storage).toBe("private");
      expect(() => assertPlannedStore(f.boxDb, key, f.adapter.openStore(key).db)).not.toThrow();
    }
    for (const [file, original] of [[old.repoFile, "repo:older-project"], [old.workFile, "worktree:older-project:old-workspace"]] as const) {
      const registered = openDb(file);
      try {
        expect(Number(registered.pragma("user_version"))).toBe(14);
        expect(registered.prepare("SELECT store_key FROM roam_meta WHERE id=1").pluck().get()).toBe(original);
      } finally { registered.close(); }
    }
  } finally { work.close(); f.close(); }
}, 60_000);

it("accepts registered stores with null keys at current and older schemas", () => {
  const f = fleet();
  try {
    const old = registerOldProject(f, "null-key-project");
    const registered = openDb(old.repoFile);
    try {
      registered.exec("UPDATE roam_meta SET store_key=NULL");
      registered.pragma("user_version = 15");
      expect(() => assertStoreMayCreate(f.boxDb, KEY, { hubSaysUnplanned: true })).not.toThrow();
      registered.pragma("user_version = 14");
      expect(() => assertStoreMayCreate(f.boxDb, KEY, { hubSaysUnplanned: true })).not.toThrow();
    } finally { registered.close(); }
  } finally { f.close(); }
}, 60_000);

it("refuses missing metadata, unreadable and newer registered stores", () => {
  const f = fleet();
  try {
    for (const kind of ["old-no-row", "old-no-table", "current-no-row", "current-no-table", "newer", "unreadable"] as const) {
      const old = registerOldProject(f, `case-${kind}`);
      if (kind === "unreadable") writeFileSync(old.repoFile, "not a database");
      else {
        const registered = openDb(old.repoFile);
        try {
          if (kind.startsWith("current")) registered.pragma("user_version = 15");
          if (kind === "newer") registered.pragma("user_version = 16");
          if (kind.endsWith("no-row")) registered.exec("DELETE FROM roam_meta");
          if (kind.endsWith("no-table")) registered.exec("DROP TABLE roam_meta");
        } finally { registered.close(); }
      }
      expect(() => assertStoreMayCreate(f.boxDb, KEY, { hubSaysUnplanned: true }), kind).toThrow();
      expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
      f.boxDb.prepare("DELETE FROM projects WHERE project_key=?").run(old.project);
    }
  } finally { f.close(); }
}, 60_000);

it("accepts a fresh joined receiver only with a matching upgraded home and parent row", async () => {
  const f = fleet(), work = openDb(f.hub.projects[0].path);
  try {
    assignStoreKey(work, WORK);
    const streamId = work.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = statSync(work.raw.name, { bigint: true });
    linkVerifiedStore(f.hubDb, { key: WORK, file: work.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
    await joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key: WORK,
      transport: f.transport, operationId: "fresh-arrival" });
    const dest = f.adapter.openStore(WORK).db;
    dest.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('arriving',1,?)").run(HUB);
    const home = { sessionId: "arriving" as SessionId, machineId: BOX, epoch: 3, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId,
      updatedAt: 1, state: "running" as const, destination: null };
    f.boxDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,?,?,'running',NULL)")
      .run(home.sessionId, home.machineId, home.epoch, home.moveId, home.updatedAt);
    expect(readUpgrade(dest).kind).toBe("fresh");
    expect(readUpgrade(f.boxDb).kind).not.toBe("fresh");
    expect(() => assertPlannedStore(f.boxDb, WORK, dest)).not.toThrow();
    expect(isUnprovedSeed(dest, WORK, home.sessionId)).toBe(true);
    expect(f.boxDb.prepare("SELECT count(*) FROM roam_changes WHERE entity='session_homes' AND row_key=?").pluck().get(home.sessionId)).toBe(1);
    const saved = f.boxDb.prepare("SELECT body_json FROM roam_changes WHERE entity='session_homes' AND row_key=?").pluck().get(home.sessionId) as string;
    expect(JSON.parse(saved)).toMatchObject({ session_id: home.sessionId, machine_id: BOX, epoch: 3, move_id: home.moveId, updated_at: 1,
      state: "running", destination: null });
    expect(f.boxDb.prepare("SELECT count(*) FROM roam_home_actions WHERE session_id=?").pluck().get(home.sessionId)).toBe(0);
    expect(() => assertLedgerArrival(f.boxDb, dest, HUB, home)).not.toThrow();
    expect(() => assertLedgerArrival(f.boxDb, dest, HUB, { ...home, epoch: 4 })).toThrow();
    dest.prepare("UPDATE sessions SET parent_session_id='other' WHERE id='arriving'").run();
    expect(() => assertLedgerArrival(f.boxDb, dest, HUB, home)).toThrow();
  } finally { work.close(); f.close(); }
}, 60_000);


it("does not replace a registered unlinked repository with an empty hub replica", () => {
  const f = fleet(), key = "repo:unlinked-native" as const;
  const project = join(f.hub.globalRoot, "unlinked-project"), dir = join(project, ".spider"), file = join(dir, "repo.db");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const repo = openDb(file);
  try {
    migrate(repo, "repo", { machineId: HUB, globalRoot: f.hub.globalRoot });
    assignStoreKey(repo, key);
    repo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('old','insight','keep this','active','user',1)").run();
    f.hubDb.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
      .run(project, project, join(dir, "project.db"));
    const hubStores = createStorePort(f.hubConfig, f.hubDb);
    try {
      try { hubStores.openStore(key); } catch { /* Refusal is safe; an empty substitute is not. */ }
      expect(readStoreLink(f.hubDb, key)).toBeUndefined();
      expect(existsSync(replicaPath(f.hubDb, key))).toBe(false);
      expect(repo.prepare("SELECT content FROM memory WHERE uuid='old'").pluck().get()).toBe("keep this");
    } finally { hubStores.close(); }
  } finally { repo.close(); f.close(); }
}, 60_000);


it("creates an empty unplanned receiver at the converted cut and then syncs both ways", async () => {
  const f = fleet();
  try {
    const cut = sealedThrough(f.source);
    expect(cut).toBeGreaterThan(0);
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport: f.transport, operationId: "join-first" };
    const result = await joinUnplannedStore(input);
    expect(result).toMatchObject({ through: cut, warning: "Rows at or below the sealed cut are not sent to this receiver; later changes sync normally." });
    const link = readStoreLink(f.boxDb, KEY);
    expect(link?.storage).toBe("private");
    const dest = f.adapter.openStore(KEY).db;
    const stream = f.source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
    expect(dest.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, stream)).toBe(cut);
    expect(dest.prepare("SELECT count(*) FROM memory").pluck().get()).toBe(0);
    expect(dest.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    expect(await joinUnplannedStore(input)).toEqual(result);
    expect(readStoreLink(f.boxDb, KEY)).toEqual(link);
    f.source.prepare("UPDATE memory SET content='after join' WHERE uuid='old'").run();
    const version = "SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='old'";
    const original = f.source.prepare(version).get();
    const asReplica = (db: typeof f.source, root: string, machineId: string) => ({ db, root, machineId, storeKey: KEY, close() {} });
    await transfer(asReplica(f.source, f.hub.globalRoot, HUB), asReplica(dest, f.box.root, BOX));
    expect(dest.prepare("SELECT content FROM memory WHERE uuid='old'").pluck().get()).toBe("after join");
    expect(dest.prepare(version).get()).toEqual(original);
    dest.prepare("UPDATE memory SET content='box edit' WHERE uuid='old'").run();
    await transfer(asReplica(dest, f.box.root, BOX), asReplica(f.source, f.hub.globalRoot, HUB));
    expect(f.source.prepare("SELECT content FROM memory WHERE uuid='old'").pluck().get()).toBe("box edit");
  } finally { f.close(); }
}, 60_000);

it("refuses an older peer before creating a join or writing either store", async () => {
  const f = fleet();
  try {
    const beforeHub = f.hubDb.prepare("SELECT total_changes()").pluck().get();
    const beforeBox = f.boxDb.prepare("SELECT total_changes()").pluck().get();
    let calls = 0;
    const transport = { ...f.transport, async exec(_peer: Peer, argv: readonly string[]) {
      calls++;
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, machineId: BOX, pi: true, spider: true } }));
    } } as Transport;
    await expect(joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY,
      transport, operationId: "old-peer" })).rejects.toMatchObject({ message: "box.fixture.invalid has to be updated first" });
    expect(calls).toBe(1);
    expect(f.hubDb.prepare("SELECT total_changes()").pluck().get()).toBe(beforeHub);
    expect(f.boxDb.prepare("SELECT total_changes()").pluck().get()).toBe(beforeBox);
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
  } finally { f.close(); }
}, 60_000);

it("uses a fixed message instead of peer text for other refused joins", async () => {
  const f = fleet();
  try {
    const transport = { ...f.transport, async exec(_peer: Peer, argv: readonly string[], options: Parameters<Transport["exec"]>[2]) {
      if (argv[2] === "--v0") return f.transport.exec(_peer, argv, options);
      const operation = JSON.parse(argv[2]);
      return Buffer.from(JSON.stringify({ code: 2, operationId: operation.id, reason: "/private/peer/path" }));
    } } as Transport;
    await expect(joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY,
      transport, operationId: "safe-refusal" })).rejects.toMatchObject({ message:
        "The destination refused to establish a receiving store. Check its roaming setup before retrying." });
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
  } finally { f.close(); }
}, 60_000);

it("refuses an unknown destination before sending anything", async () => {
  const f = fleet();
  try {
    const unknown = { ...peer, machineId: "33333333-3333-4333-8333-333333333333" };
    await expect(joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer: unknown, key: KEY,
      transport: f.transport, operationId: "unknown" })).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
  } finally { f.close(); }
}, 60_000);

it.each(["file", "pending", "upgrade-record"] as const)("refuses an existing %s for the key", async condition => {
  const f = fleet();
  try {
    const file = replicaPath(f.boxDb, KEY);
    if (condition === "file") {
      mkdirSync(join(f.box.root, "roam", "stores"), { recursive: true, mode: 0o700 });
      writeFileSync(file, "foreign store");
    } else if (condition === "pending") writeLocal(f.boxDb, "mapping-intent", JSON.stringify(["repo", "fixture-repo"]), { kind: "repo", store_key: KEY });
    else f.boxDb.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)").run(JSON.stringify(["root", KEY, "prior"]), "{}");
    await expect(joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY,
      transport: f.transport, operationId: `refuse-${condition}` })).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    if (condition === "file") expect(readFileSync(file, "utf8")).toBe("foreign store");
    else expect(existsSync(file)).toBe(false);
  } finally { f.close(); }
}, 60_000);

it("reconciles a lost reply after the box commits", async () => {
  const f = fleet();
  try {
    const original = f.transport.exec.bind(f.transport);
    const transport = { ...f.transport, async exec(...args: Parameters<Transport["exec"]>) {
      const result = await original(...args);
      if (args[1][2] === "--v0") return result;
      throw new Error("lost reply");
    } } as Transport;
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport, operationId: "lost-reply" };
    await expect(joinUnplannedStore(input)).rejects.toThrow("lost reply");
    const link = readStoreLink(f.boxDb, KEY);
    expect(link).toBeDefined();
    const initial = f.adapter.openStore(KEY).db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").pluck().get(HUB);
    f.source.prepare("UPDATE memory SET content=? WHERE uuid=?").run("after lost reply", "old");
    const result = await joinUnplannedStore({ ...input, transport: f.transport });
    expect(result.warning).toBe("Rows at or below the sealed cut are not sent to this receiver; later changes sync normally.");
    expect(result.through).toBe(initial);
    expect(readStoreLink(f.boxDb, KEY)).toEqual(link);
    const asReplica = (db: typeof f.source, root: string, machineId: string) => ({ db, root, machineId, storeKey: KEY, close() {} });
    const dest = f.adapter.openStore(KEY).db;
    await transfer(asReplica(f.source, f.hub.globalRoot, HUB), asReplica(dest, f.box.root, BOX));
    expect(dest.prepare("SELECT content FROM memory WHERE uuid=?").pluck().get("old")).toBe("after lost reply");
  } finally { f.close(); }
}, 60_000);

it("retries the same request after publication fails before the link commits", async () => {
  const f = fleet();
  try {
    vi.spyOn(storeLinks, "linkVerifiedStore").mockImplementationOnce(() => { throw new Error("interrupted before commit"); });
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport: f.transport, operationId: "before-commit" };
    await expect(joinUnplannedStore(input)).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    await expect(joinUnplannedStore({ ...input, operationId: "different-join" })).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    const result = await joinUnplannedStore(input);
    expect(result.warning).toBe("Rows at or below the sealed cut are not sent to this receiver; later changes sync normally.");
    expect(readStoreLink(f.boxDb, KEY)).toBeDefined();
  } finally { f.close(); }
}, 60_000);

it.each(["linked", "before", "after"] as const)("recovers after the receiver process dies %s link commit", async when => {
  const f = fleet();
  try {
    const output = join(f.box.root, "join-crash.mjs");
    await buildFixture({ entryPoints: [resolve("packages/roam/src/__tests__/fixtures/unplanned-crash.ts")], outfile: output,
      external: ["better-sqlite3"] });
    const transport = { ...f.transport, async exec(_p: Peer, argv: readonly string[], options: Parameters<Transport["exec"]>[2]) {
      if (argv[2] === "--v0") return f.transport.exec(_p, argv, options);
      const input = JSON.stringify({ file: f.boxDb.raw.name, config: f.boxConfig, operation: JSON.parse(argv[2]), when });
      const child = spawnSync(process.execPath, [output, input], { encoding: "utf8", env: process.env, timeout: 30000 });
      expect(child.signal, child.stderr).toBe("SIGKILL");
      throw new Error("connection lost");
    } } as Transport;
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport, operationId: `crash-${when}` };
    await expect(joinUnplannedStore(input)).rejects.toThrow("connection lost");
    expect(!!readStoreLink(f.boxDb, KEY)).toBe(when === "after");
    if (when !== "after") expect(f.adapter.list(HUB)).not.toContain(KEY);
    const result = await joinUnplannedStore({ ...input, transport: f.transport });
    expect(result.warning).toBe("Rows at or below the sealed cut are not sent to this receiver; later changes sync normally.");
    const dest = f.adapter.openStore(KEY).db;
    expect(dest.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    expect(dest.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").pluck().get(HUB)).toBe(result.through);
  } finally { f.close(); }
}, 90_000);

it("does not send held todos or another agent's runs to a new worktree receiver", async () => {
  const f = fleet(true);
  const work = openDb(f.hub.projects[0].path);
  try {
    expect(work.prepare("SELECT count(*) FROM ledger_held_todos").pluck().get()).toBeGreaterThan(0);
    expect(work.prepare("SELECT count(*) FROM runs WHERE session_id=?").pluck().get("another-agent")).toBe(1);
    assignStoreKey(work, WORK);
    const meta = work.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string };
    const stat = statSync(work.raw.name, { bigint: true });
    linkVerifiedStore(f.hubDb, { key: WORK, file: work.raw.name, storage: "native", machineId: HUB,
      streamId: meta.stream_id, dev: String(stat.dev), ino: String(stat.ino) });
    await joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key: WORK,
      transport: f.transport, operationId: "held" });
    const dest = f.adapter.openStore(WORK).db;
    expect(dest.prepare("SELECT count(*) FROM roam_changes WHERE entity=?").pluck().get("todos")).toBe(0);
    expect(dest.prepare("SELECT count(*) FROM runs").pluck().get()).toBe(0);
    expect(dest.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(0);
    expect(dest.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get("ledger_held_todos")).toBeUndefined();
    expect(work.prepare("SELECT text FROM ledger_held_todos WHERE session_id=?").pluck().get("orphan")).toBe("held");
  } finally { work.close(); f.close(); }
}, 60_000);

it("direct receiver establishes a converted store", () => {
  const f = fleet();
  try {
    const stream = f.source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const through = sealedThrough(f.source), binding = readBinding(f.hubDb)!, proof = readUpgrade(f.hubDb);
    if (!("manifest" in proof)) throw new Error("fixture is not converted");
    expect(receiveUnplannedJoin(f.boxDb, f.boxConfig, { id: "direct", kind: "join-unplanned", machineId: BOX, expectedEpoch: null,
      args: { storeKey: KEY, sourceMachine: HUB, stream, through, instance: scopedFileIdentity(f.source.raw.name).instance,
        generation: binding.generation, manifest: proof.manifest } }))
      .toEqual({ storeKey: KEY, through, receiverStream: expect.any(String), receiverInstance: expect.any(String) });
  } finally { f.close(); }
}, 60_000);

it("refuses an unenrolled claimed hub at the box", async () => {
  const f = fleet();
  try {
    const stream = f.source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const binding = readBinding(f.hubDb)!, proof = readUpgrade(f.hubDb);
    if (!("manifest" in proof)) throw new Error("fixture is not converted");
    const op = { id: "unknown-hub", kind: "join-unplanned", machineId: BOX, expectedEpoch: null,
      args: { storeKey: KEY, sourceMachine: "33333333-3333-4333-8333-333333333333", stream,
        through: sealedThrough(f.source), instance: scopedFileIdentity(f.source.raw.name).instance,
        generation: binding.generation, manifest: proof.manifest } };
    expect((await handleAgentOperation(op, f.ports)).code).not.toBe(0);
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    expect(existsSync(replicaPath(f.boxDb, KEY))).toBe(false);
  } finally { f.close(); }
}, 60_000);

it("refuses a configured peer missing from the converted global plan", async () => {
  const f = fleet();
  try {
    const unknown = { ...peer, machineId: "33333333-3333-4333-8333-333333333333" };
    const changed = { ...f.hubConfig, peers: [unknown] };
    await expect(joinUnplannedStore({ config: changed, globalDb: f.hubDb, peer: unknown, key: KEY,
      transport: f.transport, operationId: "unplanned-peer" })).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
  } finally { f.close(); }
}, 60_000);

it.each(["cursor", "permission", "link"] as const)("refuses a replay if its committed %s is lost", async damaged => {
  const f = fleet();
  try {
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport: f.transport, operationId: `damage-${damaged}` };
    await joinUnplannedStore(input);
    if (damaged === "cursor") f.adapter.openStore(KEY).db.prepare("UPDATE roam_cursors SET last_seq=0 WHERE peer_machine=?").run(HUB);
    if (damaged === "permission") f.boxDb.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["hub-unplanned", KEY]));
    if (damaged === "link") f.boxDb.prepare("DELETE FROM roam_store_links WHERE store_key=?").run(KEY);
    await expect(joinUnplannedStore(input)).rejects.toThrow();
  } finally { f.close(); }
}, 60_000);

it("sends the saved fleet generation and manifest in the join request", async () => {
  const f = fleet();
  try {
    const proof = readUpgrade(f.hubDb), binding = readBinding(f.hubDb);
    expect(proof.kind).toBe("upgrade");
    const manifest = "manifest" in proof ? proof.manifest : undefined;
    const original = f.transport.exec.bind(f.transport);
    let sent: Record<string, unknown> | undefined;
    const transport = { ...f.transport, async exec(p: Peer, argv: readonly string[], options: Parameters<Transport["exec"]>[2]) {
      if (argv[2] !== "--v0") sent = JSON.parse(argv[2]).args;
      return original(p, argv, options);
    } } as Transport;
    await joinUnplannedStore({ config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport, operationId: "fleet-binding" });
    expect(sent).toMatchObject({ generation: binding!.generation, manifest });
  } finally { f.close(); }
}, 60_000);

it.each(["generation", "manifest", "hub", "destination"] as const)("refuses a mismatched %s before writing", async mismatch => {
  const f = fleet();
  try {
    const proof = readUpgrade(f.boxDb), binding = readBinding(f.boxDb)!;
    if (!("manifest" in proof)) throw new Error("fixture is not converted");
    const stream = f.source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const op = { id: `mismatch-${mismatch}`, kind: "join-unplanned", machineId: BOX, expectedEpoch: null,
      args: { storeKey: KEY, sourceMachine: HUB, stream, through: sealedThrough(f.source),
        instance: scopedFileIdentity(f.source.raw.name).instance, generation: binding.generation, manifest: proof.manifest } };
    const altered = { ...f.boxConfig };
    const wrong = "33333333-3333-4333-8333-333333333333";
    if (mismatch === "generation") op.args.generation = "1".repeat(64) as typeof binding.generation;
    if (mismatch === "manifest") op.args.manifest = "2".repeat(64) as typeof proof.manifest;
    if (mismatch === "hub") { op.args.sourceMachine = wrong; altered.hubMachineId = wrong; }
    if (mismatch === "destination") { op.machineId = wrong; altered.machineId = wrong; }
    const before = f.boxDb.prepare("SELECT total_changes()").pluck().get();
    expect((await handleAgentOperation(op, { ...f.ports, config: altered })).code).not.toBe(0);
    expect(f.boxDb.prepare("SELECT total_changes()").pluck().get()).toBe(before);
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    expect(existsSync(replicaPath(f.boxDb, KEY))).toBe(false);
  } finally { f.close(); }
}, 60_000);

it.each(["memory", "skill", "cursor", "proof"] as const)("does not adopt a pending receiver containing an unlogged %s row", async table => {
  const f = fleet();
  try {
    vi.spyOn(storeLinks, "linkVerifiedStore").mockImplementationOnce(() => { throw new Error("interrupted before commit"); });
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport: f.transport, operationId: "dirty-pending" };
    await expect(joinUnplannedStore(input)).rejects.toThrow();
    const pending = openDb(replicaPath(f.boxDb, KEY));
    try {
      if (table === "memory") {
        pending.exec("UPDATE roam_meta SET capture_enabled=0");
        pending.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES (?,?,?,?,?,?)")
          .run("unexpected", "insight", "must survive", "active", "user", 1);
        pending.exec("UPDATE roam_meta SET capture_enabled=1");
      } else if (table === "skill") pending.prepare("INSERT INTO skills(name,created_at) VALUES (?,?)").run("must survive", 1);
      else if (table === "cursor") pending.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,?)").run(BOX, BOX, 1);
      else pending.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)").run(JSON.stringify(["unexpected"]), "must survive");
      expect(pending.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    } finally { pending.close(); }
    await expect(joinUnplannedStore(input)).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    const check = openDb(replicaPath(f.boxDb, KEY));
    try {
      const value = table === "memory" ? check.prepare("SELECT content FROM memory WHERE uuid=?").pluck().get("unexpected")
        : table === "skill" ? check.prepare("SELECT name FROM skills WHERE name=?").pluck().get("must survive")
        : table === "cursor" ? check.prepare("SELECT peer_stream FROM roam_cursors WHERE peer_machine=?").pluck().get(BOX)
        : check.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(JSON.stringify(["unexpected"]));
      expect(value).toBe(table === "cursor" ? BOX : "must survive");
    } finally { check.close(); }
  } finally { f.close(); }
}, 60_000);

it("rechecks the fleet binding after taking the catalog fence", async () => {
  const f = fleet();
  try {
    const original = storeLinks.withStoreLinkFence;
    vi.spyOn(storeLinks, "withStoreLinkFence").mockImplementationOnce((db, run) => {
      const encoded = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(JSON.stringify(["store"])) as string;
      const proof = JSON.parse(encoded);
      proof.binding.generation = "3".repeat(64);
      db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), JSON.stringify(["store"]));
      return original(db, run);
    });
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport: f.transport, operationId: "binding-race" };
    await expect(joinUnplannedStore(input)).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    expect(existsSync(replicaPath(f.boxDb, KEY))).toBe(false);
  } finally { f.close(); }
}, 60_000);

it("creates the receiver through the packaged roam agent command", async () => {
  const f = fleet();
  try {
    writeFileSync(join(f.box.root, "roam", "machine.json"), JSON.stringify({ machineId: BOX }), { mode: 0o600 });
    writeFileSync(join(f.box.root, "roam", "config.json"), JSON.stringify(f.boxConfig), { mode: 0o600 });
    const built = join(f.box.root, "roam-cli");
    await buildRoamFixture(built);
    const transport = { ...f.transport, async exec(_p: Peer, argv: readonly string[], options: Parameters<Transport["exec"]>[2]) {
      if (argv[2] === "--v0") return f.transport.exec(_p, argv, options);
      const child = spawnSync(process.execPath, [join(built, "cli.mjs"), "--global-root", f.box.root, ...argv],
        { encoding: "utf8", env: process.env, timeout: 30000 });
      expect(child.status, child.stderr).toBe(0);
      return Buffer.from(child.stdout);
    } } as Transport;
    const input = { config: f.hubConfig, globalDb: f.hubDb, peer, key: KEY, transport, operationId: "packaged-cli" };
    const altered = { ...transport, async exec(p: Peer, argv: readonly string[], options: Parameters<Transport["exec"]>[2]) {
      if (argv[2] === "--v0") return transport.exec(p, argv, options);
      const op = JSON.parse(argv[2]); op.args.generation = "4".repeat(64);
      return transport.exec(p, [argv[0], argv[1], JSON.stringify(op)], options);
    } } as Transport;
    await expect(joinUnplannedStore({ ...input, transport: altered })).rejects.toThrow();
    expect(readStoreLink(f.boxDb, KEY)).toBeUndefined();
    expect(existsSync(replicaPath(f.boxDb, KEY))).toBe(false);
    const result = await joinUnplannedStore(input);
    expect(result.warning).toBe("Rows at or below the sealed cut are not sent to this receiver; later changes sync normally.");
    expect(readStoreLink(f.boxDb, KEY)?.storage).toBe("private");
  } finally { f.close(); }
}, 90_000);
