import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db, installLedgerSnapshotSchema } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { requestReport } from "../reports/requests";
import {
  assertSnapshotCurrent, cancelSnapshot, leaseSnapshot, readSnapshotPage, submitDraft,
  type DraftPart, type Snapshot, type SnapshotPorts,
} from "../reports/snapshot";
import { commitChange } from "../store";
import type { Add, Owner } from "../types";

const owner: Owner = { project: "worktree:example:main", sessionId: "parent" };
const add: Add = { op: "add", operationId: "private-operation", goal: "Ship", doneWhen: "Verified", next: "Test" };
const cause = { eventId: "request", ready: false };
const overview = { kind: "overview", text: "Testing", unresolvedReviewCount: 2 } as const;

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "snapshot-"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id, parent_session_id, started_at, origin_machine) VALUES
    ('parent', NULL, 1, 'local'), ('other', NULL, 1, 'local'), ('child', 'parent', 1, 'local')`);
  installLedgerSchema(db);
  installLedgerSnapshotSchema(db);
  const live = { run: "run", count: 2, version: 0 };
  const ports: SnapshotPorts = {
    isCurrentRun: (who, request, run) => who.sessionId === owner.sessionId && run === live.run &&
      !!db.prepare("SELECT 1 FROM ledger_pending WHERE session_id=? AND group_id=?").get(who.sessionId, request),
    previous: () => live.version ? { version: live.version, coveredRevision: 1 } : null,
    previousRow: (_, who, version, index, offset) => index === 0 && who.sessionId === owner.sessionId && version === 1
      ? { text: "Earlier report".slice(offset), moreText: false } : null,
    unresolved: () => live.count,
  };
  return { db, live, ports };
}

function seeded() {
  const f = fixture();
  const work = commitChange(f.db, owner, add);
  const request = requestReport(f.db, owner, cause);
  const snapshot = leaseSnapshot(f.db, owner, request, f.live.run, f.ports);
  return { ...f, work, request, snapshot };
}

function expired(snapshot: Snapshot) {
  const reply = readSnapshotPage(snapshot);
  expect(reply.isError).toBe(true);
  expect(reply.details.rows).toEqual([]);
  expect(() => submitDraft(snapshot, overview)).toThrow();
}

it("coalesces requests without hiding urgency or reviving a published event", () => {
  const { db, request, snapshot, ports } = seeded();
  expect(requestReport(db, owner, cause)).toBe(request);
  expect(readSnapshotPage(snapshot).isError).toBeFalsy();
  expect(requestReport(db, owner, { eventId: "decision", ready: true })).toBe(request);
  expired(snapshot);
  expect(requestReport(db, owner, { eventId: "progress", ready: false })).toBe(request);
  expect(db.prepare("SELECT group_id, urgent, requested_revision FROM ledger_pending").all())
    .toEqual([{ group_id: request, urgent: 1, requested_revision: 1 }]);
  const latest = leaseSnapshot(db, owner, request, "run", ports);
  db.exec("DELETE FROM ledger_pending");
  expired(latest);
  expect(requestReport(db, owner, cause)).toBe(request);
  expect(db.prepare("SELECT * FROM ledger_pending").all()).toEqual([]);
  expect(requestReport(db, owner, { ...cause, eventId: "again" })).not.toBe(request);
});

it("rolls back a first explicit request with its caller and supports owners without work", () => {
  const { db, ports } = fixture();
  expect(() => db.transaction(() => {
    requestReport(db, owner, cause);
    throw new Error("abort");
  })()).toThrow("abort");
  expect(db.prepare("SELECT * FROM ledger_pending").all()).toEqual([]);
  const request = requestReport(db, owner, cause);
  const snapshot = leaseSnapshot(db, owner, request, "run", ports);
  expect(readSnapshotPage(snapshot).details.rows[0].info?.unresolvedReviewCount).toBe(2);
  expect(commitChange(db, owner, add).displayNumber).toBe(1);
  expired(snapshot);
});

it("denies unverified owners, runs and requests, including after cancellation or replacement", () => {
  const { db, ports, live, snapshot, request } = seeded();
  for (const wrong of [{ ...owner, project: "wrong" }, { ...owner, sessionId: "child" }]) {
    expect(() => requestReport(db, wrong, cause)).toThrow();
  }
  const other = { ...owner, sessionId: "other" };
  const theirs = requestReport(db, other, cause);
  expect(() => leaseSnapshot(db, owner, theirs, "run", ports)).toThrow();
  expect(() => leaseSnapshot(db, owner, request, "unknown", ports)).toThrow();
  live.run = "second";
  expired(snapshot);
  const second = leaseSnapshot(db, owner, request, live.run, ports);
  cancelSnapshot(snapshot);
  expect(readSnapshotPage(second).isError).toBeFalsy();
  cancelSnapshot(second);
  expired(second);
  expect(db.prepare("SELECT group_id FROM ledger_pending WHERE session_id='parent'").get()).toEqual({ group_id: request });
});

it("does not write when an old report tries to cancel after its run is retired", () => {
  const { db, live, snapshot } = seeded();
  const before = db.prepare("SELECT total_changes()").pluck().get();
  live.run = "replacement";
  cancelSnapshot(snapshot);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
  expect(db.prepare("SELECT lease_id FROM ledger_pending WHERE session_id='parent'").pluck().get()).toBe(snapshot.leaseId);
});

it("keeps a lease across unrelated home changes but expires a retired run", () => {
  const { db, live, snapshot } = seeded();
  db.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO roam_sessions(session_id, epoch, state) VALUES ('parent', 2, 'active')`);
  expect(readSnapshotPage(snapshot).isError).toBeFalsy();
  expect(db.prepare("SELECT home FROM ledger_snapshot_leases WHERE lease_id=?").pluck().get(snapshot.leaseId)).toBe("null");
  db.exec("UPDATE roam_sessions SET state='frozen'");
  expect(readSnapshotPage(snapshot).isError).toBeFalsy();
  live.run = "replacement";
  expired(snapshot);
});

