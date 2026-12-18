import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db";
import * as roam from "../roam/schema";
import { createReplica } from "./roam-v14-replica";

const machine = "11111111-1111-4111-8111-111111111111";

it("keeps simultaneous replicas in separate private test directories", () => {
  const first = createReplica("worktree", machine);
  const second = createReplica("worktree", machine);
  expect(dirname(first.root)).toBe(process.env.SPIDER_GLOBAL_ROOT);
  expect(first.root).not.toBe(second.root);
  expect(first.db.raw.name).toBe(join(first.root, "store.db"));
  first.close();
  expect(first.db.raw.open).toBe(false);
  expect(existsSync(first.root)).toBe(false);
  expect(second.db.pragma("user_version")).toBe(14);
  expect(existsSync(second.db.raw.name)).toBe(true);
});

it("closes and removes a partial store when schema creation fails", () => {
  const sibling = createReplica("global", machine);
  const failure = vi.spyOn(roam, "addRoamSchema").mockImplementationOnce(() => {
    throw new Error("interrupted schema");
  });
  onTestFinished(() => failure.mockRestore());
  expect(() => createReplica("repo", machine)).toThrow("interrupted schema");
  const [partial] = failure.mock.calls[0];
  expect(partial.raw.open).toBe(false);
  expect(existsSync(dirname(partial.raw.name))).toBe(false);
  expect(sibling.db.pragma("user_version")).toBe(14);
  expect(existsSync(sibling.db.raw.name)).toBe(true);
});

it("can reopen the fixed child after closing its original handle", () => {
  const { db, root, close } = createReplica("worktree", machine);
  db.close();
  const reopened = openDb(join(root, "store.db"), { fileMustExist: true });
  try { expect(reopened.pragma("user_version")).toBe(14); }
  finally { reopened.close(); }
  close();
  expect(existsSync(root)).toBe(false);
});

// Ordered sqlite_schema definitions from fresh v14 createReplica stores, including triggers.
const layouts = {
  global: "413b9474412eb29f65968671cde91995a3373bd7df7559eeae204478579bb004",
  repo: "0047a08b9f83918690f18e8e72eab5f7ce44828232b687211664dfbd0f4d373b",
  worktree: "d693718a97dcba2bc69a6c53cb235a926862ef2089472e3ba73ad7f8ff723469",
};

it.each(["global", "repo", "worktree"] as const)("captures with the original v14 layout (%s)", scope => {
  const { db, storeKey } = createReplica(scope, machine);
  const schema = db.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name").all();
  const digest = createHash("sha256").update(JSON.stringify(schema)).digest("hex");
  expect(digest).toBe(layouts[scope]);
  expect(storeKey).toBe({
    global: "global", repo: "repo:fixture-repo", worktree: "worktree:fixture-repo:fixture-workspace",
  }[scope]);
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT machine_id, store_key, capture_enabled, problem FROM roam_meta").get()).toEqual({
    machine_id: machine, store_key: storeKey, capture_enabled: 0, problem: null,
  });
  if (scope === "worktree") {
    db.exec(`UPDATE roam_meta SET capture_enabled=1; INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('s',1,'active');
      INSERT INTO sessions (id, started_at) VALUES ('s', 1);
      INSERT INTO todos (uuid, session_id, seq, text, created_at) VALUES ('t', 's', 1, 'before', 1)`);
    db.exec("UPDATE todos SET text = 'after' WHERE uuid = 't'");
  } else {
    const table = scope === "global" ? "global_memory" : "memory";
    db.exec(`UPDATE roam_meta SET capture_enabled=1; INSERT INTO ${table} (uuid, category, content, created_at) VALUES ('m', 'insight', 'before', 1)`);
    db.exec(`UPDATE ${table} SET content = 'after' WHERE uuid = 'm'`);
  }
  const changes = db.prepare(`SELECT entity, row_key, schema_version,
    coalesce(json_extract(body_json, '$.text'), json_extract(body_json, '$.content')) AS value
    FROM roam_changes ORDER BY seq`).all();
  const entity = scope === "global" ? "global_memory" : scope === "repo" ? "memory" : "todos";
  const row_key = scope === "worktree" ? "t" : "m";
  expect(changes).toEqual([
    ...(scope === "worktree" ? [{ entity: "sessions", row_key: "s", schema_version: 14, value: null }] : []),
    { entity, row_key, schema_version: 14, value: "before" },
    { entity, row_key, schema_version: 14, value: "after" },
  ]);
});
