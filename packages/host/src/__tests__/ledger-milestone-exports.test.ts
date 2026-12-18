import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { GLOBAL_SCHEMA, installLedgerReviewSchema, installLedgerSchema, openDb, resolveProjectReadOnlyIn, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import {
  bindReportMilestones, commitPreparedAdd, makeLedger, prepareAdd,
  type AddReviewOptions, type LedgerWrites,
} from "@spider/ledger";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";

// The project fixture is not a Git worktree. Keep discovery in process.
vi.mock("../../../db-core/src/native-paths", async importOriginal => ({
  ...await importOriginal<typeof import("../../../db-core/src/native-paths")>(),
  discoverGit: (cwd: string) => ({ root: cwd }),
  gitCommonDir: () => undefined,
}));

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

it("delivers milestones from a real host grant through the workspace entry point", async () => {
  const root = realpathSync(mkdtempSync(scratchDbPath("ledger-exports-grant")));
  const handles: Db[] = [];
  onTestFinished(() => {
    try { for (const db of handles.reverse()) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const open = (file: string) => {
    const db = openDb(file);
    handles.push(db);
    return db;
  };
  const globalDb = open(join(root, "catalog.db"));
  globalDb.exec(GLOBAL_SCHEMA);
  addRoamSchema(globalDb, "global", "local");
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const selected = resolveProjectReadOnlyIn(globalDb, cwd, "parent");
  expect(selected.projectKey).toBe(cwd);
  expect(selected.dbPath).toBe(join(cwd, ".spider", "project.db"));
  const db = open(selected.dbPath);
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  db.exec("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'local')");
  const host: LedgerHostSession = { kind: "parent", ctx: { cwd, sessionManager: { getSessionId: () => "parent" } },
    db, globalDb, admission: { kind: "ordinary", home: null, blockers: [] } };
  const resolveGrant = createLedgerAuthority(() => host);
  const grant = resolveGrant();
  expect(grant).toBeDefined();
  if (!grant) throw new Error("host grant unavailable");
  const events: Array<{ kind: string; eventId: string }> = [];
  const unbind = bindReportMilestones(grant.db, grant.owner, event => events.push(event));
  onTestFinished(unbind);
  const actions = makeLedger({ db: grant.db, reader: grant.reader, writes: makeWrites(grant.assertCanWrite) });

  expect((await actions.execute(add)).isError).toBeUndefined();
  expect(events).toEqual([{ kind: "started", eventId: "parent:add" }]);
  expect(db.prepare("SELECT requested_revision FROM ledger_pending").get()).toEqual({ requested_revision: 1 });
  host.kind = "worker";
  expect((await actions.execute({ ...add, operationId: "denied", goal: "Denied" })).isError).toBe(true);
  expect(events).toHaveLength(1);
  expect(db.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(1);
  host.kind = "parent";
  unbind();
  const renewed = resolveGrant();
  expect(renewed).toBeDefined();
  if (!renewed) throw new Error("host grant unavailable");
  const renewedActions = makeLedger({ db: renewed.db, reader: renewed.reader, writes: makeWrites(renewed.assertCanWrite) });
  expect((await renewedActions.execute({ ...add, operationId: "second", goal: "Ship another" })).isError).toBeUndefined();
  expect(events).toHaveLength(1);
  expect(db.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(2);
});
