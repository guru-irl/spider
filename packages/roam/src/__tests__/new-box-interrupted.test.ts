import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { createReplica as createCurrentReplica } from "@spider/db-core/testutil";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { seedSession } from "@spider/db-core/roam/seed";
import { writeSessionStart } from "@spider/db-core/roam/session-start";
import { readPeerRowSkips } from "@spider/db-core/roam/apply";
import * as roamApply from "@spider/db-core/roam/apply";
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
import { admitSession, joinUnplannedStore, recordJoinedPair } from "../unplanned-join";
import * as unplannedJoin from "../unplanned-join";
import { loadPeerState } from "../peer-state";
import { createV0SyncTransport } from "../relocate/remote";
import { createV0Runtime } from "../relocate/runtime";
import { openOutgoingStaging, openStaging } from "../staging";
import * as artifacts from "../artifacts";
import * as repoExport from "@spider/db-core/roam/export";
import * as relocationTransfer from "../relocate/transfer";

const KEY = "repo:fixture-repo" as const;
const config = (machineId: string, role: "hub" | "box", peer: Peer | Peer[]): RoamConfig => ({ enabled: true, role, machineId, hubMachineId: HUB,
  peers: role === "hub" ? Array.isArray(peer) ? peer : [peer] : [], discoveryRoots: [], coreUnit: "fixture", syncMs: 10000,
  limits: { ...DEFAULT_LIMITS, retryDelaysMs: [] }, intercom: disabledIntercom() });

async function interruptedFixture() {
  const f = await convertedFixture({ peerAliases: ["hub.fixture.invalid", "box.invalid"], beforeConvert(input) {
    const hub = input.sources.find(site => site.machine === HUB)!;
    const repoHolder = input.sources.find(site => site.machine === BOX)!.additional.find(store => store.scope === "repo")!.path;
    const script = join(input.control, "seed-interrupted-baseline.mjs");
    writeFileSync(script, `
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [archive, root, hubRepo, boxRepo, hubGlobal, ...boxGlobals] = process.argv.slice(2);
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
async function send(from, to, id, upload) {
  const { machine_id, stream_id, store_key } = from.prepare('SELECT * FROM roam_meta').get();
  const after = to.prepare('SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?').pluck().get(machine_id, stream_id) ?? 0;
  const batch = await exportBatch(from, { after, targetBytes: 65536, batchId: id, relayRefs: upload }, { encode: (_, body) => body });
  if (!batch.header.count) return;
  const valid = await validateBatch(batch, { storeKey: store_key, senderMachine: machine_id, senderStream: stream_id, now: Date.now(), peerToHub: upload });
  applyBatch(to, valid, { hubMachine: '${HUB}', now: Date.now(), effects: createReplicaEffects(() => {}), sessionHome: () => null });
}
const repo = openDb(hubRepo), holder = openDb(boxRepo), global = openDb(hubGlobal);
try {
  const statuses = ['active','archived','staged','rejected'];
  const insert = repo.prepare("INSERT INTO memory(uuid,category,content,status,link,source,created_at) VALUES (?,'insight',?,?,?,'user',1)");
  for (let i=0;i<12;i++) insert.run('old-'+i, 'historical '+i+' '+String(i).repeat(100), statuses[i%4], 'https://example.invalid');
  insert.run('old-deleted','deleted memory','active',null);
  repo.prepare("DELETE FROM memory WHERE uuid='old-deleted'").run();
  holder.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('foreign','insight','foreign old memory','archived','user',1)").run();
  await send(holder, repo, 'old-repo-upload', true);
  await send(repo, holder, 'old-repo-download', false);
  await send(holder, repo, 'old-repo-ack', true);
  const general = global.prepare("INSERT INTO global_memory(uuid,category,content,scope,status,source,created_at) VALUES (?,'insight',?,'global',?,'user',1)");
  for (const status of statuses) general.run('general-'+status, status+' general memory', status);
  for (let i=0;i<boxGlobals.length;i++) {
    const box = openDb(boxGlobals[i]);
    try { await send(global, box, 'general-down-'+i, false); await send(box, global, 'general-ack-'+i, true); }
    finally { box.close(); }
  }
} finally { repo.close(); holder.close(); global.close(); }
`);
    execFileSync(process.execPath, [script, process.env.LEDGER_V14_SOURCE!, input.root, hub.repos[0].path, repoHolder,
      join(hub.globalRoot, "spider.db"), ...input.sources.filter(site => site.machine !== HUB).map(site => join(site.globalRoot, "spider.db"))], { stdio: "pipe" });
  } });
  const global = f.hub.options.globalDb, repo = f.hub.options.ledger!.open(KEY), work = f.hub.options.ledger!.open(WORK_KEY);
  const targetGlobal = f.runtimes.get(OTHER)!.options.globalDb;
  const general = (db: typeof global) => db.prepare("SELECT uuid,content,status FROM global_memory WHERE uuid LIKE 'general-%' ORDER BY uuid").all();
  expect(general(global)).toHaveLength(4);
  expect(general(targetGlobal)).toEqual(general(global));
  expect(sealedThrough(repo)).toBeGreaterThan(0);
  for (const [key, db] of [[KEY, repo], [WORK_KEY, work]] as const) if (!readStoreLink(global, key)) {
    const streamId = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string, stat = statSync(db.raw.name, { bigint: true });
    linkVerifiedStore(global, { key, file: db.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
  }
  f.addOldWork();
  commitChange(work, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "admitted-work",
    goal: "admitted work", doneWhen: "Verified", next: "Check" });
  let seeded;
  do { seeded = seedSession(work, OLD, 1, WORK_KEY, 65536, global); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('excluded-run',?,'worker','done',?)").run(OLD, HUB);
  work.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary) VALUES ('excluded-event','excluded-run',?,1,'note','excluded')").run(OLD);
  work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('admitted-run',?,'worker','done',?)").run(PARENT, HUB);
  work.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary) VALUES ('admitted-event','admitted-run',?,1,'note','admitted')").run(PARENT);
  repo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('after-cut','insight','post-cut memory','active','user',2)").run();
  const peer = f.hub.options.config.peers.find(row => row.machineId === OTHER)!;
  const transport = createV0SyncTransport(f.hub.options.transport);
  for (const key of [KEY, WORK_KEY] as const) await joinUnplannedStore({ config: f.hub.options.config, globalDb: global, peer, key,
    transport, operationId: `interrupted-${key === KEY ? "repo" : "work"}` });
  const stream = work.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const start = await writeSessionStart(work, { globalDb: global, key: WORK_KEY, root: PARENT, epoch: 1, machine: OTHER, reusable: () => false });
  expect(admitSession(global, OTHER, WORK_KEY, stream, PARENT, start)).toBe("admitted");
  const target = f.runtimes.get(OTHER)!.options.ledger!.open(KEY);
  const targetStream = target.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  target.raw.transaction(() => writeLocal(target, "memory-replay-v1", targetStream, true)).immediate();
  return f;
}