it.each(["count", "publication", "change", "revision", "lease"])("rejects a stale %s on both paths", change => {
  const { db, work, live, snapshot } = seeded();
  submitDraft(snapshot, overview);
  expect(db.raw.inTransaction).toBe(false);
  switch (change) {
    case "count": live.count = 0; break;
    case "publication": live.version++; break;
    case "change": commitChange(db, owner, { op: "update", id: work.id, expectedRevision: 1,
      operationId: "edit", reason: "New build", next: "Retry" }); break;
    case "revision": db.exec("UPDATE ledger_owners SET revision=revision+1"); break;
    case "lease": db.exec("UPDATE ledger_pending SET lease_id='replacement'"); break;
  }
  expired(snapshot);
});

it("pages only approved facts and prior text without losing escaped Unicode or accepting another lease's cursor", () => {
  const { db, live, ports } = fixture();
  live.version = 1;
  const goal = '𝄞"\\'.repeat(3000);
  const work = commitChange(db, owner, { ...add, goal, steps: ["Test both"],
    references: [{ kind: "test", label: "Result", destination: "https://example.org" }] });
  commitChange(db, { ...owner, sessionId: "other" }, { ...add, goal: "Unrelated" });
  const request = requestReport(db, owner, cause);
  const snapshot = leaseSnapshot(db, owner, request, "run", ports);
  let page = readSnapshotPage(snapshot);
  const firstCursor = page.details.cursor!;
  expect(firstCursor).toBeTruthy();
  expect(readSnapshotPage(snapshot, firstCursor + "!").isError).toBe(true);
  const rows = new Map<string, string>();
  for (let i = 0; i < 100; i++) {
    expect(page.isError).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
    expect(page.details.rows.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(page)).not.toMatch(/private-operation|Unrelated|�/);
    for (const row of page.details.rows) rows.set(row.id, (rows.get(row.id) ?? "") + row.text);
    if (!page.details.cursor) break;
    page = readSnapshotPage(snapshot, page.details.cursor);
  }
  expect(page.details.cursor).toBeUndefined();
  expect(JSON.parse(rows.get(work.id)!)).toMatchObject({ goal, revision: 1, next: "Test" });
  expect([...rows.values()].join(" ")).toMatch(/Test both/);
  expect([...rows.values()].join(" ")).toContain("https://example.org");
  expect([...rows.values()]).toContain("Earlier report");
  const fresh = leaseSnapshot(db, owner, request, "run", ports);
  expect(readSnapshotPage(fresh, firstCursor).isError).toBe(true);
  expired(snapshot);
});

