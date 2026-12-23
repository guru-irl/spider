import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { isUsagePage, usageReplyBytes, type UsageChange, type UsagePage, type UsageRequest } from "@spider/roam/usage-contract";
import { expect, it, onTestFinished } from "vitest";
import { openUsageLedger } from "../ledger.js";
import { migrateUsageLedger, USAGE_MIGRATIONS } from "../migrate.js";
import { maintainUsageExport } from "../usage-export-writer.js";
import { readUsagePage } from "../usage-export.js";

const first: UsageRequest = { version: 1, kind: "usage", mode: "snapshot", source: null, generation: null, through: null, after: null };
const cap = 1048576;
const calls = `INSERT INTO calls(id,entry_id,source_file,source_generation,ts,actor,source_kind,aggregate,run_id,
  copied,response_id,input,output,cache_read,cache_write,price_status,unpriced_reason,counted,fingerprint,
  role,agent,run_name,session_id,raw_provider,provider,model,raw_model,thinking,pi_cost)
  VALUES (@id,@id,'/private/transcript',0,@ts,@actor,@kind,@report,@run,@copy,@response,1,2,3,4,'unpriced','unknown-model',1,@fingerprint,
  'private','private','private','private','github-copilot','github-copilot','gpt-5-mini','private','private',123456.78)`;
