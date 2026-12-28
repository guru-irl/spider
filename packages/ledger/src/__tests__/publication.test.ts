import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  installLedgerSchema,
  openDb,
  openDbReadOnly,
  WORKTREE_SCHEMA,
  type Db,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { fitReply } from "../pages";
import { searchLedger } from "../query";
import { previous, previousRow, readReport, readReportHistory } from "../reports/history";
import { publishReport, rebuildStatusIndex, unresolved } from "../reports/publish";
import { requestReport } from "../reports/requests";
import { leaseSnapshot, readSnapshotPage, submitDraft, type Snapshot } from "../reports/snapshot";
import { commitChange } from "../store";
import type { Add, Owner, Receipt, Transition } from "../types";

const owner: Owner = { project: "worktree:example:main", sessionId: "parent" };
const reader = { kind: "parent", owner, indexRevision: 1 } as const;
const human = { kind: "human", readerId: "viewer", project: owner.project, sessionId: owner.sessionId, indexRevision: 1 } as const;
const add: Add = { op: "add", operationId: "open", goal: "Release", next: "Check", doneWhen: "Installed" };
const link = { kind: "decision", label: "OriginalChoice", destination: "https://example.org/OldPath", state: "open" };
const ports = { previous, previousRow, unresolved, isCurrentRun: () => true };

