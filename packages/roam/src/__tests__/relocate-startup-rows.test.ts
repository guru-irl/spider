// Load the fixture filesystem doubles before runtime modules capture them.
import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { ensureNativeStoreLinks } from "@spider/db-core/roam/repo-map";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import type { RecordChange, StoreKey } from "@spider/db-core/roam/types";
import { createStorePort } from "../stores";
import { readLocalArrival } from "../relocate/journal";
import { verifyInstalledArrivalStores } from "../relocate/transfer";

type Fixture = Awaited<ReturnType<typeof contextRelocateFixture>>;
const otherEvents = 96;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function seedHistory(f: Fixture, childOrigin = mac) {
  const { worktree } = ensureNativeStoreLinks(f.hub.db, resolveProjectReadOnlyIn(f.hub.db, f.cwd, id), mac);
  const insertRun = f.project.prepare(`INSERT INTO runs(id,session_id,parent_run_id,agent,status,ended_at,origin_machine)
    VALUES(?,?,?,'fixture','done',?,?)`);
  insertRun.run("parent", id, null, 1, mac);
  if (childOrigin === mac) insertRun.run("child", id, "parent", 2, childOrigin);
  const seed = (session: string) => seedSession(f.project, session, 1, worktree, f.config.limits.hardBatchBytes);
  expect(seed("unrelated").complete).toBe(true);
  expect(seed(id).complete).toBe(false); // The first pass leaves old terminal runs for the next batch.
  expect(seed(id).complete).toBe(true);
  if (childOrigin !== mac) insertRun.run("child", id, "parent", 2, childOrigin);
  f.project.raw.transaction(() => {
    f.project.prepare(`INSERT INTO runs(id,session_id,started_at,task,agent,status)
      VALUES('obsolete',?,2,'remove this','worker','done')`).run(id);
    f.project.exec("DELETE FROM runs WHERE id='obsolete'");
    f.project.prepare(`INSERT INTO run_events(uuid,run_id,session_id,ts,type)
      VALUES('notice','child',?,1,'completion_delivered'),('usage','child',?,2,'spider_usage_reported')`).run(id, id);
    f.project.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?)
      INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary)
      SELECT 'other-' || i,'unrelated-run','unrelated',i,'log','history' FROM n`).run(otherEvents);
  })();
  return worktree;
}

function currentCursor(db: Db, source: Db): unknown {
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
  return db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(mac, stream);
}

function isSuccess(reply: unknown): reply is { ok: true; value: unknown } {
  return !!reply && typeof reply === "object" && "ok" in reply && reply.ok === true && "value" in reply;
}

// Keep the original protocol tests on the original wire profile. New tests
// below let the hub and box negotiate paging normally.
async function legacyStartupFixture(options: Parameters<typeof contextRelocateFixture>[0] = {}): Promise<Fixture> {
  const fixture = await contextRelocateFixture({ ...options, startupRows: true });
  const register = fixture.hooks;
  fixture.hooks = next => register(async (input, run) => {
    if (input.kind !== "hello") return next ? next(input, run) : run();
    const result = await run();
    if (!isSuccess(result)) return result;
    const { startupRowPages: _capability, ...value } = result.value as Record<string, unknown>;
    return { ok: true, value };
  });
  fixture.hooks(undefined);
  return fixture;
}

it("launches with the source Ledger revision after the home commits to the destination", async () => {
  const f = await contextRelocateFixture({ startupRows: true });
  const { worktree } = ensureNativeStoreLinks(f.hub.db, resolveProjectReadOnlyIn(f.hub.db, f.cwd, id), mac);
  f.project.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(worktree, id);
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true, value: { home: { state: "running", machineId: destination, epoch: 3 } } });
  expect(f.launches).toEqual([destination]);
  f.withPiStores(true, db => {
    expect(db.prepare("SELECT revision FROM ledger_owners WHERE session_id=?").pluck().get(id)).toBe(2);
    expect(currentCursor(db, f.project)).toBeUndefined();
    db.prepare("UPDATE ledger_owners SET revision=3 WHERE session_id=?").run(id);
  }, true);
  const returned = await f.relocate(mac);
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: mac, epoch: 5 } } });
  expect(f.project.prepare("SELECT revision FROM ledger_owners WHERE session_id=?").pluck().get(id)).toBe(3);
});

it("refuses startup verification when the committed home changes", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, startupRows: true });
  const { worktree } = ensureNativeStoreLinks(f.hub.db, resolveProjectReadOnlyIn(f.hub.db, f.cwd, id), mac);
  f.project.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(worktree, id);
  let verifiedBefore = false;
  let verification: unknown;
  f.hooks(async (input, run) => {
    if (input.kind === "finalize-arrival" && input.placement.version === 1) {
      const { home, placement } = input;
      await f.onBox(async () => {
        const arrival = readLocalArrival(f.target.options.journal, home, placement);
        if (!arrival) throw new Error("Expected the installed arrival");
        verifyInstalledArrivalStores(arrival.plan, arrival.installed, home, f.target.options);
        verifiedBefore = true;
        f.writeBoxHome({ ...home, updatedAt: home.updatedAt + 1 });
        try { verifyInstalledArrivalStores(arrival.plan, arrival.installed, home, f.target.options); }
        catch (error) { verification = error; }
      });
    }
    return run();
  });
  const result = await f.relocate();
  expect(verifiedBefore).toBe(true);
  expect(verification).toMatchObject({ code: "home-conflict" });
  expect(result).toMatchObject({ ok: false });
  expect(f.launches).toEqual([]);
});

it("refuses a destination written Ledger winner before the first spawn", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, startupRows: true });
  const { worktree } = ensureNativeStoreLinks(f.hub.db, resolveProjectReadOnlyIn(f.hub.db, f.cwd, id), mac);
  f.project.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(worktree, id);
  let written: unknown;
  let verification: unknown;
  let verifiedBefore = false;
  f.hooks(async (input, run) => {
    if (input.kind === "confirm" && !f.launches.length) {
      return { ok: false, refusal: { code: "home-conflict", message: "No fixture launch to confirm.", nextStep: "Retry Start." } };
    }
    if (input.kind === "start" && input.placement.version === 1) {
      const { home, placement } = input;
      f.beforeSpawn(() => {
        const arrival = readLocalArrival(f.target.options.journal, home, placement);
        if (!arrival) throw new Error("Expected the installed arrival");
        verifyInstalledArrivalStores(arrival.plan, arrival.installed, home, f.target.options);
        verifiedBefore = true;
        f.withPiStores(true, db => {
          expect(db.prepare("UPDATE ledger_owners SET revision=3 WHERE session_id=?").run(id).changes).toBe(1);
          written = db.prepare(`SELECT origin_machine AS machine,writer_session AS session,writer_epoch AS epoch
            FROM roam_changes WHERE entity='ledger_owners' ORDER BY seq DESC LIMIT 1`).get();
        }, true);
        try { verifyInstalledArrivalStores(arrival.plan, arrival.installed, home, f.target.options); }
        catch (error) { verification = error; }
      });
    }
    return run();
  });
  const result = await f.relocate();
  expect(verifiedBefore).toBe(true);
  expect(written).toEqual({ machine: destination, session: id, epoch: 3 });
  expect(verification).toMatchObject({ code: "home-conflict" });
  expect(result).toMatchObject({ ok: false });
  expect(f.launches).toEqual([]);
});

it("launches from the delivered startup rows without sending project events", async () => {
  const f = await legacyStartupFixture({ nativeEffects: true });
  const key = seedHistory(f);
  const held = deferred<RecordChange[]>(), release = deferred<void>();
  const received = deferred<unknown>(), replyToHub = deferred<void>();
  f.hooks(async (input, run) => {
    if (String(input.kind) !== "startup-rows") return run();
    const frames = Reflect.get(input, "frames") as { bytes: string }[];
    held.resolve(frames.flatMap(frame => Buffer.from(frame.bytes, "base64").toString("utf8").trimEnd().split("\n")
      .slice(1).map(line => JSON.parse(line) as RecordChange)));
    await release.promise;
    const receipt = await run();
    received.resolve(receipt);
    await replyToHub.promise;
    return receipt;
  });
  const move = f.relocate();
  const drain = async () => { release.resolve(); replyToHub.resolve(); await move; };
  f.onClose(drain);
  try {
    const wire = await Promise.race([held.promise, move.then(() => null)]);
    expect(wire, "the move used full sync instead of sending a startup frame").not.toBeNull();
    if (!wire) throw new Error("Missing startup frames");
    expect(wire.map(row => row.entity).sort()).toEqual(["memory", "runs", "runs", "runs", "runs", "runs", "sessions"]);
    expect(new Set(wire.filter(row => row.writerSession !== null).map(row => row.writerSession))).toEqual(new Set([id]));
    expect(wire.filter(row => row.entity === "runs").map(row => row.rowKey).sort()).toEqual(["child", "hub-run", "obsolete", "obsolete", "parent"]);
    expect(wire.some(row => row.entity === "runs" && row.rowKey === "obsolete" && row.op === "delete")).toBe(true);
    expect(await f.runtime.homes.read(id)).toMatchObject({ state: "moving", machineId: mac, epoch: 2 });
    expect(f.launches).toEqual([]);
    f.boxStore(key, db => expect(db.prepare("SELECT id FROM sessions WHERE id=?").get(id)).toBeUndefined());
    release.resolve();
    expect(await Promise.race([received.promise, move.then(() => null)])).toMatchObject({ ok: true });
    f.boxStore(key, db => expect(db.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1));
    expect(await f.runtime.homes.read(id)).toMatchObject({ state: "moving", machineId: mac, epoch: 2 });
    expect(f.launches).toEqual([]);
  } finally { await drain(); }
  expect(await move).toMatchObject({ ok: true, value: { home: { state: "running", machineId: destination, epoch: 3 } } });
  expect(f.launches).toEqual([destination]);
  expect(f.calls.some(({ input }) => input.kind === "data" && input.move && input.operation.kind === "import")).toBe(false);
  f.withPiStores(true, (project, repo) => {
    expect(project.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(id)).toBe(mac);
    expect(project.prepare("SELECT task FROM runs WHERE session_id=? AND id='hub-run'").pluck().all(id)).toEqual(["hub task"]);
    expect(project.prepare("SELECT parent_run_id FROM runs WHERE id='child'").pluck().get()).toBe("parent");
    expect(project.prepare("SELECT deleted FROM roam_versions WHERE entity='runs' AND row_key='obsolete'").pluck().get()).toBe(1);
    expect(project.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(0);
    expect(repo.prepare("SELECT content FROM memory WHERE uuid='hub-memory'").pluck().get()).toBe("hub memory");
    expect(project.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
    expect(repo.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
    expect(currentCursor(project, f.project)).toBeUndefined();
    expect(currentCursor(repo, f.repo)).toBeUndefined();
  });
});

it("does not send startup memory repairs to a box that lacks replay support", async () => {
  const f = await contextRelocateFixture({ startupRows: true });
  const { repo } = ensureNativeStoreLinks(f.hub.db, resolveProjectReadOnlyIn(f.hub.db, f.cwd, id), mac);
  enableMemoryCapture(f.repo, repo);
  // Seed the outbound repo ledger with a repaired winner. This test checks
  // delivery negotiation, not how the hub constructed the repair.
  f.repo.exec(`UPDATE roam_changes SET change_id='memory-replay-v1:' || change_id WHERE row_key='hub-memory';
    UPDATE roam_versions SET change_id='memory-replay-v1:' || change_id WHERE row_key='hub-memory';`);
  expect(f.repo.prepare("SELECT change_id FROM roam_versions WHERE row_key='hub-memory'").pluck().get())
    .toMatch(/^memory-replay-v1:/);
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind !== "authorize" || !isSuccess(reply)) return reply;
    const { memoryReplayV1: _capability, ...value } = reply.value as Record<string, unknown>;
    return { ok: true, value };
  });
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required" } });
  expect(f.calls.some(({ input }) => String(input.kind).startsWith("startup-rows"))).toBe(false);
  expect(f.launches).toEqual([]);
});

it("delivers omitted history later without duplicating scoped changes", async () => {
  const f = await legacyStartupFixture();
  seedHistory(f);
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind === "authorize") f.repo.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES ('late','fixture','after capture',2)").run();
    return reply;
  });
  expect(await f.relocate()).toMatchObject({ ok: true });
  const proved = f.withPiStores(true, (db, repo) => {
    expect(db.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(0);
    expect(currentCursor(db, f.project)).toBeUndefined();
    expect(repo.prepare("SELECT uuid FROM memory WHERE uuid='late'").get()).toBeUndefined();
    return db.prepare("SELECT change_id FROM roam_changes WHERE writer_session=? ORDER BY seq").pluck().all(id);
  });
  expect(proved.length).toBeGreaterThan(0);
  const result = await f.runtime.sync.sync(destination);
  expect(result.length).toBeGreaterThan(0);
  expect(result.every(row => row.code === 0)).toBe(true);
  f.withPiStores(true, (db, repo) => {
    expect(currentCursor(db, f.project)).toBe(f.project.prepare("SELECT max(seq) FROM roam_changes").pluck().get());
    expect(currentCursor(repo, f.repo)).toBe(f.repo.prepare("SELECT max(seq) FROM roam_changes").pluck().get());
    expect(repo.prepare("SELECT content FROM memory WHERE uuid='late'").pluck().get()).toBe("after capture");
    expect(db.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(otherEvents + 2);
    const copies = db.prepare("SELECT count(*) FROM roam_changes WHERE change_id=?").pluck();
    expect(proved.map(key => copies.get(key))).toEqual(proved.map(() => 1));
    expect(db.prepare("SELECT count(*) FROM runs WHERE id='obsolete'").pluck().get()).toBe(0);
  });
});

it.each(["install", "finalize-arrival", "activate", "start"] as const)("does not authorize launch with stale startup evidence at %s", async phase => {
  const f = await legacyStartupFixture({ nativeEffects: true });
  const key = seedHistory(f);
  let edited = false;
  f.hooks(async (input, run) => {
    if (phase === "start" && input.kind === "confirm" && !f.launches.length) {
      // A refused spawn has no owner to wait for. Settle the observation.
      return { ok: false, refusal: { code: "home-conflict", message: "No fixture launch to confirm.", nextStep: "Retry Start." } };
    }
    if (input.kind === phase) f.boxStore(key, db => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='roam_scoped_receipts'").get()) return;
      edited = db.prepare(phase === "finalize-arrival"
        ? "UPDATE roam_scoped_receipts SET receipt_json=json_set(receipt_json,'$.cut',0)"
        : "DELETE FROM roam_scoped_receipts").run().changes === 1;
    });
    return run();
  });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, home: { state: phase === "install" ? "moving" : "running" } });
  expect(edited).toBe(true);
  expect(f.launches).toEqual([]);
});

it("replays the same frames after a lost scoped reply", async () => {
  const f = await legacyStartupFixture();
  const offers: unknown[] = [];
  f.hooks(async (input, run) => {
    if (String(input.kind) !== "startup-rows") return run();
    offers.push(Reflect.get(input, "frames"));
    const receipt = await run();
    if (offers.length === 1) throw new Error("fixture lost the scoped reply after apply");
    return receipt;
  });
  expect(await f.relocate()).toMatchObject({ ok: false, step: "push-destination", home: { state: "moving" } });
  expect(f.launches).toEqual([]);
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(offers).toHaveLength(2);
  expect(offers[1]).toEqual(offers[0]);
  f.withPiStores(true, (db, repo) => {
    expect(db.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
    expect(repo.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
    expect(currentCursor(db, f.project)).toBeUndefined();
  });
});

it("can reopen after the first launch edits an old startup parent", async () => {
  const f = await legacyStartupFixture({ nativeEffects: true });
  seedHistory(f);
  const result = await f.relocate();
  if (!result.ok || !("placement" in result.value)) throw new Error("Expected a running box home");
  const { home, placement } = result.value;
  f.withPiStores(true, db => {
    expect(db.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
    expect(db.prepare("DELETE FROM runs WHERE id='parent'").run().changes).toBe(1);
  }, true);
  expect(f.exitOwner(destination)).toBe(true);
  expect(await f.boxCall({ version: 1, kind: "activate", home, placement })).toMatchObject({ ok: true });
  expect(await f.boxCall({ version: 1, kind: "start", home, placement })).toMatchObject({ ok: true });
  expect(f.launches).toEqual([destination, destination]);
});

it("rechecks startup evidence on the first Start after a stopped arrival", async () => {
  const f = await legacyStartupFixture({ stopped: true });
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true, value: { home: { state: "stopped", machineId: destination, epoch: 4 } } });
  expect(f.launches).toEqual([]);
  f.withPiStores(true, (db, repo) => {
    expect(currentCursor(db, f.project)).toBeUndefined();
    expect(repo.prepare("DELETE FROM roam_scoped_receipts").run().changes).toBe(1);
  }, true);
  const started = await f.runtime.startSession({ operationId: "first-start", sessionId: id, machineId: destination, homeEpoch: 4 });
  expect(started).toMatchObject({ outcome: "pending", homeEpoch: 5 });
  expect(f.membership(true)).toEqual({ epoch: 4, state: "frozen" });
  expect(f.launches).toEqual([]);
});

it.each(["bytes", "rows", "local-run-history"] as const)("falls back once for %s before sending any scoped rows", async limit => {
  const f = await legacyStartupFixture();
  seedHistory(f, limit === "local-run-history" ? destination : mac);
  if (limit === "bytes") f.project.prepare("UPDATE runs SET task=? WHERE session_id=? AND id='hub-run'").run("x".repeat(256 * 1024), id);
  if (limit === "rows") {
    // Each store fits alone. Together they exceed the row limit, not the byte limit.
    f.repo.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 255)
      INSERT INTO memory(uuid,category,content,created_at) SELECT 'memory-'||i,'fixture','short',i FROM n`);
  }
  const reason = limit === "local-run-history" ? limit : "bounds";
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true });
  if (!moved.ok || moved.value.moveId === null) throw new Error("Expected a finished move");
  expect(f.runtime.options.journal.read(moved.value.moveId).filter(row => row.action === "relocate-startup-fallback"))
    .toEqual([{ action: "relocate-startup-fallback", result: { reason } }]);
  expect(f.calls.some(({ input }) => String(input.kind) === "startup-rows")).toBe(false);
  f.withPiStores(true, (db, repo) => {
    expect(currentCursor(db, f.project)).toBe(f.project.prepare("SELECT max(seq) FROM roam_changes").pluck().get());
    expect(currentCursor(repo, f.repo)).toBe(f.repo.prepare("SELECT max(seq) FROM roam_changes").pluck().get());
    expect(db.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(otherEvents + 2);
    expect(db.prepare("SELECT type FROM run_events WHERE run_id='child' ORDER BY type").pluck().all()).toEqual(["completion_delivered", "spider_usage_reported"]);
  });
});

