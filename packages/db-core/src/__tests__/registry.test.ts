// packages/db-core/src/__tests__/registry.test.ts
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync, rmSync, existsSync, statSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveProject, registerProject, openGlobal, openGlobalReadOnly, openRoamingCatalogReadOnly, openProject, openDbAt, openProjectByPath, setGlobalDbPathForTests } from "../registry";
import { SCHEMA_VERSION } from "../migrate";
import { scratchDbPath, cleanupScratch } from "../testutil";
import { assertTestDbPath, assertTestConfigPath, openDb, openDbReadOnly } from "../db";

beforeEach(() => setGlobalDbPathForTests(scratchDbPath("global-registry")));
afterEach(() => { setGlobalDbPathForTests(null); cleanupScratch(); });

describe("projects registry", () => {
  const insertBinding = (db: ReturnType<typeof openGlobal>, id: string) =>
    db.prepare("INSERT INTO session_bindings (session_id, worktree_root, bound_at) VALUES (?, ?, ?)").run(id, `/work/${id}`, 1);
  const bindingCount = (db: ReturnType<typeof openGlobal>, id: string) =>
    db.prepare("SELECT count(*) FROM session_bindings WHERE session_id=?").pluck().get(id);
  const removeDatabase = (file: string) => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  };

  it("recreates a deleted registry without closing an existing holder", () => {
    const before = new Set(process.listeners("exit"));
    const old = openGlobal();
    const file = old.raw.name;
    insertBinding(old, "old");
    const oldExit = process.listeners("exit").find(listener => !before.has(listener))!;
    removeDatabase(file);
    const current = openGlobal();
    insertBinding(current, "new");
    const snapshot = openGlobalReadOnly()!;
    try {
      expect(bindingCount(snapshot, "new")).toBe(1);
      expect(bindingCount(old, "old")).toBe(1);
    } finally { snapshot.close(); }
    oldExit(0);
    expect(openGlobal().raw).toBe(current.raw);
  });

  it("uses a registry recreated by another process", () => {
    const old = openGlobal();
    const file = old.raw.name;
    insertBinding(old, "old");
    removeDatabase(file);
    execFileSync(process.execPath, ["-e", "const Database = require('better-sqlite3'); new Database(process.argv[1]).close()", file], { cwd: process.cwd() });
    const current = openGlobal();
    insertBinding(current, "new");
    const snapshot = openGlobalReadOnly()!;
    try {
      expect(bindingCount(snapshot, "new")).toBe(1);
      expect(bindingCount(old, "old")).toBe(1);
    } finally { snapshot.close(); }
  });

  it("writes to the registry replaced by rename and keeps the old holder readable", () => {
    const old = openGlobal();
    const file = old.raw.name;
    insertBinding(old, "old");
    const source = scratchDbPath("registry-replacement-source");
    const replacement = scratchDbPath("registry-replacement");
    const fresh = openDbAt(source, "global");
    insertBinding(fresh, "replacement");
    fresh.close();
    copyFileSync(source, replacement);
    for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix, { force: true });
    renameSync(replacement, file);
    const current = openGlobal();
    insertBinding(current, "new");
    const snapshot = openGlobalReadOnly()!;
    try {
      expect(bindingCount(snapshot, "new")).toBe(1);
      expect(bindingCount(snapshot, "replacement")).toBe(1);
      expect(bindingCount(snapshot, "old")).toBe(0);
      expect(bindingCount(old, "old")).toBe(1);
    } finally { snapshot.close(); }
  });
  it("keeps writes visible after borrowed and independent connections close", () => {
    const writable = openGlobal();
    const file = writable.raw.name;
    writable.close();
    // A caller outside openGlobal still holds an independent connection.
    const active = openDbAt(file, "global", { checkpointOnClose: false });
    const wal = `${file}-wal`;
    const bound = join(dirname(file), "bound");
    try {
      const lookup = openGlobal();
      try {
        active.prepare("INSERT INTO session_bindings (session_id, worktree_root, bound_at) VALUES (?, ?, ?)").run("resumed", bound, 1);
        expect(statSync(wal).size).toBeGreaterThan(0);
      } finally { lookup.close(); }
      expect(statSync(wal).size).toBeGreaterThan(0);
      expect(active.prepare("SELECT worktree_root FROM session_bindings WHERE session_id=?").pluck().get("resumed")).toBe(bound);
    } finally { active.close(); }
    const next = openGlobal();
    try {
      expect(next.prepare("SELECT worktree_root FROM session_bindings WHERE session_id=?").pluck().get("resumed")).toBe(bound);
    } finally { next.close(); }
  });

  it("reuses the writer until the database code reloads and closes both at exit", async () => {
    const before = new Set(process.listeners("exit"));
    const first = openGlobal();
    const raw = first.raw;
    const file = raw.name;
    const firstProject = join(dirname(file), "project-a");
    const secondProject = join(dirname(file), "project-b");
    const readBinding = (db: typeof first, id: string) =>
      db.prepare("SELECT worktree_root FROM session_bindings WHERE session_id=?").pluck().get(id);
    const bind = first.prepare("INSERT INTO session_bindings (session_id, worktree_root, bound_at) VALUES (?, ?, ?)");
    let loaded: typeof import("../registry") | undefined;
    try {
      bind.run("first", firstProject, 1);
      bind.run("second", secondProject, 2);
      first.close();
      const next = openGlobal();
      try {
        expect(next.raw === raw).toBe(true);
        expect(readBinding(next, "second")).toBe(secondProject);
      } finally { next.close(); }

      // A rebuilt extension imports a new copy of this module in the same process.
      vi.resetModules();
      loaded = await import("../registry");
      loaded.setGlobalDbPathForTests(file);
      const reloaded = loaded.openGlobal();
      try {
        expect(reloaded.raw).not.toBe(raw);
        expect(readBinding(reloaded, "first")).toBe(firstProject);
        expect(readBinding(first, "first")).toBe(firstProject);
        const snapshot = openGlobalReadOnly()!;
        try {
          expect(snapshot.raw).not.toBe(raw);
          expect(snapshot.raw.readonly).toBe(true);
          expect(readBinding(snapshot, "second")).toBe(secondProject);
        } finally { snapshot.close(); }
      } finally { reloaded.close(); }

      // Invoke only these connections' exit listeners, not Vitest's own listeners.
      const listeners = process.listeners("exit").filter(listener => !before.has(listener));
      expect(listeners).toHaveLength(2);
      listeners[0]!(0);
      expect(raw.open).toBe(false);
      expect(loaded.openGlobal().raw).toBe(reloaded.raw);
      listeners[1]!(0);
      expect(reloaded.raw.open).toBe(false);
    } finally {
      first.close();
      loaded?.setGlobalDbPathForTests(null);
    }
  });

  it("reports SQLITE_CANTOPEN for an unreadable standalone snapshot", () => {
    const file = scratchDbPath("standalone-unreadable");
    openDbAt(file, "global").close();
    const mode = statSync(file).mode & 0o777;
    chmodSync(file, 0o000);
    try {
      try {
        openDbReadOnly(file)?.close();
        throw new Error("Expected the snapshot open to fail");
      } catch (error) {
        expect(error).toMatchObject({ code: "SQLITE_CANTOPEN" });
      }
    } finally { chmodSync(file, mode); }
  });

  it("still rejects a future schema on a reused connection", () => {
    const current = openGlobal();
    const other = openDb(current.raw.name, { checkpointOnClose: false });
    try {
      other.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
      expect(() => openGlobal()).toThrow(/Cannot open future core schema/);
    } finally {
      other.pragma(`user_version = ${SCHEMA_VERSION}`);
      other.close();
      current.close();
    }
  });

  it("rejects a read-only registry on its first open and recovers after access returns", () => {
    const file = scratchDbPath("first-open-permissions");
    openDbAt(file, "global").close();
    setGlobalDbPathForTests(file);
    const mode = statSync(file).mode & 0o777;
    chmodSync(file, 0o444);
    try {
      for (let i = 0; i < 2; i++) {
        expect(() => openGlobal()).toThrowError(expect.objectContaining({ code: "EACCES" }));
      }
    } finally { chmodSync(file, mode); }
    const recovered = openGlobal();
    insertBinding(recovered, "recovered");
    expect(bindingCount(recovered, "recovered")).toBe(1);
  });

  it("recovers a cached registry after write access returns", () => {
    const original = openGlobal();
    const file = original.raw.name;
    const mode = statSync(file).mode & 0o777;
    chmodSync(file, 0o444);
    try {
      expect(() => openGlobal()).toThrowError(expect.objectContaining({ code: "EACCES" }));
    } finally { chmodSync(file, mode); }
    const recovered = openGlobal();
    expect(recovered.raw).toBe(original.raw);
    insertBinding(recovered, "recovered");
    expect(bindingCount(recovered, "recovered")).toBe(1);
  });

  it.each([
    ["read-only snapshot", openGlobalReadOnly],
    ["roaming catalog snapshot", openRoamingCatalogReadOnly],
    ["writer", openGlobal],
  ] as const)("refuses a new %s after access to the registry is revoked", (_kind, open) => {
    const writer = openGlobal();
    const file = writer.raw.name;
    const reader = openGlobalReadOnly()!;
    try { reader.prepare("SELECT count(*) FROM projects").get(); } finally { reader.close(); }
    writer.close();
    const mode = statSync(file).mode & 0o777;
    chmodSync(file, 0o000);
    try {
      expect(() => open()?.close()).toThrow();
    } finally { chmodSync(file, mode); }
  });

  it("keys a git repo on worktree root and upserts the registry", () => {
    const repo = join(scratchDbPath("repo").replace(/\.db$/, ""), "wt");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const info = resolveProject(repo);
    expect(info.gitCommonDir).toBeTruthy();
    expect(info.projectKey).toBe(info.realPath); // Now keys on worktree root, not git common dir
    expect(info.repoKey).toBe(info.gitCommonDir); // But repo_key stores the git common dir
    expect(info.dbPath).toMatch(/\.spider[/\\]project\.db$/);

    const g = openGlobal();
    const row = g.prepare("SELECT project_key, db_path FROM projects WHERE project_key = ?").get(info.projectKey);
    g.close();
    expect(row).toBeTruthy();
  });

  it("keys a non-git dir on its real path", () => {
    const dir = join(scratchDbPath("plain").replace(/\.db$/, ""), "plain");
    mkdirSync(dir, { recursive: true });
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    try {
      process.env.GIT_CEILING_DIRECTORIES = join(dir, "..");
      const info = resolveProject(dir);
      expect(info.gitCommonDir).toBeUndefined();
      expect(info.projectKey).toBe(info.realPath);
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  });

  it("openProject resolves the registered db_path and migrates it", () => {
    const dir = join(scratchDbPath("open").replace(/\.db$/, ""), "p");
    mkdirSync(dir, { recursive: true });
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = join(dir, "..");
    try {
    const info = resolveProject(dir);
    const db = openProject(info.projectKey);
    const t = db.prepare("SELECT name FROM sqlite_master WHERE name = 'sessions'").get();
    db.close();
    expect(t).toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  });

  it("refuses a repo DB outside the Vitest fixture root before creating it", () => {
    const unsafe = join(process.cwd(), ".spider", "guard-rejected.db");
    expect(() => openDbAt(unsafe, "repo")).toThrow(/Vitest fixture/);
  });

  it("refuses real-checkout-shaped repo and worktree DB paths", () => {
    expect(() => openDbAt(join(process.cwd(), ".git", "spider", "repo.db"), "repo")).toThrow(/Vitest fixture/);
    expect(() => openDbAt(join(process.cwd(), ".spider", "project.db"), "worktree")).toThrow(/Vitest fixture/);
  });

  it("rejects the real checkout config path before any config read or write", () => {
    expect(() => assertTestConfigPath(join(process.cwd(), ".spider", "config.json"))).toThrow(/Vitest fixture/);
  });

  it("rejects a scratch-looking path outside the checkout test fixture roots without opening it", () => {
    const unsafe = join(process.cwd(), "docs", ".spider", "scratch", "not-a-fixture.db");
    expect(() => assertTestDbPath(unsafe)).toThrow(/Vitest fixture/);
  });

  it("refuses a fixture DB filename symlinked to a path outside the fixture root", () => {
    const target = join(process.cwd(), ".spider", "guard-symlink-target.db");
    const link = scratchDbPath("symlink-escape");
    // This target is a disposable empty test file, never a user's DB.
    writeFileSync(target, "");
    symlinkSync(target, link);
    try {
      expect(() => openDbAt(link, "repo")).toThrow(/Vitest fixture/);
    } finally {
      rmSync(link, { force: true });
      for (const suffix of ["", "-wal", "-shm"]) rmSync(target + suffix, { force: true });
    }
  });

  it("refuses a dangling scratch DB symlink before SQLite can create its outside target", () => {
    const target = join(process.cwd(), ".spider", "guard-dangling-target.db");
    const link = scratchDbPath("dangling-escape");
    expect(existsSync(target)).toBe(false);
    symlinkSync(target, link);
    try {
      expect(() => assertTestDbPath(link)).toThrow(/Vitest fixture/);
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(link, { force: true });
    }
  });

  it("openDbAt opens + migrates a DB at an explicit path (A3)", () => {
    const db = openDbAt(scratchDbPath("explicit"), "worktree");
    const t = db.prepare("SELECT name FROM sqlite_master WHERE name = 'sessions'").get();
    db.close();
    expect(t).toBeTruthy();
  });

  it("openProjectByPath opens the project DB for a real path (A3)", () => {
    const dir = join(scratchDbPath("bypath").replace(/\.db$/, ""), "p");
    mkdirSync(dir, { recursive: true });
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = join(dir, "..");
    try {
      const db = openProjectByPath(dir);
      const t = db.prepare("SELECT name FROM sqlite_master WHERE name = 'sessions'").get();
      db.close();
      expect(t).toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  });

  // Mutation: restore `const projectKey = gcd ?? realPath;` → this test MUST fail.
  it("registering worktree A then B of same repo yields TWO rows, openProject(A) returns A's DB", () => {
    const base = join(scratchDbPath("wt-collision").replace(/\.db$/, ""), "main");
    mkdirSync(base, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: base });
    execFileSync("git", ["config", "user.name", "test"], { cwd: base });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: base });
    execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: base });

    const wtB = join(base, "..", "wt-b");
    execFileSync("git", ["worktree", "add", wtB], { cwd: base });

    try {
      const infoA = resolveProject(base);
      const infoB = resolveProject(wtB);

      // Both worktrees of the same repo must have DISTINCT project keys
      expect(infoA.projectKey).not.toBe(infoB.projectKey);
      expect(infoA.dbPath).not.toBe(infoB.dbPath);

      // Registry must contain TWO rows, not one
      const g = openGlobal();
      const rows = g.prepare("SELECT project_key, db_path FROM projects ORDER BY project_key").all() as
        Array<{ project_key: string; db_path: string }>;
      g.close();
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const keysForThisRepo = rows.filter(r => r.project_key === infoA.projectKey || r.project_key === infoB.projectKey);
      expect(keysForThisRepo).toHaveLength(2);

      // Opening A's project by key must still return A's DB, not B's
      // Verify by writing a marker to A, then confirming B doesn't see it
      const dbA = openProject(infoA.projectKey);
      dbA.prepare("INSERT INTO sessions (id, started_at) VALUES (?, ?)").run("test-a", Date.now());
      dbA.close();

      const dbB = openProject(infoB.projectKey);
      const sessionInB = dbB.prepare("SELECT id FROM sessions WHERE id = ?").get("test-a");
      dbB.close();
      expect(sessionInB).toBeUndefined(); // B must not see A's session
    } finally {
      // Cleanup: remove worktree B and its directory
      try {
        execFileSync("git", ["worktree", "remove", "--force", wtB], { cwd: base });
      } catch { /* best effort */ }
    }
  });

  // Mutation: merge worktrees from different repos → this test fails.
  it("two distinct repos get distinct project keys (no over-merging)", () => {
    const repoA = join(scratchDbPath("repo-a").replace(/\.db$/, ""), "a");
    const repoB = join(scratchDbPath("repo-b").replace(/\.db$/, ""), "b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoA });
    execFileSync("git", ["init", "-q"], { cwd: repoB });

    const infoA = resolveProject(repoA);
    const infoB = resolveProject(repoB);

    expect(infoA.projectKey).not.toBe(infoB.projectKey);
    expect(infoA.gitCommonDir).not.toBe(infoB.gitCommonDir);

    const g = openGlobal();
    const countA = (g.prepare("SELECT COUNT(*) as c FROM projects WHERE project_key = ?").get(infoA.projectKey) as { c: number }).c;
    const countB = (g.prepare("SELECT COUNT(*) as c FROM projects WHERE project_key = ?").get(infoB.projectKey) as { c: number }).c;
    g.close();

    expect(countA).toBe(1);
    expect(countB).toBe(1);
  });

  // Mutation: throw when not in a git repo → this test fails.
  it("a non-git directory resolves and registers (fallback path intact)", () => {
    const dir = join(scratchDbPath("no-git").replace(/\.db$/, ""), "plain");
    mkdirSync(dir, { recursive: true });
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    try {
      process.env.GIT_CEILING_DIRECTORIES = join(dir, "..");
      expect(() => resolveProject(dir)).not.toThrow();
      const info = resolveProject(dir);
      expect(info.gitCommonDir).toBeUndefined();
      expect(info.repoKey).toBeUndefined();
      expect(info.projectKey).toBe(info.realPath);

      const g = openGlobal();
      const row = g.prepare("SELECT project_key FROM projects WHERE project_key = ?").get(info.projectKey);
      g.close();
      expect(row).toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  });

  // Mutation: duplicate rows on re-register → this test fails.
  it("re-registering the same worktree updates last_seen_at but does not duplicate rows", async () => {
    const dir = join(scratchDbPath("rere").replace(/\.db$/, ""), "wt");
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir });

    const info1 = resolveProject(dir);
    const g1 = openGlobal();
    const row1 = g1.prepare("SELECT last_seen_at FROM projects WHERE project_key = ?").get(info1.projectKey) as { last_seen_at: number };
    g1.close();

    // Wait a moment to ensure timestamp changes
    await new Promise((res) => setTimeout(res, 10));

    const info2 = resolveProject(dir);
    expect(info2.projectKey).toBe(info1.projectKey);

    const g2 = openGlobal();
    const row2 = g2.prepare("SELECT last_seen_at FROM projects WHERE project_key = ?").get(info2.projectKey) as { last_seen_at: number };
    const count = (g2.prepare("SELECT COUNT(*) as c FROM projects WHERE project_key = ?").get(info2.projectKey) as { c: number }).c;
    g2.close();

    expect(count).toBe(1); // Only one row, not duplicated
    expect(row2.last_seen_at).toBeGreaterThan(row1.last_seen_at);
  });

  // Mutation: repo_key not populated or differs → this test fails.
  it("repo_key is populated and identical for both worktrees of one repo", () => {
    const base = join(scratchDbPath("repo-key").replace(/\.db$/, ""), "main");
    mkdirSync(base, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: base });
    execFileSync("git", ["config", "user.name", "test"], { cwd: base });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: base });
    execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: base });

    const wtB = join(base, "..", "wt-b2");
    execFileSync("git", ["worktree", "add", wtB], { cwd: base });

    try {
      const infoA = resolveProject(base);
      const infoB = resolveProject(wtB);

      expect(infoA.repoKey).toBeTruthy();
      expect(infoB.repoKey).toBeTruthy();
      expect(infoA.repoKey).toBe(infoB.repoKey);
      expect(infoA.repoKey).toBe(infoA.gitCommonDir);

      const g = openGlobal();
      const rowA = g.prepare("SELECT repo_key FROM projects WHERE project_key = ?").get(infoA.projectKey) as { repo_key: string };
      const rowB = g.prepare("SELECT repo_key FROM projects WHERE project_key = ?").get(infoB.projectKey) as { repo_key: string };
      g.close();

      expect(rowA.repo_key).toBe(rowB.repo_key);
      expect(rowA.repo_key).toBe(infoA.gitCommonDir);
    } finally {
      try {
        execFileSync("git", ["worktree", "remove", "--force", wtB], { cwd: base });
      } catch { /* best effort */ }
    }
  });
});