function insert(db: Db, id: string, ts: number, run: string | null = null, report = false, copy = false) {
  db.prepare(calls).run({ id, ts, run, actor: run ? "subagent" : "parent", kind: report ? "report" : "transcript",
    report: Number(report), copy: Number(copy), response: run ? null : "private-response", fingerprint: run ?? "shared" });
}
function fixture(beforeUpgrade?: (db: Db) => void) {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-export-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(join(dir, "ledger.db"));
  onTestFinished(() => db.close());
  db.pragma("synchronous = OFF"); // The fixture checks visibility, not crash durability.
  db.raw.transaction(() => {
    for (const migration of USAGE_MIGRATIONS.filter(m => m.version <= 7)) {
      db.exec(migration.sql); migration.apply?.(db.raw);
    }
  })();
  db.pragma("user_version = 7");
  insert(db, "private-report", 10, "private-parent", true);
  insert(db, "private-hidden", 20, "private-child");
  insert(db, "private-native", 30);
  insert(db, "private-copy", 40, null, false, true);
  db.exec(`INSERT INTO coverage_edges VALUES ('private-parent','private-child','transcript');
    INSERT INTO sessions(id,owner_session_id,name,name_source,name_order) VALUES ('private','private-owner','private','name',0);
    INSERT INTO runs_meta(id,db_path,name,session_id,started_at,ended_at) VALUES ('private-child','/private/db','private','private',5,25);
    INSERT INTO incomplete_reports VALUES ('/private/transcript','private-parent');`);
  expect(db.prepare("SELECT ts FROM counted_calls ORDER BY ts").all()).toEqual([{ ts: 10 }, { ts: 30 }]);
  beforeUpgrade?.(db);
  migrateUsageLedger(db);
  db.exec(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,started_at,finished_at,failure_code)
    VALUES ('private-failure',1,'failed',0,1,'private'),('private-pending',2,'pending',3,NULL,NULL);`);
  return db;
}
function drain(db: Db) {
  for (let n = 0; n < 100; n++) if (maintainUsageExport(db, 3)) return;
  throw new Error("export did not converge");
}
function read(db: Db, request: UsageRequest = first, bytes = cap) {
  const page = readUsagePage(db, request, bytes);
  expect(isUsagePage(page)).toBe(true);
  expect(JSON.stringify({ ok: true, value: page })).not.toMatch(/private|123456\.78/);
  expect(usageReplyBytes(page)).toBeLessThanOrEqual(bytes);
  return page;
}
function success(page: UsagePage) {
  if (!page.ok) throw new Error(page.error);
  return page;
}
function replay(changes: UsageChange[]) {
  const result = new Map();
  for (const { kind, key, fact } of changes) {
    if (fact === null) result.delete(`${kind}:${key}`); else result.set(`${kind}:${key}`, fact);
  }
  return result;
}

it("reopens a ledger with export capture active", () => {
  const db = fixture();
  drain(db);
  const ledger = openUsageLedger(db.raw.name);
  ledger.close();
  db.exec("DROP TRIGGER export_call_INSERT");
  expect(() => openUsageLedger(db.raw.name)).toThrow("Unsupported usage schema 10 durable layout");
});

it("expires old cursors and rebuilds the current snapshot after sharing is disabled", () => {
  const db = fixture();
  drain(db);
  const before = success(read(db));
  const off = { at: 100, complete: true, enabled: false };
  expect(maintainUsageExport(db, 3, () => true, off)).toBe(true);
  expect(db.prepare("SELECT count(*) FROM usage_export_versions").pluck().get()).toBe(0);
  db.exec("DELETE FROM calls WHERE ts=20; UPDATE calls SET input=6 WHERE ts=30");
  drain(db);
  const after = success(read(db));
  expect(after.through).toBeGreaterThan(before.through);
  expect(after.changes.filter(c => c.kind === "call").map(c => c.fact?.ts).sort()).toEqual([10, 30, 40]);
  expect(read(db, { version: 1, kind: "usage", mode: "delta", source: before.source, generation: before.generation,
    after: before.through, through: null })).toMatchObject({ ok: false, error: "expired" });
});

it("omits an invalid call without blocking later calls and restores coverage after repair", () => {
  const db = fixture();
  db.exec(`DELETE FROM incomplete_reports; INSERT INTO ledger_metadata VALUES ('backfill-state','complete');
    UPDATE calls SET input=1.5 WHERE ts=20`);
  for (let i = 0; i < 100; i++) if (maintainUsageExport(db, 3, () => true, { at: 100, complete: true })) break;
  const firstPage = success(read(db));
  expect(firstPage.changes.filter(c => c.kind === "call").map(c => c.fact?.ts).sort()).toEqual([10, 30, 40]);
  expect(firstPage.changes.find(c => c.kind === "source")?.fact).toMatchObject({ completeCoverage: false });
  db.exec("UPDATE calls SET input=2 WHERE ts=20");
  for (let i = 0; i < 100; i++) if (maintainUsageExport(db, 3, () => true, { at: 101, complete: true })) break;
  // The next health pass can now confirm that all retained facts are valid.
  for (let i = 0; i < 100; i++) if (maintainUsageExport(db, 3, () => true, { at: 102, complete: true })) break;
  const repaired = success(read(db));
  expect(repaired.changes.filter(c => c.kind === "call").map(c => c.fact?.ts).sort()).toEqual([10, 20, 30, 40]);
  expect(repaired.changes.find(c => c.kind === "source")?.fact).toMatchObject({ completeCoverage: true });
});

it("seeds v7 candidates in bounded writer passes and exposes no partial cut", () => {
  const db = fixture();
  expect(read(db)).toEqual({ ok: false, version: 1, error: "not-ready" });
  expect(maintainUsageExport(db, 1)).toBe(false);
  expect(read(db)).toMatchObject({ ok: false, error: "not-ready" });
  db.exec("UPDATE calls SET input=45 WHERE ts=10; DELETE FROM calls WHERE ts=20");
  drain(db);
  db.pragma("query_only = ON");
  const { changes } = success(read(db));
  expect(changes.map(c => c.kind)).toEqual(["attempt", "attempt", "call", "call", "call", "coverage", "run", "session", "source"]);
  expect(changes.filter(c => c.kind === "call").map(c => c.fact?.ts).sort()).toEqual([10, 30, 40]);
  expect(changes).toContainEqual(expect.objectContaining({ fact: expect.objectContaining({ ts: 10, input: 45, undercount: true }) }));
  expect(changes).toContainEqual(expect.objectContaining({ fact: expect.objectContaining({ state: "failed" }) }));
  expect(changes).toContainEqual(expect.objectContaining({ fact: expect.objectContaining({ state: "pending" }) }));
});

it("replays a pinned snapshot plus intervening revisions exactly like a clean rebuild", () => {
  const db = fixture();
  drain(db);
  const all = success(read(db));
  const { source, generation, through, changes } = all;
  const calls = changes.filter(c => c.kind === "call");
  expect(calls.map(c => c.fact?.ts).sort()).toEqual([10, 20, 30, 40]);
  expect(calls.find(c => c.fact?.ts === 40)?.fact?.response).toBe(calls.find(c => c.fact?.ts === 30)?.fact?.response);
  const cursor = `call:${calls[0]!.key}`;
  const bytes = usageReplyBytes({ ...all, changes: changes.slice(0, 3), complete: false, next: cursor });
  const head = success(read(db, first, bytes));
  expect(head.next).toBe(cursor);
  function edit(target: Db) {
    target.prepare("UPDATE calls SET output=22 WHERE ts=?").run(calls[0]!.fact!.ts);
    target.prepare("DELETE FROM calls WHERE ts=?").run(calls[3]!.fact!.ts);
    target.exec(`INSERT INTO call_ancestry_edges VALUES ('private-parent','private-child',1);
      UPDATE runs_meta SET ended_at=28; DELETE FROM incomplete_reports;
      UPDATE sessions SET owner_session_id=NULL; DELETE FROM coverage_edges;`);
  }
  edit(db); drain(db);
  const rest = success(read(db, { ...first, source, generation, through, after: cursor }));
  const snapshot = [...head.changes, ...rest.changes];
  expect(snapshot).toEqual(changes);
  const tail = success(read(db, { kind: "usage", version: 1, source, generation, mode: "delta", after: through, through: null }));
  expect(tail.changes).toContainEqual(expect.objectContaining({ kind: "call", key: calls[3]!.key, fact: null }));
  const clean = fixture(edit); drain(clean);
  const fresh = success(read(clean)).changes;
  expect(fresh.map(c => c.kind)).toEqual(["ancestry", "attempt", "attempt", "call", "call", "call", "run", "session", "source"]);
  expect(replay([...snapshot, ...tail.changes])).toEqual(replay(fresh));
});

it("preserves origin comparisons, clock bounds, conflict links and sanitized readings", () => {
  const db = fixture();
  db.exec(`UPDATE usage_source SET machine='private-machine';
    UPDATE calls SET execution_machine='private-machine',managed_entry_key='private-segment' WHERE ts=30;
    INSERT INTO call_occurrences(occurrence,call_id,source_generation,at,request_started_at,machine,proof,
      copied,aggregate,entry_key,payload_hash,retained,uncertainty_ms)
    VALUES ('private-occurrence','private-native',0,30,28,'private-machine','segment',0,0,'private-key','private-hash',1,2);
    INSERT INTO call_conflicts VALUES ('private-conflict','private-native',0);
    INSERT INTO live_witnesses SELECT 'private-key',32,collector||':'||generation||':private-epoch',4.5 FROM usage_source;
    INSERT INTO live_witnesses VALUES ('private-invalid',31,'private-epoch',0.5);
    INSERT INTO counter_snapshots VALUES (61,' Seat-A ',1.5,100,98.5,'2026-02-01','private');
    INSERT INTO poll_attempts(attempt_id,source_sequence,state,clock_epoch,start_mono,finish_mono,started_at,finished_at,
      sampled_at,login,credits_used,entitlement,remaining,reset_date,interval_ms,uncertainty_ms)
    SELECT 'private-ok',3,'ok',collector||':'||generation||':private-epoch',32.5,35.5,60,63,61,'Seat-A',1.5,100,98.5,'2026-02-01',100,1 FROM usage_source;`);
  drain(db);
  const { changes } = success(read(db));
  const native = changes.find(c => c.kind === "call" && c.fact?.ts === 30);
  if (native?.kind !== "call" || !native.fact) throw new Error("missing call");
  const { callId, executionMachine } = native.fact;
  expect(executionMachine).toMatch(/^[a-f0-9]{64}$/);
  expect(native.fact.managed).toMatch(/^[a-f0-9]{64}$/);
  const fact = (kind: string, fields: object) => expect(changes).toContainEqual(expect.objectContaining({ kind, fact: expect.objectContaining(fields) }));
  fact("source", { machine: executionMachine });
  fact("conflict", { retainedId: callId, retainedGeneration: 0 });
  const occurrence = changes.find(c => c.kind === "occurrence")!.fact!;
  expect(occurrence).toMatchObject({ proof: "segment", machine: executionMachine, callId, at: 30, requestStartedAt: 28, uncertaintyMs: 2 });
  const attempt = changes.find(c => c.kind === "attempt" && c.fact?.sequence === 3);
  if (attempt?.kind !== "attempt" || !attempt.fact || !("entryKey" in occurrence)) throw new Error("missing evidence");
  expect(attempt.fact.clockEpoch).toMatch(/^[a-f0-9]{64}$/);
  expect(attempt.fact).toMatchObject({ login: "seat-a", creditsUsed: 1.5, sampledAt: 61, startMono: 32.5, finishMono: 35.5, uncertaintyMs: 1 });
  fact("reading", { login: "seat-a", sampledAt: 61, creditsUsed: 1.5, resetDate: "2026-02-01" });
  fact("witness", { observedAt: 32, observedMono: 4.5, clockEpoch: attempt.fact.clockEpoch, entryKey: occurrence.entryKey });
  fact("witness", { observedAt: 31, clockEpoch: null });
});

it("refuses unsupported, expired and oversized reads without moving either cursor", () => {
  const db = fixture(); drain(db);
  const all = success(read(db));
  expect(read(db, first, 160)).toEqual({ version: 1, ok: false, error: "oversized" });
  expect(read(db, { ...first, kind: "private" } as unknown as UsageRequest)).toMatchObject({ ok: false, error: "unsupported" });
  const delta: UsageRequest = { version: 1, kind: "usage", mode: "delta", source: all.source, generation: all.generation, after: all.through, through: null };
  expect(read(db, { ...delta, generation: "0".repeat(32) })).toMatchObject({ ok: false, error: "expired" });
  expect(read(db, { ...delta, after: all.through + 1 })).toMatchObject({ ok: false, error: "expired" });
  expect(read(db)).toEqual(all);
  expect(read(db, delta)).toMatchObject({ ok: true, changes: [], complete: true, next: null });
});

it("binds coverage to a completed collection and invalidates it on a partial import", () => {
  const db = fixture();
  db.exec(`DELETE FROM incomplete_reports; INSERT INTO ledger_metadata VALUES ('backfill-state','complete')`);
  const ledger = openUsageLedger(db.raw.name);
  onTestFinished(() => ledger.close());
  const ro = openDbReadOnly(db.raw.name)!;
  onTestFinished(() => ro.close());
  expect(ledger.maintainExport(() => true, 50, { at: 90, complete: true })).toBe(true);
  const page = success(read(ro));
  expect(page.changes.find(c => c.kind === "source")?.fact).toEqual({ machine: null, collectedAt: 90, completeCoverage: true });
  db.exec(`INSERT INTO import_state(path,size,offset,last_ingest_at) VALUES ('/private/transcript',2,1,100)`);
  drain(db);
  const tail = success(read(ro, { kind: "usage", version: 1, source: page.source, generation: page.generation, mode: "delta", after: page.through, through: null }));
  expect(tail.changes.find(c => c.kind === "source")?.fact).toEqual({ machine: null, collectedAt: 90, completeCoverage: false });
  expect(tail.changes.filter(c => c.kind === "call" && c.fact?.undercount)).toHaveLength(4);
  expect(ledger.maintainExport(() => true, 50, { at: 102, complete: true })).toBe(true);
  expect(success(read(ro)).changes.find(c => c.kind === "source")?.fact).toMatchObject({ collectedAt: 102, completeCoverage: false });
});

it("rolls back lease loss and never cuts a transaction between two revisions of one key", () => {
  const db = fixture(); drain(db);
  const before = success(read(db));
  db.exec(`BEGIN; UPDATE calls SET latency_ms=1 WHERE ts=30; UPDATE calls SET latency_ms=2 WHERE ts=30;
    UPDATE calls SET pi_cost=123456.78+1 WHERE ts=30; COMMIT`);
  let checks = 0;
  expect(maintainUsageExport(db, 3, () => ++checks === 1)).toBe(false);
  expect(read(db)).toEqual(before);
  expect(maintainUsageExport(db, 1)).toBe(false);
  expect(read(db)).toEqual(before);
  drain(db);
  const request = { version: 1, kind: "usage", source: before.source, generation: before.generation, mode: "delta", after: before.through, through: null } as const;
  const delta = success(read(db, request));
  expect(delta.changes.map(c => c.kind === "call" && c.fact?.latencyMs)).toEqual([1, 2, 2]);
  expect(new Set(delta.changes.map(c => c.key)).size).toBe(1);
  const size = usageReplyBytes({ ...delta, changes: delta.changes.slice(0, 1), complete: false, next: before.through + 1 });
  const part = success(read(db, request, size));
  expect(part.next).toBe(before.through + 1);
  db.exec("DELETE FROM calls WHERE ts=30"); drain(db);
  const rest = success(read(db, { ...request, through: part.through, after: Number(part.next) }));
  expect([...part.changes, ...rest.changes]).toEqual(delta.changes);
  expect(read(db, { ...request, through: before.through + 1 })).toMatchObject({ ok: false, error: "expired" });
});

it("retains a baseline for every surviving key when a cut expires", () => {
  const db = fixture(); drain(db);
  const before = success(read(db));
  db.exec("DELETE FROM calls WHERE ts=20; UPDATE calls SET output=20 WHERE ts=30; UPDATE calls SET output=21 WHERE ts=30");
  drain(db);
  const current = success(read(db));
  for (let i = 0; i < 20; i++) if (maintainUsageExport(db, 2, () => true, undefined, 0)) break;
  expect(read(db)).toEqual(current);
  expect(read(db, { ...first, source: before.source, generation: before.generation, through: before.through,
    after: `attempt:${before.changes[0]!.key}` })).toMatchObject({ ok: false, error: "expired" });
  expect(read(db, { ...first, source: before.source, generation: before.generation, mode: "delta", after: before.through })).toMatchObject({ ok: false, error: "expired" });
});

it("pages 501 new links without dropping a revision or mixing in the next write", () => {
  const db = fixture(); drain(db);
  const before = success(read(db));
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
    INSERT INTO call_ancestry_edges SELECT 'private',i,1 FROM n`);
  expect(maintainUsageExport(db, 501)).toBe(true);
  const request = { ...first, source: before.source, generation: before.generation, mode: "delta", after: before.through } as const;
  const page = success(read(db, request));
  expect(page.changes).toHaveLength(500);
  expect(page.next).toBe(before.through + 500);
  db.exec("INSERT INTO call_ancestry_edges VALUES ('private','new',1)"); drain(db);
  const last = success(read(db, { ...request, after: before.through + 500, through: page.through }));
  expect(last.changes.map(c => c.revision)).toEqual([before.through + 501]);
  expect(last.complete).toBe(true);
});

