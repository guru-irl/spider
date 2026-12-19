import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bindSession, migrate, openDb, openDbAt, type Db } from "@spider/db-core";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { roamReplicaPath } from "@spider/db-core/roam/reads";
import { resolveControlSession } from "../commands";
import { lookupExactRelocateSession, v0SessionCatalog } from "../relocate/session-catalog";

// Count calls at the actual read-only store boundary while preserving its safety checks.
const reads = vi.hoisted(() => ({ files: [] as string[], inventoryFiles: [] as string[] }));
vi.mock("@spider/db-core", async importOriginal => {
  const actual = await importOriginal<typeof import("@spider/db-core")>();
  return { ...actual, openDbReadOnly: (...args: Parameters<typeof actual.openDbReadOnly>) => {
    reads.inventoryFiles.push(args[0]);
    return actual.openDbReadOnly(...args);
  } };
});
vi.mock("@spider/db-core/roam/reads", async importOriginal => {
  const actual = await importOriginal<typeof import("@spider/db-core/roam/reads")>();
  return { ...actual, openRoamPathReadOnly: (...args: Parameters<typeof actual.openRoamPathReadOnly>) => {
    reads.files.push(args[0]);
    return actual.openRoamPathReadOnly(...args);
  } };
});

const machine = "11111111-1111-4111-8111-111111111111";
const otherMachine = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  reads.files.length = 0;
  reads.inventoryFiles.length = 0;
});

function fixture() {
  const root = mkdtempSync(join(resolve(".spider/scratch"), "catalog-"));
  roots.push(root);
  const global = openDb(join(root, "global.db"));
  migrate(global, "global", { machineId: machine, globalRoot: root });
  dbs.push(global);
  return { root, global };
}
function addProject(global: Db, root: string, key: string, rows: Array<{ id: string; name: string | null }>, origin = machine) {
  const dir = join(root, key); mkdirSync(join(dir, ".spider"), { recursive: true });
  const path = join(dir, ".spider", "project.db");
  const project = openDb(path);
  migrate(project, "worktree", { machineId: machine, globalRoot: root });
  for (const row of rows) project.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES (?,?,?,?)").run(row.id, row.name, 1, origin);
  project.close();
  global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(dir, dir, path, 1, 1);
  return { dir, path };
}

