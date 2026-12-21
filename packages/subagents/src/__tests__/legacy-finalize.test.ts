import { afterEach, expect, it, vi } from "vitest";
import nodeFs, { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { openDb, openDbReadOnly, openGlobal, openSqliteRaw, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { V13 } from "../../../db-core/src/__tests__/fixtures/historical-schemas";
import { finalizeExistingRunRow } from "../legacy-finalize";
import { testScratchPath } from "./helpers/testutil";

let root = "";
afterEach(() => {
  vi.restoreAllMocks(); setGlobalDbPathForTests(null);
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});
function fixture() {
  const base = testScratchPath("legacy-finalize"); mkdirSync(base, { recursive: true });
  root = mkdtempSync(join(base, "case-"));
  setGlobalDbPathForTests(join(root, "global.db"));
  const catalog = openGlobal(), path = join(root, "dispatcher.db");
  const db = openDb(path);
  db.exec(V13.worktree); db.raw.pragma("user_version=13");
  db.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('target','owner','worker','running'),('other','owner','worker','running')").run();
  db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('other','owner',1,'message','unchanged')").run();
  db.close();
  catalog.prepare("INSERT INTO run_routes(run_id,session_id,db_path) VALUES ('target','owner',?)").run(path);
  return { path, catalog, entry: { dbPath: path, runId: "target", sessionId: "owner" } };
}
function snapshot(path: string) {
  const stat = statSync(path);
  return { dev: stat.dev, ino: stat.ino, entries: readdirSync(dirname(path)) };
}
function expectFileUnchanged(path: string, before: ReturnType<typeof snapshot>) {
  const after = statSync(path);
  expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: before.dev, ino: before.ino });
  expect(readdirSync(dirname(path)).filter(name => !before.entries.includes(name) &&
    name !== `${basename(path)}-wal` && name !== `${basename(path)}-shm`)).toEqual([]);
}

function otherTables(db: Db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('runs','run_events') ORDER BY name").all() as Array<{ name: string }>;
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
}

it("updates only the recorded run and commits its completion events together", () => {
  const { path, entry, catalog } = fixture(), before = snapshot(path), catalogBefore = catalog.raw.serialize();
  const initial = openDbReadOnly(path)!;
  const otherBefore = otherTables(initial); initial.close();
  const deliver = vi.fn(() => {
    const reader = openDbReadOnly(path)!;
    try {
      expect(reader.prepare("SELECT status FROM runs WHERE id='target'").pluck().get()).toBe("running");
      expect(reader.prepare("SELECT type FROM run_events WHERE run_id='target'").all()).toEqual([]);
    } finally { reader.close(); }
  });
  expect(finalizeExistingRunRow(entry, { exitCode: 0, result: "complete" }, { deliver })).toBe("delivered");
  expect(finalizeExistingRunRow(entry, { exitCode: 0, result: "complete" }, { deliver })).toBe("already-delivered");
  expect(deliver).toHaveBeenCalledOnce();
  const reader = openDbReadOnly(path)!;
  try {
    expect(reader.pragma("user_version")).toBe(13);
    expect(otherTables(reader)).toEqual(otherBefore);
    expect(reader.prepare("SELECT id,status,result FROM runs ORDER BY id").all()).toEqual([
      { id: "other", status: "running", result: null }, { id: "target", status: "done", result: "complete" },
    ]);
    expect(reader.prepare("SELECT run_id,type,summary FROM run_events ORDER BY id").all()).toEqual([
      { run_id: "other", type: "message", summary: "unchanged" },
      { run_id: "target", type: "status", summary: "done" },
      { run_id: "target", type: "completion_delivered", summary: null },
    ]);
  } finally { reader.close(); }
  expectFileUnchanged(path, before);
  expect(catalog.raw.serialize()).toEqual(catalogBefore);
});

it("rolls back both events and the run update when delivery fails", () => {
  const { path, entry, catalog } = fixture(), before = snapshot(path), catalogBefore = catalog.raw.serialize();
  expect(() => finalizeExistingRunRow(entry, { exitCode: 0, result: "complete" }, { deliver: () => { throw new Error("delivery failed"); } })).toThrow("delivery failed");
  const reader = openDbReadOnly(path)!;
  try {
    expect(reader.prepare("SELECT status,result FROM runs WHERE id='target'").get()).toEqual({ status: "running", result: null });
    expect(reader.prepare("SELECT * FROM run_events WHERE run_id='target'").all()).toEqual([]);
  } finally { reader.close(); }
  expectFileUnchanged(path, before);
  expect(catalog.raw.serialize()).toEqual(catalogBefore);
});