it("stores bounded, replayable draft parts only for matching work and evidence", () => {
  const { db, work, snapshot } = seeded();
  const part = { kind: "section", id: work.id, sourceRevision: 1, text: "Started", referenceIds: [] } as const;
  for (const invalid of [{ ...part, text: "𝄞".repeat(2048) }, { ...part, text: " " },
    { ...part, id: "foreign" }, { ...part, sourceRevision: 2 }, { ...part, referenceIds: ["unknown"] }]) {
    expect(() => submitDraft(snapshot, invalid)).toThrow();
  }
  expect(submitDraft(snapshot, part)).toEqual({ accepted: true, id: work.id });
  expect(submitDraft(snapshot, part)).toEqual({ accepted: true, id: work.id });
  expect(() => submitDraft(snapshot, { ...part, text: "Different" })).toThrow();
  submitDraft(snapshot, overview);
  expect(db.prepare("SELECT count(*) AS n FROM ledger_draft_parts").get()).toEqual({ n: 2 });
  cancelSnapshot(snapshot);
  expect(db.prepare("SELECT count(*) AS n FROM ledger_draft_parts").get()).toEqual({ n: 0 });
});

it("makes counts and evidence associations visible in reporter text and accepts a matching link", () => {
  const { db, ports } = fixture();
  const work = commitChange(db, owner, { ...add,
    references: [{ label: "Result", kind: "test", destination: "https://example.org" }] });
  const snapshot = leaseSnapshot(db, owner, requestReport(db, owner, cause), "run", ports);
  const page = readSnapshotPage(snapshot);
  const link = page.details.rows.find(row => row.info?.kind === "reference")!;
  expect(page.content[0].text).toContain('"unresolvedReviewCount":2');
  expect(JSON.parse(link.text)).toMatchObject({ workId: work.id, label: "Result" });
  expect(submitDraft(snapshot, { kind: "section", id: work.id, sourceRevision: 1, text: "Tested",
    referenceIds: [link.id] })).toEqual({ accepted: true, id: work.id });
});

it("rejects nonnumeric source revisions and extra tool fields before storing a part", () => {
  const { snapshot, work } = seeded();
  for (const invalid of [{ kind: "paused", id: work.id, sourceRevision: "1" }, { ...overview, state: "delivered" }]) {
    expect(() => submitDraft(snapshot, invalid as unknown as DraftPart)).toThrow();
  }
  expect(submitDraft(snapshot, overview)).toEqual({ accepted: true, id: "overview" });
  expect(submitDraft(snapshot, { text: overview.text, unresolvedReviewCount: 2, kind: "overview" }))
    .toEqual({ accepted: true, id: "overview" });
});

it("preserves the existing lease on failed replacement and verifies publication against the target parent", () => {
  const { db, snapshot, ports, request } = seeded();
  submitDraft(snapshot, overview);
  expect(() => leaseSnapshot(db, owner, request, "run", { ...ports, unresolved: () => -1 })).toThrow();
  expect(() => assertSnapshotCurrent(db, owner, snapshot)).toThrow();
  db.transaction(() => {
    assertSnapshotCurrent(db, owner, snapshot);
    expect(() => assertSnapshotCurrent(db, { ...owner, sessionId: "other" }, snapshot)).toThrow();
    expect(db.prepare("SELECT count(*) AS n FROM ledger_draft_parts WHERE lease_id=?").get(snapshot.leaseId))
      .toEqual({ n: 1 });
  })();
});

it("continues across multiple work rows and fragmented previous sections", () => {
  const { db, ports, live } = fixture();
  live.version = 1;
  const ids = Array.from({ length: 7 }, (_, i) => commitChange(db, owner,
    { ...add, goal: `Goal ${i}`, operationId: `add-${i}` }).id);
  const snapshot = leaseSnapshot(db, owner, requestReport(db, owner, cause), "run", {
    ...ports,
    previousRow: (_, _who, _version, index, offset) => index >= 7 ? null :
      { text: offset ? "part two" : `Report ${index} `, moreText: !offset },
  });
  const works: string[] = [];
  const previous: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = readSnapshotPage(snapshot, cursor);
    expect(page.isError).toBeFalsy();
    for (const row of page.details.rows) {
      if (row.info?.kind === "work") works.push(row.id);
      if (row.id.startsWith("previous:")) previous.push(row.text);
    }
    cursor = page.details.cursor;
    if (!cursor) break;
  }
  expect(cursor).toBeUndefined();
  expect(works).toEqual(ids.sort());
  expect(previous).toEqual(ids.flatMap((_, i) => [`Report ${i} `, "part two"]));
});
