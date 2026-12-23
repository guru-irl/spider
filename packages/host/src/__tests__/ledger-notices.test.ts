import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  bus,
  installLedgerSchema,
  openDb,
  WORKTREE_SCHEMA,
  type Db,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import {
  previous,
  previousRow,
  publishReport,
  unresolved,
  requestReport,
  leaseSnapshot,
  submitDraft,
  commitChange,
  type Owner,
} from "@spider/ledger";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { readNotifications, storeNotification } from "../notifications/store";
import { reportNotices, type LocalHistory, type ReportNotice, type NoticeSink } from "../ledger/notices";

const parent: Owner = { project: "worktree:example:main", sessionId: "parent" };
const other = { ...parent, sessionId: "other" };
const current = () => true;

function fixture() {
  const root = mkdtempSync(scratchDbPath("ledger-notices"));
  const file = join(root, "test.db");
  let db: Db;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true }); }
  });
  db = openDb(file);
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(parent.project);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES
    ('parent',NULL,1,'local'),('other',NULL,1,'local');
    CREATE TABLE inbox(publication_id TEXT PRIMARY KEY, message TEXT NOT NULL)`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  const attempts: ReportNotice[] = [];
  // One committed row is both the visible occurrence and the durable receipt.
  const accept: NoticeSink = async notice => {
    attempts.push(notice);
    db.prepare("INSERT INTO inbox VALUES (?,?) ON CONFLICT(publication_id) DO NOTHING")
      .run(notice.publicationId, notice.headline);
    return { status: "accepted", publicationId: notice.publicationId };
  };
  return { db, attempts, accept, reopen() { db.close(); db = openDb(file); return db; } };
}

function publish(db: Db, eventId: string, owner = parent, text = "Blocked", includeSection = false) {
  const work = includeSection && commitChange(db, owner, {
    op: "add", goal: "Private goal", next: "Read", doneWhen: "Verified", operationId: "work",
  });
  const request = requestReport(db, owner, { eventId, ready: true });
  const snapshot = leaseSnapshot(db, owner, request, "reporter", { previous, previousRow, unresolved, isCurrentRun: current });
  if (work) submitDraft(snapshot, { kind: "section", id: work.id, sourceRevision: work.revision,
    text: "Private section", referenceIds: [] });
  submitDraft(snapshot, { kind: "overview", text, unresolvedReviewCount: 0 });
  return publishReport(db, owner, { snapshot }).publicationId;
}

function ack(db: Db, id: string) {
  return db.prepare("SELECT acknowledged_at FROM ledger_notice_intents WHERE publication_id=?").pluck().get(id);
}

it("replays a lost receipt after reopening without a second occurrence", async () => {
  const { db, attempts, accept, reopen } = fixture();
  const id = publish(db, "first");
  const notices = reportNotices(db, parent, current, async notice => {
    await accept(notice);
    throw new Error("Connection lost after commit");
  });
  expect(await notices.deliverNotice(id)).toBe("pending");
  expect(ack(db, id)).toBeNull();
  const reopened = reopen();
  const recovery = reportNotices(reopened, parent, current, accept);
  await recovery.reconcile();
  expect(ack(reopened, id)).toMatch(/Z$/);
  await recovery.reconcile();
  await recovery.deliverNotice(id);
  expect(attempts.map(n => n.publicationId)).toEqual([id, id]);
  expect(reopened.prepare("SELECT * FROM inbox").all()).toEqual([{ publication_id: id, message: "Blocked" }]);
});

it("dispatches after the outer commit only, never on rollback or inside a raw transaction", async () => {
  const { db, attempts, accept } = fixture();
  const notices = reportNotices(db, parent, current, accept);
  const deliveries: Promise<unknown>[] = [];
  const stage = db.transaction(() => {
    const id = publish(db, "first");
    notices.afterCommit(id, delivery => deliveries.push(delivery));
    return id;
  });
  expect(() => db.transaction(() => { stage(); throw new Error("rollback"); })()).toThrow("rollback");
  expect(deliveries).toHaveLength(0);
  const id = db.transaction(() => {
    const result = stage();
    expect(attempts).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
    return result;
  })();
  expect(await Promise.all(deliveries)).toEqual(["acknowledged"]);
  expect(ack(db, id)).toMatch(/Z$/);
  const second = publish(db, "second");
  const premature = db.raw.transaction(() => ({ result: notices.deliverNotice(second) }))();
  await expect(premature.result).rejects.toThrow();
  expect(attempts.map(n => n.publicationId)).toEqual([id]);
});

it("keeps unsettled, queued and mismatched deliveries pending", async () => {
  const { db } = fixture();
  const id = publish(db, "first");
  let resolve!: (receipt: Awaited<ReturnType<NoticeSink>>) => void;
  const queued = new Promise<Awaited<ReturnType<NoticeSink>>>(done => { resolve = done; });
  const sending = reportNotices(db, parent, current, () => queued).deliverNotice(id);
  expect(ack(db, id)).toBeNull();
  resolve({ status: "pending" });
  expect(await sending).toBe("pending");
  expect(ack(db, id)).toBeNull();
  const wrong = reportNotices(db, parent, current, async () => ({ status: "accepted", publicationId: "different" }));
  expect(await wrong.deliverNotice(id)).toBe("pending");
  expect(ack(db, id)).toBeNull();
});

it("sends only a cleaned, scalar-bounded overview for the authorized parent", async () => {
  const { db, attempts, accept } = fixture();
  const foreign = publish(db, "foreign", other);
  const id = publish(db, "first", parent, `One\n${"𐐀".repeat(500)}`, true);
  const notices = reportNotices(db, parent, current, accept);
  await notices.deliverNotice(foreign);
  await notices.reconcile();
  expect(attempts).toEqual([{ publicationId: id, headline: `One ${"𐐀".repeat(495)}…` }]);
  expect(ack(db, foreign)).toBeNull();
  expect(ack(db, id)).toMatch(/Z$/);
});

it("checks current host admission and local parent authority before send and again at acknowledgement", async () => {
  const { db, attempts, accept } = fixture();
  const id = publish(db, "first");
  let admitted = false;
  const notices = reportNotices(db, parent, () => admitted, async notice => {
    admitted = false;
    return accept(notice);
  });
  await expect(notices.deliverNotice(id)).rejects.toThrow();
  admitted = true;
  await expect(notices.deliverNotice(id)).rejects.toThrow();
  expect(ack(db, id)).toBeNull();
  const local = reportNotices(db, parent, current, async notice => {
    db.exec("UPDATE sessions SET parent_session_id='other' WHERE id='parent'");
    return accept(notice);
  });
  await expect(local.deliverNotice(id)).rejects.toThrow();
  await expect(local.deliverNotice(id)).rejects.toThrow();
  await expect(local.reconcile()).rejects.toThrow();
  expect(attempts.map(n => n.publicationId)).toEqual([id, id]);
  expect(ack(db, id)).toBeNull();
});

it("pages by version past a pending receipt and keeps later recurrences distinct", async () => {
  const { db, accept, attempts } = fixture();
  const ids = Array.from({ length: 6 }, (_, i) => publish(db, `event-${i}`));
  const notices = reportNotices(db, parent, current, async notice =>
    notice.publicationId === ids[0] ? { status: "pending" } : accept(notice));
  const first = await notices.reconcile();
  expect(first).toEqual({ pending: 1, nextVersion: 5 });
  expect(attempts.map(n => n.publicationId)).toEqual(ids.slice(1, 5));
  expect(await notices.reconcile(first.nextVersion)).toEqual({ pending: 0 });
  expect(attempts.map(n => n.publicationId)).toEqual(ids.slice(1));
  expect(ack(db, ids[0])).toBeNull();
});

const session = parent.sessionId as SessionId;
function local(db: Db, admitted = current) {
  return reportNotices(db, parent, admitted, { historyDbPath: db.raw.name, noticeAuthor: () => "Quill" });
}

it("commits the status and receipt before the reply, then skips replay on reopen", async () => {
  const { db, reopen } = fixture();
  const id = publish(db, "first", parent, "One\nchange", true);
  const reply = local(db).deliverNotice(id);
  const recovered = reopen();
  expect(ack(recovered, id)).toMatch(/Z$/);
  const notices = local(recovered);
  expect(await notices.deliverNotice(id)).toBe("skipped");
  expect(await notices.reconcile()).toEqual({ pending: 0 });
  expect(await reply).toBe("acknowledged");
  expect(readNotifications(recovered, session, Date.now())).toEqual([{
    id: `status:${id}`, source: "status", urgency: "low", runId: null,
    title: "Quill posted a status update", message: "One change", createdAt: expect.any(Number),
  }]);
  expect(recovered.prepare("SELECT payload FROM events WHERE tool='notify'").pluck().get()).not.toContain("Private");
});

it("does not acknowledge or deliver a status without an author", async () => {
  const { db } = fixture();
  const id = publish(db, "first");
  const missing = { historyDbPath: db.raw.name } as LocalHistory;
  await expect(reportNotices(db, parent, current, missing).deliverNotice(id)).rejects.toThrow();
  expect(ack(db, id)).toBeNull();
  expect(readNotifications(db, session, Date.now())).toEqual([]);
});

it("recognizes an expired occurrence when a pending intent is restored, without suppressing recurrence", async () => {
  const { db, reopen } = fixture();
  const id = publish(db, "first");
  expect(await local(db).deliverNotice(id)).toBe("acknowledged");
  db.exec("UPDATE events SET ts=1; UPDATE ledger_notice_intents SET acknowledged_at=NULL");
  const recovered = reopen();
  expect(readNotifications(recovered, session, Date.now())).toEqual([]);
  const second = publish(recovered, "second");
  expect(await local(recovered).reconcile()).toEqual({ pending: 0 });
  expect(ack(recovered, id)).toMatch(/Z$/);
  expect(readNotifications(recovered, session, Date.now()).map(n => n.id)).toEqual([`status:${second}`]);
  expect(recovered.prepare("SELECT count(*) FROM events WHERE tool='notify'").pluck().get()).toBe(2);
});

it.each(["RAISE(ABORT,'failed')", "RAISE(IGNORE)"])("rolls back a claim when the append produces %s", async failure => {
  const { db, reopen } = fixture();
  const id = publish(db, "first");
  const observed: string[] = [];
  const off = bus.on(event => { if (event.tool === "notify") observed.push(event.sessionId); });
  onTestFinished(() => off());
  db.exec(`CREATE TEMP TRIGGER fail BEFORE INSERT ON events WHEN NEW.tool='notify' BEGIN SELECT ${failure}; END`);
  await expect(local(db).deliverNotice(id)).rejects.toThrow();
  const recovered = reopen();
  expect(ack(recovered, id)).toBeNull();
  expect(readNotifications(recovered, session, Date.now())).toEqual([]);
  expect(observed).toEqual([]);
  expect(await local(recovered).deliverNotice(id)).toBe("acknowledged");
  expect(observed).toEqual([session]);
  expect(readNotifications(recovered, session, Date.now())).toHaveLength(1);
});

it("refuses a different history store, stale admission, another session and premature delivery", async () => {
  const { db } = fixture();
  const id = publish(db, "first");
  const foreign = publish(db, "other", other);
  const wrong = reportNotices(db, parent, current, { historyDbPath: `${db.raw.name}.other`, noticeAuthor: () => "Quill" });
  await expect(wrong.deliverNotice(id)).rejects.toThrow();
  await expect(local(db, () => false).deliverNotice(id)).rejects.toThrow();
  const notices = local(db);
  expect(await notices.deliverNotice(foreign)).toBe("skipped");
  const early = db.transaction(() => ({ result: notices.deliverNotice(id) }))();
  await expect(early.result).rejects.toThrow();
  db.exec("UPDATE sessions SET parent_session_id='other' WHERE id='parent'");
  await expect(notices.deliverNotice(id)).rejects.toThrow();
  expect(ack(db, id)).toBeNull();
  expect(ack(db, foreign)).toBeNull();
  expect(db.prepare("SELECT count(*) FROM events WHERE tool='notify'").pluck().get()).toBe(0);
});

it("does not treat ordinary calls or decision alerts as status receipts", async () => {
  const { db } = fixture();
  const id = publish(db, "first");
  const caller = { sessionId: session, runId: null };
  const input = { message: "Blocked", urgency: "low" } as const;
  const first = storeNotification(db, caller, id, input, Date.now());
  const second = storeNotification(db, caller, id, input, Date.now());
  expect(first.id).not.toBe(second.id);
  const decision = storeNotification(db, caller, id, {
    source: "decision", title: "Choose", message: "", urgency: "attention",
  }, Date.now());
  expect(await local(db).deliverNotice(id)).toBe("acknowledged");
  expect(readNotifications(db, session, Date.now())).toEqual(expect.arrayContaining([
    first, second, decision, expect.objectContaining({ id: `status:${id}` }),
  ]));
});
