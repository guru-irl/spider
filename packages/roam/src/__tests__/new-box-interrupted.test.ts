import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { createReplica as createCurrentReplica } from "@spider/db-core/testutil";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { seedSession } from "@spider/db-core/roam/seed";
import { readPeerRowSkips } from "@spider/db-core/roam/apply";
import { unresolvedDependencies } from "@spider/db-core/roam/upgrade-readback";
import { linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { localEntries, readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { isPlanned, readPlan, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY, nativeInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, PARENT, convertedFixture, sessionData } from "./relocate-converted-fixture";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { dispatchArtifactCommand, handleAgentOperation } from "../agent";
import { DEFAULT_LIMITS, disabledIntercom, type AgentPorts, type Peer, type RoamConfig, type Transport } from "../contracts";
import { backupStores, collectStores, convertStores } from "../deploy-min-data";
import { openJournal } from "../journal";
import { sealedThrough } from "../ledger-upgrade-sync";
import { createStorePort } from "../stores";
import { createSync } from "../sync";
import { joinUnplannedStore } from "../unplanned-join";
import * as repoExport from "@spider/db-core/roam/export";
import * as relocationTransfer from "../relocate/transfer";

const KEY = "repo:fixture-repo" as const;
const config = (machineId: string, role: "hub" | "box", peer: Peer | Peer[]): RoamConfig => ({ enabled: true, role, machineId, hubMachineId: HUB,
  peers: role === "hub" ? Array.isArray(peer) ? peer : [peer] : [], discoveryRoots: [], coreUnit: "fixture", syncMs: 10000,
  limits: { ...DEFAULT_LIMITS, retryDelaysMs: [] }, intercom: disabledIntercom() });

it.each(["native", "pre-roamed"] as const)("fills a joined %s repository, including existing memory", async kind => {
  vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.SPIDER_GLOBAL_ROOT!);
  const { sources: [hub], control } = nativeInput(true);
  chmodSync(join(hub.globalRoot, "roam"), 0o700);
  const oldGlobal = openDb(join(hub.globalRoot, "spider.db"));
  oldGlobal.exec("UPDATE roam_meta SET capture_enabled=1"); oldGlobal.close();
  const oldRepo = openDb(hub.repos[0].path);
  oldRepo.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=?").run(kind === "native" ? null : KEY, Number(kind !== "native"));
  const insert = oldRepo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES (?,'insight',?,?,'user',1)");
  for (const status of ["active", "archived", "staged", "rejected"]) insert.run(`before-${status}`, `${status} memory`, status);
  oldRepo.prepare("INSERT INTO skills(name,created_at) VALUES ('local-skill',1)").run();
  expect(oldRepo.prepare("SELECT count(*) FROM roam_changes WHERE entity='memory'").pluck().get()).toBe(kind === "native" ? 0 : 4);
  oldRepo.close();
  const box = createReplica("global", BOX);
  const peer: Peer = { machineId: BOX, alias: "box.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: box.root };
  box.db.exec("UPDATE roam_meta SET capture_enabled=1"); box.db.close();
  renameSync(join(box.root, "store.db"), join(box.root, "spider.db"));
  mkdirSync(join(box.root, "roam"), { mode: 0o700 });
  const dir = join(box.root, "deploy"); mkdirSync(dir);
  const parts = [
    collectStores(hub.globalRoot, control, HUB, backupStores(hub.globalRoot, control, false), false),
    collectStores(box.root, dir, BOX, backupStores(box.root, dir, false), false),
  ];
  const homes = parts.flatMap(part => convertStores(parts, part.machine, "fixture", null));
  for (const part of parts) convertStores(parts, part.machine, "fixture", homes);
  const hubDb = openDb(join(hub.globalRoot, "spider.db")), boxDb = openDb(join(box.root, "spider.db"));
  const source = openDb(hub.repos[0].path), hubConfig = config(HUB, "hub", peer), boxConfig = config(BOX, "box", peer);
  const hubRoot = join(hub.globalRoot, "roam", "staging"), boxRoot = join(box.root, "roam", "staging");
  const hubStores = createStorePort(hubConfig, hubDb, { stagingRoot: hubRoot });
  const boxStores = createStorePort(boxConfig, boxDb, { stagingRoot: boxRoot });
  const hubJournal = openJournal(join(hub.globalRoot, "roam", "journal.db"));
  const boxJournal = openJournal(join(box.root, "roam", "journal.db"));
  try {
    expect(readUpgrade(source).kind).toBe(kind === "native" ? "native" : "upgrade");
    const markers = source.prepare("SELECT k FROM roam_ledger_upgrade WHERE k IN (?,?) ORDER BY k").pluck()
      .all('["native-readback"]', '["native-source"]');
    expect(markers).toHaveLength(kind === "native" ? 2 : 0);
    if (kind === "native") assignStoreKey(source, KEY);
    const cut = sealedThrough(source);
    if (kind === "native") expect(cut).toBe(0);
    else {
      expect(cut).toBeGreaterThan(0);
      expect(source.prepare("SELECT count(*) FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id WHERE v.entity='memory' AND c.seq<=?")
        .pluck().get(cut)).toBe(4);
    }
    const streamId = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = statSync(source.raw.name, { bigint: true });
    linkVerifiedStore(hubDb, { key: KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
    hubStores.openStore(KEY);
    expect(source.prepare("SELECT count(*) FROM roam_versions WHERE entity='memory'").pluck().get()).toBe(4);
    const ports: AgentPorts = { config: boxConfig, root: boxRoot, journal: boxJournal, openStore: boxStores.openStore };
    const calls: string[] = [];
    let stripCapability = false;
    const transport: Transport = {
      async bootstrapProbe() { throw new Error("unexpected bootstrap"); },
      async run() { throw new Error("unexpected run"); },
      async write() { throw new Error("unexpected write"); },
      async resolve(p: Peer) { return p; },
      async exec(_p: Peer, argv: readonly string[], options: { stdin?: Buffer }) {
        calls.push(argv[1] === "artifact" ? "artifact" : argv[2] === "--v0" ? "hello" : JSON.parse(argv[2]).kind);
        if (argv[1] === "artifact") return dispatchArtifactCommand(argv, options.stdin, HUB, ports);
        if (argv[2] === "--v0") return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, machineId: BOX, pi: true, spider: true, sessionFilterV1: 1, repoMemoryStartV1: true } }));
        const reply = await handleAgentOperation(JSON.parse(argv[2]), ports);
        if (stripCapability && reply.value && typeof reply.value === "object") delete reply.value.repoMemoryStartV1;
        return Buffer.from(JSON.stringify(reply));
      },
      async read(_p: Peer, file: string) { return readFileSync(file); },
    };
    const sync = createSync({ config: hubConfig, globalDb: hubDb, stores: hubStores, transport, journal: hubJournal,
      stagingRoot: hubRoot, clock: { now: Date.now, later: () => () => {} } });
    expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
    calls.length = 0;
    stripCapability = true;
    expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
    if (kind === "pre-roamed") expect(calls).toEqual(["stores", "inventory", "cursor", "inventory", "ledger-proof"]);
    stripCapability = false;
    await joinUnplannedStore({ config: hubConfig, globalDb: hubDb, peer, key: KEY, transport, operationId: `join-${kind}` });
    const target = boxStores.openStore(KEY).db;
    expect(target.prepare("SELECT count(*) FROM memory").pluck().get()).toBe(0);
    const targetStream = target.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    target.raw.transaction(() => writeLocal(target, "memory-replay-v1", targetStream, true)).immediate();
    expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
    expect(target.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all())
      .toEqual(source.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all());
    source.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('after-cut','insight','new memory','active','user',2)");
    const first = await sync.sync(BOX);
    expect(first.filter(row => row.code), JSON.stringify(first)).toEqual([]);
    expect(target.prepare("SELECT uuid FROM memory ORDER BY uuid").pluck().all()).toContain("after-cut");
    expect(target.prepare("SELECT name FROM skills").all()).toEqual([]);
    target.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('box-row','insight','box memory','active','user',3)");
    const next = await sync.sync(BOX);
    expect(next.filter(row => row.code), JSON.stringify(next)).toEqual([]);
    expect(source.prepare("SELECT content FROM memory WHERE uuid='box-row'").pluck().get()).toBe("box memory");
    expect(await sync.sync(BOX)).toEqual([]);
    expect(target.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all())
      .toEqual(source.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all());
  } finally {
    hubStores.close(); boxStores.close(); source.close(); boxDb.close(); hubDb.close(); vi.unstubAllEnvs();
  }
}, 60_000);

