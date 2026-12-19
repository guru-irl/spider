import { installHome } from "./fixtures/ledger-upgrade";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { bindSession, migrate, openDb, resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { readBinding } from "@spider/db-core/roam/upgrade-state";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { scratchDbPath } from "@spider/db-core/testutil";
import { makeLedger, commitPreparedAdd, prepareAdd, commitChange } from "@spider/ledger";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";

const machineId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const project = "worktree:example:main";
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
  const selected = resolveProjectReadOnlyIn(globalDb, cwd, "parent");
  expect(selected.projectKey).toBe(cwd);
  const db = open(selected.dbPath);
  migrate(db, "worktree", { machineId, globalRoot: root });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machineId);
  const ctx = { cwd, sessionManager: { getSessionId: () => "parent" } };
  const host: LedgerHostSession = { kind: "parent", ctx, db, globalDb,
    admission: { kind: "ordinary", home: null, blockers: [] } };
  const current = createLedgerAuthority(() => host);
  function register() {
    db.prepare("UPDATE roam_meta SET store_key=?").run(project);
    globalDb.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('example','main',?)").run(cwd);
  }
  function participate() {
    register();
    const home = { sessionId: "parent", machineId, epoch: 2, updatedAt: 1, moveId: null, state: "running", destination: null };
    host.admission.home = home;
    globalDb.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state)
      VALUES ('parent',?,2,1,'running')`).run(machineId);
    db.exec("UPDATE roam_meta SET capture_enabled=1");
    db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',2,'active')");
    return home;
  }
  return { root, cwd, host, db, globalDb, current, register, participate, open };
}

it("refuses a prepared add if its upgrade generation changes before commit", async () => {
  const { db, globalDb, current, cwd, host } = fixture();
  const home = installHome(db, globalDb, cwd);
  host.admission.home = home.admission;
  expect(current()).toBeUndefined();
  home.release();
  expect(current()).toBeDefined();
  const grant = current()!;
  const prepared = await prepareAdd(db, grant.owner, add, { assertCanWrite: grant.assertCanWrite, skipReason: "reviewer disabled" });
  globalDb.prepare(`UPDATE roam_ledger_upgrade SET proof=json_set(proof,'$.binding.generation',?) WHERE k=?`)
    .run("b".repeat(64), '["store"]');
  expect(() => commitPreparedAdd(db, grant.owner, prepared)).toThrow(/authority/i);
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
});

it("retires a prepared grant even if both stores now agree on a different generation", async () => {
  const { db, globalDb, current, cwd, host } = fixture();
  const home = installHome(db, globalDb, cwd);
  host.admission.home = home.admission;
  home.release();
  const grant = current()!;
  const prepared = await prepareAdd(db, grant.owner, add, { assertCanWrite: grant.assertCanWrite, skipReason: "reviewer disabled" });
  const old = readBinding(db)!.generation;
  for (const store of [globalDb, db]) {
    store.prepare("UPDATE roam_ledger_upgrade SET proof=replace(proof,?,?)").run(old, "c".repeat(64));
  }
  expect(current()?.owner).toEqual(grant.owner);
  expect(() => commitPreparedAdd(db, grant.owner, prepared)).toThrow(/authority/i);
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
});

it("does not turn a verified replica receipt into a parent grant", () => {
  const { db, globalDb, current, cwd, host } = fixture();
  const home = installHome(db, globalDb, cwd);
  home.release();
  host.admission.home = home.admission;
  expect(current()?.owner.project).toBe(home.key);
  host.ctx.sessionManager.getSessionId = () => "sibling";
  host.admission.home = null;
  expect(current()).toBeUndefined();
  home.verifySibling();
  expect(current()).toBeUndefined();
});

it("does not grant a held child through native fallback", () => {
  const { db, current } = fixture();
  db.exec("UPDATE sessions SET parent_session_id='other' WHERE id='parent'");
  expect(current()).toBeUndefined();
  db.exec("UPDATE sessions SET parent_session_id=NULL WHERE id='parent'");
  expect(current()?.owner.home).toBe("native");
});

it("uses the selected native project before registration and never creates a new binding or store", () => {
  const { root, cwd, host, db, globalDb, current } = fixture();
  const other = join(root, "other");
  mkdirSync(other);
  const grant = current()!;
  expect(grant.db).toBe(db);
  expect(grant.owner).toEqual({ sessionId: "parent", project: cwd, home: "native" });
  expect(globalDb.prepare("SELECT * FROM session_bindings").all()).toEqual([]);
  host.ctx.cwd = other;
  expect(current()).toBeUndefined();
  bindSession(globalDb, "parent", cwd);
  expect(current()?.owner).toEqual(grant.owner);
  bindSession(globalDb, "parent", other);
  expect(grant.assertCanWrite).toThrow();
  expect(readdirSync(other)).toEqual([]);
});

it("requires a live top-level parent even when the selected database contains its session", () => {
  const { host, current, db } = fixture();
  expect(createLedgerAuthority(() => undefined)()).toBeUndefined();
  host.admission.kind = "control-only";
  expect(current()).toBeUndefined();
  host.admission.kind = "ordinary";
  host.ctx.sessionManager.getSessionId = () => "missing";
  expect(current()).toBeUndefined();
  host.ctx.sessionManager.getSessionId = () => "parent";
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  expect(current()).toBeUndefined();
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  expect(current()).toBeDefined();
  db.exec("UPDATE sessions SET parent_session_id='another'");
  expect(current()).toBeUndefined();
});

it("requires a bound worktree and agreement between admission, canonical home and active local epoch", () => {
  const { participate, host, db, globalDb, current } = fixture();
  const home = participate();
  const grant = current()!;
  expect(grant.owner).toEqual({ sessionId: "parent", project, home: { machineId, generation: 2 } });
  host.admission.home = null;
  expect(current()).toBeUndefined();
  host.admission.home = home;
  db.exec("UPDATE roam_meta SET store_key=NULL");
  expect(current()).toBeUndefined();
  db.prepare("UPDATE roam_meta SET store_key=?").run(project);
  db.exec("UPDATE roam_sessions SET epoch=3");
  expect(current()).toBeUndefined();
  db.exec("UPDATE roam_sessions SET epoch=2,state='frozen'");
  expect(current()).toBeUndefined();
  db.exec("UPDATE roam_sessions SET state='active'");
  globalDb.exec("UPDATE session_homes SET machine_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'");
  expect(current()).toBeUndefined();
  globalDb.exec("DELETE FROM session_homes");
  expect(current()).toBeUndefined();
  host.admission.home = null;
  expect(current()).toBeUndefined();
});

it("rejects an old review at commit even when the local session still looks active", async () => {
  const { participate, current, db, globalDb } = fixture();
  const home = participate();
  const { owner, assertCanWrite } = current()!;
  const prepared = await prepareAdd(db, owner, add, { assertCanWrite, skipReason: "reviewer disabled" });
  globalDb.exec("UPDATE session_homes SET state='stopped'");
  expect(() => commitPreparedAdd(db, owner, prepared)).toThrow(/authority/i);
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
  globalDb.exec("UPDATE session_homes SET state='running',epoch=3");
  db.exec("UPDATE roam_sessions SET epoch=3");
  expect(current()).toBeUndefined();
  home.epoch = 3;
  expect(current()?.owner.home).toEqual({ machineId, generation: 3 });
  expect(assertCanWrite).toThrow();
});

it("never downgrades a recorded home to native or trusts a foreign or unavailable catalog", () => {
  const { globalDb, current, register } = fixture();
  register();
  expect(current()?.owner.project).toBe(project);
  globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('parent',?,1,1)").run(machineId);
  expect(current()).toBeUndefined();
  globalDb.exec("DELETE FROM session_homes; UPDATE roam_meta SET machine_id='other'");
  expect(current()).toBeUndefined();
  globalDb.close();
  expect(current()).toBeUndefined();
});

it("continues unchanged model pages but rejects old cursors after local, external or handle changes", async () => {
  const { current, host, db, globalDb, open } = fixture();
  const { owner } = current()!;
  commitChange(db, owner, add);
  commitChange(db, owner, { ...add, goal: "Second", operationId: "second" });
  const list = (cursor?: string) => makeLedger(current()!).execute({ op: "list", limit: 1, ...(cursor && { cursor }) });
  const second = open(db.raw.name);
  for (const change of [() => db.exec("UPDATE sessions SET started_at=2"),
    () => second.exec("UPDATE sessions SET started_at=3"),
    () => bindSession(globalDb, "parent", host.ctx.cwd),
    () => { host.db = second; }]) {
    const first = await list();
    expect(first.details.cursor).toBeTruthy();
    const next = await list(first.details.cursor);
    expect(next.details.rows).toHaveLength(1);
    expect(next.details.rows[0].id).not.toBe(first.details.rows[0].id);
    change();
    expect((await list(first.details.cursor)).isError).toBe(true);
  }
});

it("requires the catalog to map a registered key to this exact worktree", () => {
  const { current, participate, globalDb, root } = fixture();
  participate();
  const grant = current()!;
  globalDb.prepare("UPDATE roam_workspace_maps SET path=?").run(root);
  expect(current()).toBeUndefined();
  expect(grant.assertCanWrite).toThrow();
  globalDb.exec("DELETE FROM roam_workspace_maps");
  expect(current()).toBeUndefined();
});

it("takes identity only from live Pi context and rechecks it in the commit transaction", async () => {
  const { host, db, current } = fixture();
  Object.assign(host, { sessionId: "other", cwd: dirname(host.ctx.cwd) });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(machineId);
  const { owner, assertCanWrite } = current()!;
  expect(owner.sessionId).toBe("parent");
  const prepared = await prepareAdd(db, owner, add, { assertCanWrite, skipReason: "reviewer disabled" });
  host.ctx.sessionManager.getSessionId = () => "other";
  expect(current()?.owner.sessionId).toBe("other");
  expect(() => commitPreparedAdd(db, owner, prepared)).toThrow(/authority/i);
  expect(db.prepare("SELECT * FROM ledger_operations").all()).toEqual([]);
});

it("does not reuse a reviewed grant or model snapshot after losing admission", () => {
  const { current, host } = fixture();
  const grant = current()!;
  host.admission.kind = "blocked";
  expect(current()).toBeUndefined();
  host.admission.kind = "ordinary";
  const fresh = current()!;
  expect(fresh.reader.indexRevision).not.toBe(grant.reader.indexRevision);
  expect(grant.assertCanWrite).toThrow();
  expect(fresh.assertCanWrite).not.toThrow();
});

it("refuses native fallback when the managed placement no longer proves both stores", () => {
  const { current, db, globalDb, cwd, root, participate, open } = fixture();
  participate();
  const repo = open(resolveProjectReadOnlyIn(globalDb, cwd, "parent").repoDbPath);
  migrate(repo, "repo", { machineId, globalRoot: root });
  const repoKey = "repo:example";
  repo.prepare("UPDATE roam_meta SET store_key=?").run(repoKey);
  for (const [handle, key] of [[db, project], [repo, repoKey]] as const) {
    const file = handle.raw.name;
    const { dev, ino } = statSync(file, { bigint: true });
    const streamId = handle.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    linkVerifiedStore(globalDb, { key, file, machineId, streamId, storage: "native", dev: String(dev), ino: String(ino) });
  }
  writeLocal(globalDb, "relocate-managed", "parent", { version: 1, sessionId: "parent", cwd, machineId, stores: [project, repoKey] });
  expect(current()?.owner.project).toBe(project);
  repo.exec("UPDATE roam_meta SET stream_id='replacement'");
  expect(resolveProjectReadOnlyIn(globalDb, cwd, "parent").storeKeys).toBeUndefined();
  expect(current()).toBeUndefined();
});

it("accepts an admitted legacy home only at the exact confirmed epoch", () => {
  const { participate, host, globalDb, current } = fixture();
  participate();
  globalDb.exec("UPDATE session_homes SET state=NULL");
  expect(current()).toBeUndefined();
  host.admission.home = { sessionId: "parent", machineId, epoch: 2, updatedAt: 1, moveId: null };
  const grant = current()!;
  expect(grant.owner.home).toEqual({ machineId, generation: 2 });
  globalDb.exec("UPDATE session_homes SET epoch=3");
  expect(grant.assertCanWrite).toThrow();
  globalDb.exec("UPDATE session_homes SET machine_id='', epoch=2");
  expect(current()).toBeUndefined();
});

it("never substitutes a native store for a different or missing catalog replica", () => {
  const { current, globalDb, register } = fixture();
  const location = { sessionId: "parent", home: null };
  recordLocation(globalDb, { ...location, stores: ["worktree:example:other"] });
  expect(current()).toBeUndefined();
  register();
  expect(current()).toBeUndefined();
  recordLocation(globalDb, { ...location, stores: [project] });
  expect(current()?.owner.project).toBe(project);
  recordLocation(globalDb, { ...location, stores: [] });
  expect(current()).toBeUndefined();
});

it("commits a prepared add through the same active grant and reads it on the next call", async () => {
  const { current, db, participate } = fixture();
  participate();
  const { owner, assertCanWrite } = current()!;
  const prepared = await prepareAdd(db, owner, add, { assertCanWrite, skipReason: "reviewer disabled" });
  const receipt = commitPreparedAdd(db, owner, prepared);
  const reply = await makeLedger(current()!).execute({ op: "list" });
  expect(reply.details.rows.map(row => row.id)).toEqual([receipt.id]);
});
