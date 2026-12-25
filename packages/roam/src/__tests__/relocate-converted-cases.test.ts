// The converted fixture is shared; each case converts independent physical stores.
import { OTHER, convertedFixture, sessionData } from "./relocate-converted-fixture";
import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb, openDbReadOnly } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { recall } from "../../../memory/src/recall";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { associateFolder, linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import { readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";

function registerUnrelatedV14(f: Awaited<ReturnType<typeof convertedFixture>>, machine: string) {
  const global = f.runtimes.get(machine)!.options.globalDb;
  const project = join(f.f.root, machine, "unrelated-old"), dir = join(project, ".spider");
  mkdirSync(dir, { recursive: true });
  const work = createReplica("worktree", machine), repo = createReplica("repo", machine);
  work.db.prepare("UPDATE roam_meta SET store_key=?").run("worktree:unrelated-old:workspace");
  repo.db.prepare("UPDATE roam_meta SET store_key=?").run("repo:unrelated-old");
  work.db.close(); repo.db.close();
  const file = join(dir, "project.db");
  renameSync(join(work.root, "store.db"), file);
  renameSync(join(repo.root, "store.db"), join(dir, "repo.db"));
  global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
    .run(project, project, file);
}

describe("fresh store safety", () => {
  it("reports a destination's registered store refusal without stopping the agent", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder();
    const workKey = "worktree:refused-folder:work" as const, repoKey = "repo:refused-folder" as const;
    const work = openDb(fresh.projectFile), repo = openDb(join(fresh.project, ".spider", "repo.db"));
    try {
      assignStoreKey(work, workKey); assignStoreKey(repo, repoKey);
      const target = f.runtimes.get(OTHER)!.options.globalDb;
      const project = join(f.f.root, OTHER, "registered-conflict"), dir = join(project, ".spider");
      mkdirSync(dir, { recursive: true });
      const old = createReplica("worktree", OTHER);
      old.db.prepare("UPDATE roam_meta SET store_key=?").run(workKey);
      old.db.close();
      const file = join(dir, "project.db");
      renameSync(join(old.root, "store.db"), file);
      target.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
        .run(project, project, file);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const result = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(f.joinCalls.map(call => call.key)).toContain(workKey);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: {
        code: "home-unavailable", message: "The destination has a registered store with a conflicting or unverified identity." } });
      expect(f.stops).toEqual([]);
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
      expect(readStoreLink(target, workKey)).toBeUndefined();
    } finally { work.close(); repo.close(); }
  }, 60_000);

  it("D: moves an unlinked fresh folder out, back, and to a later box with its eligible memory", async () => {
    const f = await convertedFixture(), fresh = f.freshFolder();
    registerUnrelatedV14(f, HUB); registerUnrelatedV14(f, BOX);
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
      const boxWork = work.prepare("SELECT * FROM ledger_work WHERE session_id=? AND goal='Work on the box'").get(fresh.id);
      expect(boxWork).toMatchObject({ project: workKey, session_id: fresh.id, goal: "Work on the box" });
      const ledgerVersion = work.prepare("SELECT change_id,hlc_ms,hlc_count,origin_machine,origin_stream FROM roam_versions WHERE entity='ledger_work' AND row_key IN (SELECT id FROM ledger_work WHERE session_id=? AND goal='Work on the box')").get(fresh.id) as { change_id: string; origin_machine: string };
      expect(ledgerVersion.origin_machine).toBe(BOX);
      const boxEnvelope = work.prepare("SELECT * FROM roam_changes WHERE change_id=?").get(ledgerVersion.change_id);
      expect(boxEnvelope).toBeDefined();
      const second = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(second, JSON.stringify(second)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([OTHER]);
      const secondWork = f.runtimes.get(OTHER)!.options.ledger!.open(workKey);
      const secondRepo = f.runtimes.get(OTHER)!.options.ledger!.open(repoKey);
      expect(secondWork.prepare("SELECT * FROM ledger_work WHERE session_id=? AND goal='Work on the box'").get(fresh.id)).toEqual(boxWork);
      const rewritten = secondWork.prepare("SELECT change_id,origin_machine FROM roam_versions WHERE entity='ledger_work' AND row_key IN (SELECT id FROM ledger_work WHERE session_id=? AND goal='Work on the box')").get(fresh.id) as { change_id: string; origin_machine: string };
      expect(rewritten.origin_machine).toBe(HUB);
      expect(rewritten.change_id).not.toBe(ledgerVersion.change_id);
      expect(work.prepare("SELECT * FROM roam_changes WHERE change_id=?").get(ledgerVersion.change_id)).toEqual(boxEnvelope);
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
    const replies: { operationId: string; code: number; value: unknown }[] = [];
    f.onReply((kind, reply) => {
      if (kind !== "data") return;
      const outcome = (reply as { value?: { outcome?: { operationId: string; code: number; value: unknown } } }).value?.outcome;
      if (outcome) replies.push(outcome);
    });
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
      expect(f.joinCalls.filter(call => call.key === sent.key)).toEqual([sent, sent]);
      const target = openDbReadOnly(link.file)!;
      try { expect(target.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0); } finally { target.close(); }
      catalog.prepare("UPDATE roam_store_links SET ino=? WHERE store_key=?").run(link.ino, sent.key);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      // Without the hub's own join record, the box's claim to hold the store is refused.
      const hubDb = f.hub.options.globalDb, record = JSON.stringify([OTHER, sent.key]);
      const saved = readLocal(hubDb, "unplanned-join-operation", record);
      writeLocal(hubDb, "unplanned-join-operation", record, undefined);
      expect(await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER })).toMatchObject({ ok: false, step: "check" });
      expect(f.stops).toEqual([]);
      writeLocal(hubDb, "unplanned-join-operation", record, saved);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const retry = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: OTHER });
      expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
      const calls = f.joinCalls.filter(call => call.key === sent.key);
      expect(calls.length).toBeGreaterThanOrEqual(3);
      expect(calls.every(call => JSON.stringify(call) === JSON.stringify(sent))).toBe(true);
      const joined = replies.filter(reply => reply.operationId === sent.id && reply.code === 0);
      expect(joined.length).toBeGreaterThanOrEqual(2);
      expect(new Set(joined.map(reply => JSON.stringify(reply.value))).size).toBe(1);
      expect(readLocal(catalog, "unplanned-join", sent.key)).toMatchObject({ id: sent.id, join: { storeKey: sent.key } });
      expect(catalog.prepare("SELECT count(*) FROM roam_store_links WHERE store_key=?").pluck().get(sent.key)).toBe(1);
      expect(readStoreLink(catalog, sent.key)).toEqual(link);
      expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([OTHER]);
    } finally { work.close(); repo.close(); }
  }, 60_000);

});