function fixture() {
  const root = mkdtempSync(scratchDbPath("publication"));
  const file = join(root, "test.db");
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true }); }
  });
  db = openDb(file);
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES
    ('parent',NULL,1,'local'),('other',NULL,1,'local')`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  return { db, file };
}

function change(db: Db, work: Receipt, transition: Transition) {
  return commitChange(db, owner, { ...transition, id: work.id, expectedRevision: work.revision,
    operationId: `${work.id}:${work.revision}` });
}

function draft(db: Db, eventId = "first", text = "Waiting", count = unresolved(db, owner)) {
  const request = requestReport(db, owner, { eventId, ready: true });
  const snapshot = leaseSnapshot(db, owner, request, "reporter", ports);
  submitDraft(snapshot, { kind: "overview", text, unresolvedReviewCount: count });
  return snapshot;
}

function section(snapshot: Snapshot, work: Receipt, referenceIds: string[] | "all" = []) {
  submitDraft(snapshot, { kind: "section", id: work.id, sourceRevision: work.revision, text: "Check progress", referenceIds });
}

function pending(db: Db, snapshot: Snapshot) {
  expect(db.prepare("SELECT group_id FROM ledger_pending WHERE session_id='parent'").get()).toEqual({ group_id: snapshot.request });
}

it("rejects intervening changes, incomplete coverage and a superseded reporter", () => {
  const { db } = fixture();
  const work = commitChange(db, owner, add);
  const first = draft(db);
  section(first, work);
  publishReport(db, owner, { snapshot: first });
  const stale = draft(db, "second");
  section(stale, work);
  const active = change(db, work, { op: "record", checkpoint: "Built" });
  const blocked = change(db, active, { op: "block", reason: "Approval", waitingFor: "Reviewer", next: "Ask" });
  expect(() => publishReport(db, owner, { snapshot: stale })).toThrow();
  pending(db, stale);
  const missing = draft(db, "second");
  expect(() => publishReport(db, owner, { snapshot: missing })).toThrow();
  section(missing, blocked);
  const parent = leaseSnapshot(db, owner, missing.request, "direct", ports);
  submitDraft(parent, { kind: "overview", text: "New blocker", unresolvedReviewCount: 0 });
  section(parent, blocked);
  expect(() => publishReport(db, owner, { snapshot: missing })).toThrow();
  expect(() => publishReport(db, { ...owner, sessionId: "other" }, { snapshot: parent })).toThrow();
  expect(previous(db, owner)?.version).toBe(1);
  pending(db, parent);
  const published = publishReport(db, owner, { snapshot: parent });
  expect(published.version).toBe(2);
  expect(JSON.parse(fitReply(readReport(db, reader)).details.rows[1].text)).toMatchObject({
    id: work.id, state: "blocked", blocker: "Approval", waitingFor: "Reviewer", nextAction: "Ask",
  });
  expect(readSnapshotPage(parent).isError).toBe(true);
});

it("puts blocked work first, so it is always on the first page", () => {
  const { db } = fixture();
  const earlier = commitChange(db, owner, add);
  const later = change(db, commitChange(db, owner, { ...add, operationId: "later", goal: "Announce" }), { op: "record", checkpoint: "Built" });
  const blocked = change(db, later, { op: "block", reason: "Approval", waitingFor: "Reviewer", next: "Ask" });
  const snapshot = draft(db);
  section(snapshot, earlier);
  section(snapshot, blocked);
  publishReport(db, owner, { snapshot });
  expect(fitReply(readReport(db, reader)).details.rows.slice(1).map(row => row.id)).toEqual([blocked.id, earlier.id]);
});

it("requires every pause, forbids hiding changes in a count and tracks unchanged IDs", () => {
  const { db } = fixture();
  const pause = { op: "pause", reason: "Winter", resumeWhen: "Spring" } as const;
  const paused = change(db, commitChange(db, owner, add), pause);
  const missing = draft(db);
  expect(() => publishReport(db, owner, { snapshot: missing })).toThrow();
  const counted = { kind: "paused", id: paused.id, sourceRevision: paused.revision } as const;
  submitDraft(missing, counted);
  expect(() => section(missing, paused)).toThrow();
  expect(() => publishReport(db, owner, { snapshot: missing })).toThrow();
  const first = draft(db);
  section(first, paused);
  publishReport(db, owner, { snapshot: first });
  expect(JSON.parse(previousRow(db, owner, 1, 0, 0)!.text).pausedCount).toBe(1);
  const second = draft(db, "later");
  submitDraft(second, counted);
  publishReport(db, owner, { snapshot: second });
  const rows = fitReply(readReport(db, reader)).details.rows;
  expect(JSON.parse(rows[0].text)).toMatchObject({ pausedCount: 1 });
  expect(JSON.parse(rows[1].text)).toMatchObject({ kind: "paused", id: paused.id, resumeWhen: "Spring" });
  const revised = change(db, paused, { op: "update", reason: "Scope", goal: "New goal" });
  const changed = draft(db, "revised");
  submitDraft(changed, { ...counted, sourceRevision: revised.revision });
  expect(() => publishReport(db, owner, { snapshot: changed })).toThrow();
  pending(db, changed);
});

it("reads the total paused count from old and new report sections", () => {
  const { db } = fixture();
  commitChange(db, owner, add);
  for (const [version, storedCount] of [[1, 9], [2, 12]] as const) {
    const id = `report-${version}`;
    db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
      published_at,headline,unresolved,paused_count) VALUES (?,?,?,?,?,1,'2026-01-01T00:00:00Z','Status',0,?)`)
      .run(id, owner.project, owner.sessionId, version, `group-${version}`, storedCount);
    const insert = db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES (?,?,?,?)");
    insert.run(id, 0, "overview", JSON.stringify({ kind: "overview", text: "Status" }));
    for (let i = 0; i < 12; i++) insert.run(id, i + 1, `pause-${i}`,
      JSON.stringify({ kind: i < 3 ? "section" : "paused", state: "paused", goal: `Pause ${i}` }));
    insert.run(id, 13, "active", JSON.stringify({ kind: "section", state: "next", goal: "Active" }));
  }
  for (const version of [1, 2]) expect(fitReply(readReport(db, reader, version)).details.rows[0].info?.pausedCount).toBe(12);
  const history = fitReply(readReportHistory(db, reader)).details.rows;
  expect(history.map(row => row.info?.pausedCount)).toEqual([12, 12]);
});