it("requires a published starting revision and a real snapshot predecessor", () => {
  const db = fixture(); drain(db);
  const page = success(read(db));
  const request = { ...first, source: page.source, generation: page.generation };
  const refused = { version: 1, ok: false, error: "expired" };
  expect(read(db, { ...request, mode: "delta", after: page.through - 1 })).toEqual(refused);
  expect(read(db, { ...request, through: page.through, after: `call:${"0".repeat(64)}` })).toEqual(refused);
  db.exec("UPDATE calls SET output=5"); drain(db);
  expect(read(db, { ...request, mode: "delta", after: page.through + 1 })).toEqual(refused);
});

it("withdraws complete coverage while a formerly terminal run has unfinished detail", () => {
  const db = fixture();
  db.exec(`DELETE FROM incomplete_reports; INSERT INTO ledger_metadata VALUES ('backfill-state','complete')`);
  maintainUsageExport(db, 50, () => true, { at: 100, complete: true });
  const current = () => success(read(db)).changes.find(c => c.kind === "source")?.fact;
  expect(current()).toMatchObject({ completeCoverage: true });
  db.exec("UPDATE runs_meta SET ended_at=NULL"); drain(db);
  expect(current()).toMatchObject({ completeCoverage: false });
  maintainUsageExport(db, 50, () => true, { at: 101, complete: true });
  expect(current()).toMatchObject({ completeCoverage: false });
  db.exec("UPDATE runs_meta SET ended_at=25");
  maintainUsageExport(db, 50, () => true, { at: 102, complete: true });
  expect(current()).toMatchObject({ completeCoverage: true });
});

it("keeps a reported-only price local and ignores private labels, malformed readings and unbound clocks", () => {
  const db = fixture();
  db.exec(`UPDATE calls SET actor='compaction',aggregate=1,model=NULL,raw_model=NULL,price_status='priced',
    rate_version='pi-reported-cost-v1',tier='reported-cost',confidence='estimated',aic=123456.78,unpriced_reason=NULL WHERE ts=30;
    INSERT INTO counter_snapshots VALUES(77,'private text',2,NULL,NULL,'private','private');
    INSERT INTO live_witnesses SELECT 'private',50,collector||':'||generation||':',2.25 FROM usage_source;`);
  drain(db);
  const { changes } = success(read(db));
  expect(changes.find(c => c.kind === "call" && c.fact?.ts === 30)?.fact).toMatchObject({
    reportedCostOnly: true, role: null, thinking: null, actor: "compaction", model: null,
  });
  expect(db.prepare("SELECT aic FROM calls WHERE ts=30").pluck().get()).toBe(123456.78);
  expect(changes.find(c => c.kind === "reading")?.fact).toMatchObject({ login: null, resetDate: null });
  expect(changes.find(c => c.kind === "witness")?.fact).toMatchObject({ clockEpoch: null });
});
