import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { installLedgerPublicationSchema, installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { LEDGER_CORE_SQL } from "../../../db-core/src/ledger-schema";
import { readPage } from "../query";
import { readReportHistory } from "../reports/history";
import { commitChange } from "../store";
import type { Owner } from "../types";

// Lane 2 owns the readiness proof. This fixture supplies only that port;
// joined tests must exercise the real proof and release records.
vi.mock("@spider/db-core/roam/upgrade-state", async importOriginal => ({
  ...await importOriginal<typeof import("@spider/db-core/roam/upgrade-state")>(),
  assertLedgerReady(db: Db, project: string, session: string) {
    const row = db.prepare("SELECT ready FROM fixture_readiness WHERE project=? AND session=?").get(project, session) as { ready: number } | undefined;
    if (!row?.ready) throw new Error("Ledger upgrade held");
  },
}));

const project = "worktree:fixture:main";
const owner = (sessionId: string): Owner => ({ project, sessionId, home: "native" });
const reader = (sessionId: string) => ({ kind: "human" as const, project, sessionId, readerId: sessionId, indexRevision: 1 });
const add = { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified", next: "Check" } as const;

function fixture(existing: boolean | "partial" = false): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "upgrade-access-"));
  let db: Db | undefined;
  onTestFinished(() => { try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  db = openDb(join(root, "project.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(project);
  db.exec("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('held',1,'local'),('healthy',1,'local')");
  if (existing) {
    db.exec(LEDGER_CORE_SQL);
    if (existing === "partial") db.exec("DROP TABLE ledger_work");
  }
  installLedgerSchema(db);
  installLedgerPublicationSchema(db);
  db.exec("CREATE TABLE fixture_readiness(project TEXT, session TEXT, ready INTEGER)");
  return db;
}

it("holds an unreleased home and an empty replica without blocking a released sibling", () => {
  const db = fixture();
  // A stamped file must use the readiness port, not standalone opt-in.
  db.exec("PRAGMA user_version=15; INSERT INTO fixture_readiness VALUES ('worktree:fixture:main','healthy',1)");
  expect(() => commitChange(db, owner("held"), add)).toThrow(/held/i);
  expect(readPage(db, reader("held"), { op: "list" })).toEqual({ error: "Ledger access unavailable." });
  expect(readReportHistory(db, reader("held"))).toEqual({ error: "Report access unavailable." });
  const created = commitChange(db, owner("healthy"), add);
  expect(created.displayNumber).toBe(1);
  expect(readPage(db, reader("healthy"), { op: "list" })).toMatchObject({ rows: [{ text: "Ship" }] });
});

it("only grants standalone access when the ledger was first created there", () => {
  const fresh = fixture();
  expect(commitChange(fresh, owner("held"), add).displayNumber).toBe(1);
  const existing = fixture(true);
  expect(() => commitChange(existing, owner("held"), add)).toThrow(/held/i);
  expect(existing.prepare("SELECT * FROM ledger_work").all()).toEqual([]);
  const partial = fixture("partial");
  expect(() => commitChange(partial, owner("held"), add)).toThrow(/held/i);
  expect(partial.prepare("SELECT * FROM ledger_work").all()).toEqual([]);
});