it.each(["pair committed", "pending before staging", "partial artifact", "committed reply lost", "bulk window",
  "acknowledged batch", "published before push", "writes during fill"] as const)(
  "recovers an in-process restart after %s", async fault => {
    const f = await interruptedFixture();
    const bulk = fault === "bulk window";
    const limit = { targetBatchBytes: 2200, hardBatchBytes: 4096, chunkBytes: bulk ? 2048 : 1024,
      manifestBytes: bulk ? 2048 : 1024, bulkCutoffBytes: bulk ? 1 : 512 * 1024,
      bulkMaxBytes: 512 * 1024, bulkApplyRows: bulk ? 1 : 20_000, peerConcurrency: 1, retryDelaysMs: [] };
    for (const runtime of f.runtimes.values()) Object.assign(runtime.options.config.limits, limit);
    const source = f.hub.options.ledger!.open(KEY), seal = sealedThrough(source);
    const sourceStream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const target = f.runtimes.get(OTHER)!.options.ledger!.open(KEY);
    const cursor = () => target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, sourceStream) as number;
    const count = () => target.prepare("SELECT count(*) FROM memory").pluck().get() as number;
    const pending = () => loadPeerState(f.hub.options.globalDb, OTHER, f.hub.options.config.limits.targetBatchBytes).pending[`push:${KEY}`];
    expect(cursor()).toBe(seal);
    expect(count()).toBe(0);
    let fired = false, acknowledged = 0;
    const transferFailures: unknown[] = [];
    const transferArtifact = artifacts.transferArtifact;
    vi.spyOn(artifacts, "transferArtifact").mockImplementation(async (...args) => {
      const result = await transferArtifact(...args);
      if (result.code) transferFailures.push({ code: result.code, reason: result.reason });
      return result;
    });
    const actualExport = repoExport.exportBatch;
    let observedWorkFrames = 0;
    vi.spyOn(repoExport, "exportBatch").mockImplementation(async (...args) => {
      const artifact = await actualExport(...args);
      if (artifact.header.storeKey === WORK_KEY) {
        const records = readFileSync(artifact.file, "utf8").split("\n").slice(1).join("\n");
        expect(records).not.toContain(OLD);
        expect(records).not.toContain("excluded-run");
        expect(records).not.toContain("excluded-event");
        expect(records).not.toContain("current-work");
        expect(records).not.toContain("current-checkpoint");
        expect(records).not.toContain("fixture-evidence");
        observedWorkFrames++;
      }
      return artifact;
    });
    let stageSpy: ReturnType<typeof vi.spyOn> | undefined, wireSpy: ReturnType<typeof vi.spyOn> | undefined;
    let bulkSpy: ReturnType<typeof vi.spyOn> | undefined;
    if (fault === "pending before staging") {
      const stage = artifacts.stageArtifact;
      stageSpy = vi.spyOn(artifacts, "stageArtifact").mockImplementation(async (...args) => {
        if (pending()?.batch?.file === args[0]) { fired = true; throw new Error("fixture stopped before staging"); }
        return stage(...args);
      });
    }
    if (fault === "partial artifact") {
      const raw = f.hub.options.transport, exec = raw.exec.bind(raw);
      wireSpy = vi.spyOn(raw, "exec").mockImplementation(async (peer, argv, options) => {
        const frame = options.stdin && JSON.parse(options.stdin.toString());
        const transfer = frame?.kind === "artifact" && frame.input?.operation?.args?.artifactId === pending()?.id;
        if (peer.machineId === OTHER && transfer && frame.input.action === "chunk") {
          if (frame.input.index > 0) { fired = true; throw new Error("fixture stopped during artifact"); }
          const reply = await exec(peer, argv, options); acknowledged++; return reply;
        }
        return exec(peer, argv, options);
      });
    }
    if (fault === "bulk window") {
      const apply = roamApply.applyBulkBatch;
      bulkSpy = vi.spyOn(roamApply, "applyBulkBatch").mockImplementation((db, artifact, raw, options) => {
        if (artifact.header.storeKey !== KEY || artifact.header.senderMachine !== HUB) return apply(db, artifact, raw, options);
        return apply(db, artifact, raw, { ...options, async beforeApply() {
          await options.beforeApply?.();
          const n = db.prepare("SELECT count(*) FROM memory").pluck().get() as number;
          if (n > 0 && n < 14) { fired = true; throw new Error("fixture stopped after bulk window"); }
        } });
      });
    }
    if (fault === "acknowledged batch" || fault === "writes during fill" || fault === "published before push")
      f.onCall((kind, operation) => {
        if (kind !== "data" || operation?.args.storeKey !== KEY) return;
        if (fault === "published before push" && operation.kind === "inventory" &&
            readLocal(source, "repo-memory-start-v1", JSON.stringify([sourceStream, seal])) !== undefined) {
          fired = true; throw new Error("fixture stopped after publication");
        }
        if (fault !== "published before push" && operation.kind === "cursor" && cursor() > seal && count() > 0 && count() < 14) {
          fired = true; throw new Error("fixture stopped after acknowledged batch");
        }
      });
    if (fault === "committed reply lost") f.onReply((kind, value) => {
      const p = pending();
      if (kind !== "data" || !p || !value || typeof value !== "object" || !("value" in value)) return;
      const outcome = (value as { value: { outcome?: { code?: number; operationId?: string } } }).value.outcome;
      if (outcome?.operationId === `import-${p.id}` && outcome.code === 0) { fired = true; throw new Error("fixture lost committed reply"); }
    });
    if (fault === "pair committed") {
      expect(count()).toBe(0);
      expect(cursor()).toBe(seal);
      fired = true;
    } else {
      const stopped = await f.hub.sync.sync(OTHER);
      expect(fired, JSON.stringify(stopped)).toBe(true);
      expect(stopped.some(row => row.code !== 0)).toBe(true);
      const p = pending();
      if (fault === "published before push") {
        expect(p).toBeUndefined();
        expect(cursor()).toBe(seal);
        expect(count()).toBe(0);
        expect(readLocal(source, "repo-memory-start-v1", JSON.stringify([sourceStream, seal]))).toBeDefined();
      } else if (fault === "acknowledged batch" || fault === "writes during fill") {
        expect(p).toBeUndefined();
        expect(cursor()).toBeGreaterThan(seal);
        expect(count()).toBeGreaterThan(0);
        expect(count()).toBeLessThan(14);
        expect(target.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=? AND peer_stream=? AND through_seq=?").pluck().get(HUB, sourceStream, cursor())).toBe(1);
        if (fault === "writes during fill") {
          const present = target.prepare("SELECT uuid FROM memory WHERE uuid LIKE 'old-%' ORDER BY uuid LIMIT 1").pluck().get() as string;
          const missing = (source.prepare("SELECT uuid FROM memory WHERE uuid LIKE 'old-%' ORDER BY uuid").pluck().all() as string[])
            .find(uuid => !target.prepare("SELECT 1 FROM memory WHERE uuid=?").get(uuid));
          expect(present).toBeTruthy(); expect(missing).toBeTruthy();
          source.prepare("UPDATE memory SET content='changed during fill' WHERE uuid=?").run(present);
          source.prepare("DELETE FROM memory WHERE uuid=?").run(missing);
          source.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('during-new','insight','created during fill','staged','user',3)").run();
        }
      } else {
        expect(p?.batch).toBeTruthy();
        if (!p?.batch) throw new Error("Missing durable pending batch");
        if (fault === "pending before staging") {
          expect(cursor()).toBe(seal);
          expect(target.prepare("SELECT 1 FROM roam_receipts WHERE batch_id=?").get(p.id)).toBeUndefined();
          const root = join(f.hub.options.root, "roam", "staging");
          if (existsSync(join(root, "outgoing", "quota.db"))) {
            const outgoing = openOutgoingStaging(root, f.hub.options.config.limits, false);
            try { expect(outgoing.inspect(p.id).current).toBeNull(); } finally { outgoing.close(); }
          }
        } else if (fault === "partial artifact") {
          expect(acknowledged).toBe(1);
          expect(cursor()).toBe(seal);
          expect(count()).toBe(0);
          const staging = openStaging(join(f.runtimes.get(OTHER)!.options.root, "roam", "staging"), HUB, f.runtimes.get(OTHER)!.options.config.limits);
          try {
            const manifest = staging.manifestFor(`send-${p.id}`), missing = staging.missing(manifest);
            expect(manifest.chunks.length).toBeGreaterThan(1);
            expect(missing.length).toBeGreaterThan(0);
            expect(missing.length).toBeLessThan(manifest.chunks.length);
          } finally { staging.close(); }
        } else if (fault === "bulk window") {
          expect(p.batch.bulk?.rawBytes).toBeGreaterThan(0);
          expect(cursor()).toBe(seal);
          expect(count()).toBeGreaterThan(0);
          expect(count()).toBeLessThan(14);
          const progress = readLocal<{ batchId: string; after: number; appliedThrough: number; through: number }>(target, "bulk-apply", JSON.stringify([HUB, sourceStream]));
          expect(progress?.batchId).toBe(p.id);
          expect(progress?.after).toBe(seal);
          expect(progress!.appliedThrough).toBeGreaterThan(seal);
          expect(progress!.appliedThrough).toBeLessThan(progress!.through);
          expect(target.prepare("SELECT 1 FROM roam_receipts WHERE batch_id=?").get(p.id)).toBeUndefined();
        } else {
          expect(cursor()).toBe(p.batch.header.through);
          expect(target.prepare("SELECT through_seq,sha256 FROM roam_receipts WHERE batch_id=?").get(p.id))
            .toEqual({ through_seq: p.batch.header.through, sha256: p.batch.sha256 });
          expect(count()).toBeGreaterThan(0);
          expect(count()).toBeLessThan(14);
        }
      }
    }
    expect(fired).toBe(true);
    stageSpy?.mockRestore(); wireSpy?.mockRestore(); bulkSpy?.mockRestore(); f.onCall(() => {});
    const artifactRefusals: unknown[] = [];
    f.onReply((kind, value) => { if (kind === "artifact" && value && typeof value === "object" && "ok" in value && value.ok === false) artifactRefusals.push(value); });
    const root = f.runtimes.get(OTHER)!.options.root;
    await f.runtimes.get(OTHER)!.close();
    await f.restartHub();
    const restarted = createV0Runtime(root, { transport: f.hub.options.transport });
    f.runtimes.set(OTHER, restarted);
    onTestFinished(() => restarted.close());
    for (const runtime of f.runtimes.values()) Object.assign(runtime.options.config.limits, limit);
    const resumed = await f.hub.sync.sync(OTHER);
    expect(resumed.filter(row => row.code), JSON.stringify({ resumed, transferFailures, artifactRefusals })).toEqual([]);
    const hubRepo = f.hub.options.ledger!.open(KEY), boxRepo = restarted.options.ledger!.open(KEY);
    const descriptor = (db: typeof hubRepo) => db.prepare(`SELECT uuid,category,content,link,status,source,confidence,session_id,
      created_at,updated_at,justification,evidence,machine_id FROM memory ORDER BY uuid`).all();
    expect(descriptor(boxRepo)).toEqual(descriptor(hubRepo));
    const versions = (db: typeof hubRepo) => (db.prepare(`SELECT row_key,change_id,deleted,hlc_ms,hlc_count,origin_machine,origin_stream
      FROM roam_versions WHERE entity='memory' ORDER BY row_key`).all() as Array<{ change_id: string }>).map(row => ({ ...row,
        change_id: row.change_id.replace(/^memory-replay-v1:repo-cut-v1:/, "").replace(/^memory-replay-v1:/, "") }));
    expect(versions(boxRepo)).toEqual(versions(hubRepo));
    expect(boxRepo.prepare("SELECT row_key,count(*) AS n FROM roam_changes WHERE change_id LIKE 'memory-replay-v1:repo-cut-v1:%' GROUP BY row_key HAVING n>1").all()).toEqual([]);
    expect(boxRepo.prepare("SELECT count(*) FROM roam_changes WHERE change_id LIKE 'memory-replay-v1:repo-cut-v1:%'").pluck().get()).toBe(14);
    const lexical = boxRepo.prepare("SELECT uuid FROM memory_fts ORDER BY uuid").pluck().all();
    expect(lexical).toEqual(boxRepo.prepare("SELECT uuid FROM memory WHERE status='active' ORDER BY uuid").pluck().all());
    expect(boxRepo.prepare("SELECT owner_id FROM embed_queue WHERE owner_kind='memory' ORDER BY owner_id").pluck().all())
      .toEqual(boxRepo.prepare("SELECT uuid FROM memory WHERE status IN ('active','staged') ORDER BY uuid").pluck().all());
    const hubWork = f.hub.options.ledger!.open(WORK_KEY), boxWork = restarted.options.ledger!.open(WORK_KEY);
    expect(sessionData(boxWork.raw.name, PARENT)).toEqual(sessionData(hubWork.raw.name, PARENT));
    expect(boxWork.prepare("SELECT count(*) FROM ledger_work WHERE session_id=?").pluck().get(PARENT)).toBeGreaterThan(0);
    expect(boxWork.prepare("SELECT id FROM runs WHERE session_id=?").pluck().all(PARENT)).toEqual(["admitted-run"]);
    expect(boxWork.prepare("SELECT uuid FROM run_events WHERE session_id=?").pluck().all(PARENT)).toEqual(["admitted-event"]);
    expect(boxWork.prepare("SELECT id FROM sessions WHERE id=?").all(OLD)).toEqual([]);
    expect(boxWork.prepare("SELECT id FROM runs WHERE session_id=?").all(OLD)).toEqual([]);
    expect(boxWork.prepare("SELECT uuid FROM run_events WHERE session_id=?").all(OLD)).toEqual([]);
    expect(boxWork.prepare("SELECT id FROM ledger_work WHERE session_id=?").all(OLD)).toEqual([]);
    const excluded = sessionData(boxWork.raw.name, OLD);
    expect(excluded.session).toEqual([]);
    for (const rows of Object.values(excluded.ledger)) expect(rows).toEqual([]);
    const general = (db: typeof hubRepo) => db.prepare("SELECT uuid,content,status FROM global_memory WHERE uuid LIKE 'general-%' ORDER BY uuid").all();
    expect(general(restarted.options.globalDb)).toEqual(general(f.hub.options.globalDb));
    expect(observedWorkFrames).toBeGreaterThan(0);
    expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(unresolvedDependencies(boxRepo, KEY)).toEqual({ all: false, roots: new Set() });
    boxRepo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('later-box','insight','later box','active','user',4)").run();
    expect((await f.hub.sync.sync(OTHER)).filter(row => row.code)).toEqual([]);
    expect(hubRepo.prepare("SELECT content FROM memory WHERE uuid='later-box'").pluck().get()).toBe("later box");
    expect(await f.hub.sync.sync(OTHER)).toEqual([]);
  }, 90_000);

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
    const needed = vi.spyOn(unplannedJoin, "repoStartNeeded");
    expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
    expect(needed).not.toHaveBeenCalled();
    needed.mockRestore();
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