it("heals an idle pair and serves a second join without republishing", async () => {
  vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.SPIDER_GLOBAL_ROOT!);
  const { sources: [hub], control } = nativeInput(true);
  chmodSync(join(hub.globalRoot, "roam"), 0o700);
  const oldGlobal = openDb(join(hub.globalRoot, "spider.db"));
  oldGlobal.exec("UPDATE roam_meta SET capture_enabled=1"); oldGlobal.close();
  const oldRepo = openDb(hub.repos[0].path);
  oldRepo.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(KEY);
  const insert = oldRepo.prepare("INSERT INTO memory(uuid,category,content,status,link,source,created_at) VALUES (?,'insight',?,?,?,'user',1)");
  oldRepo.raw.transaction(() => {
    const statuses = ["active", "archived", "staged", "rejected"];
    for (let i = 0; i < 3274; i++) insert.run(`memory-${String(i).padStart(4, "0")}`, `fixture ${i} ${"x".repeat(128)}`, statuses[i % 4], "https://example.invalid");
  }).immediate();
  oldRepo.close();
  const boxes = [BOX, OTHER].map(machine => {
    const replica = createReplica("global", machine);
    replica.db.exec("UPDATE roam_meta SET capture_enabled=1"); replica.db.close();
    renameSync(join(replica.root, "store.db"), join(replica.root, "spider.db"));
    mkdirSync(join(replica.root, "roam"), { mode: 0o700 });
    const dir = join(replica.root, "deploy"); mkdirSync(dir);
    const peer: Peer = { machineId: machine, alias: "box.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: replica.root };
    return { replica, machine, dir, peer };
  });
  const parts = [collectStores(hub.globalRoot, control, HUB, backupStores(hub.globalRoot, control, false), false),
    ...boxes.map(box => collectStores(box.replica.root, box.dir, box.machine, backupStores(box.replica.root, box.dir, false), false))];
  const homes = parts.flatMap(part => convertStores(parts, part.machine, "fixture", null));
  for (const part of parts) convertStores(parts, part.machine, "fixture", homes);
  const hubDb = openDb(join(hub.globalRoot, "spider.db")), source = openDb(hub.repos[0].path);
  const hubConfig = config(HUB, "hub", boxes.map(box => box.peer)), hubRoot = join(hub.globalRoot, "roam", "staging");
  const hubStores = createStorePort(hubConfig, hubDb, { stagingRoot: hubRoot });
  const targets = boxes.map(box => {
    const db = openDb(join(box.replica.root, "spider.db")), root = join(box.replica.root, "roam", "staging");
    const boxConfig = config(box.machine, "box", box.peer), stores = createStorePort(boxConfig, db, { stagingRoot: root });
    const journal = openJournal(join(box.replica.root, "roam", "journal.db"));
    const ports: AgentPorts = { config: boxConfig, root, journal, openStore: stores.openStore };
    return { ...box, db, root, stores, ports };
  });
  try {
    const cut = sealedThrough(source), stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    expect(cut).toBe(3274);
    const stat = statSync(source.raw.name, { bigint: true });
    linkVerifiedStore(hubDb, { key: KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
    const ids = new Set<string>();
    let rows = 0, ndjsonBytes = 0, stagedBytes = 0, measure = false, downgradeCursor = false;
    const originalExport = hubStores.export.bind(hubStores);
    hubStores.export = async (...args) => {
      const artifact = await originalExport(...args);
      if (measure && args[0] === KEY && artifact.header.count) {
        expect(artifact.bulk).toBeUndefined();
        rows += artifact.header.count; ndjsonBytes += readFileSync(artifact.file).length; ids.add(artifact.header.batchId);
      }
      return artifact;
    };
    const transport: Transport = {
      async bootstrapProbe() { throw new Error("unexpected bootstrap"); }, async run() { throw new Error("unexpected run"); },
      async write() { throw new Error("unexpected write"); }, async resolve(p) { return p; },
      async read(_p, file) { return readFileSync(file); },
      async exec(peer, argv, options) {
        const target = targets.find(box => box.machine === peer.machineId)!;
        if (argv[1] === "artifact") {
          const request = JSON.parse(argv[3]);
          if (measure && request.action === "chunk" && ids.has(request.operation.args.artifactId)) stagedBytes += options.stdin?.length ?? 0;
          return dispatchArtifactCommand(argv, options.stdin, HUB, target.ports);
        }
        if (argv[2] === "--v0") return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, machineId: peer.machineId,
          pi: true, spider: true, sessionFilterV1: 1, repoMemoryStartV1: true } }));
        const operation = JSON.parse(argv[2]);
        const reply = await handleAgentOperation(operation, target.ports);
        if (downgradeCursor && operation.kind === "cursor" && operation.args.storeKey === KEY && reply.value)
          delete reply.value.repoMemoryStartV1;
        return Buffer.from(JSON.stringify(reply));
      },
    };
    const sync = createSync({ config: hubConfig, globalDb: hubDb, stores: hubStores, transport,
      journal: openJournal(join(hub.globalRoot, "roam", "journal.db")), stagingRoot: hubRoot,
      clock: { now: Date.now, later: () => () => {} } });
    await joinUnplannedStore({ config: hubConfig, globalDb: hubDb, peer: targets[0].peer, key: KEY, transport, operationId: "join-first" });
    const first = targets[0].stores.openStore(KEY).db;
    const firstStream = first.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    first.raw.transaction(() => writeLocal(first, "memory-replay-v1", firstStream, true)).immediate();
    expect(first.prepare("SELECT count(*) FROM memory").pluck().get()).toBe(0);
    measure = true;
    const started = performance.now();
    expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
    const elapsedMs = performance.now() - started;
    measure = false;
    expect(rows).toBe(3274);
    expect(ndjsonBytes).toBeGreaterThan(0);
    expect(stagedBytes).toBe(ndjsonBytes);
    const selected = (db: typeof source) => db.prepare("SELECT uuid,content,status,link FROM memory ORDER BY uuid").all();
    expect(selected(first)).toEqual(selected(source));
    const markerKey = JSON.stringify([stream, cut]);
    const end = readLocal<number>(source, "repo-memory-start-v1", markerKey);
    expect(end).toBe(cut + 3274);
    expect(source.prepare("SELECT count(*) FROM roam_changes WHERE change_id LIKE 'memory-replay-v1:repo-cut-v1:%'").pluck().get()).toBe(3274);
    await joinUnplannedStore({ config: hubConfig, globalDb: hubDb, peer: targets[1].peer, key: KEY, transport, operationId: "join-second" });
    const second = targets[1].stores.openStore(KEY).db;
    expect((await sync.sync(OTHER)).filter(row => row.code)).toEqual([]);
    expect(selected(second)).toEqual(selected(source));
    expect(readLocal(source, "repo-memory-start-v1", markerKey)).toBe(end);
    expect(source.prepare("SELECT count(*) FROM roam_changes WHERE change_id LIKE 'memory-replay-v1:repo-cut-v1:%'").pluck().get()).toBe(3274);
    second.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('later','insight','box write','active','user',2)").run();
    expect((await sync.sync(OTHER)).filter(row => row.code)).toEqual([]);
    expect(source.prepare("SELECT content FROM memory WHERE uuid='later'").pluck().get()).toBe("box write");
    expect(await sync.sync(OTHER)).toEqual([]);
    source.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('cursor-blocked','insight','new value','active','user',3)").run();
    const head = source.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
    const before = selected(first);
    downgradeCursor = true;
    await expect(sync.syncMoveCuts(targets[0].peer, "push", [{ key: KEY, sender: HUB, streamId: stream, through: head }]))
      .rejects.toThrow(/has to be updated first/);
    expect(selected(first)).toEqual(before);
    downgradeCursor = false;
    expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
    expect(selected(first)).toEqual(selected(source));
    for (const db of [source, first, second]) {
      expect([...readPeerRowSkips(db).values()].every(count => count.unauthorized === 0)).toBe(true);
      expect(unresolvedDependencies(db, KEY)).toEqual({ all: false, roots: new Set() });
    }
    if (process.env.LATE_JOIN_METRICS_FILE) writeFileSync(process.env.LATE_JOIN_METRICS_FILE,
      JSON.stringify({ rows, ndjsonBytes, stagedBytes, elapsedMs }) + "\n");
  } finally {
    hubStores.close(); source.close(); hubDb.close();
    for (const target of targets) { target.stores.close(); target.db.close(); }
    vi.unstubAllEnvs();
  }
}, 90_000);

