import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  installLedgerPublicationSchema, installLedgerReviewSchema, installLedgerSchema,
  installLedgerSnapshotSchema, openDb, WORKTREE_SCHEMA, type Db,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import {
  bindAssignment, commitChange, commitPreparedAdd, fitReply, leaseSnapshot, makeLedger,
  parseLedger, prepareAdd, previous, previousRow, publishReport,
  readAssignment, readReport, readWork, requestReport,
  searchLedger, submitDraft, unresolved, type AddReviewOptions, type LedgerWrites, type Owner,
} from "@spider/ledger";

const owner: Owner = { project: "example", sessionId: "parent", home: "native" };
const reader = { kind: "parent", owner, indexRevision: 1 } as const;
const add = { op: "add", operationId: "add", goal: "Ship widgets", doneWhen: "Verified", next: "Inspect" } as const;
function makeWrites(assertCanWrite: () => void): LedgerWrites {
  const options: AddReviewOptions = { skipReason: "reviewer disabled", assertCanWrite };
  return {
    async reviewedAdd(db, grant, input) {
      return commitPreparedAdd(db, grant, await prepareAdd(db, grant, input, options));
    },
    assertCanWrite,
  };
}

function fixture(): Db {
  const root = mkdtempSync(scratchDbPath("ledger-exports"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "test.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'local'),('other',1,'local');
    INSERT INTO runs(id,session_id,agent,name,status,origin_machine)
      VALUES ('run','parent','worker','Verifier','queued','local')`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  return db;
}

it("creates and searches owned work through the workspace entry point", async () => {
  const db = fixture();
  const grant = { active: true };
  const assertCanWrite = () => { if (!grant.active) throw new Error("grant revoked"); };
  const actions = makeLedger({ db, reader, writes: makeWrites(assertCanWrite) });
  const created = await actions.execute({ ...add, steps: ["Verify release"] });
  expect(created.isError).toBeUndefined();
  const id = created.details.rows[0].id;
  expect(readWork(db, owner, id)).toMatchObject({ goal: "Ship widgets", state: "next" });
  expect(fitReply(searchLedger(db, reader, { query: "widgets", kind: "ledger" })).details.rows)
    .toContainEqual(expect.objectContaining({ info: expect.objectContaining({ workId: id }) }));
  const foreign = { kind: "parent", owner: { ...owner, sessionId: "other" }, indexRevision: 1 } as const;
  expect(fitReply(searchLedger(db, foreign, { query: "widgets", kind: "ledger" })).details.rows).toEqual([]);
});

it("rejects a denied or revoked host grant without committing work", async () => {
  const db = fixture();
  let granted = false;
  const assertCanWrite = () => { if (!granted) throw new Error("grant revoked"); };
  const actions = makeLedger({ db, reader, writes: makeWrites(assertCanWrite) });
  const count = () => db.prepare("SELECT count(*) FROM ledger_work").pluck().get();
  const operations = () => db.prepare("SELECT count(*) FROM ledger_operations").pluck().get();

  expect((await actions.execute(add)).isError).toBe(true);
  expect(count()).toBe(0);
  expect(operations()).toBe(0);
  granted = true;
  const pending = actions.execute(add);
  granted = false;
  expect((await pending).isError).toBe(true);
  expect(count()).toBe(0);
  expect(operations()).toBe(0);
  granted = true;
  expect((await actions.execute(add)).isError).toBeUndefined();
  expect(count()).toBe(1);
  expect(operations()).toBe(1);
});

it("parses a validated host call and rejects an invalid work request", () => {
  expect(parseLedger({ action: "ledger", op: "add", goal: "Publish", doneWhen: "Checked", next: "Inspect" }, "call"))
    .toMatchObject({ op: "add", operationId: "tool:call", goal: "Publish" });
  expect(() => parseLedger({ action: "ledger", op: "view" }, "call")).toThrow();
});

it("binds a queued worker to the required step through the public functions", () => {
  const db = fixture();
  const work = commitChange(db, owner, { ...add, steps: ["Verify release"] });
  const step = readWork(db, owner, work.id).steps[0];
  const assigned = bindAssignment(db, owner, { runId: "run", stageId: "single",
    target: { id: work.id, stepId: step.id, expectedRevision: work.revision } });
  expect(readAssignment(db, owner, "run")).toEqual(assigned);
  expect(assigned).toMatchObject({ workId: work.id, stepId: step.id, workerName: "Verifier" });
});

it("publishes and reads a report using public snapshot and history functions", () => {
  const db = fixture();
  const work = commitChange(db, owner, add);
  const request = requestReport(db, owner, { eventId: "milestone", ready: true });
  const ports = { previous, previousRow, unresolved, isCurrentRun: () => true };
  const snapshot = leaseSnapshot(db, owner, request, "reporter", ports);
  submitDraft(snapshot, { kind: "overview", text: "Release underway", unresolvedReviewCount: 0 });
  submitDraft(snapshot, { kind: "section", id: work.id, sourceRevision: work.revision,
    text: "Inspect the release", referenceIds: [] });
  const publication = publishReport(db, owner, { snapshot });
  const rows = fitReply(readReport(db, reader, publication.version)).details.rows;
  expect(publication.version).toBe(1);
  expect(JSON.parse(rows[1].text)).toMatchObject({ id: work.id, goal: "Ship widgets", nextAction: "Inspect" });
});