const seedOldRepo: NonNullable<NonNullable<Parameters<typeof convertedFixture>[0]>["beforeConvert"]> = input => {
  const source = input.sources.find(site => site.machine === HUB)!.repos[0].path;
  const targets = input.sources.filter(site => site.machine !== HUB)
    .flatMap(site => site.additional.filter(store => store.scope === "repo").map(store => store.path));
  const script = join(input.control, "seed-old-repo.mjs");
  writeFileSync(script, `
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [archive, root, sourceFile, ...targetFiles] = process.argv.slice(2);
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
const source = openDb(sourceFile), targets = targetFiles.map(file => openDb(file)), target = targets[0];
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
  for (const [i, receiver] of targets.entries()) {
    await send(source, receiver, 'pre-cut-' + i, false);
    await send(receiver, source, 'ack-pre-cut-' + i, true);
  }
} finally { source.close(); for (const receiver of targets) receiver.close(); }
`);
  execFileSync(process.execPath, [script, process.env.LEDGER_V14_SOURCE!, input.root, source, ...targets], { stdio: "pipe" });
};

it("refuses an affected relay to an old planned box before stopping", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true, beforeConvert: seedOldRepo });
  const global = f.hub.options.globalDb, repo = f.hub.options.ledger!.open(KEY);
  expect(await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX })).toMatchObject({ ok: true });
  const stream = repo.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  recordJoinedPair(global, "44444444-4444-4444-8444-444444444444", KEY, stream, sealedThrough(repo));
  const home = await f.hub.homes.read(OLD), stops = [...f.stops];
  f.onReply((kind, reply) => {
    if (kind === "hello" && f.calls.at(-1) === OTHER && reply && typeof reply === "object" && "value" in reply)
      delete (reply as { value: Record<string, unknown> }).value.repoMemoryStartV1;
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(result).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required", message: "box2.invalid has to be updated first." } });
  expect(f.stops).toEqual(stops);
  expect(await f.hub.homes.read(OLD)).toEqual(home);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
}, 120_000);

