import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { openDb, openGlobal, openProject, openRepo, resolveProject, setGlobalDbPathForTests } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { V13 } from "../../../db-core/src/__tests__/fixtures/historical-schemas";
import { controlDoctor } from "../control";

let root = "";
afterEach(() => {
  setGlobalDbPathForTests(null);
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function project() {
  root = resolve(".spider/scratch", `doctor-roam-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  setGlobalDbPathForTests(join(root, "global.db"));
  return resolveProject(root);
}

it("points a held legacy repo to roaming doctor without upgrading it", () => {
  const info = project();
  mkdirSync(join(info.gitCommonDir!, "spider"), { recursive: true });
  const db = openDb(info.repoDbPath);
  db.exec(V13.repo);
  db.exec("DROP TABLE IF EXISTS memory_fts");
  addRoamSchema(db, "repo", "11111111-1111-4111-8111-111111111111");
  db.exec("PRAGMA user_version=14");
  db.close();
  const report = controlDoctor(root);
  expect(report.ok).toBe(false);
  expect(report.lines.join("\n")).toMatch(/Ledger.*spider roam doctor/i);
  const old = openDb(info.repoDbPath);
  try { expect(old.pragma("user_version")).toBe(14); } finally { old.close(); }
});

it.each(["global", "repo", "worktree"] as const)("doctor reports trigger drift in the %s store", scope => {
  const info = project();
  const open = scope === "global" ? () => openGlobal()
    : scope === "repo" ? () => openRepo(info.repoKey!) : () => openProject(info.projectKey);
  const table = scope === "global" ? "global_memory" : scope === "repo" ? "memory" : "sessions";
  const db = open();
  const storeKey = scope === "global" ? "global" : scope === "repo" ? "repo:fixture" : "worktree:fixture:workspace";
  let originalTrigger: unknown;
  try {
    db.prepare("UPDATE roam_meta SET store_key = ?, capture_enabled = 1").run(storeKey);
    db.exec(`CREATE TRIGGER roam_unexpected AFTER INSERT ON ${table} BEGIN SELECT 1; END;`);
    originalTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'roam_unexpected'").get();
  } finally { db.close(); }
  const reopened = open();
  try {
    expect(reopened.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
    expect(reopened.prepare("SELECT sql FROM sqlite_master WHERE name = 'roam_unexpected'").get()).toEqual(originalTrigger);
    expect(() => reopened.exec(scope === "worktree"
      ? "INSERT INTO sessions(id, started_at) VALUES ('ordinary', 1)"
      : `INSERT INTO ${table}(uuid, category, content, created_at) VALUES ('ordinary', 'insight', 'usable', 1)`)).not.toThrow();
    expect(reopened.prepare("SELECT * FROM roam_changes").all()).toEqual([]);
  } finally { reopened.close(); }
  const report = controlDoctor(root);
  expect(report.ok).toBe(false);
  expect(report.lines.join("\n")).toMatch(new RegExp(`roaming \\(${scope}\\).*trigger`, "i"));
  expect(report.lines.join("\n")).toContain("roam_unexpected");
}, 5000);

it.each(["roam_unexpected", "foreign_guard"])("doctor reports a raising unexpected trigger %s without changing it", name => {
  const info = project();
  const db = openProject(info.projectKey);
  let originalTrigger: unknown;
  try {
    db.prepare("UPDATE roam_meta SET store_key = ?, capture_enabled = 1").run("worktree:fixture:workspace");
    db.exec(`CREATE TRIGGER ${name} BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'foreign trigger refused'); END`);
    originalTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name);
  } finally { db.close(); }
  const reopened = openProject(info.projectKey);
  try {
    expect(reopened.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
    expect(reopened.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name)).toEqual(originalTrigger);
    expect(() => reopened.exec("INSERT INTO sessions(id, started_at) VALUES ('ordinary', 1)")).toThrow("foreign trigger refused");
  } finally { reopened.close(); }
  const report = controlDoctor(root);
  expect(report.ok).toBe(false);
  expect(report.lines.join("\n")).toContain(name);
}, 5000);

it("doctor reports new trigger drift after capture is already disabled", () => {
  const info = project();
  const db = openProject(info.projectKey);
  try {
    db.prepare("UPDATE roam_meta SET store_key = ?, capture_enabled = 1").run("worktree:fixture:workspace");
    db.exec("CREATE TRIGGER roam_first AFTER INSERT ON sessions BEGIN SELECT 1; END");
  } finally { db.close(); }
  const first = openProject(info.projectKey);
  try {
    expect(first.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
    first.exec("CREATE TRIGGER roam_second AFTER INSERT ON sessions BEGIN SELECT 1; END");
  } finally { first.close(); }
  const second = openProject(info.projectKey);
  try {
    expect(second.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
    expect(second.prepare("SELECT name FROM sqlite_master WHERE name IN ('roam_first', 'roam_second') ORDER BY name").all())
      .toEqual([{ name: "roam_first" }, { name: "roam_second" }]);
  } finally { second.close(); }
  const report = controlDoctor(root);
  expect(report.ok).toBe(false);
  expect(report.lines.join("\n")).toContain("roam_first");
  expect(report.lines.join("\n")).toContain("roam_second");
}, 5000);

it("doctor fails if roaming capture is enabled despite a missing store key", () => {
  const info = project();
  const db = openProject(info.projectKey);
  try { db.exec("UPDATE roam_meta SET store_key=NULL, capture_enabled=1, roamable=0, problem='Corrupt roaming metadata'"); }
  finally { db.close(); }
  const report = controlDoctor(root);
  expect(report.ok).toBe(false);
  expect(report.lines).toContain("- roaming (worktree): Corrupt roaming metadata");
}, 5000);

it("doctor fails for a configured roaming store with the same duplicate diagnosis", () => {
  const info = project();
  const db = openProject(info.projectKey);
  try {
    db.prepare("UPDATE roam_meta SET store_key=?, capture_enabled=0, roamable=0, problem=? WHERE id=1")
      .run("worktree:fixture:workspace", "Duplicate todo sequence for row IDs 17,29");
  } finally { db.close(); }
  const report = controlDoctor(root);
  expect(report.ok).toBe(false);
  expect(report.lines.filter(line => line.includes("roaming (worktree)"))).toEqual([
    "- roaming (worktree): Duplicate todo sequence for row IDs 17,29",
  ]);
}, 5000);