it("refuses an abandoned section even with every live item covered", () => {
  const { db } = fixture();
  const ended = change(db, commitChange(db, owner, add), { op: "abandon", reason: "Cancelled" });
  const live = commitChange(db, owner, { ...add, operationId: "other-work" });
  const snapshot = draft(db);
  section(snapshot, live);
  section(snapshot, ended);
  expect(() => publishReport(db, owner, { snapshot })).toThrow(/coverage/);
  pending(db, snapshot);
  expect(previous(db, owner)).toBeNull();
});

it("refuses an eleventh delivery even when all required deliveries are covered", () => {
  const { db } = fixture();
  const delivered = db.transaction(() => Array.from({ length: 11 }, (_, i) => {
    const work = commitChange(db, owner, { ...add, operationId: `open-${i}` });
    const active = change(db, work, { op: "record", checkpoint: "Verified" });
    return change(db, active, { op: "deliver", outcome: "Installed", verification: link });
  }))();
  const extra = draft(db);
  for (const work of delivered) section(extra, work, "all");
  expect(() => publishReport(db, owner, { snapshot: extra })).toThrow(/coverage/);
  pending(db, extra);
  const capped = draft(db);
  for (const work of delivered.slice(1)) section(capped, work, "all");
  publishReport(db, owner, { snapshot: capped });
  expect(JSON.parse(previousRow(db, owner, 1, 0, 0)!.text).text).toBe("Waiting\n1 item was finished.");
});

it("counts a new closure after reopening but omits closures before the last report", () => {
  const { db } = fixture();
  const abandon = { op: "abandon", reason: "Cancelled" } as const;
  const ended = change(db, commitChange(db, owner, add), abandon);
  publishReport(db, owner, { snapshot: draft(db) });
  expect(JSON.parse(previousRow(db, owner, 1, 0, 0)!.text).text).toBe("Waiting\n1 item was closed.");
  publishReport(db, owner, { snapshot: draft(db, "unchanged") });
  expect(JSON.parse(previousRow(db, owner, 2, 0, 0)!.text).text).toBe("Waiting");
  const again = change(db, ended, { op: "reopen", reason: "Retry", next: "Inspect" });
  change(db, again, abandon);
  publishReport(db, owner, { snapshot: draft(db, "again") });
  expect(JSON.parse(previousRow(db, owner, 3, 0, 0)!.text).text).toBe("Waiting\n1 item was closed.");
});

it("rejects missing, duplicate and stale references and preserves the original searchable destination", () => {
  const { db } = fixture();
  const work = commitChange(db, owner, { ...add, references: [link] });
  const { id } = db.prepare("SELECT id FROM ledger_references").get() as { id: string };
  for (const refs of [[], [id, id]]) {
    const incomplete = draft(db);
    section(incomplete, work, refs);
    expect(() => publishReport(db, owner, { snapshot: incomplete })).toThrow();
  }
  const stale = draft(db);
  section(stale, work, [id]);
  db.prepare("UPDATE ledger_references SET id='replacement' WHERE id=?").run(id);
  expect(() => publishReport(db, owner, { snapshot: stale })).toThrow();
  const good = draft(db);
  section(good, work, ["replacement"]);
  const report = publishReport(db, owner, { snapshot: good });
  db.exec("UPDATE ledger_references SET label='Changed', destination='elsewhere'");
  const hits = (query: string) => fitReply(searchLedger(db, reader, { query, kind: "status" })).details.rows;
  expect(hits("OriginalChoice")).toHaveLength(1);
  db.exec("DELETE FROM ledger_status_fts");
  rebuildStatusIndex(db);
  rebuildStatusIndex(db);
  expect(hits("Changed")).toEqual([]);
  expect(hits("OldPath")).toHaveLength(1);
  const target = { reportId: report.publicationId, sectionId: work.id };
  expect(hits("OriginalChoice")[0].info).toMatchObject(target);
  expect(JSON.parse(fitReply(readReport(db, reader, target)).details.rows[0].text)).toMatchObject({
    references: [{ ...link, revision: 1 }], decisionIds: ["replacement"],
  });
  expect(fitReply(readReport(db, { ...human, sessionId: "other" }, target)).details.rows).toEqual([]);
});

