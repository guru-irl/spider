import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrate, openDb, resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { makeLedger, commitPreparedAdd, prepareAdd, commitChange, readWork } from "@spider/ledger";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { installHome } from "./fixtures/ledger-upgrade";

const machineId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const add = { op: "add", operationId: "create", goal: "Ship", doneWhen: "Verified", next: "Check" } as const;

function fixture() {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "authority-")));
  const handles: Db[] = [];
  onTestFinished(() => {
    vi.unstubAllEnvs();
    try { for (const db of handles.reverse()) if (db.raw.open) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const open = (file: string) => {
    const db = openDb(file);
    handles.push(db);
    return db;
  };
  const globalDb = open(join(root, "catalog.db"));
  migrate(globalDb, "global", { machineId, globalRoot: root });
  const cwd = join(root, "selected");
  mkdirSync(cwd);
  const project = resolveProjectReadOnlyIn(globalDb, cwd, "parent");
  expect(project.projectKey).toBe(cwd);
  const db = open(project.dbPath);
  migrate(db, "worktree", { machineId, globalRoot: root });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machineId);
  const ctx = { cwd, sessionManager: { getSessionId: () => "parent" } };
  const host: LedgerHostSession = { kind: "parent", ctx, db, project };
  let live: LedgerHostSession | undefined = host;
  const current = createLedgerAuthority(() => live);
  return { root, cwd, host, db, globalDb, current, open, setLive(value: LedgerHostSession | undefined) { live = value; } };
}

it("lets a plain parent use its own work in a captured project without enrollment", () => {
  const { db, globalDb, host, cwd, current } = fixture();
  installHome(db, globalDb, cwd);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new-parent',1,?)").run(machineId);
  host.ctx.sessionManager.getSessionId = () => "new-parent";
  const before = db.prepare("SELECT count(*) FROM roam_ledger_upgrade").pluck().get();
  const grant = current();
  expect(grant).toBeDefined();
  expect(db.prepare("SELECT count(*) FROM roam_ledger_upgrade").pluck().get()).toBe(before);
  const receipt = commitChange(db, grant!.owner, { ...add, goal: "own work" });
  expect(readWork(db, grant!.owner, receipt.id).goal).toBe("own work");
  expect(() => readWork(db, { ...grant!.owner, sessionId: "parent" }, receipt.id)).toThrow(/not found/i);
  const edit = { op: "record", operationId: "edit", id: receipt.id, expectedRevision: 1, checkpoint: "started" } as const;
  const edited = commitChange(db, grant!.owner, edit);
  expect(edited.revision).toBe(2);
  expect(commitChange(db, grant!.owner, edit)).toEqual(edited);
  expect(() => commitChange(db, grant!.owner, { ...edit, operationId: "stale" })).toThrow(/revision 2/i);
});

it("keeps existing work in the file's native namespace after a registration changes", () => {
  const { db, current, cwd, host } = fixture();
  const stale = join(cwd, ".git");
  const old = { project: stale, sessionId: "parent" };
  const receipt = commitChange(db, old, { ...add, goal: "local work" });
  const grant = current();
  expect(grant).toBeDefined();
  expect(grant!.owner.project).toBe(stale);
  expect(readWork(db, grant!.owner, receipt.id).goal).toBe("local work");
  commitChange(db, grant!.owner, { op: "record", operationId: "edit", id: receipt.id,
    expectedRevision: 1, checkpoint: "started" });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('second',1,?)").run(machineId);
  host.ctx.sessionManager.getSessionId = () => "second";
  const second = current()!;
  commitChange(db, second.owner, { ...add, operationId: "second", goal: "second work" });
  expect(db.prepare("SELECT DISTINCT project FROM ledger_owners").pluck().all()).toEqual([stale]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("uses the selected file and rejects absent, child and mismatched sessions", () => {
  const { host, db, current, setLive } = fixture();
  const grant = current()!;
  expect(grant.owner).toEqual({ sessionId: "parent", project: host.project.projectKey });
  setLive(undefined);
  expect(current()).toBeUndefined();
  expect(grant.assertCanWrite).toThrow();
  setLive(host);
  host.kind = "worker";
  expect(current()).toBeUndefined();
  host.kind = "parent";
  host.ctx.sessionManager.getSessionId = () => "missing";
  expect(current()).toBeUndefined();
  host.ctx.sessionManager.getSessionId = () => "parent";
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  expect(current()).toBeUndefined();
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  db.exec("UPDATE sessions SET parent_session_id='other' WHERE id='parent'");
  expect(current()).toBeUndefined();
  db.exec("UPDATE sessions SET parent_session_id=NULL WHERE id='parent'");
  expect(current()).toBeDefined();
  host.project = { ...host.project, dbPath: join(host.ctx.cwd, "other.db") };
  expect(current()).toBeUndefined();
});

it("revokes a reviewed add on session switch even if the session returns", async () => {
  const { host, db, current } = fixture();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(machineId);
  const old = current()!;
  const prepared = await prepareAdd(db, old.owner, add, { assertCanWrite: old.assertCanWrite, skipReason: "reviewer disabled" });
  host.ctx.sessionManager.getSessionId = () => "other";
  expect(current()?.owner.sessionId).toBe("other");
  host.ctx.sessionManager.getSessionId = () => "parent";
  expect(current()?.owner.sessionId).toBe("parent");
  expect(() => commitPreparedAdd(db, old.owner, prepared)).toThrow(/authority/i);
  expect(db.prepare("SELECT * FROM ledger_operations").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM ledger_work").all()).toEqual([]);
});

it("does not revoke a grant when unrelated home or proof records change", async () => {
  const { db, globalDb, cwd, current } = fixture();
  installHome(db, globalDb, cwd);
  const grant = current()!;
  const prepared = await prepareAdd(db, grant.owner, add, { assertCanWrite: grant.assertCanWrite, skipReason: "reviewer disabled" });
  globalDb.exec("UPDATE session_homes SET state='stopped'");
  db.prepare("UPDATE roam_ledger_upgrade SET proof='{}' WHERE k=?").run('["store"]');
  expect(grant.assertCanWrite).not.toThrow();
  const receipt = commitPreparedAdd(db, grant.owner, prepared);
  expect(readWork(db, grant.owner, receipt.id).goal).toBe("Ship");
});

it("invalidates an old grant and cursor on activation replacement", async () => {
  const { db, host, current, setLive } = fixture();
  const grant = current()!;
  commitChange(db, grant.owner, add);
  commitChange(db, grant.owner, { ...add, goal: "Second", operationId: "second" });
  const first = await makeLedger(grant).execute({ op: "list", limit: 1 });
  expect(first.details.cursor).toBeTruthy();
  setLive(undefined);
  expect(current()).toBeUndefined();
  setLive({ ...host, ctx: { ...host.ctx } });
  const fresh = current()!;
  expect(grant.assertCanWrite).toThrow();
  const next = await makeLedger(fresh).execute({ op: "list", limit: 1, cursor: first.details.cursor });
  expect(next.isError).toBe(true);
});

it("rejects a replaced file and a different database handle", () => {
  const { db, host, current, open } = fixture();
  const grant = current()!;
  const path = db.raw.name, moved = `${path}.saved`;
  renameSync(path, moved);
  try { expect(grant.assertCanWrite).toThrow(); }
  finally { renameSync(moved, path); }
  const fresh = current()!;
  const second = open(path);
  host.db = second;
  expect(fresh.assertCanWrite).toThrow();
  expect(current()?.db).toBe(second);
});
