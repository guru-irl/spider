import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { bindAssignment, attachResult } from "../../../ledger/src/assignments";
import { commitChange } from "../../../ledger/src/store";
import type { Db } from "../db";
import { DESCRIPTORS } from "../roam/descriptors";
import { createExportPolicy } from "../roam/event-policy";
import { exportBatch } from "../roam/export";
import { GENERATED_V15_TRIGGERS } from "../roam/generate";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql } from "../roam/ledger-descriptors";
import { seedSession } from "../roam/seed";
import { writeSessionStart, type SessionStart } from "../roam/session-start";
import type { Change, StoreKey } from "../roam/types";
import { A, B, C, SESSION, apply, batch, replica, transfer } from "./roam-apply-fixture";

const now = () => Date.now() + 10_000;
const time = "2026-01-01T00:00:00.000Z";
const digest = "a".repeat(64);
const ordinary = ["sessions", "runs", "run_events"] as const;

function fixture() {
  const source = replica("worktree", A), global = replica("global", A);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(SESSION);
  expect(seedSession(source.db, SESSION, 1, source.storeKey, 65536).complete).toBe(true);
  return { source, global, input: { key: source.storeKey, root: SESSION, epoch: 1, machine: B, globalDb: global.db,
    reusable: () => true } };
}

function changes(db: Db, start: SessionStart): Change[] {
  const rows = db.prepare(`SELECT entity,row_key,op,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,coalesce(wire_json,body_json) AS body_json FROM roam_changes
    WHERE writer_session=? AND ((entity IN ('sessions','runs','run_events') AND seq>?) OR (entity LIKE 'ledger_%' AND seq>?))
    ORDER BY seq`).all(SESSION, start.rows, start.ledger) as Array<{
      entity: Change["entity"]; row_key: string; op: "put" | "delete"; change_id: string; hlc_ms: number; hlc_count: number;
      origin_machine: string; origin_stream: string; writer_session: string; writer_epoch: number; schema_version: 15; body_json: string | null;
    }>;
  return rows.map(row => ({ entity: row.entity, rowKey: row.row_key, op: row.op, changeId: row.change_id,
    clock: { ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream },
    writerSession: row.writer_session, writerEpoch: row.writer_epoch, schema: row.schema_version,
    body: row.body_json === null ? null : JSON.parse(row.body_json) }) as Change);
}

async function acceptStart(target: ReturnType<typeof replica>, values: Change[]) {
  const stamp = now();
  const incoming = await batch(target, values, { id: "start", now: stamp });
  apply(target, incoming, undefined, () => null, stamp);
}

function snapshot(db: Db, project: StoreKey, root = SESSION): unknown[] {
  const result: unknown[] = [];
  for (const entity of ordinary) {
    const d = DESCRIPTORS[entity];
    result.push([entity, db.prepare(`SELECT ${d.columns.join(",")} FROM ${d.table} WHERE ${d.sessionColumn}=? ORDER BY ${d.key}`).all(root)]);
  }
  for (const entity of LEDGER_ENTITIES) {
    const d = LEDGER_DESCRIPTORS[entity];
    result.push([entity, db.prepare(`SELECT ${d.columns.map(c => `source.${c}`).join(",")} FROM ${d.table} source
      WHERE ${ledgerOwnerSql(d.owner, "source", "project")}=? AND ${ledgerOwnerSql(d.owner, "source", "session_id")}=?
      ORDER BY source.${d.key} COLLATE BINARY`).all(project, root)]);
  }
  return result;
}