it("publishes every leased link when the IDs alone exceed the draft budget", () => {
  const { db } = fixture();
  const references = Array.from({ length: 227 }, (_, index) => ({
    kind: "test", label: `Check ${index}`, destination: `https://example.org/${index}`,
  }));
  const first = commitChange(db, owner, { ...add, references });
  const work = change(db, first, { op: "record", checkpoint: "Checked", references: [link] });
  const sibling = commitChange(db, owner, { ...add, operationId: "sibling", goal: "Announce", references: [link] });
  const other = commitChange(db, { ...owner, sessionId: "other" }, { ...add, references: [link] });
  const expected = db.prepare(`SELECT r.id, r.event_id AS eventId, e.revision, r.role, r.kind, r.label,
      r.destination, r.state, r.dependency_owner AS dependencyOwner, r.required_outcome AS requiredOutcome
    FROM ledger_references r JOIN ledger_events e ON e.id=r.event_id WHERE r.work_id=? ORDER BY r.id`)
    .all(work.id) as { id: string; kind: string }[];
  const ids = expected.map(ref => ref.id);
  expect(Buffer.byteLength(ids.join(""))).toBeGreaterThan(8192);
  const partial = draft(db);
  expect(() => section(partial, work, ids)).toThrow(/8 KiB/);
  section(partial, work, ids.slice(0, 5));
  const siblingId = db.prepare("SELECT id FROM ledger_references WHERE work_id=?").pluck().get(sibling.id) as string;
  section(partial, sibling, [siblingId]);
  expect(() => publishReport(db, owner, { snapshot: partial })).toThrow(/coverage/);
  pending(db, partial);

  const snapshot = draft(db);
  expect(() => section(snapshot, other, "all")).toThrow();
  expect(() => section(snapshot, first, "all")).toThrow();
  expect(() => section(snapshot, work, ["all"])).toThrow();
  section(snapshot, sibling, "all");
  section(snapshot, work, "all");
  section(snapshot, work, "all");
  expect(() => section(snapshot, work, [])).toThrow();
  const { publicationId } = publishReport(db, owner, { snapshot });
  const payload = db.prepare("SELECT payload FROM ledger_report_sections WHERE publication_id=? AND section_id=?")
    .pluck().get(publicationId, work.id) as string;
  const published = JSON.parse(payload);
  expect(published.references).toEqual(expected);
  expect(published.decisionIds).toEqual(expected.filter(ref => ref.kind === "decision").map(ref => ref.id));

  db.prepare("UPDATE ledger_references SET destination='changed' WHERE work_id=?").run(work.id);
  let cursor: string | undefined;
  let history = "";
  do {
    const reply = fitReply(readReport(db, reader, { reportId: publicationId, sectionId: work.id }, cursor));
    expect(reply.isError).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
    const fragment = reply.details.rows.map(row => row.text).join("");
    expect(fragment.length).toBeGreaterThan(0);
    history += fragment;
    cursor = reply.details.cursor;
  } while (cursor && history.length < payload.length);
  expect(cursor).toBeUndefined();
  expect(history).toBe(payload);
});

it.each(["update", "insert"])("rejects an all-links section after a reference %s without a work revision", mutation => {
  const { db } = fixture();
  const work = commitChange(db, owner, { ...add, references: [link] });
  const snapshot = draft(db);
  section(snapshot, work, "all");
  if (mutation === "update") db.exec("UPDATE ledger_references SET destination='changed'");
  else db.exec(`INSERT INTO ledger_references(id,work_id,event_id,role,kind,label,destination)
    SELECT 'late',work_id,event_id,role,kind,label,'late' FROM ledger_references`);
  expect(() => publishReport(db, owner, { snapshot })).toThrow();
  pending(db, snapshot);
  expect(previous(db, owner)).toBeNull();
});