it("refuses an entirely new global store outside the conversion plan", async () => {
  vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.SPIDER_GLOBAL_ROOT!);
  const { sources: [hub], control } = nativeInput(true);
  chmodSync(join(hub.globalRoot, "roam"), 0o700);
  const original = openDb(join(hub.globalRoot, "spider.db"));
  original.exec("UPDATE roam_meta SET capture_enabled=1");
  const insert = original.prepare("INSERT INTO global_memory(uuid,category,content,status,source,created_at) VALUES (?,'insight',?,?,'user',1)");
  for (const status of ["active", "archived", "staged", "rejected"]) insert.run(`global-${status}`, `${status} general memory`, status);
  expect(original.prepare("SELECT count(*) FROM roam_changes WHERE entity='global_memory' AND schema_version=14").pluck().get()).toBe(4);
  original.close();
  const part = collectStores(hub.globalRoot, control, HUB, backupStores(hub.globalRoot, control, false), false);
  const homes = convertStores([part], HUB, "fixture", null);
  convertStores([part], HUB, "fixture", homes);
  const hubDb = openDb(join(hub.globalRoot, "spider.db"));
  const box = createCurrentReplica("global", BOX);
  const peer: Peer = { machineId: BOX, alias: "box.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: box.root };
  const hubConfig = config(HUB, "hub", peer), root = join(hub.globalRoot, "roam", "staging");
  const stores = createStorePort(hubConfig, hubDb, { stagingRoot: root });
  let contacted = false;
  const transport: Transport = {
    async bootstrapProbe() { throw new Error("unexpected bootstrap"); },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
    async read() { throw new Error("unexpected read"); },
    async resolve(p) { contacted = true; return p; },
    async exec() { contacted = true; throw new Error("unexpected call"); },
  };
  try {
    expect(readUpgrade(hubDb).kind).toBe("upgrade");
    expect(isPlanned(readPlan(hubDb), BOX, "global")).toBe(false);
    expect(sealedThrough(hubDb)).toBeGreaterThanOrEqual(4);
    expect(box.db.prepare("SELECT uuid FROM global_memory").all()).toEqual([]);
    const sync = createSync({ config: hubConfig, globalDb: hubDb, stores, transport,
      journal: openJournal(join(hub.globalRoot, "roam", "journal.db")), stagingRoot: root,
      clock: { now: Date.now, later: () => () => {} } });
    expect(await sync.sync(BOX)).toMatchObject([{ code: 1, reason: "Peer is not admitted" }]);
    expect(contacted).toBe(false);
    expect(box.db.prepare("SELECT uuid FROM global_memory").all()).toEqual([]);
    expect(hubDb.prepare("SELECT uuid FROM global_memory").all()).toHaveLength(4);
  } finally { stores.close(); box.close(); hubDb.close(); vi.unstubAllEnvs(); }
}, 60_000);

