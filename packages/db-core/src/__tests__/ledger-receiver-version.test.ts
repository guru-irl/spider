import { expect, it, onTestFinished } from "vitest";
import type { Db } from "../db";
import { SCHEMA_VERSION } from "../schema-version";
import { applyBatch, applyBulkBatch, applyMappingBatch, applyScopedExchange } from "../roam/apply";
import { validateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { exportBatch, exportScopedExchange } from "../roam/export";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedCursor, readScopedStoreIdentity } from "../roam/scoped-prefix";
import type { ScopedIntent } from "../roam/scoped-types";
import type { ExportPolicy } from "../roam/types";
import { createReplica } from "./roam-fixture";

const hub = "00000000-0000-4000-8000-000000000001";
const peer = "00000000-0000-4000-8000-000000000002";
const policy: ExportPolicy = { encode: (_entity, body) => body };
const request = { after: 0, targetBytes: 16_384, batchId: "memory" };
const future = SCHEMA_VERSION + 1;

function replica(machine: string) {
  const fixture = createReplica("repo", machine);
  onTestFinished(() => fixture.close());
  expect(fixture.db.pragma("user_version")).toBe(SCHEMA_VERSION);
  return fixture;
}

function sender() {
  const source = replica(hub);
  source.db.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO memory(uuid,category,content,created_at) VALUES ('a','insight','needle one',1), ('b','insight','needle two',2)`);
  return source;
}

function options() {
  const events: string[] = [];
  const effects = createReplicaEffects(() => events.push("commit"));
  return { hubMachine: hub, sessionHome: () => null, now: Date.now(), maxRows: 1, events,
    effects: { ...effects, begin(db: Db) { events.push("begin"); return effects.begin(db); } } };
}

async function ordinary() {
  const source = sender();
  const artifact = await exportBatch(source.db, request, policy);
  const opts = options();
  const batch = await validateBatch(artifact, { ...artifact.header, now: opts.now });
  expect(batch.header).toMatchObject({ schema: SCHEMA_VERSION, count: 2 });
  return { batch, opts };
}

function hits(db: Db) {
  return db.prepare("SELECT uuid FROM memory_fts WHERE memory_fts MATCH 'needle' ORDER BY uuid").pluck().all();
}

function unchanged(db: Db, opts: ReturnType<typeof options>) {
  // Compare every page, including FTS postings, versions, journal, cursors,
  // local checkpoints and both kinds of receipt.
  const image = db.raw.serialize();
  const indexed = hits(db);
  const events = [...opts.events];
  return () => {
    expect(db.raw.inTransaction).toBe(false);
    expect(opts.events).toEqual(events);
    expect(hits(db)).toEqual(indexed);
    expect(db.raw.serialize().equals(image)).toBe(true);
  };
}

for (const mapping of [false, true]) {
  const mode = mapping ? "unassigned mapping" : "ordinary batch";
  const apply = mapping ? applyMappingBatch : applyBatch;
  it(`refuses current ${mode} on a newer receiver before projecting memory`, async () => {
    const { batch, opts } = await ordinary();
    const target = replica(peer);
    if (mapping) target.db.exec("UPDATE roam_meta SET store_key=NULL");
    target.db.exec(`PRAGMA user_version=${future}`);
    const check = unchanged(target.db, opts);
    expect(() => apply(target.db, batch, opts)).toThrow(`schema ${SCHEMA_VERSION}`);
    check();
  });

  it(`accepts current ${mode} and replay only while the destination stays current`, async () => {
    const { batch, opts } = await ordinary();
    const { db } = replica(peer);
    if (mapping) db.exec("UPDATE roam_meta SET store_key=NULL");
    expect(apply(db, batch, opts).through).toBe(2);
    expect(hits(db)).toEqual(["a", "b"]);
    expect(apply(db, batch, opts).applyMs).toBeNull();
    expect(opts.events).toEqual(["begin", "commit"]);
    db.exec(`PRAGMA user_version=${future}`);
    const check = unchanged(db, opts);
    expect(() => apply(db, batch, opts)).toThrow(`schema ${SCHEMA_VERSION}`);
    check();
  });
}

function scoped() {
  const source = sender();
  const target = replica(peer);
  const receiver = readScopedStoreIdentity(target.db);
  const origin = readScopedStoreIdentity(source.db).store;
  const moveId = `v0-${origin.stream}`;
  const intent: ScopedIntent = { role: "outward-repo", phase: "push-destination", hubMachine: hub, sourceMachine: hub,
    destinationMachine: peer, operationId: "1".repeat(64), planDigest: "2".repeat(64), moveId, sessionId: "session",
    expectedHome: { sessionId: "session", machineId: hub, state: "moving", destination: peer, epoch: 2, updatedAt: 1, moveId },
    cursor: readScopedCursor(target.db, origin, receiver) };
  const frame = exportScopedExchange(source.db, intent, policy, 262144);
  const exchange = validateScopedFrame(frame, intent, 262144);
  expect(exchange.records).toHaveLength(2);
  const opts = { ...options(), receiver, assertCurrent() {} };
  return { target, opts, receive: () => applyScopedExchange(target.db, exchange, opts) };
}

it("refuses a current scoped exchange with a version change after admission without issuing a receipt", () => {
  const { target, opts, receive } = scoped();
  target.db.exec(`PRAGMA user_version=${future}`);
  const check = unchanged(target.db, opts);
  expect(receive).toThrow(`schema ${SCHEMA_VERSION}`);
  check();
});

it("replays a scoped receipt only on the matching destination version", () => {
  const { target: { db }, opts, receive } = scoped();
  const receipt = receive();
  expect(hits(db)).toEqual(["a", "b"]);
  expect(receive()).toEqual(receipt);
  db.exec(`PRAGMA user_version=${future}`);
  const check = unchanged(db, opts);
  expect(receive).toThrow(`schema ${SCHEMA_VERSION}`);
  check();
});

it("rejects bulk on a newer receiver before entering a merge window", async () => {
  const { batch, opts } = await ordinary();
  const target = replica(peer);
  target.db.exec(`PRAGMA user_version=${future}`);
  const check = unchanged(target.db, opts);
  await expect(applyBulkBatch(target.db, batch, batch, { ...opts, beforeApply() { opts.events.push("window"); } }))
    .rejects.toThrow(`schema ${SCHEMA_VERSION}`);
  check();
});

it("keeps bulk on the current wire if both versions change before the first merge", async () => {
  const { batch, opts } = await ordinary();
  const target = replica(peer);
  const artifact = { header: { ...batch.header }, sha256: batch.sha256 };
  let check = unchanged(target.db, opts);
  await expect(applyBulkBatch(target.db, artifact, batch, { ...opts, beforeApply() {
    target.db.exec(`PRAGMA user_version=${future}`);
    Object.assign(artifact.header, { schema: future });
    check = unchanged(target.db, opts);
  } })).rejects.toThrow(`schema ${SCHEMA_VERSION}`);
  expect(target.db.pragma("user_version")).toBe(future);
  check();
});

it("does not replay a completed bulk receipt on a different version", async () => {
  const { batch, opts } = await ordinary();
  const { db } = replica(peer);
  const receive = () => applyBulkBatch(db, batch, batch, opts);
  expect((await receive()).through).toBe(2);
  expect(hits(db)).toEqual(["a", "b"]);
  expect((await receive()).applyMs).toBeNull();
  db.exec(`PRAGMA user_version=${future}`);
  const check = unchanged(db, opts);
  await expect(receive()).rejects.toThrow(`schema ${SCHEMA_VERSION}`);
  check();
});

for (const switchAfter of [1, 2]) {
  it(`rechecks the destination after bulk window ${switchAfter} before continuing or returning a receipt`, async () => {
    const { batch, opts } = await ordinary();
    const { db } = replica(peer);
    let windows = 0;
    let check = unchanged(db, opts);
    await expect(applyBulkBatch(db, batch, batch, { ...opts, effects: { ...opts.effects, committed(key) {
      opts.effects.committed(key);
      if (++windows === switchAfter) {
        db.exec(`PRAGMA user_version=${future}`);
        check = unchanged(db, opts);
      }
    } } })).rejects.toThrow(`schema ${SCHEMA_VERSION}`);
    expect(windows).toBe(switchAfter);
    expect(hits(db)).toEqual(switchAfter === 1 ? ["a"] : ["a", "b"]);
    check();
    await expect(applyBulkBatch(db, batch, batch, { ...opts, beforeApply() { opts.events.push("resume"); } }))
      .rejects.toThrow(`schema ${SCHEMA_VERSION}`);
    check();
  });
}

it("rechecks a concurrent bulk replay after the window releases the receiver", async () => {
  const { batch, opts } = await ordinary();
  const { db } = replica(peer);
  let check = unchanged(db, opts);
  await expect(applyBulkBatch(db, batch, batch, { ...opts, withWindow(merge) {
    // Another import finished between the initial checkpoint and this window.
    applyBatch(db, batch, opts);
    const result = merge();
    db.exec(`PRAGMA user_version=${future}`);
    check = unchanged(db, opts);
    return result;
  } })).rejects.toThrow(`schema ${SCHEMA_VERSION}`);
  expect(opts.events).toEqual(["begin", "commit"]);
  check();
});

it("does not notify a receiver that changed version on window release", async () => {
  const { batch, opts } = await ordinary();
  const { db } = replica(peer);
  let check = unchanged(db, opts);
  await expect(applyBulkBatch(db, batch, batch, { ...opts, withWindow(merge) {
    const result = merge();
    db.exec(`PRAGMA user_version=${future}`);
    check = unchanged(db, opts);
    return result;
  } })).rejects.toThrow(`schema ${SCHEMA_VERSION}`);
  expect(hits(db)).toEqual(["a"]);
  expect(opts.events).toEqual(["begin"]);
  check();
});