it("keeps both full cuts for a context peer without the startup capability", async () => {
  const f = await contextRelocateFixture();
  seedHistory(f);
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(f.launches).toEqual([destination]);
  expect(f.calls.some(({ input }) => String(input.kind) === "startup-rows")).toBe(false);
  f.withPiStores(true, (project, repo) => {
    expect(currentCursor(project, f.project)).toBe(f.project.prepare("SELECT max(seq) FROM roam_changes").pluck().get());
    expect(currentCursor(repo, f.repo)).toBe(f.repo.prepare("SELECT max(seq) FROM roam_changes").pluck().get());
    expect(project.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(otherEvents + 2);
  });
});

function isFullMoveImport(input: Fixture["calls"][number]["input"]): boolean {
  return input.kind === "data" && !!input.move && input.operation.kind === "import";
}

function addWideRuns(f: Fixture, count: number, width: number) {
  f.project.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO runs(id,session_id,started_at,task,agent,status)
    SELECT 'wide-'||i,?,100+i,?,'worker','done' FROM n`).run(count, id, "x".repeat(width));
}

it("launches about 1100 startup rows across bounded pages without a full cut", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, startupRows: true });
  const key = seedHistory(f);
  addWideRuns(f, 1097, 2250);
  const pages: Buffer[] = [];
  const held = deferred<void>(), release = deferred<void>();
  f.hooks(async (input, run) => {
    if (String(input.kind) === "startup-rows-page") {
      const page = Buffer.from(String(Reflect.get(input, "bytes")), "base64");
      expect(page.length).toBeLessThanOrEqual(256 * 1024);
      pages.push(page);
    }
    if (String(input.kind) === "startup-rows-finish") {
      held.resolve();
      await release.promise;
    }
    return run();
  });
  const move = f.relocate();
  f.onClose(async () => { release.resolve(); await move; });
  expect(await Promise.race([held.promise.then(() => "pages"), move.then(() => "finished")])).toBe("pages");
  const payload = Buffer.concat(pages);
  expect(payload.length).toBeGreaterThan(2.7 * 1024 * 1024);
  const records = payload.toString().trimEnd().split("\n")
    .map(line => JSON.parse(line) as Partial<RecordChange>).filter(row => row.entity);
  expect(records).toHaveLength(1104);
  expect(records.some(row => row.entity === "run_events")).toBe(false);
  expect(f.calls.some(({ input }) => isFullMoveImport(input))).toBe(false);
  expect(f.launches).toEqual([]);
  f.boxStore(key, db => expect(db.prepare("SELECT id FROM sessions WHERE id=?").get(id)).toBeUndefined());
  release.resolve();
  expect(await move).toMatchObject({ ok: true });
  expect(f.launches).toEqual([destination]);
  expect(f.calls.some(({ input }) => isFullMoveImport(input))).toBe(false);
  f.withPiStores(true, db => {
    expect(db.prepare("SELECT count(*) FROM runs WHERE session_id=? AND (id='hub-run' OR id LIKE 'wide-%')").pluck().get(id)).toBe(1098);
    expect(db.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(0);
  });
});

it("falls back once above the combined paged row cap, before offering any pages", async () => {
  const f = await contextRelocateFixture({ startupRows: true });
  seedHistory(f);
  // The repo alone is at its row cap. The worktree makes the pair overflow.
  f.repo.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 19999)
    INSERT INTO memory(uuid,category,content,created_at) SELECT 'entry-'||i,'fixture','short',i FROM n`);
  const cuts = vi.spyOn(f.runtime.sync, "syncMoveCuts").mockRejectedValue(new Error("hold the full cut"));
  onTestFinished(() => { cuts.mockRestore(); });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, step: "push-destination", home: { state: "moving" } });
  const moveId = (await f.runtime.homes.read(id))!.moveId!;
  expect(f.runtime.options.journal.read(moveId).filter(row => row.action === "relocate-startup-fallback"))
    .toEqual([{ action: "relocate-startup-fallback", result: { reason: "bounds" } }]);
  expect(cuts).toHaveBeenCalledTimes(1);
  expect(f.calls.find(({ input }) => input.kind === "authorize")?.input).toMatchObject({ plan: { startupRows: 2 } });
  expect(f.calls.some(({ input }) => String(input.kind).startsWith("startup-rows"))).toBe(false);
  expect(f.launches).toEqual([]);
});