function populate(db: Db, project: StoreKey, events = 0) {
  const run = db.prepare("INSERT INTO runs(id,session_id,agent,name,status,origin_machine) VALUES (?,?, 'worker',?, 'queued',?)");
  run.run("old-run", SESSION, "old worker", A);
  run.run("new-run", SESSION, "new worker", A);
  const owner = { project, sessionId: SESSION };
  const first = commitChange(db, owner, { op: "add", operationId: "add", goal: "Ship safely", doneWhen: "Verified", next: "Check", steps: ["Verify the change"] });
  const step = db.prepare("SELECT id FROM ledger_steps WHERE work_id=?").pluck().get(first.id) as string;
  const old = bindAssignment(db, owner, { target: { id: first.id, stepId: step, expectedRevision: first.revision }, runId: "old-run", stageId: "single" });
  db.exec("UPDATE runs SET status='done',result='done' WHERE id='old-run'");
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES ('result','old-run',?,1,'status',?)")
    .run(SESSION, '{"status":"done"}');
  const result = attachResult(db, { owner, assignment: old }, { uuid: "result" });
  bindAssignment(db, owner, { target: { id: first.id, stepId: step, expectedRevision: result.revision }, runId: "new-run", stageId: "single" });
  const revision = db.prepare("SELECT revision FROM ledger_work WHERE id=?").pluck().get(first.id) as number;
  commitChange(db, owner, { op: "record", operationId: "complete", id: first.id, expectedRevision: revision,
    checkpoint: "Checked", dispositions: [{ stepId: step, disposition: "completed", result: "Verified" }] });
  const after = db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?").pluck().get(project, SESSION) as number;
  db.prepare("UPDATE ledger_owners SET revision=revision+2 WHERE project=? AND session_id=?").run(project, SESSION);
  const review = db.prepare(`INSERT INTO ledger_reviews(project,session_id,source,original,archive_id,source_version,source_digest,
    revision,owner_revision,operation_id,input_digest,time,disposition,reason,work_id) VALUES (?,?,'archive','item','archive-id',1,?,?,?,?,?,?,?, 'Checked',NULL)`);
  review.run(project, SESSION, digest, 1, after + 1, "review-open", digest, time, "pending-review");
  review.run(project, SESSION, digest, 2, after + 2, "review-done", digest, time, "completed");
  const publication = db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
    published_at,headline,unresolved,paused_count,corrects) VALUES (?,?,?,?,?,?,?,'Published',0,0,?)`);
  publication.run("publication-1", project, SESSION, 1, "group-one", after, time, null);
  publication.run("publication-2", project, SESSION, 2, "group-two", after + 2, time, "publication-1");
  const section = db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES (?,0,'overview',?)");
  for (const [id, version, coveredRevision, corrects] of [["publication-1", 1, after, null], ["publication-2", 2, after + 2, "publication-1"]] as const) {
    section.run(id, JSON.stringify({ kind: "overview", text: "Progress", version, publishedAt: time, coveredRevision,
      unresolvedReviewCount: 0, pausedCount: 0, corrects }));
  }
  db.prepare("INSERT INTO ledger_notice_intents(publication_id,acknowledged_at) VALUES ('publication-2',?)").run(time);
  const insert = db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,'new-run',?,?,'log',?)");
  db.raw.transaction(() => { for (let i = 0; i < events; i++) insert.run(`event-${i}`, SESSION, i + 2, `event body ${i}`); }).immediate();
  return { first, step, owner };
}

it("rebuilds every live row from the start and replays unchanged on an original holder", async () => {
  const { source, input } = fixture(), holder = replica("worktree", C), receiver = replica("worktree", B);
  populate(source.db, source.storeKey, 12);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES ('sibling',2)").run();
  expect(seedSession(source.db, "sibling", 1, source.storeKey, 65536).complete).toBe(true);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('sibling-run','sibling','worker','done',?)").run(A);
  await transfer(source, holder);
  const expected = snapshot(source.db, source.storeKey);
  const sibling = snapshot(source.db, source.storeKey, "sibling");
  const old = source.db.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
  const start = await writeSessionStart(source.db, input);
  const records = changes(source.db, start);
  expect(records.map(row => row.entity).slice(0, 3)).toEqual(["sessions", "runs", "runs"]);
  expect(records.every(row => row.op === "put" && row.writerEpoch === 1 && row.schema === 15)).toBe(true);
  await acceptStart(receiver, records);
  await acceptStart(holder, records);
  expect(snapshot(receiver.db, source.storeKey)).toEqual(expected);
  expect(snapshot(holder.db, source.storeKey)).toEqual(expected);
  expect(snapshot(source.db, source.storeKey, "sibling")).toEqual(sibling);
  expect(source.db.prepare("SELECT * FROM roam_changes WHERE seq<=? ORDER BY seq").all(old.length)).toEqual(old);
  expect(await writeSessionStart(source.db, input)).toEqual(start);
  const after = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  expect(await writeSessionStart(source.db, { ...input, machine: C })).toEqual(start);
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(after);
});

it("continues a crashed multi-chunk start without rewriting committed pages", async () => {
  const { source, input } = fixture();
  populate(source.db, source.storeKey, 1600);
  const initial = source.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  let calls = 0;
  await expect(writeSessionStart(source.db, { ...input, pause: async () => { if (++calls === 2) throw new Error("crash"); } }))
    .rejects.toThrow("crash");
  const checkpoint = source.db.prepare("SELECT entity,row_key FROM roam_changes WHERE seq>? ORDER BY seq").all(initial);
  expect(checkpoint.length).toBeGreaterThan(0);
  const result = await writeSessionStart(source.db, input);
  const written = source.db.prepare("SELECT entity,row_key FROM roam_changes WHERE seq>? ORDER BY seq").all(initial);
  expect(written.slice(0, checkpoint.length)).toEqual(checkpoint);
  const keys = written.filter((row: any) => row.entity === "run_events").map((row: any) => row.row_key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.length).toBe(1601);
  expect(await writeSessionStart(source.db, input)).toEqual(result);
  const later = await writeSessionStart(source.db, { ...input, reusable: () => false });
  expect(later.rows).toBeGreaterThan(result.rows);
});

it("keeps a run completion and a step completion ordered when they occur between chunks", async () => {
  const { source, input } = fixture(), receiver = replica("worktree", B);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,name,status,origin_machine) VALUES ('live',?,'worker','worker','queued',?)").run(SESSION, A);
  const owner = { project: source.storeKey, sessionId: SESSION };
  const work = commitChange(source.db, owner, { op: "add", operationId: "live-add", goal: "Finish safely", doneWhen: "Done", next: "Run", steps: ["Verify"] });
  const step = source.db.prepare("SELECT id FROM ledger_steps WHERE work_id=?").pluck().get(work.id) as string;
  const assignment = bindAssignment(source.db, owner, { target: { id: work.id, stepId: step, expectedRevision: work.revision }, runId: "live", stageId: "single" });
  const event = source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,'live',?,?,'log','work')");
  source.db.raw.transaction(() => { for (let i = 0; i < 1600; i++) event.run(`during-${i}`, SESSION, i); }).immediate();
  let pauses = 0;
  const start = await writeSessionStart(source.db, { ...input, pause: async () => {
    if (++pauses !== 2) return;
    source.db.exec("UPDATE runs SET status='done',result='finished' WHERE id='live'");
    source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES ('live-result','live',?,2000,'status',?)")
      .run(SESSION, '{"status":"done"}');
    const result = attachResult(source.db, { owner, assignment }, { uuid: "live-result" });
    commitChange(source.db, owner, { op: "record", operationId: "live-complete", id: work.id, expectedRevision: result.revision,
      checkpoint: "Finished", dispositions: [{ stepId: step, disposition: "completed", result: "Verified" }] });
  } });
  expect(pauses).toBeGreaterThanOrEqual(2);
  await acceptStart(receiver, changes(source.db, start));
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
  expect(receiver.db.prepare("SELECT disposition FROM ledger_steps WHERE id=?").pluck().get(step)).toBe("completed");
  expect(receiver.db.prepare("SELECT status FROM runs WHERE id='live'").pluck().get()).toBe("done");
});

it("finishes activation when the first seed never started but later changes exist", async () => {
  const source = replica("worktree", A), global = replica("global", A), receiver = replica("worktree", B);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(SESSION, A);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,name,status,origin_machine) VALUES ('unseeded',?,'worker','worker','done',?)").run(SESSION, A);
  source.db.exec("UPDATE roam_meta SET capture_enabled=1");
  source.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(SESSION);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,name,status,origin_machine) VALUES ('old',?,'worker','worker','queued',?)").run(SESSION, A);
  const owner = { project: source.storeKey, sessionId: SESSION };
  const work = commitChange(source.db, owner, { op: "add", operationId: "activation-work", goal: "Finish work",
    doneWhen: "Done", next: "Check", steps: ["Check"] });
  const step = source.db.prepare("SELECT id FROM ledger_steps WHERE work_id=?").pluck().get(work.id) as string;
  bindAssignment(source.db, owner, { target: { id: work.id, stepId: step, expectedRevision: work.revision }, runId: "old", stageId: "single" });
  source.db.prepare("UPDATE runs SET status='done' WHERE id='old'").run();
  expect(source.db.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key=?").get(SESSION)).toBeUndefined();
  expect(source.db.prepare("SELECT 1 FROM roam_versions WHERE entity='runs' AND row_key='old'").get()).toBeDefined();
  expect(source.db.prepare("SELECT 1 FROM roam_versions WHERE entity='runs' AND row_key='unseeded'").get()).toBeUndefined();
  expect(source.db.prepare("SELECT 1 FROM roam_seed_progress WHERE session_id=?").get(SESSION)).toBeUndefined();
  const before = snapshot(source.db, source.storeKey);
  const input = { key: source.storeKey, root: SESSION, epoch: 1, machine: B, globalDb: global.db, reusable: () => true };
  await expect(writeSessionStart(source.db, { ...input, pause: async () => { throw new Error("crash"); } })).rejects.toThrow("crash");
  expect(snapshot(source.db, source.storeKey)).toEqual(before);
  const start = await writeSessionStart(source.db, input);
  const count = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  expect(await writeSessionStart(source.db, input)).toEqual(start);
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(count);
  await acceptStart(receiver, changes(source.db, start));
  expect(snapshot(source.db, source.storeKey)).toEqual(before);
  expect(snapshot(receiver.db, source.storeKey)).toEqual(before);
});

it("refuses a missing session winner when its history already exists", async () => {
  const { source, input } = fixture();
  source.db.prepare("DELETE FROM roam_seed_progress WHERE session_id=?").run(SESSION);
  source.db.prepare("DELETE FROM roam_versions WHERE entity='sessions' AND row_key=?").run(SESSION);
  const before = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  await expect(writeSessionStart(source.db, input)).rejects.toThrow();
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(before);
});

it("refuses a missing run winner when activation was interrupted", async () => {
  const source = replica("worktree", A), global = replica("global", A);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(SESSION, A);
  source.db.exec("UPDATE roam_meta SET capture_enabled=1");
  source.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(SESSION);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('damaged',?,'worker','done',?)").run(SESSION, A);
  source.db.prepare("DELETE FROM roam_versions WHERE entity='runs' AND row_key='damaged'").run();
  const before = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  await expect(writeSessionStart(source.db, { key: source.storeKey, root: SESSION, epoch: 1, machine: B,
    globalDb: global.db, reusable: () => true })).rejects.toThrow();
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(before);
});

it("does not recover activation by seeding an unproved run", async () => {
  const source = replica("worktree", A), global = replica("global", A);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(SESSION, A);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('unproved',?,'worker','done',?)").run(SESSION, C);
  source.db.exec("UPDATE roam_meta SET capture_enabled=1");
  source.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(SESSION);
  commitChange(source.db, { project: source.storeKey, sessionId: SESSION }, { op: "add", operationId: "activation-work",
    goal: "Finish work", doneWhen: "Done", next: "Check" });
  const before = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  await expect(writeSessionStart(source.db, { key: source.storeKey, root: SESSION, epoch: 1, machine: B,
    globalDb: global.db, reusable: () => true })).rejects.toThrow();
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(before);
});

it("finishes an already interrupted first-move seed before publishing a new start", async () => {
  const source = replica("worktree", A), global = replica("global", A), receiver = replica("worktree", B);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(SESSION);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old',?,'worker','done',?)").run(SESSION, A);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES ('old-event','old',?,1,'log')").run(SESSION);
  expect(seedSession(source.db, SESSION, 1, source.storeKey, 1).complete).toBe(false);
  expect(source.db.prepare("SELECT count(*) FROM roam_seed_progress WHERE session_id=? AND complete=0").pluck().get(SESSION)).toBeGreaterThan(0);
  const start = await writeSessionStart(source.db, { key: source.storeKey, root: SESSION, epoch: 1, machine: B, globalDb: global.db, reusable: () => true });
  expect(source.db.prepare("SELECT count(*) FROM roam_seed_progress WHERE session_id=? AND complete=0").pluck().get(SESSION)).toBe(0);
  await acceptStart(receiver, changes(source.db, start));
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
});

it("does not restart a first seed that another caller completes during a pause", async () => {
  const source = replica("worktree", A), global = replica("global", A);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(SESSION);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old',?,'worker','done',?)").run(SESSION, A);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES ('old-event','old',?,1,'log')").run(SESSION);
  const input = { key: source.storeKey, root: SESSION, epoch: 1, machine: B, globalDb: global.db, reusable: () => true };
  let inner: SessionStart | undefined, count = 0;
  const outer = await writeSessionStart(source.db, { ...input, pause: async () => {
    if (!inner) { inner = await writeSessionStart(source.db, input); count = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get() as number; }
  } });
  expect(outer).toEqual(inner);
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(count);
});

it("starts an unversioned session when its Ledger changes between first-seed pages", async () => {
  const source = replica("worktree", A), global = replica("global", A), receiver = replica("worktree", B);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(SESSION);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old',?,'worker','done',?)").run(SESSION, A);
  const insert = source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES (?,'old',?,1,'log')");
  source.db.raw.transaction(() => { for (let i = 0; i < 300; i++) insert.run(`old-${i}`, SESSION); }).immediate();
  const owner = { project: source.storeKey, sessionId: SESSION };
  const work = commitChange(source.db, owner, { op: "add", operationId: "pre-add", goal: "First seed", doneWhen: "Done", next: "Work", steps: ["Verify"] });
  const step = source.db.prepare("SELECT id FROM ledger_steps WHERE work_id=?").pluck().get(work.id) as string;
  let pauses = 0;
  const start = await writeSessionStart(source.db, { key: source.storeKey, root: SESSION, epoch: 1, machine: B,
    globalDb: global.db, reusable: () => true, pause: async () => {
      if (++pauses !== 1) return;
      commitChange(source.db, owner, { op: "record", operationId: "pre-complete", id: work.id, expectedRevision: work.revision,
        checkpoint: "Checked", dispositions: [{ stepId: step, disposition: "completed", result: "Verified" }] });
    } });
  expect(pauses).toBeGreaterThanOrEqual(1);
  expect(start.ledger).toBeGreaterThan(start.rows);
  await acceptStart(receiver, changes(source.db, start));
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
});

it("resumes after a crash at every page boundary, including before the Ledger transaction", async () => {
  const { source, input } = fixture();
  populate(source.db, source.storeKey, 1600);
  const before = source.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  let result: SessionStart | undefined, crashes = 0;
  for (let attempt = 0; attempt < 20 && !result; attempt++) {
    try { result = await writeSessionStart(source.db, { ...input, pause: async () => { throw new Error("kill"); } }); }
    catch (error) { expect((error as Error).message).toBe("kill"); crashes++; }
  }
  expect(result).toBeDefined();
  expect(crashes).toBeGreaterThanOrEqual(3);
  const written = source.db.prepare("SELECT entity,row_key FROM roam_changes WHERE seq>? AND entity='run_events'").all(before) as Array<{row_key:string}>;
  expect(new Set(written.map(row => row.row_key)).size).toBe(1601);
  const receiver = replica("worktree", B);
  await acceptStart(receiver, changes(source.db, result!));
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
});

it("publishes the session and run bases before a writer can append after the start", async () => {
  const { source, input } = fixture();
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('live',?,'worker','running',?)").run(SESSION, A);
  source.db.exec(`CREATE TEMP TRIGGER concurrent_checkpoint AFTER INSERT ON main.roam_cursors
    WHEN NEW.peer_stream LIKE 'spider-local:session-start-v1:%' AND NOT EXISTS (SELECT 1 FROM run_events WHERE uuid='during-cut')
    BEGIN INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES ('during-cut','live','${SESSION}',1,'log'); END`);
  const start = await writeSessionStart(source.db, input);
  const order = changes(source.db, start).filter(row => row.entity !== "ledger_pending").map(row => row.entity);
  expect(order.slice(0, 3)).toEqual(["sessions", "runs", "run_events"]);
});

it("rewrites live rows even when SQLite rowids are zero or negative", async () => {
  const source = replica("worktree", A), global = replica("global", A), receiver = replica("worktree", B);
  source.db.prepare("INSERT INTO sessions(rowid,id,started_at) VALUES (-3,?,1)").run(SESSION);
  expect(seedSession(source.db, SESSION, 1, source.storeKey, 65536).complete).toBe(true);
  source.db.prepare("INSERT INTO runs(rowid,id,session_id,agent,status,origin_machine) VALUES (-2,'run',?,'worker','done',?)").run(SESSION, A);
  source.db.prepare("INSERT INTO run_events(id,uuid,run_id,session_id,ts,type) VALUES (-1,'negative','run',?,1,'log')").run(SESSION);
  source.db.prepare("INSERT INTO run_events(id,uuid,run_id,session_id,ts,type) VALUES (0,'zero','run',?,2,'log')").run(SESSION);
  source.db.prepare("INSERT INTO run_events(id,uuid,run_id,session_id,ts,type) VALUES (?,'large-id','run',?,3,'log')")
    .run(9007199254740993n, SESSION);
  const start = await writeSessionStart(source.db, { key: source.storeKey, root: SESSION, epoch: 1, machine: B,
    globalDb: global.db, reusable: () => true });
  const records = changes(source.db, start);
  expect(records.map(row => row.entity)).toEqual(["sessions", "runs", "run_events", "run_events", "run_events"]);
  await acceptStart(receiver, records);
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
});

it("does not skip rows when the byte limit ends an event page", async () => {
  const { source, input } = fixture(), receiver = replica("worktree", B);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('large',?,'worker','done',?)").run(SESSION, A);
  const insert = source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,'large',?,1,'log',?)");
  for (const id of ["large-a", "large-b", "large-c"]) insert.run(id, SESSION, "x".repeat(1_100_000));
  const start = await writeSessionStart(source.db, input);
  const copies = changes(source.db, start).filter(row => row.entity === "run_events");
  expect(copies.map(row => row.rowKey)).toEqual(["large-a", "large-b", "large-c"]);
  await acceptStart(receiver, changes(source.db, start));
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
});

it("preserves an already portable foreign event body while exporting a rewrite", async () => {
  const { source, global, input } = fixture();
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('foreign-run',?,'worker','done',?)").run(SESSION, C);
  const payload = JSON.stringify({ version: 1, history: { machineId: C, reference: "run-event:original" } });
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES ('portable','foreign-run',?,1,'child_transcript',?)")
    .run(SESSION, payload);
  const id = source.db.prepare("SELECT change_id FROM roam_versions WHERE entity='run_events' AND row_key='portable'").pluck().get();
  source.db.prepare("UPDATE roam_changes SET origin_machine=?,origin_stream=? WHERE change_id=?").run(C, C, id);
  source.db.prepare("UPDATE roam_versions SET origin_machine=?,origin_stream=? WHERE entity='run_events' AND row_key='portable'").run(C, C);
  source.db.prepare("UPDATE roam_sessions SET epoch=2 WHERE session_id=?").run(SESSION);
  global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,2,1,'running')").run(SESSION, A);
  const start = await writeSessionStart(source.db, { ...input, epoch: 2 });
  const artifact = await exportBatch(source.db, { after: start.rows, targetBytes: 65536, batchId: "portable" },
    createExportPolicy(() => { throw new Error("portable event was re-encoded"); }));
  const rows = readFileSync(artifact.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
  expect(rows.find(row => row.entity === "run_events").body.payload).toBe(payload);
  expect(source.db.prepare("SELECT payload FROM run_events WHERE uuid='portable'").pluck().get()).toBe(payload);
});

it.each(["child_transcript", "child_supervisor", "chain_steps"])("never exports the local fields kept under a foreign %s event", async type => {
  const { source, global, input } = fixture();
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('mixed-run',?,'worker','done',?)").run(SESSION, C);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,tool,summary,payload) VALUES ('mixed','mixed-run',?,1,?,?,?,?)")
    .run(SESSION, type, "private tool", "private summary", JSON.stringify({ version: 1, directory: "/fixture/private" }));
  const change = source.db.prepare(`SELECT c.change_id,c.body_json FROM roam_versions v JOIN roam_changes c USING(change_id)
    WHERE v.entity='run_events' AND v.row_key='mixed'`).get() as { change_id: string; body_json: string };
  // The other machine's version wins; this machine keeps its own tool, summary and payload.
  const foreign = { ...JSON.parse(change.body_json), tool: null, summary: null, payload: "portable" };
  source.db.prepare("UPDATE roam_changes SET origin_machine=?,origin_stream=?,body_json=? WHERE change_id=?").run(C, C, JSON.stringify(foreign), change.change_id);
  source.db.exec(`UPDATE roam_versions SET origin_machine='${C}',origin_stream='${C}' WHERE entity='run_events' AND row_key='mixed'`);
  source.db.prepare("UPDATE roam_sessions SET epoch=2 WHERE session_id=?").run(SESSION);
  global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,2,1,'running')").run(SESSION, A);
  const start = await writeSessionStart(source.db, { ...input, epoch: 2 });
  const artifact = await exportBatch(source.db, { after: start.rows, targetBytes: 65536, batchId: "mixed" },
    createExportPolicy(() => { throw new Error("portable event was re-encoded"); }));
  const text = readFileSync(artifact.file, "utf8");
  expect(text).not.toContain("private");
  const rows = text.trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
  expect(rows.find(row => row.entity === "run_events").body).toMatchObject({ tool: null, summary: null, payload: "portable" });
  expect(source.db.prepare("SELECT summary FROM run_events WHERE uuid='mixed'").pluck().get()).toBe("private summary");
});

it("uses the normal export policy for a locally owned full event", async () => {
  const { source, input } = fixture();
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('local-run',?,'worker','done',?)").run(SESSION, A);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES ('local','local-run',?,1,'child_transcript',?)")
    .run(SESSION, JSON.stringify({ version: 1, directory: "/fixture/private" }));
  const start = await writeSessionStart(source.db, input);
  const artifact = await exportBatch(source.db, { after: start.rows, targetBytes: 65536, batchId: "local" },
    createExportPolicy(() => ({ machineId: A, reference: "run-event:local" })));
  const rows = readFileSync(artifact.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
  expect(JSON.parse(rows.find(row => row.entity === "run_events").body.payload)).toEqual({ version: 1, history: { machineId: A, reference: "run-event:local" } });
});

it("rewrites schema 14 winners with the current schema and epoch", async () => {
  const { source, input } = fixture(), receiver = replica("worktree", B);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old-run',?,'worker','done',?)").run(SESSION, A);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES ('old-event','old-run',?,1,'log')").run(SESSION);
  source.db.exec("UPDATE roam_changes SET schema_version=14,writer_epoch=NULL,writer_session=NULL WHERE entity IN ('sessions','runs','run_events')");
  const start = await writeSessionStart(source.db, input);
  const records = changes(source.db, start);
  expect(records.map(row => [row.entity, row.schema, row.writerEpoch])).toEqual([
    ["sessions",15,1], ["runs",15,1], ["run_events",15,1],
  ]);
  await acceptStart(receiver, records);
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
});

it("refuses capture-trigger changes between start pages", async () => {
  const { source, input } = fixture();
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('run',?,'worker','running',?)").run(SESSION, A);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES ('one','run',?,1,'log')").run(SESSION);
  let pauses = 0;
  await expect(writeSessionStart(source.db, { ...input, pause: async () => {
    if (++pauses === 1) source.db.exec("DROP TRIGGER roam_run_events_capture_au");
  } })).rejects.toThrow();
  const repaired = GENERATED_V15_TRIGGERS.worktree.find(trigger => trigger.name === "roam_run_events_capture_au");
  if (!repaired) throw new Error("Missing fixture trigger");
  source.db.exec(repaired.sql);
  const receiver = replica("worktree", B), start = await writeSessionStart(source.db, input);
  await acceptStart(receiver, changes(source.db, start));
  expect(snapshot(receiver.db, source.storeKey)).toEqual(snapshot(source.db, source.storeKey));
});

it("restores the SQLite checkpoint setting after a crash and a retry", async () => {
  const { source, input } = fixture();
  source.db.raw.pragma("wal_autocheckpoint=17");
  await expect(writeSessionStart(source.db, { ...input, pause: async () => { throw new Error("kill"); } })).rejects.toThrow("kill");
  expect(source.db.raw.pragma("wal_autocheckpoint", { simple: true })).toBe(17);
  await writeSessionStart(source.db, input);
  expect(source.db.raw.pragma("wal_autocheckpoint", { simple: true })).toBe(17);
});

it("refuses a current-epoch winner from a foreign writer", async () => {
  const { source, input } = fixture();
  const version = source.db.prepare("SELECT change_id FROM roam_versions WHERE entity='sessions' AND row_key=?").pluck().get(SESSION);
  source.db.prepare("UPDATE roam_changes SET origin_machine=? WHERE change_id=?").run(C, version);
  source.db.prepare("UPDATE roam_versions SET origin_machine=? WHERE entity='sessions' AND row_key=?").run(C, SESSION);
  await expect(writeSessionStart(source.db, input)).rejects.toThrow();
});

it("refuses an unversioned run in an already seeded session", async () => {
  const { source, input } = fixture();
  source.db.exec("UPDATE roam_meta SET capture_enabled=0");
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('unproved',?,'worker','done',?)").run(SESSION, C);
  source.db.exec("UPDATE roam_meta SET capture_enabled=1");
  const count = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  await expect(writeSessionStart(source.db, input)).rejects.toThrow();
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(count);
});

it("refuses a winning change whose body does not match the live row", async () => {
  const { source, input } = fixture();
  const id = source.db.prepare("SELECT change_id FROM roam_versions WHERE entity='sessions' AND row_key=?").pluck().get(SESSION);
  source.db.prepare("UPDATE roam_changes SET body_json=json_set(body_json,'$.id','foreign') WHERE change_id=?").run(id);
  await expect(writeSessionStart(source.db, input)).rejects.toThrow();
});

it("refuses a Ledger winner falsely stamped as schema 14", async () => {
  const { source, input } = fixture();
  const owner = { project: source.storeKey, sessionId: SESSION };
  const work = commitChange(source.db, owner, { op: "add", operationId: "bad-schema", goal: "Work", doneWhen: "Done", next: "Check" });
  const id = source.db.prepare("SELECT change_id FROM roam_versions WHERE entity='ledger_work' AND row_key=?").pluck().get(work.id);
  source.db.prepare("UPDATE roam_changes SET schema_version=14,writer_session=NULL,writer_epoch=NULL WHERE change_id=?").run(id);
  await expect(writeSessionStart(source.db, input)).rejects.toThrow();
});

it("refuses a damaged winning version rather than rewriting it", async () => {
  const { source, input } = fixture();
  source.db.prepare("UPDATE roam_versions SET change_id='missing' WHERE entity='sessions' AND row_key=?").run(SESSION);
  const before = source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  await expect(writeSessionStart(source.db, input)).rejects.toThrow();
  expect(source.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(before);
});

it("starts a session with archived to-dos and leaves the archive alone", async () => {
  const { source, input } = fixture();
  source.db.exec("CREATE TABLE ledger_held_todos(session_id TEXT, done INTEGER, text TEXT); INSERT INTO ledger_held_todos VALUES ('session-1',0,'archived')");
  const start = await writeSessionStart(source.db, input);
  expect(start.ledger).toBeGreaterThanOrEqual(start.rows);
  expect(source.db.prepare("SELECT * FROM ledger_held_todos").all()).toEqual([{ session_id: "session-1", done: 0, text: "archived" }]);
  expect(source.db.prepare("SELECT count(*) FROM roam_changes WHERE entity IN ('todos','ledger_held_todos')").pluck().get()).toBe(0);
});

it("accepts a stopped home only at its frozen epoch and refuses a foreign home", async () => {
  const { source, global, input } = fixture();
  source.db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(SESSION);
  global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'stopped')").run(SESSION, A);
  await expect(writeSessionStart(source.db, { ...input, epoch: 2 })).rejects.toThrow();
  const start = await writeSessionStart(source.db, input);
  expect(source.db.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id=?").get(SESSION)).toEqual({ state: "frozen", epoch: 1 });
  global.db.prepare("UPDATE session_homes SET machine_id=? WHERE session_id=?").run(C, SESSION);
  await expect(writeSessionStart(source.db, { ...input, reusable: () => false })).rejects.toThrow();
  expect(start.rows).toBeGreaterThanOrEqual(0);
});