it("keeps seven versions, distinct recurrences, a correction and one durable intent per publication", () => {
  const { db, file } = fixture();
  let work = commitChange(db, owner, add);
  const ids: string[] = [];
  for (let i = 1; i <= 7; i++) {
    if (i === 2) work = change(db, work, { op: "record", checkpoint: "Ready" });
    if (i > 2 && i < 7) work = change(db, work, i % 2
      ? { op: "block", reason: "Missing", waitingFor: "Approval", next: "Ask" }
      : { op: "resume", reason: "Approved", next: "Install" });
    const snapshot = draft(db, `event:${i}`, i % 2 ? "Waiting" : "Checking");
    section(snapshot, work);
    if (i === 7) expect(() => publishReport(db, owner, { snapshot, corrects: "absent" })).toThrow();
    const report = publishReport(db, owner, { snapshot, corrects: i === 7 ? ids[0] : undefined });
    expect(report.version).toBe(i);
    ids.push(report.publicationId);
    expect(() => publishReport(db, owner, { snapshot })).toThrow();
    expect(() => draft(db, `event:${i}`, "Reworded")).toThrow();
  }
  expect(new Set(ids).size).toBe(7);
  expect(db.prepare("SELECT * FROM ledger_pending").all()).toEqual([]);
  expect(() => db.exec("UPDATE ledger_publications SET headline='Edited'")).toThrow();
  expect(() => db.exec("UPDATE ledger_report_sections SET position=100")).toThrow();
  const replica = openDbReadOnly(file);
  if (!replica) throw new Error("Missing fixture replica");
  try {
    expect(replica.prepare("SELECT publication_id FROM ledger_notice_intents ORDER BY publication_id").pluck().all())
      .toEqual([...ids].sort());
    const grant = { ...human, incomplete: true };
    const first = fitReply(readReportHistory(replica, grant));
    expect(first.details.incomplete).toBe(true);
    expect(first.details.rows.map(r => r.info?.version)).toEqual([7, 6, 5, 4, 3]);
    expect(first.details.rows[0].info?.corrects).toBe(ids[0]);
    const next = fitReply(readReportHistory(replica, grant, first.details.cursor));
    expect(next.details.rows.map(r => r.id)).toEqual([ids[1], ids[0]]);
    const oldest = fitReply(readReport(replica, grant, 1)).details.rows[0];
    expect(oldest.info).toMatchObject({ publicationId: ids[0], newerFacts: true, publishedAt: expect.stringMatching(/Z$/) });
    expect(JSON.parse(oldest.text).text).toBe("Waiting");
  } finally { replica.close(); }
});