it.each(["dropped", "repeated", "reordered"] as const)("does not authorize launch with a %s startup page", async fault => {
  const f = await contextRelocateFixture({ startupRows: true });
  const key = seedHistory(f);
  addWideRuns(f, 1, 300 * 1024);
  let first: unknown, reordered: unknown;
  f.hooks(async (input, run) => {
    if (String(input.kind) !== "startup-rows-page") return run();
    const index = Reflect.get(input, "index");
    if (index === 0) {
      first = input;
      if (fault !== "reordered") return run();
    } else if (fault === "repeated") {
      expect(await f.boxCall(first)).toMatchObject({ ok: true });
    } else if (fault === "reordered") {
      reordered = await run(); // This authentic page arrived before its predecessor.
      return reordered;
    }
    // Simulate an acknowledged page that never reached the durable roster.
    return { ok: true, value: { version: 1, offer: Reflect.get(input, "offer"), index } };
  });
  expect(await f.relocate()).toMatchObject({ ok: false, step: "push-destination", home: { state: "moving" } });
  expect(first).toBeDefined();
  if (fault === "reordered") expect(reordered).toMatchObject({ ok: false });
  else expect(f.calls.some(({ input }) => String(input.kind) === "startup-rows-finish")).toBe(true);
  expect(f.launches).toEqual([]);
  f.boxStore(key, db => expect(db.prepare("SELECT id FROM sessions WHERE id=?").get(id)).toBeUndefined());
});

