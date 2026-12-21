// packages/host/src/__tests__/control-migrate.test.ts
import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { syncBuiltinESMExports } from "node:module";
import nodeFs, { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { openDb, openDbAt, openDbReadOnlyAt, openGlobal, paths, SCHEMA_VERSION } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { V13 } from "../../../db-core/src/__tests__/fixtures/historical-schemas";
import { GENERATED_TRIGGERS } from "@spider/db-core/roam/generated";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { setGlobalDbPathForTests } from "@spider/db-core";
import { controlMigrate } from "../control/migrate-cmd";

const scratchParent = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".spider", "scratch");
let scratch = "";
const originalGlobalRoot = paths.globalRoot;

beforeEach(() => {
  mkdirSync(scratchParent, { recursive: true });
  scratch = mkdtempSync(join(scratchParent, "migrate-"));
  paths.globalRoot = join(scratch, "global-root");
  setGlobalDbPathForTests(join(scratch, "global.db"));
});

afterEach(() => {
  setGlobalDbPathForTests(null);
  paths.globalRoot = originalGlobalRoot;
  rmSync(scratch, { recursive: true, force: true });
});

/** Create a git repo with worktrees simulating the old collapsed layout */
function setupCollapsedRepo(heldSecond = false, secondName = "wt2"): { repoDir: string; worktrees: string[] } {
  const repoDir = join(scratch, "repo");
  mkdirSync(repoDir, { recursive: true });
  
  // Init main repo
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# Test\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  
  // Create worktrees
  const wt1 = join(scratch, "wt1");
  const wt2 = join(scratch, secondName);
  execFileSync("git", ["worktree", "add", wt1, "-b", "feat-a"], { cwd: repoDir });
  execFileSync("git", ["worktree", "add", wt2, "-b", "feat-b"], { cwd: repoDir });
  
  // Create old-style DBs that would have collapsed (both pointing to .git common dir as project_key)
  const gitCommonDir = join(repoDir, ".git");
  
  // Create worktree DBs with data
  for (const wt of [wt1, wt2]) {
    const spiderDir = join(wt, ".spider");
    mkdirSync(spiderDir, { recursive: true });
    const file = join(spiderDir, "project.db");
    const held = heldSecond && wt === wt2;
    const db = held ? openDb(file) : openDbAt(file, "worktree");
    if (held) db.exec(V13.worktree);
    
    // Old schema had everything in one DB
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory (
        id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL,
        category TEXT NOT NULL, content TEXT NOT NULL, link TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'user',
        confidence REAL, session_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER
      );
      
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, parent_session_id TEXT, name TEXT, reason TEXT,
        started_at INTEGER NOT NULL, ended_at INTEGER,
        summary TEXT, imported_from TEXT
      );
      
      CREATE TABLE IF NOT EXISTS content (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, path TEXT, hash TEXT,
        heading TEXT, chunk TEXT NOT NULL, is_code INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      
      CREATE TABLE IF NOT EXISTS skills (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        tier TEXT NOT NULL DEFAULT 'project',
        category TEXT, path TEXT,
        state TEXT NOT NULL DEFAULT 'active',
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'user',
        pinned INTEGER NOT NULL DEFAULT 0, protected INTEGER NOT NULL DEFAULT 0,
        use_count INTEGER NOT NULL DEFAULT 0, view_count INTEGER NOT NULL DEFAULT 0, patch_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER, last_viewed_at INTEGER, last_patched_at INTEGER,
        candidate_body TEXT, related TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER
      );
      
      CREATE TABLE IF NOT EXISTS curator_state (
        scope TEXT PRIMARY KEY,
        last_run_at INTEGER, paused INTEGER NOT NULL DEFAULT 0
      );
      
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_run_id TEXT,
        agent TEXT NOT NULL, role TEXT, name TEXT,
        status TEXT NOT NULL, phase TEXT, model TEXT, task TEXT, thinking TEXT,
        started_at INTEGER, ended_at INTEGER,
        step_count INTEGER DEFAULT 0, token_count INTEGER DEFAULT 0,
        result TEXT, pid INTEGER, host_pid INTEGER
      );
    `);
    
    if (held) {
      addRoamSchema(db, "worktree", "11111111-1111-4111-8111-111111111111");
      for (const trigger of GENERATED_TRIGGERS.worktree) db.exec(trigger.sql);
      db.exec("PRAGMA user_version=14");
    }
    const now = Date.now();
    const wtName = wt === wt1 ? "wt1" : "wt2";
    
    // Insert repo-tier data (memory, skills, curator_state)
    db.prepare(`INSERT INTO memory (uuid, category, content, created_at, updated_at) 
                VALUES (?, ?, ?, ?, ?)`).run(
      `mem-${wtName}`, "convention", `memory from ${wtName}`, now, now
    );
    
    db.prepare(`INSERT INTO skills (name, category, path, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)`).run(
      `skill-${wtName}`, "test", `/path/to/${wtName}`, now, now
    );
    
    db.prepare(`INSERT INTO curator_state (scope, last_run_at) VALUES (?, ?)`).run(
      wtName, now
    );
    
    // Insert worktree-tier data (sessions, content, todos, runs)
    db.prepare(`INSERT INTO sessions (id, name, started_at) VALUES (?, ?, ?)`).run(
      `sess-${wtName}`, `Session in ${wtName}`, now
    );
    
    db.prepare(`INSERT INTO content (source, chunk, created_at) VALUES (?, ?, ?)`).run(
      `source-${wtName}`, `content from ${wtName}`, now
    );
    
    if (held) db.prepare(`INSERT INTO todos (session_id, seq, text, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)`).run(`sess-${wtName}`, 1, `todo in ${wtName}`, now, now);
    
    db.prepare(`INSERT INTO runs (id, session_id, agent, status, started_at) 
                VALUES (?, ?, ?, ?, ?)`).run(
      `run-${wtName}`, `sess-${wtName}`, "worker", "done", now
    );
    
    db.close();
  }
  
  return { repoDir, worktrees: [wt1, wt2] };
}

describe("control migrate", () => {
  it("registers each unlisted worktree before migrating its existing store", () => {
    const { repoDir, worktrees } = setupCollapsedRepo();
    const catalog = openGlobal();
    expect(catalog.prepare("SELECT project_key FROM projects").all()).toEqual([]);
    expect(controlMigrate({ cwd: worktrees[0], dryRun: true }).dryRun).toBe(true);
    expect(catalog.prepare("SELECT project_key FROM projects").all()).toEqual([]);
    expect(existsSync(join(repoDir, ".git", "spider", "repo.db"))).toBe(false);
    expect(controlMigrate({ cwd: worktrees[0], apply: true }).applied).toBe(true);
    expect(catalog.prepare("SELECT project_key FROM projects ORDER BY project_key").pluck().all()).toEqual([...worktrees].sort());
    expect(existsSync(join(repoDir, ".git", "spider", "repo.db"))).toBe(true);
  });
  it("refuses the same held v14 source on dry run and apply without moving or changing data", () => {
    const { repoDir, worktrees } = setupCollapsedRepo(true);
    const files = worktrees.map(wt => join(wt, ".spider", "project.db"));
    const before = files.map(file => readFileSync(file));
    const dry = controlMigrate({ cwd: worktrees[0], dryRun: true });
    const apply = controlMigrate({ cwd: worktrees[0], apply: true });
    expect(apply.applied).toBe(false);
    expect(apply.message).toMatch(/wt2.*offline migration CLI/i);
    expect(dry).toMatchObject({ dryRun: true, applied: false, message: apply.message });
    expect(dry.wouldMove).toBeUndefined();
    expect(dry.backupDir).toBeUndefined();
    expect(existsSync(join(paths.globalRoot, "backups"))).toBe(false);
    expect(existsSync(join(repoDir, ".git", "spider", "repo.db"))).toBe(false);
    files.forEach((file, index) => expect(readFileSync(file)).toEqual(before[index]));
  });

  it("holds all sources before backing up or splitting when the second source is v14", () => {
    const { repoDir, worktrees } = setupCollapsedRepo(true);
    const files = worktrees.map(wt => join(wt, ".spider", "project.db"));
    const before = files.map(file => readFileSync(file));
    const result = controlMigrate({ cwd: worktrees[0], apply: true });
    expect(result.applied).toBe(false);
    expect(result.message).toMatch(/migration|required|inspect/i);
    expect(result.message).toContain("wt2");
    expect(result.backupDir).toBeUndefined();
    expect(existsSync(join(paths.globalRoot, "backups"))).toBe(false);
    expect(existsSync(join(repoDir, ".git", "spider", "repo.db"))).toBe(false);
    files.forEach((file, index) => expect(readFileSync(file)).toEqual(before[index]));
  });

  it.each(["second source", "destination", "foreign machine"])("refuses a v15 %s before a partial split", scenario => {
    const { repoDir, worktrees } = setupCollapsedRepo();
    const sources = worktrees.map(wt => join(wt, ".spider", "project.db"));
    const destination = join(repoDir, ".git", "spider", "repo.db");
    const db = scenario === "destination" ? openDbAt(destination, "repo") : openDbAt(sources[1], "worktree");
    try {
      const proof = readUpgrade(db);
      if (scenario === "foreign machine") {
        proof.machine = "11111111-1111-4111-8111-111111111111";
        db.prepare("UPDATE roam_meta SET machine_id=?").run(proof.machine);
      } else proof.scope = scenario === "destination" ? "worktree" : "repo";
      db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
    } finally { db.close(); }
    const files = scenario === "destination" ? [...sources, destination] : sources;
    const before = files.map(file => readFileSync(file));
    const result = controlMigrate({ cwd: worktrees[0], apply: true });
    expect(result.applied).toBe(false);
    expect(result.message).toContain(scenario === "destination" ? "repository" : "wt2");
    expect(result.backupDir).toBeUndefined();
    expect(existsSync(destination)).toBe(scenario === "destination");
    files.forEach((file, index) => expect(readFileSync(file).equals(before[index])).toBe(true));
  });

  it.each(["destination appears", "second source changes stream"])("refuses a split when the %s during backup", scenario => {
    const { repoDir, worktrees } = setupCollapsedRepo();
    const first = join(worktrees[0], ".spider", "project.db");
    const second = join(worktrees[1], ".spider", "project.db");
    const destination = join(repoDir, ".git", "spider", "repo.db");
    const before = readFileSync(first);
    const copy = nodeFs.copyFileSync;
    let changed = false;
    const spy = vi.spyOn(nodeFs, "copyFileSync").mockImplementation((src, dst, mode) => {
      copy(src, dst, mode);
      if (src !== second || changed) return;
      changed = true;
      if (scenario === "destination appears") openDbAt(destination, "repo").close();
      else {
        const db = openDbAt(second, "worktree");
        try {
          const stream = "22222222-2222-4222-8222-222222222222";
          db.prepare("UPDATE roam_meta SET stream_id=?").run(stream);
          db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
            .run(canonicalScopedJson({ ...readUpgrade(db), stream }), '["store"]');
        } finally { db.close(); }
      }
    });
    onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
    syncBuiltinESMExports();
    const result = controlMigrate({ cwd: worktrees[0], apply: true });
    expect(changed).toBe(true);
    expect(result.applied).toBe(false);
    expect(readFileSync(first).equals(before)).toBe(true);
    if (scenario === "destination appears") {
      const repo = openDbReadOnlyAt(destination)!;
      try { expect(repo.prepare("SELECT count(*) FROM memory").pluck().get()).toBe(0); }
      finally { repo.close(); }
    } else expect(existsSync(destination)).toBe(false);
  });

  it("redacts terminal controls from the held store label", () => {
    const { worktrees } = setupCollapsedRepo(true, "wt2\u001b[31m");
    const result = controlMigrate({ cwd: worktrees[0], apply: true });
    expect(result.applied).toBe(false);
    expect(result.message).toContain("wt2");
    expect(result.message).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("does not upgrade a schema only roaming v14 repo from the host", () => {
    const cwd = join(scratch, "held-repo");
    mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd });
    const repoPath = join(cwd, ".git", "spider", "repo.db");
    mkdirSync(dirname(repoPath), { recursive: true });
    const db = openDb(repoPath);
    db.exec(V13.repo);
    addRoamSchema(db, "repo", "11111111-1111-4111-8111-111111111111");
    db.exec("PRAGMA user_version=14");
    db.close();
    const before = readFileSync(repoPath);
    const result = controlMigrate({ cwd, apply: true });
    expect(result.applied).toBe(false);
    expect(result.message).toMatch(/migration|required|inspect/i);
    expect(result.backupDir).toBeUndefined();
    expect(readFileSync(repoPath)).toEqual(before);
  });
  it("rebuilds the legacy FTS index from active rows only", () => {
    const { repoDir, worktrees } = setupCollapsedRepo();
    const source = openDb(join(worktrees[0], ".spider", "project.db"));
    source.prepare("INSERT INTO memory (uuid, category, content, status, created_at) VALUES ('staged-legacy', 'insight', 'amber basil', 'staged', 1)").run();
    source.close();
    controlMigrate({ cwd: worktrees[0], apply: true });
    const repo = openDbReadOnlyAt(join(repoDir, ".git", "spider", "repo.db"))!;
    try {
      expect((repo.prepare("SELECT status FROM memory WHERE uuid = 'staged-legacy'").get() as { status: string }).status).toBe("staged");
      expect((repo.prepare("SELECT COUNT(*) AS n FROM memory_fts WHERE uuid = 'staged-legacy'").get() as { n: number }).n).toBe(0);
    } finally { repo.close(); }
  });

  it("reports a repo schema upgrade in dry-run and applies it explicitly even without legacy worktree DBs", () => {
    const cwd = join(scratch, "schema-only");
    mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd });
    const repoPath = join(cwd, ".git", "spider", "repo.db");
    mkdirSync(dirname(repoPath), { recursive: true });
    const db = openDb(repoPath);
    db.exec(V13.repo);
    db.exec("PRAGMA user_version = 13");
    db.close();
    const version = () => {
      const ro = openDbReadOnlyAt(repoPath)!;
      try { return Number(ro.pragma("user_version")); } finally { ro.close(); }
    };
    const dry = controlMigrate({ cwd });
    expect(dry.message).toContain(`v13 to v${SCHEMA_VERSION}`);
    expect(dry.applied).toBe(false);
    expect(version()).toBe(13);
    const applied = controlMigrate({ cwd, apply: true });
    expect(applied.message).toContain(`v13 to v${SCHEMA_VERSION}`);
    expect(applied.applied).toBe(true);
    expect(applied.backupDir).toBeDefined();
    const backupName = repoPath.replace(/\//g, "_").replace(/^_+/, "");
    const backupPath = join(applied.backupDir!, backupName);
    expect(existsSync(backupPath)).toBe(true);
    const backup = openDbReadOnlyAt(backupPath)!;
    try { expect(backup.pragma("user_version")).toBe(13); } finally { backup.close(); }
    expect(version()).toBe(SCHEMA_VERSION);
    expect(controlMigrate({ cwd, apply: true }).message).toMatch(/no changes needed/i);
  });

  it("dry-run mutates NOTHING - byte-identical DBs afterwards (mutation: make dry-run apply → must fail)", () => {
    const { worktrees } = setupCollapsedRepo();
    
    // Read DB file contents before
    const before = worktrees.map(wt => {
      const dbPath = join(wt, ".spider", "project.db");
      return { wt, content: readFileSync(dbPath) };
    });
    
    // Run dry-run
    const result = controlMigrate({ dryRun: true, cwd: worktrees[0] });
    
    // Verify DBs are byte-identical
    for (let i = 0; i < worktrees.length; i++) {
      const dbPath = join(worktrees[i], ".spider", "project.db");
      const after = readFileSync(dbPath);
      expect(after.equals(before[i].content)).toBe(true);
    }
    
    expect(result.dryRun).toBe(true);
  });
  
  it("apply creates backup BEFORE writing (mutation: skip backup → must fail)", () => {
    const { repoDir, worktrees } = setupCollapsedRepo();
    
    // Run apply
    const result = controlMigrate({ apply: true, cwd: worktrees[0] });
    
    // Verify backup was created
    expect(result.backupDir).toBeDefined();
    expect(existsSync(result.backupDir!)).toBe(true);
    
    // Verify backup contains the DB from the worktree we ran migrate from
    const wt1DbPath = join(worktrees[0], ".spider", "project.db");
    const backupName = wt1DbPath.replace(/\//g, "_").replace(/^_+/, "");
    const backupPath = join(result.backupDir!, backupName);
    expect(existsSync(backupPath)).toBe(true);
    const backup = openDbReadOnlyAt(backupPath)!;
    try {
      expect(backup.pragma("user_version")).toBe(SCHEMA_VERSION);
      expect(backup.prepare("SELECT uuid FROM memory").pluck().all()).toEqual(["mem-wt1"]);
    } finally { backup.close(); }
    const migrated = openDbReadOnlyAt(wt1DbPath)!;
    try {
      expect(migrated.pragma("user_version")).toBe(SCHEMA_VERSION);
      expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory'").get()).toBeUndefined();
    } finally { migrated.close(); }
  });
  
  it("second apply is no-op - no duplicate rows (mutation: remove idempotency guard → must fail)", () => {
    const { worktrees } = setupCollapsedRepo();
    
    // First apply
    const result1 = controlMigrate({ apply: true, cwd: worktrees[0] });
    expect(result1.applied).toBe(true);
    
    // Count rows in repo DB after first apply
    const repoDir = join(scratch, "repo");
    const gitCommonDir = join(repoDir, ".git");
    const repoDb = openDbAt(join(gitCommonDir, "spider", "repo.db"), "repo");
    const memoryCount1 = (repoDb.prepare("SELECT count(*) as n FROM memory").get() as { n: number }).n;
    const skillsCount1 = (repoDb.prepare("SELECT count(*) as n FROM skills").get() as { n: number }).n;
    repoDb.close();
    
    // Second apply
    const result2 = controlMigrate({ apply: true, cwd: worktrees[0] });
    console.log("Second result:", JSON.stringify(result2, null, 2));
    
    // Count rows again - should be identical (no duplicates)
    const repoDb2 = openDbAt(join(gitCommonDir, "spider", "repo.db"), "repo");
    const memoryCount2 = (repoDb2.prepare("SELECT count(*) as n FROM memory").get() as { n: number }).n;
    const skillsCount2 = (repoDb2.prepare("SELECT count(*) as n FROM skills").get() as { n: number }).n;
    repoDb2.close();
    
    expect(memoryCount2).toBe(memoryCount1);
    expect(skillsCount2).toBe(skillsCount1);
    expect(result2.message).toMatch(/already migrated|no changes|up to date/i);
  });
  
  it("ambiguous rows REPORTED not dropped (mutation: drop them → must fail)", () => {
    const { repoDir, worktrees } = setupCollapsedRepo();
    
    // Add ambiguous data - same UUID in both worktrees (genuinely unclear which is canonical)
    const ambiguousUuid = "mem-ambiguous";
    for (const wt of worktrees) {
      const db = openDb(join(wt, ".spider", "project.db"));
      db.prepare(`INSERT INTO memory (uuid, category, content, created_at, updated_at) 
                  VALUES (?, ?, ?, ?, ?)`).run(
        ambiguousUuid, "convention", `different content in ${wt}`, Date.now(), Date.now()
      );
      db.close();
    }
    
    // Run migrate on wt1 - this will process ALL worktrees and detect conflicts
    const result1 = controlMigrate({ apply: true, cwd: worktrees[0] });
    expect(result1.applied).toBe(true);
    
    // Verify the ambiguous row is reported in the first call
    expect(result1.ambiguous).toBeDefined();
    expect(result1.ambiguous!.length).toBeGreaterThan(0);
    expect(result1.ambiguous!.some((a: { uuid: string }) => a.uuid === ambiguousUuid)).toBe(true);
    
    // Verify the row was NOT dropped - it should exist in the repo DB
    const gitCommonDir = join(repoDir, ".git");
    const repoDb = openDbAt(join(gitCommonDir, "spider", "repo.db"), "repo");
    const row = repoDb.prepare("SELECT * FROM memory WHERE uuid = ?").get(ambiguousUuid);
    expect(row).toBeDefined();
    repoDb.close();
  });
});