it("rolls back report, search and snapshot consumption on a notice failure", () => {
  const { db } = fixture();
  const snapshot = draft(db);
  db.exec(`CREATE TRIGGER fail_notice AFTER INSERT ON ledger_notice_intents BEGIN SELECT RAISE(ABORT,'notice failure'); END`);
  expect(() => publishReport(db, owner, { snapshot })).toThrow("notice failure");
  expect(previous(db, owner)).toBeNull();
  expect(db.prepare("SELECT * FROM ledger_status_fts").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM ledger_notice_intents").all()).toEqual([]);
  pending(db, snapshot);
  db.exec("DROP TRIGGER fail_notice");
  expect(publishReport(db, owner, { snapshot }).version).toBe(1);
});

it("fragments large historical links by scalar, scopes cursors and feeds the next snapshot", () => {
  const { db } = fixture();
  const long = { ...link, label: 'a"\n𐐀'.repeat(1700) };
  const work = commitChange(db, owner, { ...add, references: [long] });
  const snapshot = draft(db);
  section(snapshot, work, [db.prepare("SELECT id FROM ledger_references").pluck().get() as string]);
  publishReport(db, owner, { snapshot });
  const next = draft(db, "second");
  for (const mode of ["history", "snapshot"]) {
    let text = "";
    let cursor: string | undefined;
    for (let step = 0; step < 40; step++) {
      const reply = mode === "history" ? fitReply(readReport(db, reader, 1, cursor)) : readSnapshotPage(next, cursor);
      expect(reply.isError).toBeFalsy();
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
      for (const row of reply.details.rows) if (row.id === (mode === "history" ? work.id : "previous:1")) text += row.text;
      cursor = reply.details.cursor;
      if (!cursor) break;
      if (mode === "history") expect(fitReply(readReport(db, human, 1, cursor)).isError).toBe(true);
    }
    expect(cursor).toBeUndefined();
    expect(JSON.parse(text).references[0].label).toBe(long.label);
  }
  expect(fitReply(readReport(db, { kind: "reporter" })).isError).toBe(true);
  expect(fitReply(readReportHistory(db, { kind: "worker" })).isError).toBe(true);
});

it("invalidates a link whose identity stayed the same but whose destination changed during drafting", () => {
  const { db } = fixture();
  const work = commitChange(db, owner, { ...add, references: [link] });
  const id = db.prepare("SELECT id FROM ledger_references").pluck().get() as string;
  const snapshot = draft(db);
  section(snapshot, work, [id]);
  db.prepare("UPDATE ledger_references SET destination=? WHERE id=?").run("https://example.org/new", id);
  expect(() => publishReport(db, owner, { snapshot })).toThrow();
  pending(db, snapshot);
  expect(previous(db, owner)).toBeNull();
  const refreshed = draft(db);
  section(refreshed, work, [id]);
  publishReport(db, owner, { snapshot: refreshed });
  expect(JSON.parse(previousRow(db, owner, 1, 1, 0)!.text).references[0].destination).toBe("https://example.org/new");
});

it("never trusts a partial manifest, mismatched review port or another owner's correction", () => {
  const { db } = fixture();
  const other = { ...owner, sessionId: "other" };
  const request = requestReport(db, other, { eventId: "first", ready: true });
  const separate = leaseSnapshot(db, other, request, "other", ports);
  submitDraft(separate, { kind: "overview", text: "Different", unresolvedReviewCount: 0 });
  const target = publishReport(db, other, { snapshot: separate });
  const work = commitChange(db, owner, add);
  const partial = draft(db);
  section(partial, work);
  db.prepare("DELETE FROM ledger_snapshot_sources WHERE work_id=?").run(work.id);
  expect(() => publishReport(db, owner, { snapshot: partial })).toThrow();
  const incorrect = leaseSnapshot(db, owner, partial.request, "run", { ...ports, unresolved: () => 1 });
  submitDraft(incorrect, { kind: "overview", text: "Checking", unresolvedReviewCount: 1 });
  section(incorrect, work);
  expect(() => publishReport(db, owner, { snapshot: incorrect })).toThrow();
  const valid = draft(db);
  section(valid, work);
  expect(() => publishReport(db, owner, { snapshot: valid, corrects: target.publicationId })).toThrow();
  pending(db, valid);
  expect(previous(db, owner)).toBeNull();
  expect(previous(db, other)?.version).toBe(1);
});

it("binds report cursors to the selector, activation, index and owner revision", () => {
  const { db } = fixture();
  const work = commitChange(db, owner, add);
  const snapshot = draft(db, "first", "Wide".repeat(700));
  section(snapshot, work);
  publishReport(db, owner, { snapshot });
  const cursor = fitReply(readReport(db, reader, 1)).details.cursor;
  expect(cursor).toBeDefined();
  expect(fitReply(readReport(db, reader, undefined, cursor)).isError).toBe(true);
  expect(fitReply(readReport(db, { ...reader, indexRevision: 2 }, 1, cursor)).isError).toBe(true);
  expect(fitReply(readReportHistory(db, reader, cursor)).isError).toBe(true);
  expect(fitReply(readReport(db, reader, 1, cursor)).isError).toBeFalsy();
  change(db, work, { op: "record", checkpoint: "Ready" });
  expect(fitReply(readReport(db, reader, 1, cursor)).isError).toBe(true);
  db.exec("UPDATE roam_meta SET importing=1");
  expect(fitReply(readReport(db, reader, 1)).isError).toBeFalsy();
});
