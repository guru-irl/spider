import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb, type Db } from "@spider/db-core";
import type { UsageChange, UsagePage } from "@spider/roam/usage-contract";
import { expect, it, onTestFinished } from "vitest";
import { maintainUsageExport } from "../usage-export-writer.js";
import { maintainUsageProjection } from "../usage-projection.js";
import { migrateUsageLedger } from "../migrate.js";
import { applyUsagePage, failUsageRequest, importedUsageFacts, prepareUsageRequest, revokeUsagePeer,
  usageImportAtLimit, usageImportCoverage, usageImportRevision, type UsagePeer } from "../usage-import.js";

const peer: UsagePeer = { peer: "one", source: "1".repeat(32), generation: "a".repeat(32) };
const other: UsagePeer = { peer: "two", source: "2".repeat(32), generation: "b".repeat(32) };
const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
const yes = () => true;
function fixture() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-import-"));
  const file = join(dir, "usage.db");
  let db = openDb(file);
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  migrateUsageLedger(db);
  return { db, reopen() { db.close(); db = openDb(file); return db; } };
}
function session(key: string, revision: number, owner: string | null = null): UsageChange {
  return { kind: "session", key, revision, fact: { session: key, owner } };
}
function snapshot(changes: UsageChange[], through: number, sender = peer) {
  return { version: 1, ok: true, source: sender.source, generation: sender.generation,
    mode: "snapshot", through, after: null, complete: true, next: null, changes } satisfies UsagePage;
}
function delta(changes: UsageChange[], after: number, through: number) {
  return { ...snapshot(changes, through), mode: "delta", after } satisfies UsagePage;
}
function publish(db: Db, page: UsagePage, sender = peer) {
  const pull = prepareUsageRequest(db, sender);
  expect(applyUsagePage(db, pull, page, yes, 100)).toBe("applied");
  return pull;
}
const sessions = (db: Db) => importedUsageFacts(db, [peer], "session");

it("stops a source at its storage limit without blocking another source", () => {
  const { db } = fixture();
  const first = prepareUsageRequest(db, peer);
  expect(applyUsagePage(db, first, snapshot([session(a, 1), session(b, 2)], 2), yes, 100, 2)).toBe("applied");
  const next = prepareUsageRequest(db, peer);
  expect(applyUsagePage(db, next, delta([session(c, 3)], 2, 3), yes, 101, 2)).toBe("resync");
  expect(usageImportCoverage(db, peer, 0)).toMatchObject({ state: "stale", through: 2, failure: "storage-limit" });
  expect(usageImportAtLimit(db, peer, 2)).toBe(true);
  expect(usageImportAtLimit(db, other, 2)).toBe(false);
  expect(sessions(db).map(row => row.key)).toEqual([a, b]);
  expect(db.prepare("SELECT count(*) FROM usage_import_version WHERE source=?").pluck().get(peer.source)).toBe(2);
  const independent = prepareUsageRequest(db, other);
  expect(applyUsagePage(db, independent, snapshot([session(c, 1)], 1, other), yes, 102, 2)).toBe("applied");
  expect(importedUsageFacts(db, [other], "session").map(row => row.key)).toEqual([c]);
});

it("resumes a snapshot only at its committed key and publishes all keys together", () => {
  const ledger = fixture();
  let db = ledger.db;
  const first = prepareUsageRequest(db, peer);
  expect(first.request).toEqual({ version: 1, kind: "usage", mode: "snapshot", source: null, generation: null, after: null, through: null });
  const start = { ...snapshot([session(a, 2)], 2), complete: false, next: `session:${a}` } satisfies UsagePage;
  expect(applyUsagePage(db, first, start, () => false)).toBe("revoked");
  db = ledger.reopen();
  expect(prepareUsageRequest(db, peer)).toEqual(first);
  expect(applyUsagePage(db, first, start, yes)).toBe("applied");
  db = ledger.reopen();
  expect(sessions(db)).toEqual([]);
  expect(usageImportCoverage(db, peer, 0).state).toBe("absent");
  const next = prepareUsageRequest(db, peer);
  expect(next.request).toMatchObject({ source: peer.source, generation: peer.generation, after: start.next, through: 2 });
  expect(applyUsagePage(db, first, start, yes)).toBe("duplicate");
  expect(applyUsagePage(db, first, { ...start, changes: [session(a, 2, c)] }, yes)).toBe("resync");
  const end = { ...snapshot([session(b, 1)], 2), after: start.next } satisfies UsagePage;
  for (const bad of [{ ...end, through: 3 }, { ...end, after: null }, { ...end, changes: [session(b, 2)] },
    { ...end, source: other.source }, { ...end, generation: other.generation }, delta([], 2, 2)]) {
    expect(applyUsagePage(db, next, bad, yes)).toBe("resync");
    expect(sessions(db)).toEqual([]);
  }
  expect(applyUsagePage(db, next, end, yes, 101)).toBe("applied");
  db = ledger.reopen();
  expect(applyUsagePage(db, next, end, yes, 102)).toBe("duplicate");
  expect(usageImportCoverage(db, peer, 0).lastSuccess).toBe(101);
  expect(sessions(db).map(row => [row.key, row.revision])).toEqual([[a, 2], [b, 1]]);
  expect(prepareUsageRequest(db, peer).request).toMatchObject({ mode: "delta", through: null, after: 2 });
});

