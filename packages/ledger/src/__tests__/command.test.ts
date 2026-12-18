import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installLedgerReviewSchema, installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitChange, makeLedgerCommand, type Owner } from "@spider/ledger";

const owner: Owner = { project: "example", sessionId: "parent", home: "native" };
const other = { ...owner, sessionId: "other" };
const reader = { kind: "parent", owner, indexRevision: 1 } as const;

function fixture() {
  const root = mkdtempSync(scratchDbPath("ledger-command"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES
    ('parent',NULL,1,'local'), ('other',NULL,1,'local'), ('worker','parent',1,'local')`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  return db;
}

function event(db: Db, who: Owner, goal: string, destination: string) {
  const { id } = commitChange(db, who, { op: "add", operationId: goal, goal, doneWhen: "Verified", next: "Inspect",
    references: [{ kind: "issue", label: "Source", destination }] });
  const eventId = db.prepare("SELECT id FROM ledger_events WHERE work_id=?").pluck().get(id) as string;
  return [id, eventId] as const;
}

it("reads immutable links only within the parent scope and omits private destinations", () => {
  const db = fixture();
  const url = "https://example.org/check";
  const original = event(db, owner, "First", url);
  const foreign = event(db, other, "Other", url);
  const local = event(db, owner, "Local", original[0]);
  const hidden = [foreign, event(db, owner, "Foreign", foreign[0]), event(db, owner, "File", "/private/archive"),
    event(db, owner, "Private", "https://person@example.org/private")];
  db.prepare("UPDATE ledger_references SET destination='/private/changed' WHERE work_id=?").run(original[0]);
  const changes = db.prepare("SELECT total_changes()").pluck();
  const before = changes.get();
  const { historyLink } = makeLedgerCommand({ db, reader });
  expect(historyLink(...original)).toEqual({ reference: url });
  expect(historyLink(...local)).toEqual({ reference: "Work L1", targetId: original[0] });
  expect(historyLink(local[0], original[1])).toBeUndefined();
  for (const pair of hidden) expect(historyLink(...pair)).toBeUndefined();
  expect(changes.get()).toBe(before);
});

it("rejects non-parent readers, foreign homes and a revoked parent even after binding", () => {
  const db = fixture();
  const link = event(db, owner, "First", "https://example.org/check");
  for (const kind of ["worker", "reporter"] as const) expect(() => makeLedgerCommand({ db, reader: { kind } })).toThrow();
  expect(() => makeLedgerCommand({ db, reader: { kind: "human", project: owner.project, sessionId: owner.sessionId,
    readerId: "human:parent", indexRevision: 1 } })).toThrow();
  for (const invalid of [{ ...owner, project: "foreign" }, { ...owner, sessionId: "worker" }]) {
    expect(() => makeLedgerCommand({ db, reader: { ...reader, owner: invalid } })).toThrow();
  }
  const mutable = { ...owner };
  const command = makeLedgerCommand({ db, reader: { ...reader, owner: mutable } });
  mutable.sessionId = other.sessionId;
  expect(command.historyLink(...link)).toEqual({ reference: "https://example.org/check" });
  db.exec("UPDATE sessions SET origin_machine='away' WHERE id='parent'");
  expect(() => makeLedgerCommand({ db, reader })).toThrow();
  expect(() => command.historyLink(...link)).toThrow();
});