it("does not write events or create files for a missing row or store", () => {
  const { path, entry, catalog } = fixture(), before = snapshot(path), catalogBefore = catalog.raw.serialize();
  const deliver = vi.fn();
  expect(finalizeExistingRunRow({ ...entry, runId: "missing" }, { exitCode: 0, result: "late" }, { deliver })).toBe("missing");
  expect(finalizeExistingRunRow({ ...entry, sessionId: "wrong-owner" }, { exitCode: 0, result: "late" }, { deliver })).toBe("missing");
  const absent = join(root, "missing-parent", "project.db");
  expect(finalizeExistingRunRow({ ...entry, dbPath: absent }, { exitCode: 0, result: "late" }, { deliver })).toBe("missing");
  expect(existsSync(dirname(absent))).toBe(false); expect(deliver).not.toHaveBeenCalled();
  const reader = openDbReadOnly(path)!;
  try {
    expect(reader.prepare("SELECT run_id,type FROM run_events ORDER BY id").all()).toEqual([{ run_id: "other", type: "message" }]);
    expect(reader.prepare("SELECT id,status FROM runs ORDER BY id").all()).toEqual([
      { id: "other", status: "running" }, { id: "target", status: "running" },
    ]);
  } finally { reader.close(); }
  expectFileUnchanged(path, before);
  expect(catalog.raw.serialize()).toEqual(catalogBefore);
});

it("does not alter a replacement file swapped in before the writable open", () => {
  const { path, entry } = fixture(), replacement = join(root, "replacement.db"), original = join(root, "original.db");
  const db = openSqliteRaw(replacement);
  db.exec(V13.worktree); db.pragma("journal_mode = DELETE");
  db.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('target','owner','worker','running')").run();
  db.close();
  const lstat = nodeFs.lstatSync;
  let observations = 0;
  const spy = vi.spyOn(nodeFs, "lstatSync").mockImplementation(((file: Parameters<typeof lstat>[0], ...args: unknown[]) => {
    const result = (lstat as (...values: any[]) => any)(file, ...args);
    if (String(file) === path && ++observations === 2) { renameSync(path, original); renameSync(replacement, path); }
    return result;
  }) as typeof lstat);
  syncBuiltinESMExports();
  try { expect(() => finalizeExistingRunRow(entry, { exitCode: 0, result: "complete" })).toThrow(/legacy-run-store-changed/); }
  finally { spy.mockRestore(); syncBuiltinESMExports(); }
  const replacementDb = openSqliteRaw(path, { readonly: true, fileMustExist: true });
  try {
    expect(replacementDb.pragma("journal_mode", { simple: true })).toBe("delete");
    expect(replacementDb.prepare("SELECT status FROM runs WHERE id='target'").pluck().get()).toBe("running");
    expect(replacementDb.prepare("SELECT * FROM run_events").all()).toEqual([]);
  } finally { replacementDb.close(); }
});

it("refuses a store whose triggers could write additional tables", () => {
  const { path, entry, catalog } = fixture();
  const db = openDb(path, { fileMustExist: true });
  db.exec("CREATE TABLE unrelated(note TEXT); CREATE TRIGGER extra_write AFTER UPDATE ON runs BEGIN INSERT INTO unrelated VALUES('bad'); END;");
  db.close();
  const before = snapshot(path), catalogBefore = catalog.raw.serialize();
  expect(() => finalizeExistingRunRow(entry, { exitCode: 0, result: "complete" })).toThrow(/legacy-run-unsafe-schema/);
  const reader = openDbReadOnly(path)!;
  try {
    expect(reader.prepare("SELECT * FROM unrelated").all()).toEqual([]);
    expect(reader.prepare("SELECT status FROM runs WHERE id='target'").pluck().get()).toBe("running");
    expect(reader.prepare("SELECT * FROM run_events WHERE run_id='target'").all()).toEqual([]);
  } finally { reader.close(); }
  expectFileUnchanged(path, before);
  expect(catalog.raw.serialize()).toEqual(catalogBefore);
});
