// The converted fixture is shared; each case converts independent physical stores.
import { OTHER, REPO, convertedFixture, type Fixture } from "./relocate-converted-fixture";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate, openDb, openDbReadOnly } from "@spider/db-core";
import { recall } from "../../../memory/src/recall";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { ensurePrivateStoreLink } from "@spider/db-core/roam/repo-map";
import type { StoreKey } from "@spider/db-core/roam/types";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { recordJoinedPair } from "../unplanned-join";
import { assertStoreMayCreate, isPlanned, readPlan, readUpgrade, recordHubUnplanned } from "@spider/db-core/roam/upgrade-state";
import { loadPeerState } from "../peer-state";
import { safeControlOutcome } from "../commands";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import type { Peer } from "../contracts";

describe("unplanned store sync", () => {

function unplannedRepo(f: Fixture, key: StoreKey, machine = BOX, linkOnBox = true, joined = true) {
  const global = f.runtimes.get(machine)!.options.globalDb;
  expect(isPlanned(readPlan(f.hub.options.globalDb), machine, key)).toBe(false);
  const hubDb = f.hub.options.globalDb;
  if (key === REPO && !readStoreLink(hubDb, key)) {
    const file = f.f.sources[0].repos[0].path, stat = lstatSync(file, { bigint: true });
    const db = openDbReadOnly(file)!;
    try { linkVerifiedStore(hubDb, { key, file, storage: "native", machineId: HUB,
      streamId: readUpgrade(db).stream!, dev: String(stat.dev), ino: String(stat.ino) }); }
    finally { db.close(); }
  }
  const hub = (readStoreLink(hubDb, key) ?? ensurePrivateStoreLink(hubDb, key, HUB)).file;
  const box = replicaPath(global, key);
  mkdirSync(join(f.runtimes.get(machine)!.options.root, "roam", "stores"), { recursive: true, mode: 0o700 });
  assertStoreMayCreate(global, key, { hubSaysUnplanned: true });
  const db = openDb(box);
  try {
    migrate(db, "repo", { machineId: machine, globalRoot: f.runtimes.get(machine)!.options.root });
    assignStoreKey(db, key);
    enableMemoryCapture(db, key);
    const { instance, stream } = readUpgrade(db), stat = lstatSync(box, { bigint: true });
    if (linkOnBox) global.raw.transaction(() => {
      linkVerifiedStore(global, { key, file: box, storage: "private", machineId: machine,
        streamId: stream!, dev: String(stat.dev), ino: String(stat.ino) });
      recordHubUnplanned(global, key, { hub: HUB, instance, stream: stream!, file: box });
    }).immediate();
  } finally { db.close(); }
  if (linkOnBox && joined) recordJoinedPair(hubDb, machine, key, readStoreLink(hubDb, key)!.streamId);
  return { hub, box };
}

function putMemory(file: string, value: string) {
  const db = openDb(file, { fileMustExist: true });
  try {
    const key = db.prepare("SELECT store_key FROM roam_meta").pluck().get() as StoreKey;
    enableMemoryCapture(db, key);
    db.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES (?,'insight',?,'active','user',1)")
      .run(createHash("sha256").update(value).digest("hex").slice(0, 32), value);
  } finally { db.close(); }
}

function memoryAt(file: string): string[] {
  const db = openDbReadOnly(file)!;
  try { return db.prepare("SELECT content FROM memory ORDER BY content").pluck().all() as string[]; }
  finally { db.close(); }
}

it("matches planned and unplanned memory delivery while staged memory stays out of recall", async () => {
  const f = await convertedFixture();
  const source = openDb(f.f.sources[0].repos[0].path, { fileMustExist: true });
  try {
    enableMemoryCapture(source, REPO);
    const insert = source.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES (?,'insight',?,?,'user',1)");
    insert.run("active-before-join", "Shared with holders", "active");
    insert.run("pending-before-join", "Awaiting review", "staged");
    source.prepare("INSERT INTO skills(name,created_at) VALUES ('local-only-skill',1)").run();
    const original = source.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key=?")
      .get("active-before-join");
    const pair = unplannedRepo(f, REPO, OTHER);
    const unrelated = unplannedRepo(f, "repo:unrelated-project", OTHER, false);
    putMemory(unrelated.hub, "another project");
    const otherSource = openDb(unrelated.hub, { fileMustExist: true });
    try {
      enableMemoryCapture(otherSource, "repo:unrelated-project");
      expect(otherSource.prepare("SELECT count(*) FROM roam_changes WHERE entity='memory'").pluck().get()).toBeGreaterThan(0);
    } finally { otherSource.close(); }
    expect((await f.hub.sync.sync()).filter(row => row.code !== 0)).toEqual([]);
    const observed = [];
    for (const [kind, file] of [["planned", replicaPath(f.runtimes.get(BOX)!.options.globalDb, REPO)], ["unplanned", pair.box]] as const) {
      const target = openDbReadOnly(file)!;
      try {
        expect(target.prepare("SELECT content FROM memory WHERE uuid='active-before-join'").pluck().get()).toBe("Shared with holders");
        expect(target.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key=?")
          .get("active-before-join")).toEqual(original);
        const recalled = await recall(target, "repo", undefined, null);
        const recalledByWords = await recall(target, "repo", "Awaiting review", null);
        observed.push({ kind, pending: target.prepare("SELECT status FROM memory WHERE uuid='pending-before-join'").pluck().get(),
          recalled: recalled.some(row => row.uuid === "pending-before-join") || recalledByWords.some(row => row.uuid === "pending-before-join"),
          unrelated: !!target.prepare("SELECT 1 FROM memory WHERE content='another project'").get(),
          localSkill: !!target.prepare("SELECT 1 FROM skills WHERE name='local-only-skill'").get() });
      } finally { target.close(); }
    }
    expect(observed).toEqual([{ kind: "planned", pending: "staged", recalled: false, unrelated: false, localSkill: false },
      { kind: "unplanned", pending: "staged", recalled: false, unrelated: false, localSkill: false }]);
  } finally { source.close(); }
}, 60_000);

it("syncs linked unplanned stores both ways and stays quiet on the next round", async () => {
  const f = await convertedFixture(), key = "repo:unplanned-linked";
  const pair = unplannedRepo(f, key), secondKey = "repo:unplanned-linked-two";
  const second = unplannedRepo(f, secondKey), unlinked = unplannedRepo(f, "repo:unlinked-copy", BOX, false);
  putMemory(pair.hub, "hub memory"); putMemory(pair.box, "box memory");
  putMemory(second.hub, "second pair"); putMemory(unlinked.hub, "not shared");
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(memoryAt(pair.hub)).toEqual(["box memory", "hub memory"]);
  expect(memoryAt(pair.box)).toEqual(["box memory", "hub memory"]);
  expect(memoryAt(second.box)).toEqual(["second pair"]);
  expect(memoryAt(unlinked.box)).toEqual([]);
  f.dataCalls.length = 0;
  expect(await f.hub.sync.sync(BOX)).toEqual([]);
  expect(f.dataCalls.filter(call => call.machine === BOX && (call.kind === "stores" || call.key === key || call.key === secondKey || call.key === "repo:unlinked-copy")))
    .toEqual([{ machine: BOX, kind: "stores", key: undefined }]);
}, 60_000);

it("sends nothing to a box that claims a store it never joined", async () => {
  const f = await convertedFixture(), claimed = unplannedRepo(f, "repo:claimed-only", BOX, true, false);
  putMemory(claimed.hub, "private to the hub"); putMemory(claimed.box, "from the claimant");
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(memoryAt(claimed.box)).toEqual(["from the claimant"]);
  expect(memoryAt(claimed.hub)).toEqual(["private to the hub"]);
  recordJoinedPair(f.hub.options.globalDb, BOX, "repo:claimed-only", readStoreLink(f.hub.options.globalDb, "repo:claimed-only")!.streamId);
  await f.hub.sync.sync(BOX);
  expect(memoryAt(claimed.box)).toContain("private to the hub");
}, 60_000);

it("reports a broken unplanned pair without blocking the planned pair or another linked store", async () => {
  const f = await convertedFixture(), key = REPO;
  const broken = unplannedRepo(f, key, OTHER), healthy = unplannedRepo(f, "repo:healthy-link", OTHER);
  const before = readPlan(f.hub.options.globalDb);
  renameSync(broken.box, `${broken.box}.missing`);
  putMemory(f.f.sources[0].repos[0].path, "planned memory");
  putMemory(healthy.hub, "unplanned memory");
  const results = await f.hub.sync.sync();
  expect(results.filter(row => row.code).map(row => safeControlOutcome(row).reason)).toEqual([`store-missing (${REPO}) on ${OTHER}`]);
  expect(memoryAt(replicaPath(f.runtimes.get(BOX)!.options.globalDb, REPO))).toContain("planned memory");
  expect(memoryAt(healthy.box)).toContain("unplanned memory");
  const state = loadPeerState(f.hub.options.globalDb, OTHER, f.hub.options.config.limits.targetBatchBytes);
  expect(state.gathered).not.toHaveProperty(key);
  expect(state.ungathered?.map(row => row.key)).not.toContain(key);
  expect(readPlan(f.hub.options.globalDb)).toEqual(before);
}, 60_000);

it("leaves a linked unplanned store alone when its box is offline or removed", async () => {
  const f = await convertedFixture(), key = "repo:unplanned-offline";
  const pair = unplannedRepo(f, key, OTHER), online = unplannedRepo(f, "repo:unplanned-online");
  putMemory(pair.hub, "not delivered"); putMemory(online.hub, "delivered");
  f.offline.add(OTHER);
  expect((await f.hub.sync.sync()).some(row => row.code !== 0)).toBe(true);
  expect(memoryAt(pair.box)).toEqual([]);
  expect(memoryAt(online.box)).toContain("delivered");
  f.offline.clear(); f.calls.length = 0;
  const path = join(f.hub.options.root, "roam", "config.json"), config = JSON.parse(readFileSync(path, "utf8"));
  config.peers = config.peers.filter((peer: Peer) => peer.machineId !== OTHER);
  writeFileSync(path, JSON.stringify(config));
  await f.hub.sync.sync();
  expect(f.calls).not.toContain(OTHER);
  expect(memoryAt(pair.box)).toEqual([]);
}, 60_000);

});
