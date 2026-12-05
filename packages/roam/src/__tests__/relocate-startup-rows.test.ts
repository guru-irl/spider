// Load the fixture filesystem doubles before runtime modules capture them.
import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import { expect, it } from "vitest";
import { resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { ensureNativeStoreLinks } from "@spider/db-core/roam/repo-map";
import { seedSession } from "@spider/db-core/roam/seed";
import type { RecordChange } from "@spider/db-core/roam/types";

type Fixture = Awaited<ReturnType<typeof contextRelocateFixture>>;
const otherEvents = 96;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function seedHistory(f: Fixture, childOrigin = mac) {
  const { worktree } = ensureNativeStoreLinks(f.hub.db, resolveProjectReadOnlyIn(f.hub.db, f.cwd, id), mac);
  f.project.prepare(`INSERT INTO runs(id,session_id,parent_run_id,agent,status,ended_at,origin_machine)
    VALUES('parent',?,NULL,'fixture','done',1,?),('child',?,'parent','fixture','done',2,?)`).run(id, mac, id, childOrigin);
  const seed = (session: string) => seedSession(f.project, session, 1, worktree, f.config.limits.hardBatchBytes);
  expect(seed("unrelated").complete).toBe(true);
  expect(seed(id).complete).toBe(false); // The first pass leaves old terminal runs for the next batch.
  expect(seed(id).complete).toBe(true);
  f.project.raw.transaction(() => {
    f.project.prepare(`INSERT INTO todos(uuid,session_id,seq,text,created_at)
      VALUES('obsolete',?,2,'remove this',1)`).run(id);
    f.project.exec("DELETE FROM todos WHERE uuid='obsolete'");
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

it("launches from the delivered startup rows without sending project events", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, startupRows: true });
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
    expect(wire.map(row => row.entity).sort()).toEqual(["memory", "runs", "runs", "sessions", "todos", "todos", "todos"]);
    expect(new Set(wire.filter(row => row.writerSession !== null).map(row => row.writerSession))).toEqual(new Set([id]));
    expect(wire.filter(row => row.entity === "runs").map(row => row.rowKey).sort()).toEqual(["child", "parent"]);
    expect(wire.some(row => row.entity === "todos" && row.rowKey === "obsolete" && row.op === "delete")).toBe(true);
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
    expect(project.prepare("SELECT text FROM todos WHERE session_id=?").pluck().all(id)).toEqual(["hub todo"]);
    expect(project.prepare("SELECT parent_run_id FROM runs WHERE id='child'").pluck().get()).toBe("parent");
    expect(project.prepare("SELECT deleted FROM roam_versions WHERE entity='todos' AND row_key='obsolete'").pluck().get()).toBe(1);
    expect(project.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(0);
    expect(repo.prepare("SELECT content FROM memory WHERE uuid='hub-memory'").pluck().get()).toBe("hub memory");
    expect(project.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
    expect(repo.prepare("SELECT count(*) FROM roam_scoped_receipts").pluck().get()).toBe(1);
    expect(currentCursor(project, f.project)).toBeUndefined();
    expect(currentCursor(repo, f.repo)).toBeUndefined();
  });
});

it("delivers omitted history later without duplicating scoped changes", async () => {
  const f = await contextRelocateFixture({ startupRows: true });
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
    expect(db.prepare("SELECT count(*) FROM todos WHERE uuid='obsolete'").pluck().get()).toBe(0);
  });
});

it.each(["install", "finalize-arrival", "activate", "start"] as const)("does not authorize launch with stale startup evidence at %s", async phase => {
  const f = await contextRelocateFixture({ nativeEffects: true, startupRows: true });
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
  const f = await contextRelocateFixture({ startupRows: true });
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
  const f = await contextRelocateFixture({ startupRows: true, nativeEffects: true });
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
  const f = await contextRelocateFixture({ startupRows: true, stopped: true });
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
  const f = await contextRelocateFixture({ startupRows: true });
  seedHistory(f, limit === "local-run-history" ? destination : mac);
  if (limit === "bytes") f.project.prepare("UPDATE todos SET text=? WHERE session_id=? AND seq=1").run("x".repeat(256 * 1024), id);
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
