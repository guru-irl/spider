import { chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { assertStartupUpgradeSafe, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, nativeInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { transfer } from "../../../db-core/src/__tests__/roam-apply-fixture";
import { handleAgentOperation } from "../agent";
import { DEFAULT_LIMITS, disabledIntercom, type AgentPorts, type Operation, type Peer, type RoamConfig, type Transport } from "../contracts";
import { backupStores, collectStores, convertStores } from "../deploy-min-data";
import { openJournal } from "../journal";
import { createStorePort } from "../stores";
import { joinUnplannedStore } from "../unplanned-join";
import { receiveUnplannedJoin } from "../unplanned-receive";

const renamed = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statSync: ((path, options) => {
    const stat = fs.statSync(path, options as { bigint: true });
    if (typeof path !== "string" || !renamed.has(path)) return stat;
    return new Proxy(stat, { get(target, property, receiver) {
      if (property === "dev") {
        const dev = Reflect.get(target, property, receiver) as number | bigint;
        return typeof dev === "bigint" ? dev ^ 1n : dev ^ 1;
      }
      return Reflect.get(target, property, receiver);
    } });
  }) as typeof fs.statSync };
});
const KEY = "repo:fixture-repo" as const;
const peer: Peer = { machineId: BOX, alias: "box.fixture.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/global" };
const config = (machineId: string, role: "hub" | "box"): RoamConfig => ({ enabled: true, role, machineId, hubMachineId: HUB,
  peers: role === "hub" ? [peer] : [], discoveryRoots: [], coreUnit: "fixture", syncMs: 10000,
  limits: { ...DEFAULT_LIMITS }, intercom: disabledIntercom() });

it("retains converted hub and joined receiver identities and continues syncing", async () => {
  vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.SPIDER_GLOBAL_ROOT!);
  const { sources: [hub], control } = nativeInput(true);
  chmodSync(join(hub.globalRoot, "roam"), 0o700);
  const global = openDb(join(hub.globalRoot, "spider.db"));
  global.exec("UPDATE roam_meta SET capture_enabled=1"); global.close();
  const old = openDb(hub.repos[0].path);
  old.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(KEY);
  old.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('old','insight','old memory','active','user',1)");
  old.close();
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
  const source = openDb(hub.repos[0].path), boxConfig = config(BOX, "box");
  const adapter = createStorePort(boxConfig, boxDb);
  const journal = openJournal(join(box.root, "operations", "journal.db"));
  try {
    const streamId = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = statSync(source.raw.name, { bigint: true });
    linkVerifiedStore(hubDb, { key: KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
    const ports: AgentPorts = { config: boxConfig, root: join(box.root, "roam", "staging"), journal, openStore: adapter.openStore };
    let operation: Operation | undefined;
    const transport = {
      async resolve(p: Peer) { return p; },
      async exec(_p: Peer, argv: readonly string[], options: { stdin?: Buffer }) {
        if (argv[2] === "--v0") return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, machineId: BOX, pi: true, spider: true, sessionFilterV1: 1, repoMemoryStartV1: true } }));
        operation = JSON.parse(argv[2]) as Operation;
        return Buffer.from(JSON.stringify(await handleAgentOperation(operation, ports)));
      },
    } as unknown as Transport;
    await joinUnplannedStore({ config: config(HUB, "hub"), globalDb: hubDb, peer, key: KEY, transport, operationId: "join-renumber" });
    const target = adapter.openStore(KEY).db;
    const saved = [hubDb, boxDb, source, target].map(db => readScopedStoreIdentity(db));
    const proofs = [hubDb, boxDb, source, target].map(db => readUpgrade(db));
    [hubDb, boxDb, source, target].forEach(db => renamed.add(db.raw.name));
    expect(() => assertStartupUpgradeSafe(hubDb, 15, HUB, "global")).not.toThrow();
    [hubDb, boxDb, source, target].forEach((db, i) => {
      expect(readScopedStoreIdentity(db)).toEqual(saved[i]);
      expect(readUpgrade(db)).toEqual(proofs[i]);
    });
    expect(receiveUnplannedJoin(boxDb, boxConfig, operation!).receiverInstance).toBe(saved[3].instance);
    const before = target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, streamId);
    source.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('new','insight','new memory','active','user',2)");
    const sourceReplica = { db: source, machineId: HUB } as Parameters<typeof transfer>[0];
    const targetReplica = { db: target, machineId: BOX } as Parameters<typeof transfer>[1];
    expect(await transfer(sourceReplica, targetReplica)).not.toBeNull();
    expect(target.prepare("SELECT content FROM memory WHERE uuid='new'").pluck().get()).toBe("new memory");
    const after = target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, streamId) as number;
    expect(after).toBeGreaterThan(Number(before));
    const redeploy = join(control, "redeploy"); mkdirSync(redeploy);
    const stores = backupStores(hub.globalRoot, redeploy, false);
    const collected = collectStores(hub.globalRoot, redeploy, HUB, stores, false);
    expect(collected.alreadyMigrated.map(item => item.scope).sort()).toEqual(["global", "repo", "worktree"]);
    expect(() => convertStores([collected], HUB, "fixture", [], stores)).not.toThrow();
  } finally {
    renamed.clear(); vi.unstubAllEnvs(); adapter.close(); source.close(); boxDb.close(); hubDb.close();
  }
});
