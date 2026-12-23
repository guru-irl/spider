// The converted fixture is shared; each case converts independent physical stores.
import { OTHER, PARENT, LOCAL, NATIVE_KEY, convertedFixture, sessionData } from "./relocate-converted-fixture";
import { copyFileSync, lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate, openDb, openDbReadOnly } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { recall } from "../../../memory/src/recall";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { associateFolder, linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import { readPlan, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { sealedThrough } from "../ledger-upgrade-sync";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import type { SessionId } from "../relocate/types";

describe("fresh store safety", () => {
  it("D: moves an unlinked fresh folder out, back, and to a later box with its eligible memory", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder();
    const workKey = "worktree:new-folder:workspace" as const, repoKey = "repo:new-folder" as const;
    const work = openDb(fresh.projectFile, { fileMustExist: true });
    const repo = openDb(join(fresh.project, ".spider", "repo.db"), { fileMustExist: true });
    try {
      work.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other-agent',1,?)").run(HUB);
      work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old-other-run','other-agent','worker','done',?)").run(HUB);
      assignStoreKey(work, workKey); assignStoreKey(repo, repoKey);
      const original = sessionData(fresh.projectFile, fresh.id);
      expect(original.session).toHaveLength(1);
      expect(original.ledger.ledger_work).not.toEqual([]);
      expect(readStoreLink(f.hub.options.globalDb, workKey)).toBeUndefined();
      expect(readStoreLink(f.hub.options.globalDb, repoKey)).toBeUndefined();
      enableMemoryCapture(repo, repoKey);
      repo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('old-memory','insight','eligible memory','active','user',1)").run();
      repo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('pending-memory','insight','pending review','staged','user',1)").run();
      const pendingVersion = repo.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='pending-memory'").get();
      const memoryVersion = repo.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='old-memory'").get();
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const out = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
      expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([BOX]);
      const target = f.runtimes.get(BOX)!.options.ledger!.open(workKey);
      expect(sessionData(target.raw.name, fresh.id)).toEqual(original);
      const targetRepo = f.runtimes.get(BOX)!.options.ledger!.open(repoKey);
      expect(target.prepare("SELECT id FROM runs WHERE session_id='other-agent'").all()).toEqual([]);
      expect(targetRepo.prepare("SELECT content FROM memory WHERE uuid='old-memory'").pluck().get()).toBe("eligible memory");
      expect(targetRepo.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='old-memory'").get()).toEqual(memoryVersion);
      expect(targetRepo.prepare("SELECT status FROM memory WHERE uuid='pending-memory'").pluck().get()).toBe("staged");
      expect(targetRepo.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='pending-memory'").get()).toEqual(pendingVersion);
      expect((await recall(targetRepo, "repo", undefined, null)).some(row => row.uuid === "pending-memory")).toBe(false);
      target.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('box-run',?,'worker','done',?)").run(fresh.id, BOX);
      targetRepo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('box-memory','insight','from first box','active','user',1)").run();
      const boxVersion = targetRepo.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='box-memory'").get();
      commitChange(target, { project: workKey, sessionId: fresh.id }, { op: "add", operationId: "box-work",
        goal: "Work on the box", doneWhen: "Recorded", next: "Return" });
      expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const back = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: HUB });
      expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(work.prepare("SELECT id FROM runs WHERE id='box-run'").pluck().get()).toBe("box-run");
      expect(work.prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal='Work on the box'").pluck().get(fresh.id)).toBe("Work on the box");
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const ledgerVersion = work.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='ledger_work' AND row_key IN (SELECT id FROM ledger_work WHERE session_id=? AND goal='Work on the box')").get(fresh.id);
      expect(ledgerVersion).toBeDefined();
      const second = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(second, JSON.stringify(second)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([OTHER]);
      const secondWork = f.runtimes.get(OTHER)!.options.ledger!.open(workKey);
      const secondRepo = f.runtimes.get(OTHER)!.options.ledger!.open(repoKey);
      expect(secondWork.prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal='Work on the box'").pluck().get(fresh.id)).toBe("Work on the box");
      expect(secondWork.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='ledger_work' AND row_key IN (SELECT id FROM ledger_work WHERE session_id=? AND goal='Work on the box')").get(fresh.id)).toEqual(ledgerVersion);
      expect(secondRepo.prepare("SELECT status FROM memory WHERE uuid='pending-memory'").pluck().get()).toBe("staged");
      expect(secondRepo.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='pending-memory'").get()).toEqual(pendingVersion);
      expect(secondRepo.prepare("SELECT content FROM memory WHERE uuid='box-memory'").pluck().get()).toBe("from first box");
      expect(secondRepo.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='memory' AND row_key='box-memory'").get()).toEqual(boxVersion);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const returnAgain = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: HUB });
      expect(returnAgain, JSON.stringify(returnAgain)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
    } finally { work.close(); repo.close(); }
  }, 90_000);

  it("replays a committed join with the same operation before retrying a move", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder();
    const key = "worktree:retry-folder:retry-worktree" as const, repoKey = "repo:retry-folder" as const;
    const work = openDb(fresh.projectFile, { fileMustExist: true });
    const repo = openDb(join(fresh.project, ".spider", "repo.db"), { fileMustExist: true });
    try {
      assignStoreKey(work, key); assignStoreKey(repo, repoKey);
      for (const [db, storeKey] of [[work, key], [repo, repoKey]] as const) {
        const stat = lstatSync(db.raw.name, { bigint: true });
        linkVerifiedStore(f.hub.options.globalDb, { key: storeKey, file: db.raw.name, storage: "native", machineId: HUB,
          streamId: readUpgrade(db).stream!, dev: String(stat.dev), ino: String(stat.ino) });
      }
      const folder = lstatSync(fresh.project, { bigint: true });
      associateFolder(f.hub.options.globalDb, { path: fresh.project, dev: String(folder.dev), ino: String(folder.ino), worktreeKey: key, repoKey });
      let seeded;
      do { seeded = seedSession(work, fresh.id, 1, key, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
      expect(seeded.complete).toBe(true);
      f.dropNextJoinReply();
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const first = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(first).toMatchObject({ ok: false, step: "check" });
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(f.stops).toEqual([]);
      expect(f.joinCalls, JSON.stringify({ first, calls: f.calls, dataCalls: f.dataCalls })).toHaveLength(1);
      const sent = f.joinCalls[0], catalog = f.runtimes.get(OTHER)!.options.globalDb;
      const link = readStoreLink(catalog, sent.key)!;
      expect(link).toBeDefined();
      catalog.prepare("UPDATE roam_store_links SET ino=? WHERE store_key=?").run(String(BigInt(link.ino) + 1n), sent.key);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const damaged = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(damaged).toMatchObject({ ok: false, step: "check" });
      expect(f.stops).toEqual([]);
      expect(f.joinCalls.filter(call => call.key === sent.key)).toEqual([sent]);
      const target = openDbReadOnly(link.file)!;
      try { expect(target.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0); } finally { target.close(); }
      catalog.prepare("UPDATE roam_store_links SET ino=? WHERE store_key=?").run(link.ino, sent.key);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const retry = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
      expect(f.joinCalls.filter(call => call.key === sent.key)).toEqual([sent, sent]);
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([OTHER]);
    } finally { work.close(); repo.close(); }
  }, 60_000);

  it("refuses an unlinked old hub replica before binding a native folder", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder();
    const workKey = "worktree:old-fallback:workspace" as const, repoKey = "repo:old-fallback" as const;
    const work = openDb(fresh.projectFile, { fileMustExist: true });
    const repo = openDb(join(fresh.project, ".spider", "repo.db"), { fileMustExist: true });
    try {
      assignStoreKey(work, workKey); assignStoreKey(repo, repoKey);
      const orphan = replicaPath(f.hub.options.globalDb, workKey);
      mkdirSync(join(f.hub.options.root, "roam", "stores"), { recursive: true, mode: 0o700 });
      const replica = openDb(orphan);
      try {
        migrate(replica, "worktree", { machineId: HUB, globalRoot: f.hub.options.root });
        assignStoreKey(replica, workKey);
        replica.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('old-replica-content',1,?)").run(HUB);
      } finally { replica.close(); }
      const result = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
      expect(result).toMatchObject({ ok: false, step: "check" });
      expect(f.stops).toEqual([]);
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(readStoreLink(f.hub.options.globalDb, workKey)).toBeUndefined();
      const existing = openDbReadOnly(orphan)!;
      try { expect(existing.prepare("SELECT id FROM sessions WHERE id='old-replica-content'").pluck().get()).toBe("old-replica-content"); }
      finally { existing.close(); }
    } finally { work.close(); repo.close(); }
  }, 60_000);

  it("refuses an unadmitted destination without sending an inventory or stopping", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder();
    const workKey = "worktree:admission:workspace" as const, repoKey = "repo:admission" as const;
    const work = openDb(fresh.projectFile, { fileMustExist: true });
    const repo = openDb(join(fresh.project, ".spider", "repo.db"), { fileMustExist: true });
    try {
      for (const [db, key] of [[work, workKey], [repo, repoKey]] as const) {
        assignStoreKey(db, key);
        const stat = lstatSync(db.raw.name, { bigint: true });
        linkVerifiedStore(f.hub.options.globalDb, { key, file: db.raw.name, storage: "native", machineId: HUB,
          streamId: readUpgrade(db).stream!, dev: String(stat.dev), ino: String(stat.ino) });
      }
      const folder = lstatSync(fresh.project, { bigint: true });
      associateFolder(f.hub.options.globalDb, { path: fresh.project, dev: String(folder.dev), ino: String(folder.ino), worktreeKey: workKey, repoKey });
      let seeded;
      do { seeded = seedSession(work, fresh.id, 1, workKey, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
      expect(seeded.complete).toBe(true);
      const plan = readPlan(f.hub.options.globalDb);
      expect(plan.holders.some(pin => pin.machine === OTHER && pin.key === "global")).toBe(true);
      f.hub.options.globalDb.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k='[\"plan\"]'")
        .run(canonicalScopedJson({ version: 1, value: { ...plan, holders: plan.holders.filter(pin => pin.machine !== OTHER) } }));
      f.dataCalls.length = 0;
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const result = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(result).toMatchObject({ ok: false, step: "check" });
      expect(f.dataCalls.filter(call => call.machine === OTHER)).toEqual([]);
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(f.stops).toEqual([]);
      expect(readStoreLink(f.runtimes.get(OTHER)!.options.globalDb, workKey)).toBeUndefined();
    } finally { work.close(); repo.close(); }
  }, 60_000);

  it.each([["live row", true, 1], ["deleted row", "deleted", 2]] as const)("refuses an absent session with a pre-cut %s before stopping", async (_label, orphanBeforeCut, count) => {
    const f = await convertedFixture({ orphanBeforeCut }), id = "absent-at-cut" as SessionId;
    const db = f.hub.options.ledger!.open(WORK_KEY), proof = readUpgrade(db), through = sealedThrough(db);
    expect("sessions" in proof && proof.sessions).not.toContain(id);
    expect(through).toBeGreaterThan(0);
    expect(db.prepare("SELECT count(*) FROM roam_changes WHERE writer_session=? AND seq<=?")
      .pluck().get(id, through)).toBe(count);
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, HUB);
    let seeded;
    do { seeded = seedSession(db, id, 1, WORK_KEY, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    const result = await f.hub.adapters.ports.verifyLedger({ sessionId: id, destinationMachine: OTHER }, null, "enter");
    expect(result).toMatchObject({ ok: false, refusal: { message: expect.stringMatching(/before.*upgrade/i) } });
    f.owners.set(id, [{ machine: HUB, pid: 83007, cwd: f.f.sources[0].projects[0].project, file: f.oldTranscript, epoch: 1 }]);
    const move = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
    expect(move).toMatchObject({ ok: false, step: "check" });
    expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.stops).toEqual([]);
  }, 60_000);

  it("a fresh hub store has a zero sealed cut even after local writes", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder(), db = openDb(fresh.projectFile, { fileMustExist: true });
    try {
      expect(readUpgrade(db).kind).toBe("fresh");
      expect(sealedThrough(db)).toBe(0);
    } finally { db.close(); }
  }, 60_000);

  it("refuses an unplanned session present at the upgrade before stopping", async () => {
    const f = await convertedFixture(), db = openDb(f.nativeHub.projectFile, { fileMustExist: true });
    try {
      const proof = readUpgrade(db);
      expect(proof.kind).toBe("native");
      expect("sessions" in proof && proof.sessions).toContain(LOCAL);
      assignStoreKey(db, NATIVE_KEY);
      const stat = lstatSync(db.raw.name, { bigint: true });
      linkVerifiedStore(f.hub.options.globalDb, { key: NATIVE_KEY, file: db.raw.name, storage: "native", machineId: HUB,
        streamId: proof.stream!, dev: String(stat.dev), ino: String(stat.ino) });
      const result = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: BOX });
      expect(result).toMatchObject({ ok: false, step: "check", refusal: { message: expect.stringMatching(/before.*upgrade/i) } });
      expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(f.stops).toEqual([]);
    } finally { db.close(); }
  }, 60_000);

  it("refuses to seed a fresh replacement for a planned key", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder();
    const db = openDb(fresh.projectFile, { fileMustExist: true });
    try {
      expect(() => seedSession(db, fresh.id, 1, WORK_KEY, 65536, f.hub.options.globalDb)).toThrow("Planned store cannot be replaced");
      expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(f.stops).toEqual([]);
    } finally { db.close(); }
  }, 60_000);

  it.each(["fresh", "copied"] as const)("refuses a %s replacement of a planned file before stopping", async replacement => {
    const f = await convertedFixture(), file = f.f.sources[0].projects[0].path;
    f.hub.options.ledger!.open(WORK_KEY).close();
    renameSync(file, `${file}.original`);
    if (replacement === "copied") copyFileSync(`${file}.original`, file);
    else {
      const db = openDb(file);
      try {
        migrate(db, "worktree", { machineId: HUB, globalRoot: f.hub.options.root });
        assignStoreKey(db, WORK_KEY);
        db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(PARENT, HUB);
      } finally { db.close(); }
    }
    const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
    expect(result).toMatchObject({ ok: false, step: "check" });
    expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.stops).toEqual([]);
    expect(f.launches).toEqual([]);
  }, 60_000);
});