it("stages a repeated page once and applies the complete set once", async () => {
  const f = await contextRelocateFixture({ startupRows: true });
  const key = seedHistory(f);
  addWideRuns(f, 1, 300 * 1024);
  let repeated = false;
  f.hooks(async (input, run) => {
    const reply = await run();
    if (String(input.kind) === "startup-rows-page" && !repeated) {
      expect(reply).toMatchObject({ ok: true });
      expect(await f.boxCall(input)).toEqual(reply);
      f.boxStore(key, db => expect(db.prepare("SELECT id FROM sessions WHERE id=?").get(id)).toBeUndefined());
      expect(f.launches).toEqual([]);
      repeated = true;
    }
    return reply;
  });
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(repeated).toBe(true);
  expect(f.launches).toEqual([destination]);
  f.withPiStores(true, db => {
    expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity='runs' AND row_key='wide-1'").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
  });
});

async function installStartupPrefix(f: Fixture, key: StoreKey) {
  const through = f.project.prepare("SELECT max(seq) FROM roam_changes WHERE writer_session=? AND entity IN ('sessions','runs')")
    .pluck().get(id) as number;
  const stores = createStorePort(f.config, f.hub.db);
  try {
    const { policy } = stores.openStore(key);
    const effects = createReplicaEffects(() => {});
    for (let after = 0; after < through;) {
      const artifact = await exportBatch(f.project, { after, targetBytes: 1, batchId: `prefix-${after}` }, policy);
      const { header } = artifact;
      expect(header.through).toBe(after + 1);
      const checked = await validateBatch(artifact, { storeKey: key, senderMachine: mac, senderStream: header.senderStream, now: f.now() });
      f.boxStore(key, db => applyBatch(db, checked, { hubMachine: mac, effects, now: f.now(), sessionHome: () => null }));
      after = header.through;
    }
  } finally { stores.close(); }
  return through;
}

