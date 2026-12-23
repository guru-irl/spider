// The converted fixture is shared; each case converts independent physical stores.
import { OTHER, PARENT, LOCAL, NATIVE_KEY, convertedFixture } from "./relocate-converted-fixture";
import { copyFileSync, lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate, openDb, openDbReadOnly } from "@spider/db-core";

import { replicaPath } from "@spider/db-core/roam/catalog";
import { associateFolder, linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { seedSession } from "@spider/db-core/roam/seed";
import { readPlan, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { sealedThrough } from "../ledger-upgrade-sync";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import type { SessionId } from "../relocate/types";

describe("fresh store safety", () => {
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