it("keeps the last cut across delta retries, repeated edits, a tombstone and a failed commit", () => {
  const ledger = fixture();
  let db = ledger.db;
  publish(db, snapshot([session(a, 1), session(b, 2)], 2));
  const before = sessions(db), revision = usageImportRevision(db, [peer]);
  const start = { ...delta([session(a, 3, b), { kind: "session", key: b, revision: 4, fact: null }], 2, 6),
    complete: false, next: 4 } satisfies UsagePage;
  const first = publish(db, start);
  db = ledger.reopen();
  expect(applyUsagePage(db, first, start, yes)).toBe("duplicate");
  const last = prepareUsageRequest(db, peer);
  expect(last.request).toMatchObject({ mode: "delta", after: 4, through: 6 });
  failUsageRequest(db, last, "timeout");
  expect(usageImportCoverage(db, peer, 0)).toMatchObject({ state: "stale", through: 2, failure: "timeout" });
  expect(prepareUsageRequest(db, peer)).toEqual(last);
  const end = delta([session(a, 5, c), session(c, 6)], 4, 6);
  expect(applyUsagePage(db, last, delta([session(c, 6)], 5, 6), yes)).toBe("resync");
  expect(() => applyUsagePage(db, last, end, () => { throw new Error("interrupted"); })).toThrow("interrupted");
  db = ledger.reopen();
  expect(sessions(db)).toEqual(before);
  expect(usageImportRevision(db, [peer])).toBe(revision);
  expect(applyUsagePage(db, last, end, yes)).toBe("applied");
  expect(usageImportRevision(db, [peer])).not.toBe(revision);
  const clean = fixture().db;
  publish(clean, snapshot([session(a, 5, c), session(c, 6)], 6));
  expect(sessions(db)).toEqual(sessions(clean));
  expect(importedUsageFacts(db, [peer], "session", a)[0]?.fact.owner).toBe(c);
  publish(db, delta([session(b, 7)], 6, 7));
  expect(sessions(db).map(row => row.key)).toEqual([a, b, c]);
});

it("replaces an expired partial delta with a staged snapshot without accepting a changed revision", () => {
  const { db } = fixture();
  publish(db, snapshot([session(a, 1)], 1));
  const before = sessions(db);
  publish(db, { ...delta([session(b, 2)], 1, 4), complete: false, next: 2 });
  const expired = prepareUsageRequest(db, peer);
  expect(applyUsagePage(db, expired, { version: 1, ok: false, error: "expired" }, yes)).toBe("resync");
  const fresh = prepareUsageRequest(db, peer);
  expect(fresh.request.mode).toBe("snapshot");
  expect(applyUsagePage(db, fresh, snapshot([], 0), yes)).toBe("resync");
  expect(applyUsagePage(db, fresh, snapshot([session(b, 2)], 3), yes)).toBe("resync");
  expect(applyUsagePage(db, fresh, snapshot([session(b, 2, a)], 4), yes)).toBe("resync");
  publish(db, { ...snapshot([session(b, 2)], 4), complete: false, next: `session:${b}` });
  expect(sessions(db)).toEqual(before);
  expect(applyUsagePage(db, expired, delta([session(c, 3), session(a, 4)], 2, 4), yes)).toBe("resync");
  publish(db, { ...snapshot([session(c, 3)], 4), after: `session:${b}` });
  expect(sessions(db).map(row => row.key)).toEqual([b, c]);
});