it.each(["current", "filter-capable old", "dropped memory push", "saved old capture", "saved capture dropped"] as const)("first move with a %s peer handles pre-cut memory", async peerVersion => {
  const f = await convertedFixture({ peerAliases: ["hub.fixture.invalid", "box.invalid"], async beforeConvert(input) {
    const source = input.sources.find(site => site.machine === HUB)!.repos[0].path;
    const target = input.sources.find(site => site.machine === BOX)!.additional.find(store => store.scope === "repo")!.path;
    const script = join(input.control, "seed-old-repo.mjs");
    writeFileSync(script, `
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [archive, root, sourceFile, targetFile] = process.argv.slice(2);
registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context); } catch (error) {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(specifier + '.ts', context); throw error;
} } });
Object.assign(process.env, { VITEST: 'true', SPIDER_GLOBAL_ROOT: root, SPIDER_TEST_FIXTURE_CHECKOUT: process.cwd() });
const load = path => import(pathToFileURL(resolve(archive, 'packages/db-core/src', path)).href);
const { openDb } = await load('db.ts');
const { exportBatch } = await load('roam/export.ts');
const { validateBatch } = await load('roam/codec.ts');
const { applyBatch } = await load('roam/apply.ts');
const { createReplicaEffects } = await load('roam/effects.ts');
const source = openDb(sourceFile), target = openDb(targetFile);
try {
  const insert = source.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES (?,'insight',?,?,'user',1)");
  for (const status of ['active','archived','staged','rejected']) insert.run('before-' + status, status + ' memory', status);
  target.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('before-other-origin','insight','other origin memory','archived','user',1)").run();
  source.prepare("INSERT INTO skills(name,created_at) VALUES ('local-skill',1)").run();
  async function send(from, to, id, upload) {
    const { machine_id, stream_id, store_key } = from.prepare('SELECT * FROM roam_meta').get();
    const after = to.prepare('SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?').pluck().get(machine_id, stream_id) ?? 0;
    const batch = await exportBatch(from, { after, targetBytes: 65536, batchId: id, relayRefs: upload }, { encode: (_, body) => body });
    if (!batch.header.count) return;
    const valid = await validateBatch(batch, { storeKey: store_key, senderMachine: machine_id, senderStream: stream_id, now: Date.now(), peerToHub: upload });
    applyBatch(to, valid, { hubMachine: '${HUB}', now: Date.now(), effects: createReplicaEffects(() => {}), sessionHome: () => null });
  }
  await send(target, source, 'box-pre-cut', true);
  await send(source, target, 'pre-cut', false);
  await send(target, source, 'ack-pre-cut', true);
} finally { source.close(); target.close(); }
`);
    execFileSync(process.execPath, [script, process.env.LEDGER_V14_SOURCE!, input.root, source, target], { stdio: "pipe" });
  } });
  const source = f.hub.options.ledger!.open(KEY);
  expect(readUpgrade(source).kind).toBe("upgrade");
  expect(sealedThrough(source)).toBeGreaterThan(0);
  expect(source.prepare("SELECT uuid,status FROM memory ORDER BY uuid").all()).toHaveLength(5);
  expect(source.prepare("SELECT origin_machine FROM roam_versions WHERE entity='memory' AND row_key='before-other-origin'").pluck().get()).toBe(BOX);
  source.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('after-cut','insight','new memory','active','user',2)").run();
  const targetGlobal = f.runtimes.get(OTHER)!.options.globalDb;
  expect(targetGlobal.prepare("SELECT 1 FROM roam_store_links WHERE store_key=?").get(KEY)).toBeUndefined();
  if (peerVersion === "filter-capable old") {
    const global = f.hub.options.globalDb;
    const rows = () => source.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
    const pairs = () => localEntries(global, "unplanned-pair");
    const before = { rows: rows(), pairs: pairs(), home: await f.hub.homes.read(PARENT) };
    f.onReply((kind, value) => {
      if (kind !== "hello" || !value || typeof value !== "object" || !("value" in value)) return;
      delete (value as { value: Record<string, unknown> }).value.repoMemoryStartV1;
    });
    const refused = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
    expect(refused).toMatchObject({ ok: false, refusal: { message: expect.stringMatching(/has to be updated first/) } });
    expect(rows()).toEqual(before.rows);
    expect(pairs()).toEqual(before.pairs);
    expect(await f.hub.homes.read(PARENT)).toEqual(before.home);
    expect(readStoreLink(targetGlobal, KEY)).toBeUndefined();
    expect(f.joinCalls).toHaveLength(0);
    expect(f.stops).toEqual([]);
    expect(f.launches).toEqual([]);
    expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
    return;
  }
  if (peerVersion === "saved old capture" || peerVersion === "saved capture dropped") {
    const publish = vi.spyOn(repoExport, "enqueueRepoMemoryStart").mockImplementation(() => 0);
    const capture = relocationTransfer.captureContextSession;
    let capturedCut: number | undefined;
    vi.spyOn(relocationTransfer, "captureContextSession").mockImplementation(async (...args) => {
      const result = await capture(...args);
      if (result.ok) capturedCut = result.value.sourceCuts.find(cut => cut.key === KEY)?.through;
      publish.mockRestore();
      return result;
    });
    let dropped = false;
    if (peerVersion === "saved capture dropped") f.onCall((kind, operation) => {
      const header = operation?.args.header as { through?: number } | undefined;
      if (capturedCut !== undefined && kind === "data" && operation?.kind === "import" && operation.args.storeKey === KEY &&
          (header?.through ?? 0) > capturedCut) { dropped = true; throw new Error("fixture saved push dropped"); }
    });
    const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
    expect(capturedCut).toBeTypeOf("number");
    if (peerVersion === "saved capture dropped") {
      expect(dropped).toBe(true);
      expect(result).toMatchObject({ ok: false, step: "push-destination" });
      expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(f.launches.filter(launch => launch.id === PARENT && launch.machine === OTHER)).toEqual([]);
      return;
    }
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
    if (!result.ok) throw new Error("Move was refused");
    const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const end = readLocal<number>(source, "repo-memory-start-v1", JSON.stringify([stream, sealedThrough(source)]));
    expect(end).toBeGreaterThan(capturedCut!);
    const moveId = result.value.moveId;
    if (!moveId) throw new Error("Missing saved move ID");
    const saved = f.hub.options.journal.read(moveId).find(row => row.action === "relocate-capture")?.result.captured as
      { sourceCuts: Array<{ key: string; through: number }> };
    expect(saved.sourceCuts.find(cut => cut.key === KEY)?.through).toBe(capturedCut);
    const receiver = f.runtimes.get(OTHER)!.options.ledger!.open(KEY);
    expect(receiver.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all())
      .toEqual(source.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all());
    expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([OTHER]);
    expect(f.launches.filter(launch => launch.id === PARENT && launch.machine === OTHER)).toHaveLength(1);
    return;
  }
  if (peerVersion === "dropped memory push") {
    const beforeHead = source.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
    const beforeHome = await f.hub.homes.read(PARENT);
    let fired = false;
    f.onCall((kind, operation) => {
      const header = operation?.args.header as { through?: number } | undefined;
      if (kind === "data" && operation?.kind === "import" && operation.args.storeKey === KEY && (header?.through ?? 0) > beforeHead) {
        fired = true; throw new Error("fixture memory push dropped");
      }
    });
    const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
    expect(fired).toBe(true);
    expect(result).toMatchObject({ ok: false });
    expect(await f.hub.homes.read(PARENT)).toEqual(beforeHome);
    expect(f.stops).toEqual([]);
    expect(f.launches).toEqual([]);
    expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
    return;
  }
  const work = f.hub.options.ledger!.open(WORK_KEY);
  work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('parent-run',?,'worker','done',?)").run(PARENT, HUB);
  work.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary) VALUES ('parent-event','parent-run',?,1,'note','saved')").run(PARENT);
  f.addOldWork();
  let seeded;
  do { seeded = seedSession(work, OLD, 1, WORK_KEY, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('sibling-run',?,'worker','done',?)").run(OLD, HUB);
  const before = sessionData(work.raw.name, PARENT);
  expect(before.session).toHaveLength(1);
  expect(before.ledger.ledger_work.length).toBeGreaterThan(0);
  expect(before.ledger.ledger_events.length).toBeGreaterThan(0);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const stderr = vi.spyOn(process.stderr, "write");
  let result;
  try {
    result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
    expect(stderr.mock.calls.filter(([message]) => typeof message === "string" && message.includes("Rows at or below the sealed cut are not sent to this receiver"))).toHaveLength(2);
  } finally { stderr.mockRestore(); }
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([OTHER]);
  expect(f.joinCalls.some(call => call.machine === OTHER && call.key === KEY)).toBe(true);
  const target = f.runtimes.get(OTHER)!.options.ledger!.open(KEY);
  const targetWork = f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY);
  expect(sessionData(targetWork.raw.name, PARENT)).toEqual(before);
  expect(targetWork.prepare("SELECT id,session_id,agent,status,origin_machine FROM runs WHERE session_id=? ORDER BY id").all(PARENT))
    .toEqual(work.prepare("SELECT id,session_id,agent,status,origin_machine FROM runs WHERE session_id=? ORDER BY id").all(PARENT));
  expect(targetWork.prepare("SELECT uuid,run_id,session_id,type,summary FROM run_events WHERE session_id=? ORDER BY uuid").all(PARENT))
    .toEqual(work.prepare("SELECT uuid,run_id,session_id,type,summary FROM run_events WHERE session_id=? ORDER BY uuid").all(PARENT));
  expect(targetWork.prepare("SELECT id FROM runs WHERE session_id=?").all(OLD)).toEqual([]);
  expect(targetWork.prepare("SELECT id FROM ledger_work WHERE session_id=?").all(OLD)).toEqual([]);
  expect(target.prepare("SELECT name FROM skills").all()).toEqual([]);
  expect(target.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all())
    .toEqual(source.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all());
  expect((await f.hub.sync.sync(OTHER)).filter(row => row.code)).toEqual([]);
  expect(target.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all())
    .toEqual(source.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all());

  const hubGlobal = f.hub.options.globalDb, oldGlobal = f.runtimes.get(BOX)!.options.globalDb;
  hubGlobal.prepare("INSERT INTO global_memory(uuid,category,content,scope,status,source,created_at) VALUES ('global-after','insight','global after','global','active','user',1)").run();
  source.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('blocked-repo','insight','blocked repo','active','user',3)").run();
  work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('independent-run',?,'worker','done',?)").run(OLD, HUB);
  f.onReply((kind, value) => {
    if (kind !== "data" || !value || typeof value !== "object" || !("value" in value)) return;
    const result = (value as { value: { outcome?: { value?: Record<string, unknown> } } }).value.outcome?.value;
    if (result) delete result.repoMemoryStartV1;
  });
  const oldPeerRound = await f.hub.sync.sync(BOX);
  expect(oldPeerRound.some(row => row.code !== 0 && row.storeKey === KEY)).toBe(true);
  expect(oldGlobal.prepare("SELECT content FROM global_memory WHERE uuid='global-after'").pluck().get()).toBe("global after");
  expect(f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY).prepare("SELECT id FROM runs WHERE id='independent-run'").pluck().get()).toBe("independent-run");
  expect(f.runtimes.get(BOX)!.options.ledger!.open(KEY).prepare("SELECT uuid FROM memory WHERE uuid='blocked-repo'").get()).toBeUndefined();
}, 90_000);