it("launches with an empty project frame when the receiver already has its startup prefix", async () => {
  const f = await contextRelocateFixture({ startupRows: true });
  const key = seedHistory(f);
  const pages: Buffer[] = [];
  let prefix: unknown;
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind === "authorize" && isSuccess(reply)) {
      prefix = await installStartupPrefix(f, key);
      expect(f.boxStore(key, db => currentCursor(db, f.project))).toBe(prefix);
      return f.boxCall(input); // Return the newly committed cursor, not the pre-sync pin.
    }
    if (String(input.kind) === "startup-rows-page") pages.push(Buffer.from(String(Reflect.get(input, "bytes")), "base64"));
    return reply;
  });
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(prefix).toEqual(expect.any(Number));
  expect(f.launches).toEqual([destination]);
  const [project] = Buffer.concat(pages).toString().split("\n");
  expect(project).not.toBe("");
  const frame = JSON.parse(project);
  expect(frame).toMatchObject({ count: 0, intent: { role: "worktree", cursor: { after: prefix } },
    prefix: { parents: [expect.objectContaining({ entity: "sessions", evidence: "prefix" })] } });
  expect(frame.cut).toBeGreaterThan(prefix as number);
  f.boxStore(key, db => {
    expect(currentCursor(db, f.project)).toBe(prefix);
    expect(db.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(0);
  });
});
