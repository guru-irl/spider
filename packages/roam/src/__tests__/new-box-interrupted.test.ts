import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { createReplica as createCurrentReplica } from "@spider/db-core/testutil";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { seedSession } from "@spider/db-core/roam/seed";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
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

const KEY = "repo:fixture-repo" as const;
const config = (machineId: string, role: "hub" | "box", peer: Peer): RoamConfig => ({ enabled: true, role, machineId, hubMachineId: HUB,
  peers: role === "hub" ? [peer] : [], discoveryRoots: [], coreUnit: "fixture", syncMs: 10000,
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
    const transport: Transport = {
      async bootstrapProbe() { throw new Error("unexpected bootstrap"); },
      async run() { throw new Error("unexpected run"); },
      async write() { throw new Error("unexpected write"); },
      async resolve(p: Peer) { return p; },
      async exec(_p: Peer, argv: readonly string[], options: { stdin?: Buffer }) {
        if (argv[1] === "artifact") return dispatchArtifactCommand(argv, options.stdin, HUB, ports);
        if (argv[2] === "--v0") return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, machineId: BOX, pi: true, spider: true, sessionFilterV1: 1 } }));
        return Buffer.from(JSON.stringify(await handleAgentOperation(JSON.parse(argv[2]), ports)));
      },
      async read(_p: Peer, file: string) { return readFileSync(file); },
    };
    await joinUnplannedStore({ config: hubConfig, globalDb: hubDb, peer, key: KEY, transport, operationId: `join-${kind}` });
    const target = boxStores.openStore(KEY).db;
    expect(target.prepare("SELECT count(*) FROM memory").pluck().get()).toBe(0);
    source.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('after-cut','insight','new memory','active','user',2)");
    const sync = createSync({ config: hubConfig, globalDb: hubDb, stores: hubStores, transport, journal: hubJournal,
      stagingRoot: hubRoot, clock: { now: Date.now, later: () => () => {} } });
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

it("first move to a newly joined store includes memory from its pre-roamed cut", async () => {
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
    expect(stderr.mock.calls.some(([message]) => typeof message === "string" && message.includes("Rows at or below the sealed cut are not sent to this receiver"))).toBe(true);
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
  expect((await f.hub.sync.sync(OTHER)).filter(row => row.code)).toEqual([]);
  expect(target.prepare("SELECT uuid FROM memory ORDER BY uuid").pluck().all()).toEqual(["after-cut"]);
  expect(target.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all())
    .toEqual(source.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all());
}, 90_000);
