import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../../../db-core/src/db";
import { installLedgerSchema } from "@spider/db-core";
import { installLedgerSnapshotSchema } from "@spider/db-core";
import { addRoamSchemaV15 } from "../../../db-core/src/roam/schema";
import { WORKTREE_SCHEMA_V15 } from "../../../db-core/src/schema";
import { decideReportRequest, type ReportEvent } from "../reports/milestones";
import { requestReport } from "../reports/requests";
import { bindReportMilestones, commitChange, readWork } from "../store";
import type { Owner } from "../types";

const owner: Owner = { project: "worktree:example:main", sessionId: "parent", home: "native" };
const add = { op: "add", operationId: "start", goal: "Release", doneWhen: "Verified", next: "Test" } as const;
const link = { kind: "decision", destination: "D12", label: "Choose a date" };

function fixture() {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "decision-"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "worktree.db"));
  db.exec(WORKTREE_SCHEMA_V15);
  addRoamSchemaV15(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'local'),('other',1,'local')`);
  installLedgerSchema(db);
  installLedgerSnapshotSchema(db);
  const { id } = commitChange(db, owner, add);
  db.exec("DELETE FROM ledger_pending"); // No report outstanding for the start.
  const jobs: ReportEvent[] = [];
  const unbind = bindReportMilestones(db, owner, event => {
    const policy = decideReportRequest(event, { alreadyRequested: false });
    if (policy.action === "ignore") throw Error("Unexpected non-milestone");
    requestReport(db, owner, { eventId: event.eventId, ready: policy.urgency === "immediate" });
    db.afterCommit(() => jobs.push(event));
  });
  onTestFinished(unbind);
  const pending = () => db.prepare("SELECT urgent, requested_revision FROM ledger_pending").all();
  const causes = () => db.prepare("SELECT event_id FROM ledger_report_causes").all();
  const update = { op: "update", operationId: "link", id, expectedRevision: 1, reason: "Need a date", references: [link] } as const;
  db.exec(`INSERT INTO decisions(session_id,number,title,why,question,options_json,created_at,updated_at)
    VALUES ('parent',12,'Release','Choose a date for the release','When?','[]',1,1)`);
  return { db, id, update, jobs, pending, causes, unbind };
}

it("requests one urgent report only after the explicit link commits, including on retry", () => {
  const { db, update, jobs, pending, causes } = fixture();
  expect(pending()).toEqual([]);
  expect(jobs).toEqual([]);
  const row = db.prepare("SELECT * FROM decisions").get();
  expect(row).toMatchObject({ session_id: "parent", number: 12, state: "open" });
  const receipt = db.transaction(() => {
    const result = commitChange(db, owner, update);
    expect(pending()).toEqual([{ urgent: 1, requested_revision: 2 }]);
    expect(causes()).toEqual([{ event_id: "parent:link" }]);
    expect(jobs).toEqual([]);
    return result;
  })();
  expect(commitChange(db, owner, update)).toEqual(receipt);
  commitChange(db, owner, { ...update, expectedRevision: 2, operationId: "repeat" });
  expect(jobs).toEqual([{ kind: "decision", eventId: "parent:link" }]);
  expect(causes()).toEqual([{ event_id: "parent:link" }]);
  expect(pending()).toEqual([{ urgent: 1, requested_revision: 3 }]);
  expect(db.prepare("SELECT * FROM decisions").all()).toEqual([row]);
});

it("rolls back the cause, link and queued effect together and rechecks the decision on retry", () => {
  const { db, update, jobs, pending, causes } = fixture();
  expect(db.transaction(() => {
    commitChange(db, owner, update);
    expect(causes()).toHaveLength(1);
    throw Error("abort parent write");
  })).toThrow("abort parent write");
  expect(db.prepare("SELECT 1 FROM ledger_references").all()).toEqual([]);
  expect(causes()).toEqual([]);
  expect(pending()).toEqual([]);
  db.exec("UPDATE decisions SET state='answered'");
  expect(commitChange(db, owner, update).revision).toBe(2);
  expect(jobs).toEqual([]);
  expect(pending()).toEqual([]);
});

it("ignores foreign, withdrawn, missing and noncanonical links, unrelated text and stale writes", () => {
  const { db, update, jobs, pending, causes } = fixture();
  db.exec(`INSERT INTO decisions(session_id,number,title,why,question,options_json,state,created_at,updated_at) VALUES
    ('other',13,'Release','Reason','When?','[]','open',1,1), ('parent',14,'Release','Reason','When?','[]','withdrawn',1,1)`);
  const references = ["D13", "D14", "D15", "D012", "d12", "D12\n", " D12", "D12.0", "https://example.org/D12"]
    .map(destination => ({ ...link, destination, label: "D12", state: "open" }));
  references.push({ ...link, kind: "note", state: "D12" });
  commitChange(db, owner, { ...update, operationId: "notes", reason: "D12", references });
  expect(() => commitChange(db, owner, update)).toThrow(/refresh/i);
  commitChange(db, owner, { ...add, operationId: "duplicate", references: [link] });
  expect(causes()).toEqual([]);
  expect(jobs).toEqual([]);
  expect(pending()).toEqual([]);
});

it("combines a blocker and a new decision in one immediate event without changing the blocker", () => {
  const { db, id, jobs, pending, causes } = fixture();
  commitChange(db, owner, { op: "record", id, expectedRevision: 1, operationId: "test", checkpoint: "Tested" });
  commitChange(db, owner, { op: "block", id, expectedRevision: 2, operationId: "wait", reason: "Need date",
    waitingFor: "Owner", next: "Confirm", references: [link, link] });
  expect(jobs).toEqual([{ kind: "progress", eventId: "parent:test" }, { kind: "decision", eventId: "parent:wait" }]);
  expect(causes()).toHaveLength(2);
  expect(pending()).toEqual([{ urgent: 1, requested_revision: 3 }]);
  expect(readWork(db, owner, id)).toMatchObject({ state: "blocked", waitingFor: "Owner" });
});

it("keeps the pause milestone but never infers a decision for paused work or a later resume", () => {
  const { db, id, update, jobs, pending } = fixture();
  commitChange(db, owner, { op: "pause", id, expectedRevision: 1, operationId: "defer", reason: "Later", resumeWhen: "Friday" });
  commitChange(db, owner, { ...update, expectedRevision: 2 });
  commitChange(db, owner, { op: "resume", id, expectedRevision: 3, operationId: "resume", reason: "Ready", next: "Test" });
  expect(jobs.map(event => event.kind)).toEqual(["paused", "resumed"]);
  expect(pending()).toEqual([{ urgent: 0, requested_revision: 4 }]);
});

it("persists urgency without a bound reporter when linking on start", () => {
  const { db, pending, unbind } = fixture();
  unbind();
  commitChange(db, owner, { ...add, operationId: "second", goal: "Notify", references: [link] });
  expect(pending()).toEqual([{ urgent: 1, requested_revision: 2 }]);
});