it("binds late replies and removal to the enrolled peer, even after re-enrollment", () => {
  const { db } = fixture();
  publish(db, snapshot([session(a, 1)], 1));
  publish(db, snapshot([session(a, 1)], 1, other), other);
  const scope = [peer, other], both = usageImportRevision(db, scope);
  expect(usageImportRevision(db, [other, peer])).toBe(both);
  expect(usageImportRevision(db, [peer])).not.toBe(both);
  expect(importedUsageFacts(db, scope, "session")).toHaveLength(2);
  const late = prepareUsageRequest(db, peer);
  const changed = { ...peer, generation: "0".repeat(32) };
  const current = prepareUsageRequest(db, changed);
  expect(applyUsagePage(db, late, delta([session(b, 2)], 1, 2), yes)).toBe("resync");
  expect(applyUsagePage(db, current, snapshot([session(c, 1)], 1), yes)).toBe("resync");
  expect(importedUsageFacts(db, [changed], "session")).toEqual([]);
  publish(db, snapshot([session(c, 1)], 1, changed), changed);
  revokeUsagePeer(db, peer);
  expect(importedUsageFacts(db, [changed], "session").map(row => row.key)).toEqual([c]);
  expect(importedUsageFacts(db, scope, "session").map(row => row.peer)).toEqual([other.peer]);
  const pending = prepareUsageRequest(db, other);
  revokeUsagePeer(db, other);
  expect(importedUsageFacts(db, scope, "session")).toEqual([]);
  expect(usageImportRevision(db, scope)).not.toBe(both);
  expect(prepareUsageRequest(db, other).id).not.toBe(pending.id);
  expect(applyUsagePage(db, pending, delta([], 1, 1), yes)).toBe("resync");
});

it("distinguishes missing, stale and collected evidence from successful transport", () => {
  const { db } = fixture();
  expect(usageImportCoverage(db, peer, 0).state).toBe("absent");
  publish(db, snapshot([], 0));
  expect(usageImportCoverage(db, peer, 0)).toMatchObject({ state: "stale", through: 0, collectedAt: null });
  publish(db, delta([{ kind: "source", key: a, revision: 1, fact: { machine: null, collectedAt: 50, completeCoverage: true } }], 0, 1));
  expect(usageImportCoverage(db, peer, 50)).toEqual({ state: "complete", lastSuccess: 100, through: 1, collectedAt: 50, failure: null });
  expect(usageImportCoverage(db, peer, 51).state).toBe("stale");
  const pull = prepareUsageRequest(db, peer);
  expect(applyUsagePage(db, pull, { version: 1, ok: false, error: "unsupported" }, yes)).toBe("resync");
  expect(usageImportCoverage(db, peer, 0)).toMatchObject({ state: "stale", through: 1, failure: "unsupported", lastSuccess: 100 });
  publish(db, delta([], 1, 1));
  failUsageRequest(db, pull, "offline");
  expect(usageImportCoverage(db, peer, 0).state).toBe("complete");
});

it("rejects unstructured input and leaves local usage, collection and export inputs alone", () => {
  const { db } = fixture();
  db.exec(`INSERT INTO counter_snapshots(ts,credits_used,raw) VALUES(1,2,'local');
    INSERT INTO import_state(path,last_ingest_at) VALUES('fixture',1);`);
  const local = () => ["counter_snapshots", "calls", "import_state", "usage_source", "poll_attempts"].map(table =>
    db.prepare(`SELECT * FROM ${table}`).all());
  const before = local(), pull = prepareUsageRequest(db, peer);
  const good = snapshot([session(a, 1)], 1);
  const tooMany = Array.from({ length: 501 }, (_, i) => session(i.toString(16).padStart(64, "0"), i + 1));
  expect(applyUsagePage(db, pull, snapshot(tooMany, tooMany.length), yes)).toBe("resync");
  for (const bad of [{ ...good, raw: "discard-me" }, { ...good, version: 2 },
    { ...good, changes: [{ ...session(a, 1), fact: { session: a, owner: null, raw: "discard-me" } }] },
    { ...good, changes: [{ ...session(a, 1), key: "discard-me" }] }, { ok: false, version: 1, error: "discard-me" }]) {
    expect(applyUsagePage(db, pull, bad, yes)).toBe("resync");
  }
  publish(db, good);
  publish(db, delta([{ kind: "reading", key: a, revision: 2, fact: { sampledAt: 10, login: "fixture", creditsUsed: 4,
    entitlement: null, remaining: null, resetDate: null } }], 1, 2));
  expect(local()).toEqual(before);
  expect(db.raw.serialize().includes(Buffer.from("discard-me"))).toBe(false);
});

function revisions(db: Db, sender = peer) {
  return db.prepare(`SELECT revision FROM usage_import_version WHERE source=? AND generation=? ORDER BY revision`)
    .pluck().all(sender.source, sender.generation);
}