it("refuses a relay when repository memory delivery fails, then retries", async () => {
  const f = await convertedFixture({ liveHub: true, beforeConvert: seedOldRepo });
  const repo = f.hub.options.ledger!.open(KEY);
  expect(await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX })).toMatchObject({ ok: true });
  const head = repo.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  repo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('post','insight','new','active','user',5)").run();
  const home = await f.hub.homes.read(OLD), stops = [...f.stops];
  let dropped = false;
  f.onCall((kind, operation) => {
    const header = operation?.args.header as { through?: number } | undefined;
    if (kind === "data" && operation?.kind === "import" && operation.args.storeKey === KEY && (header?.through ?? 0) > head) {
      dropped = true; throw new Error("fixture memory push dropped");
    }
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(dropped).toBe(true);
  expect(result).toMatchObject({ ok: false });
  expect(f.stops).toEqual(stops);
  expect(await f.hub.homes.read(OLD)).toEqual(home);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  f.onCall(() => {});
  const retry = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([OTHER]);
  const receiver = f.runtimes.get(OTHER)!.options.ledger!.open(KEY);
  expect(receiver.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all())
    .toEqual(repo.prepare("SELECT uuid,content,status FROM memory ORDER BY uuid").all());
}, 120_000);

it.each(["current", "filter-capable old", "dropped memory push", "saved old capture", "saved capture dropped"] as const)("first move with a %s peer handles pre-cut memory", async peerVersion => {
  const f = await convertedFixture({ peerAliases: ["hub.fixture.invalid", "box.invalid"], beforeConvert: seedOldRepo });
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