describe("exact relocation session catalog lookup", () => {
  it("selects exact location evidence ahead of a colliding name without opening stores", () => {
    const { root, global } = fixture();
    recordLocation(global, { sessionId: "session-alpha", stores: ["global"], home: null });
    const project = addProject(global, root, "project", [{ id: "other-session", name: "session-alpha" }]);
    reads.files.length = 0; reads.inventoryFiles.length = 0;
    expect(lookupExactRelocateSession(global, "session-alpha")).toEqual({ sessionId: "session-alpha" });
    expect(reads.files).toEqual([]);
    expect(reads.inventoryFiles).toEqual([]);
    expect(resolveControlSession("session-alpha", v0SessionCatalog(global).sessions)).toEqual({ sessionId: "session-alpha" });
    expect(reads.files).toContain(project.path);
    expect(reads.inventoryFiles).toContain(project.path);
    const plan = global.prepare("EXPLAIN QUERY PLAN SELECT stores_json FROM roam_locations WHERE session_id = ?").all("session-alpha") as Array<{ detail: string }>;
    expect(plan.some(row => /SEARCH.*roam_locations.*USING.*INDEX.*\(session_id=\?\)/i.test(row.detail))).toBe(true);
  });

  it("misses a deleted or malformed location", () => {
    const { global } = fixture();
    for (const stores of ["[]", "not-json", '["invalid"]', '["global","global"]']) {
      global.prepare("INSERT OR REPLACE INTO roam_locations(session_id,stores_json) VALUES (?,?)").run("session-stale", stores);
      expect(lookupExactRelocateSession(global, "session-stale")).toBeNull();
      expect(resolveControlSession("session-stale", v0SessionCatalog(global).sessions)).toEqual({ sessionId: "session-stale" });
      expect(global.prepare("SELECT stores_json FROM roam_locations WHERE session_id=?").get("session-stale")).toEqual({ stores_json: stores });
    }
  });

  it("leaves prefix ambiguity and not-found to the catalog", () => {
    const { global } = fixture();
    for (const sessionId of ["session-alpha", "session-alt"]) recordLocation(global, { sessionId, stores: ["global"], home: null });
    expect(lookupExactRelocateSession(global, "session-a")).toBeNull();
    expect(resolveControlSession("session-a", v0SessionCatalog(global).sessions)).toEqual({ reason: "ambiguous-session", candidates: ["session-alpha", "session-alt"] });
    expect(lookupExactRelocateSession(global, "session-not-registered-123456")).toBeNull();
    expect(resolveControlSession("session-not-registered-123456", v0SessionCatalog(global).sessions)).toEqual({ reason: "session-not-found", candidates: [] });
  });

  it("finds an unhomed exact ID using one verified registered project", () => {
    const { root, global } = fixture();
    const project = addProject(global, root, "bound", [{ id: "local-session", name: "fresh" }]);
    addProject(global, root, "collision", [{ id: "other-session", name: "local-session" }]);
    bindSession(global, "local-session", project.dir);
    reads.files.length = 0; reads.inventoryFiles.length = 0;
    expect(lookupExactRelocateSession(global, "local-session")).toEqual({ sessionId: "local-session" });
    expect(reads.files).toEqual([project.path]);
    expect(reads.inventoryFiles).toEqual([]);
    expect(resolveControlSession("local-session", v0SessionCatalog(global).sessions)).toEqual({ sessionId: "local-session" });
  });

  it("falls back without changing store bytes or registry, allowing WAL side files", () => {
    for (const scenario of ["missing", "no-registration", "wrong-machine", "wrong-origin", "wrong-schema", "wrong-key", "malformed-key", "name", "no-row", "unsafe"] as const) {
      const { root, global } = fixture();
      const project = addProject(global, root, "bound", scenario === "name"
        ? [{ id: "local-session-extended", name: "local-session" }, { id: "another", name: "local-session" }]
        : scenario === "no-row" ? [] : [{ id: "local-session", name: "fresh" }], scenario === "wrong-origin" ? otherMachine : machine);
      let registeredPath = project.path;
      if (scenario === "missing") registeredPath = join(root, "missing", "project.db");
      if (scenario === "unsafe") { registeredPath = join(root, "unsafe.db"); symlinkSync(project.path, registeredPath); }
      if (registeredPath !== project.path) global.prepare("UPDATE projects SET db_path=? WHERE project_key=?").run(registeredPath, project.dir);
      if (scenario === "wrong-machine" || scenario === "wrong-schema" || scenario === "wrong-key" || scenario === "malformed-key") {
        const db = openDbAt(project.path, "worktree");
        if (scenario === "wrong-machine") db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(otherMachine);
        if (scenario === "wrong-key" || scenario === "malformed-key") db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(scenario === "wrong-key" ? "repo:wrong" : "worktree:bad");
        if (scenario === "wrong-schema") db.pragma("user_version = 13");
        db.close();
      }
      bindSession(global, "local-session", project.dir);
      if (scenario === "no-registration") global.prepare("DELETE FROM projects WHERE project_key=?").run(project.dir);
      const registrations = global.prepare("SELECT * FROM projects").all();
      const bindings = global.prepare("SELECT * FROM session_bindings").all();
      const storeBytes = readFileSync(project.path);
      reads.files.length = 0; reads.inventoryFiles.length = 0;
      expect(lookupExactRelocateSession(global, "local-session"), scenario).toBeNull();
      expect(reads.files, scenario).toEqual(scenario === "no-registration" ? [] : [registeredPath]);
      expect(reads.inventoryFiles, scenario).toEqual([]);
      expect(readFileSync(project.path), scenario).toEqual(storeBytes);
      expect(global.prepare("SELECT * FROM projects").all(), scenario).toEqual(registrations);
      expect(global.prepare("SELECT * FROM session_bindings").all(), scenario).toEqual(bindings);
      if (scenario === "missing") expect(existsSync(registeredPath)).toBe(false);
      if (scenario === "unsafe") {
        expect(() => v0SessionCatalog(global)).toThrowError(expect.objectContaining({ code: "STORE_PATH_SYMLINK" }));
      } else {
        const catalog = v0SessionCatalog(global);
        expect(catalog.skippedProjectDbs, scenario).toBe(scenario === "missing" ? 1 : 0);
        const result = resolveControlSession("local-session", catalog.sessions);
        if (scenario === "missing" || scenario === "no-registration" || scenario === "no-row") expect(result).toEqual({ reason: "session-not-found", candidates: [] });
        else if (scenario === "name") expect(result).toEqual({ reason: "ambiguous-session", candidates: ["another", "local-session-extended"] });
        else expect(result).toEqual({ sessionId: "local-session" });
      }
    }
  });

  it("keeps exact hits bounded as the catalog grows", () => {
    for (const size of [0, 256]) {
      const { root, global } = fixture();
      const project = addProject(global, root, "bound", [{ id: "bound-id", name: "bound" }]);
      addProject(global, root, "neighbor", [{ id: "unindexed-session", name: "unindexed" }, { id: "unindexed-session-long", name: "bound-id" }]);
      addProject(global, root, "collision", [{ id: "other", name: "unindexed-session" }]);
      bindSession(global, "bound-id", project.dir);
      recordLocation(global, { sessionId: "located-id", stores: ["global"], home: null });
      const register = global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)");
      for (let i = 0; i < size; i++) {
        const dir = join(root, `missing-${i}`); register.run(dir, dir, join(dir, "project.db"), 1, 1);
      }
      for (const key of ["worktree:fixture:one", "worktree:fixture:two"] as const) {
        const path = roamReplicaPath(global, key); mkdirSync(dirname(path), { recursive: true });
        const replica = openDb(path);
        migrate(replica, "worktree", { machineId: machine, globalRoot: root });
        replica.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
        replica.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES (?,?,?,?)").run(`replica-${key}`, null, 1, machine);
        replica.close();
      }
      const projectDb = openDbAt(project.path, "worktree");
      projectDb.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run("worktree:fixture:bound");
      global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)")
        .run("fixture", "bound", project.dir);
      writeLocal(global, "mapping-redirect", "worktree:fixture:bound", project.path);
      const plans = [
        global.prepare("EXPLAIN QUERY PLAN SELECT worktree_root FROM session_bindings WHERE session_id = ?").all("bound-id"),
        global.prepare("EXPLAIN QUERY PLAN SELECT db_path FROM projects WHERE project_key = ?").all(project.dir),
        projectDb.prepare("EXPLAIN QUERY PLAN SELECT id,origin_machine FROM sessions WHERE id = ?").all("bound-id"),
      ] as Array<Array<{ detail: string }>>;
      expect(plans.every(plan => plan.some(row => /SEARCH.*USING.*(?:INDEX|INTEGER PRIMARY KEY)/i.test(row.detail)))).toBe(true);
      projectDb.close();
      const boundReplica = roamReplicaPath(global, "worktree:fixture:bound");
      copyFileSync(project.path, boundReplica);
      expect(readFileSync(boundReplica)).toEqual(readFileSync(project.path));
      reads.files.length = 0; reads.inventoryFiles.length = 0;
      expect(lookupExactRelocateSession(global, "located-id")).toEqual({ sessionId: "located-id" });
      const locationOpens = reads.files.length + reads.inventoryFiles.length;
      expect(locationOpens).toBe(0);
      reads.files.length = 0; reads.inventoryFiles.length = 0;
      expect(lookupExactRelocateSession(global, "bound-id")).toEqual({ sessionId: "bound-id" });
      const hintOpens = reads.files.length + reads.inventoryFiles.length;
      expect(hintOpens).toBe(1);
      reads.files.length = 0; reads.inventoryFiles.length = 0;
      expect(lookupExactRelocateSession(global, "unindexed-session")).toBeNull();
      expect(reads.files).toEqual([]);
      expect(reads.inventoryFiles).toEqual([]);
      const catalog = v0SessionCatalog(global);
      expect(catalog.skippedProjectDbs).toBe(size);
      expect(resolveControlSession("unindexed-session", catalog.sessions)).toEqual({ sessionId: "unindexed-session" });
      expect(resolveControlSession("unindexed-s", catalog.sessions)).toEqual({ reason: "ambiguous-session", candidates: ["unindexed-session", "unindexed-session-long"] });
    }
  });
});