it("bounds repeated edits only after publication and resumes a fenced projection without losing deltas", () => {
  const ledger = fixture();
  let db = ledger.db;
  expect(maintainUsageExport(db, 100)).toBe(true);
  publish(db, snapshot([session(a, 1)], 1));
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  const batch = delta([session(a, 2), session(b, 3), session(a, 4), session(a, 5, c)], 1, 5);
  const replay = publish(db, batch);
  expect(maintainUsageProjection(db, [peer], 1)).toBe(false);
  publish(db, delta([session(a, 6), session(a, 7, b)], 5, 7));
  expect(maintainUsageProjection(db, [peer], 1)).toBe(false);
  expect(revisions(db)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  let checks = 0;
  expect(maintainUsageProjection(db, [peer], 100, () => ++checks === 1)).toBe(false);
  db = ledger.reopen();
  expect(revisions(db)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(db.prepare("SELECT count(*) FROM usage_projected_sessions").pluck().get()).toBe(1);
  expect(maintainUsageProjection(db, [peer], 100)).toBe(false);
  expect(db.prepare("SELECT count(*) FROM usage_projected_sessions").pluck().get()).toBe(2);
  expect(revisions(db)).toContain(6);
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  expect(revisions(db)).toEqual([3, 5, 7]);
  expect(applyUsagePage(db, replay, batch, yes)).toBe("duplicate");
  expect(applyUsagePage(db, replay, { ...batch, changes: [session(a, 2, c), ...batch.changes.slice(1)] }, yes)).toBe("resync");
  expect(sessions(db).map(s => s.revision)).toEqual([7, 3]);
  expect(db.prepare("SELECT fact FROM usage_projection_fact WHERE key=?").pluck().get(a)).toBe(JSON.stringify(session(a, 7, b).fact));
});

it("preserves another enrollment and its staged image, then releases the retired generation in bounded passes", () => {
  const ledger = fixture();
  let db = ledger.db;
  const twin = { ...peer, peer: "twin" }, replacement = { ...peer, generation: other.generation };
  expect(maintainUsageExport(db, 100)).toBe(true);
  publish(db, snapshot([session(a, 1)], 1));
  publish(db, { ...snapshot([session(a, 1)], 2), complete: false, next: `session:${a}` }, twin);
  publish(db, delta([session(b, 2), session(a, 3), session(a, 4)], 1, 4));
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  db = ledger.reopen();
  publish(db, { ...snapshot([session(b, 2)], 2), after: `session:${a}` }, twin);
  publish(db, snapshot([session(c, 1)], 1, replacement), replacement);
  expect(maintainUsageProjection(db, [replacement], 100)).toBe(true);
  expect(importedUsageFacts(db, [twin], "session").map(s => s.revision)).toEqual([1, 2]);
  expect(maintainUsageProjection(db, [], 100)).toBe(true);
  expect(revisions(db)).toEqual([1, 2, 3, 4]);
  revokeUsagePeer(db, twin);
  let checks = 0;
  expect(maintainUsageProjection(db, [replacement], 100, () => ++checks === 1)).toBe(false);
  db = ledger.reopen();
  expect(revisions(db)).toEqual([1, 2, 3, 4]);
  maintainUsageProjection(db, [replacement], 1);
  expect(revisions(db).length).toBeGreaterThanOrEqual(3);
  db = ledger.reopen();
  for (let i = 0; i < 8; i++) maintainUsageProjection(db, [replacement], 1);
  expect(revisions(db)).toEqual([]);
  expect(revisions(db, replacement)).toEqual([1]);
  expect(db.prepare("SELECT records FROM usage_import_storage WHERE source=?").pluck().get(peer.source)).toBe(1);
  expect(db.prepare("SELECT count(*) FROM usage_import_retired").pluck().get()).toBe(0);
  expect(importedUsageFacts(db, [replacement], "session").map(s => s.key)).toEqual([c]);
});

it("keeps replay and snapshot fences when the previous head changes between delta pages", () => {
  const ledger = fixture();
  let db = ledger.db;
  expect(maintainUsageExport(db, 100)).toBe(true);
  publish(db, snapshot([session(a, 1), session(b, 2)], 2));
  expect(maintainUsageProjection(db, [peer], 1)).toBe(false);
  publish(db, delta([session(a, 3), session(a, 4)], 2, 4));
  publish(db, { ...delta([session(a, 5), session(a, 6)], 4, 7), complete: false, next: 6 });
  db = ledger.reopen();
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  expect(revisions(db)).toEqual([2, 4, 5, 6]);
  expect(sessions(db).map(s => s.revision)).toEqual([4, 2]);
  const expired = prepareUsageRequest(db, peer);
  expect(applyUsagePage(db, expired, { version: 1, ok: false, error: "expired" }, yes)).toBe("resync");
  const next = prepareUsageRequest(db, peer);
  expect(applyUsagePage(db, next, snapshot([session(c, 3)], 7), yes)).toBe("resync");
  expect(applyUsagePage(db, next, snapshot([session(a, 5, c)], 7), yes)).toBe("resync");
  publish(db, { ...snapshot([session(a, 6)], 7), complete: false, next: `session:${a}` });
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  expect(sessions(db).map(s => s.revision)).toEqual([4, 2]);
  publish(db, { ...snapshot([session(c, 7)], 7), after: `session:${a}` });
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  expect(revisions(db)).toEqual([6, 7]);
  expect(sessions(db).map(s => s.revision)).toEqual([6, 7]);
  expect(db.prepare("SELECT key FROM usage_projection_fact WHERE source=? ORDER BY key").pluck().all(peer.source)).toEqual([a, c]);
});

it("drains a long delta across bounded writer passes and fences a second enrollment against recycled revisions", () => {
  const ledger = fixture();
  let db = ledger.db;
  expect(maintainUsageExport(db, 100)).toBe(true);
  publish(db, snapshot([session(a, 1)], 1));
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  publish(db, delta(Array.from({ length: 9 }, (_, i) => session(a, i + 2)), 1, 10));
  let done = false;
  for (let pass = 0; pass < 16 && !done; pass++) {
    const before = revisions(db).length;
    done = maintainUsageProjection(db, [peer], 2);
    expect(before - revisions(db).length).toBeLessThanOrEqual(2);
    if (before > revisions(db).length && !done) {
      let checks = 0;
      const kept = revisions(db);
      expect(maintainUsageProjection(db, [peer], 2, () => ++checks === 1)).toBe(false);
      db = ledger.reopen();
      expect(revisions(db)).toEqual(kept);
    }
  }
  expect(done).toBe(true);
  expect(revisions(db)).toEqual([1, 10]);
  const twin = { ...peer, peer: "twin" };
  const pull = prepareUsageRequest(db, twin);
  expect(applyUsagePage(db, pull, snapshot([session(b, 3)], 3), yes)).toBe("resync");
  expect(applyUsagePage(db, pull, snapshot([session(b, 3)], 10), yes)).toBe("resync");
  publish(db, snapshot([session(a, 10)], 10), twin);
  expect(importedUsageFacts(db, [twin], "session").map(s => s.revision)).toEqual([10]);
});

it("keeps only the receipt window and fails closed for a retry outside it", () => {
  const { db } = fixture();
  const page = snapshot([session(a, 1)], 1);
  const first = publish(db, page);
  // Fill the window without making a thousand page transactions.
  db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<1023)
    INSERT INTO usage_import_receipt SELECT i,enrollment,request,digest FROM ids CROSS JOIN usage_import_receipt`);
  expect(applyUsagePage(db, first, page, yes)).toBe("duplicate");
  const latest = publish(db, delta([], 1, 1));
  expect(db.prepare("SELECT count(*) FROM usage_import_receipt").pluck().get()).toBe(1024);
  expect(applyUsagePage(db, first, page, yes)).toBe("resync");
  expect(applyUsagePage(db, latest, delta([], 1, 1), yes)).toBe("duplicate");
});

it("finishes an older pinned snapshot and its dense tail after another peer imports a newer sparse cut", () => {
  const { db } = fixture();
  const twin = { ...peer, peer: "twin" };
  expect(maintainUsageExport(db, 100)).toBe(true);
  publish(db, { ...snapshot([session(a, 1)], 2), complete: false, next: `session:${a}` });
  publish(db, snapshot([session(a, 1), session(b, 4)], 4), twin);
  expect(maintainUsageProjection(db, [twin], 100)).toBe(true);
  publish(db, { ...snapshot([session(b, 2)], 2), after: `session:${a}` });
  publish(db, delta([session(b, 3), session(b, 4)], 2, 4));
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  expect(revisions(db)).toEqual([1, 2, 4]);
  revokeUsagePeer(db, twin);
  expect(maintainUsageProjection(db, [peer], 100)).toBe(true);
  expect(sessions(db).map(s => s.revision)).toEqual([1, 4]);
  expect(revisions(db)).toEqual([1, 2, 4]);
});
