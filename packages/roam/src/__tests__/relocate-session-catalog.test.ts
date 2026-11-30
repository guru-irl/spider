import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { openDbAt, type Db } from "@spider/db-core";
import { recordLocation } from "@spider/db-core/roam/catalog";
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
  const global = openDbAt(join(root, "global.db"), "global");
  dbs.push(global);
  return { root, global };
}
function addProject(global: Db, root: string, key: string, rows: Array<{ id: string; name: string | null }>) {
  const dir = join(root, key); mkdirSync(dir);
  const path = join(dir, "project.db");
  const project = openDbAt(path, "worktree");
  for (const row of rows) project.prepare("INSERT INTO sessions(id,name,started_at) VALUES (?,?,?)").run(row.id, row.name, 1);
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
});
