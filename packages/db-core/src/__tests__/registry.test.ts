// packages/db-core/src/__tests__/registry.test.ts
import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync, existsSync, statSync, renameSync, realpathSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { resolveProject, resolveProjectReadOnlyIn, registerProject, openGlobal, openGlobalReadOnly, openRoamingCatalogReadOnly, openProject, openProjectReadOnly, openDbAt, openForWrite, openProjectByPath, openRepo, openRepoReadOnly, setGlobalDbPathForTests } from "../registry";
import { paths, projectRoot, repoRoot, worktreeRoot } from "../paths";
import { claimMachineIdentity } from "../roam/machine";
import { writeRoamMachineRole } from "../roam/machine-role";
import { writeLocal } from "../roam/local-state";
import { verifyStoreLink } from "../roam/store-links";
import { registerLinkedFolder, repoKey, worktreeKey } from "./fixtures/store-links";
import { SCHEMA_VERSION } from "../migrate";
import { scratchDbPath, cleanupScratch } from "../testutil";
import { assertTestDbPath, assertTestConfigPath, openDb, openDbReadOnly } from "../db";
import * as dbCore from "../db";
import { fenceReplicaForMapping } from "../roam/apply";
import { ensureStoreLinkSchema } from "../roam/schema";

const defaultGlobalRoot = paths.globalRoot;
beforeEach(() => setGlobalDbPathForTests(scratchDbPath("global-registry")));
afterEach(() => { setGlobalDbPathForTests(null); paths.globalRoot = defaultGlobalRoot; vi.unstubAllEnvs(); cleanupScratch(); });

describe("projects registry", () => {
  const insertBinding = (db: ReturnType<typeof openGlobal>, id: string) =>
    db.prepare("INSERT INTO session_bindings (session_id, worktree_root, bound_at) VALUES (?, ?, ?)").run(id, `/work/${id}`, 1);
  const bindingCount = (db: ReturnType<typeof openGlobal>, id: string) =>
    db.prepare("SELECT count(*) FROM session_bindings WHERE session_id=?").pluck().get(id);
  const removeDatabase = (file: string) => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  };

  function isolatedRegistry() {
    const parent = dirname(scratchDbPath("registry-fixture"));
    const dir = mkdtempSync(join(parent, "registry-"));
    const file = join(dir, "spider.db");
    const before = new Set(process.listeners("exit"));
    const exitHandlers = () => process.listeners("exit").filter(listener => !before.has(listener));
    onTestFinished(() => {
      for (const listener of exitHandlers()) listener(0);
      rmSync(dir, { recursive: true, force: true });
    });
    setGlobalDbPathForTests(file);
    return { file, exitHandlers };
  }

  it("recreates a deleted registry without closing an existing holder or adding an exit listener", () => {
    const { file, exitHandlers } = isolatedRegistry();
    const old = openGlobal();
    const [oldExit] = exitHandlers();
    insertBinding(old, "old");
    removeDatabase(file);
    const current = openGlobal();
    insertBinding(current, "new");
    const snapshot = openGlobalReadOnly()!;
    try {
      expect(bindingCount(snapshot, "new")).toBe(1);
      expect(bindingCount(old, "old")).toBe(1);
    } finally { snapshot.close(); }
    expect(exitHandlers()).toHaveLength(1);
    oldExit!(0);
    expect(bindingCount(old, "old")).toBe(1);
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

  it("writes to a new registry at the same path and keeps the old holder readable", () => {
    const old = openGlobal();
    const file = old.raw.name;
    insertBinding(old, "old");
    old.pragma("wal_checkpoint(TRUNCATE)");
    for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix, { force: true });
    renameSync(file, `${file}.original`);
    const fresh = openDbAt(file, "global");
    insertBinding(fresh, "replacement");
    fresh.close();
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

  it("refreshes the writer on reload and closes both live connections with one exit listener", async () => {
    const { file, exitHandlers } = isolatedRegistry();
    const first = openGlobal();
    const raw = first.raw;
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

      // The dynamic import is part of the test: a rebuild evaluates a fresh DB module.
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

      // Invoke the registry's exit listener, not Vitest's own listeners.
      const listeners = exitHandlers();
      expect(listeners).toHaveLength(1);
      listeners[0]!(0);
      expect(raw.open).toBe(false);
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

  it("keeps native Git, non-Git, explicit, and bound project paths unchanged", () => {
    const parent = realpathSync(dirname(scratchDbPath("native-parity")));
    const checkout = join(parent, "checkout"), common = join(parent, "git-common");
    const sub = join(checkout, "nested"), alias = join(parent, "alias"), loose = join(parent, "loose");
    mkdirSync(sub, { recursive: true }); mkdirSync(loose);
    symlinkSync(sub, alias, "dir");
    vi.stubEnv("GIT_CEILING_DIRECTORIES", parent);
    execFileSync("git", ["init", "-q", "--separate-git-dir", common], { cwd: checkout });
    const catalog = openGlobal();
    catalog.prepare("INSERT INTO session_bindings VALUES (?, ?, ?)").run("bound", sub, 1);
    const pathsBefore = (info: ReturnType<typeof resolveProject>) => ({
      projectKey: info.projectKey, realPath: info.realPath, gitCommonDir: info.gitCommonDir,
      repoKey: info.repoKey, dbPath: info.dbPath,
    });
    const git = { projectKey: checkout, realPath: sub, gitCommonDir: common, repoKey: common,
      dbPath: join(checkout, ".spider", "project.db") };
    const plain = { projectKey: loose, realPath: loose, gitCommonDir: undefined, repoKey: undefined,
      dbPath: join(loose, ".spider", "project.db") };
    try {
      expect(pathsBefore(resolveProject(alias))).toEqual(git);
      expect(pathsBefore(resolveProject(loose, { sessionId: "bound", explicitCwd: false }))).toEqual(git);
      expect(pathsBefore(resolveProject(join(parent, "old cwd"), { sessionId: "bound", explicitCwd: false }))).toEqual(git);
      expect(pathsBefore(resolveProject(loose, { sessionId: "bound" }))).toEqual(plain);
      expect(pathsBefore(resolveProject(loose, { sessionId: "new", explicitCwd: false }))).toEqual(plain);
      expect(bindingCount(catalog, "new")).toBe(1);
      expect(catalog.prepare("SELECT worktree_root FROM session_bindings WHERE session_id='bound'").pluck().get()).toBe(sub);
      expect(existsSync(join(common, "spider"))).toBe(false);
      expect(existsSync(join(checkout, ".spider"))).toBe(false);
      expect(existsSync(join(loose, ".spider"))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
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

  it("refuses a relative DB path even outside Vitest's fixture guard", () => {
    const file = scratchDbPath("relative-open");
    vi.stubEnv("VITEST", "");
    try {
      expect(() => openDbAt(relative(process.cwd(), file), "repo").close()).toThrow(/absolute path/i);
      expect(existsSync(file)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["stores", "state"] as const)("requires opt-in to create a DB under roam/%s", directory => {
    const catalog = openGlobal(), root = dirname(catalog.raw.name);
    const parent = join(root, "roam", directory, "fixture");
    const file = join(parent, "repo.db");
    expect(() => openDbAt(file, "repo").close()).toThrow(/refusing to create/i);
    expect(existsSync(parent)).toBe(false);
    openDbAt(file, "repo", { allowRoamStoreCreation: true }).close();
    const reopened = openDbAt(file, "repo");
    try { expect(reopened.raw.name).toBe(file); } finally { reopened.close(); }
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

function linkedProjectFixture(storage: "private" | "native" = "private") {
  const catalog = openGlobal();
  const root = realpathSync(dirname(catalog.raw.name));
  paths.globalRoot = root;
  const cwd = join(root, "arrival"), outside = join(root, "outside");
  mkdirSync(cwd); mkdirSync(outside);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  let files: { project: string; repo: string; gitCommonDir: string } | undefined;
  if (storage === "native") {
    execFileSync("git", ["init", "-q"], { cwd });
    const gitCommonDir = join(cwd, ".git");
    files = { project: join(cwd, ".spider", "project.db"), repo: join(gitCommonDir, "spider", "repo.db"), gitCommonDir };
  }
  return { catalog, root, cwd, outside, ...registerLinkedFolder(catalog, cwd, files) };
}

const readdirOutsideGit = (cwd: string) => readdirSync(cwd).filter(entry => entry !== ".git");

it("does not look up a folder when the association table is empty", () => {
  const catalog = openGlobal(), cwd = join(dirname(catalog.raw.name), "native");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  ensureStoreLinkSchema(catalog);
  const queries: string[] = [];
  const realOpen = dbCore.openDbReadOnly;
  const open = vi.spyOn(dbCore, "openDbReadOnly").mockImplementation(file => {
    const db = realOpen(file);
    if (!db) return db;
    return { ...db, prepare(sql) {
      if (/\bFROM roam_folder_associations\b/i.test(sql)) queries.push(sql);
      return db.prepare(sql);
    } };
  });
  try {
    expect(worktreeRoot(cwd)).toBe(cwd);
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toMatch(/\bWHERE\b/i);
  } finally { open.mockRestore(); }
});

it.each(["absent", "directory", "dangling symlink"] as const)(
  "handles an unreadable catalog when the roam entry is %s", roamEntry => {
    const file = scratchDbPath("unreadable-catalog");
    const root = realpathSync(dirname(file)), cwd = join(root, "native"), roam = join(root, "roam");
    mkdirSync(cwd);
    execFileSync("git", ["init", "-q"], { cwd });
    openDbAt(file, "global").close();
    setGlobalDbPathForTests(file);
    if (roamEntry === "directory") mkdirSync(roam);
    if (roamEntry === "dangling symlink") symlinkSync(join(root, "missing"), roam, "dir");
    const project = resolveProject(cwd, { mode: "read-only" });
    openDbAt(project.repoDbPath, "repo").close();
    chmodSync(file, 0o000);
    const denied = expect.objectContaining({ code: "EACCES" });
    const resolveReadOnly = () => resolveProject(cwd, { mode: "read-only" });
    try {
      expect(() => openRoamingCatalogReadOnly()).toThrowError(denied);
      if (roamEntry === "absent") {
        expect(resolveReadOnly()).toMatchObject({ storage: "native", dbPath: join(cwd, ".spider", "project.db"), catalogUnavailable: true });
        expect(worktreeRoot(cwd)).toBe(cwd);
        expect(projectRoot(cwd)).toBe(join(cwd, ".spider"));
        const repo = openRepoReadOnly(project);
        try { expect(repo?.raw.name).toBe(project.repoDbPath); }
        finally { repo?.close(); }
        expect(repoRoot(cwd)).toBe(join(cwd, ".git", "spider"));
      } else {
        for (const resolve of [resolveReadOnly, () => worktreeRoot(cwd), () => projectRoot(cwd), () => repoRoot(cwd), () => openRepoReadOnly(project)]) {
          expect(resolve).toThrowError(denied);
        }
      }
      expect(() => openProjectByPath(cwd)).toThrowError(denied);
      expect(existsSync(join(cwd, ".spider"))).toBe(false);
    } finally { chmodSync(file, 0o600); }
  },
);

it("does not switch the associated DB after a clone", () => {
  const { root, cwd, worktree, repo } = linkedProjectFixture();
  const before = resolveProject(cwd);
  expect(before.gitCommonDir).toBeUndefined();
  expect(before.dbPath).toBe(worktree.file);
  expect(before.repoDbPath).toBe(repo.file);

  execFileSync("git", ["init", "-q"], { cwd });
  const after = resolveProject(cwd);
  expect(after.dbPath).toBe(before.dbPath);
  expect(after.repoDbPath).toBe(before.repoDbPath);
  expect(after).toMatchObject({
    cwd, worktreeRoot: cwd, projectKey: cwd, realPath: cwd, gitCommonDir: join(cwd, ".git"),
    repoKey: "fixture-repo", storage: "private", storeKeys: { worktree: worktreeKey, repo: repoKey },
    stateRoot: join(root, "roam", "state", createHash("sha256").update(worktreeKey).digest("hex")),
  });
  for (const [open, path] of [
    [() => openProject(after.projectKey), worktree.file],
    [() => openProjectByPath(cwd), worktree.file],
    [() => openRepo(after), repo.file],
    [() => openRepo(after.repoKey!), repo.file],
    [() => openRepoReadOnly(repoKey)!, repo.file],
  ] as const) {
    const handle = open();
    try { expect(handle.raw.name).toBe(path); } finally { handle.close(); }
  }
  expect(readdirOutsideGit(cwd)).toEqual([]);
  expect(existsSync(join(cwd, ".git", "spider"))).toBe(false);

  const child = join(cwd, "child"); mkdirSync(child);
  expect(resolveProject(child)).toMatchObject({ cwd: child, realPath: child, projectKey: cwd, dbPath: worktree.file });
  expect(worktreeRoot(child)).toBe(cwd);
  expect(projectRoot(child)).toBe(after.stateRoot);
  expect(repoRoot(child)).toBe(dirname(repo.file));
  expect(paths.logs("project", child)).toBe(join(after.stateRoot, "logs"));
  expect(paths.scratch("worktree", child)).toBe(join(after.stateRoot, "agent-tmp"));
  expect(paths.scratch("repo", child)).toBe(join(after.stateRoot, "agent-tmp"));
});

it.each(["missing worktree", "replaced repo", "symlinked worktree", "symlinked stores parent"] as const)(
  "refuses every associated resolve and write open with a %s store", which => {
  const { catalog, cwd, worktree, repo } = linkedProjectFixture();
  const before = resolveProject(cwd);
  const file = which === "replaced repo" ? repo.file : worktree.file;
  const target = which === "symlinked stores parent" ? dirname(file) : file;
  renameSync(target, `${target}.original`);
  if (which === "replaced repo") copyFileSync(`${target}.original`, target); // same SQLite contents, different inode
  if (which.startsWith("symlinked")) symlinkSync(`${target}.original`, target, which === "symlinked stores parent" ? "dir" : "file");
  const rows = () => ({ projects: catalog.prepare("SELECT * FROM projects").all(),
    bindings: catalog.prepare("SELECT * FROM session_bindings").all(),
    links: catalog.prepare("SELECT * FROM roam_store_links").all() });
  const saved = rows();
  for (const read of [
    () => resolveProject(cwd, { mode: "read-only" }),
    () => worktreeRoot(cwd), () => projectRoot(cwd), () => repoRoot(cwd),
    () => openProject(before.projectKey).close(), () => openProjectByPath(cwd).close(),
    () => openRepo(before).close(), () => openRepoReadOnly(before)?.close(),
  ]) expect(read).toThrow(/store link/i);
  expect(rows()).toEqual(saved);
  expect(readdirSync(cwd)).toEqual([]);
  if (which === "missing worktree") expect(existsSync(file)).toBe(false);
});

it.each(["directory", "symlink"] as const)("does not fall back after a replacement %s takes the associated path", replacement => {
  const { cwd, outside } = linkedProjectFixture();
  const info = resolveProject(cwd);
  renameSync(cwd, `${cwd}-old`);
  if (replacement === "directory") mkdirSync(cwd);
  else symlinkSync(outside, cwd, "dir");
  expect(() => resolveProject(cwd, { mode: "read-only" })).toThrow(/folder association/i);
  expect(() => openProject(info.projectKey).close()).toThrow(/folder association/i);
  expect(readdirSync(outside)).toEqual([]);
});

it("uses the same private paths in a fresh process with this SPIDER_GLOBAL_ROOT", () => {
  const root = join(realpathSync(dirname(scratchDbPath("process-root"))), "process-root");
  setGlobalDbPathForTests(join(root, "spider.db"));
  const { cwd, worktree, repo } = linkedProjectFixture();
  const child = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      try { return next(specifier, context); }
      catch (error) {
        if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(specifier + '.ts', context);
        throw error;
      }
    }});
    const { resolveProject, openProjectByPath, projectRoot, repoRoot } = await import('./packages/db-core/src/index.ts');
    const cwd = process.argv[1];
    const info = resolveProject(cwd, { mode: 'read-only' });
    const db = openProjectByPath(cwd);
    try { console.log(JSON.stringify([info.dbPath, info.repoDbPath, projectRoot(cwd), repoRoot(cwd), db.raw.name])); }
    finally { db.close(); }
  `, cwd], { encoding: "utf8", env: { ...process.env, SPIDER_GLOBAL_ROOT: root } });
  expect(JSON.parse(child)).toEqual([worktree.file, repo.file,
    join(root, "roam", "state", createHash("sha256").update(worktreeKey).digest("hex")), dirname(repo.file), worktree.file]);
  expect(readdirSync(cwd)).toEqual([]);
});

it("uses a local placement ahead of binding only for an implicit cwd", () => {
  const { catalog, root, cwd, outside, worktree, repo } = linkedProjectFixture();
  const stale = join(root, "stale-bound"); mkdirSync(stale);
  catalog.prepare("INSERT INTO session_bindings VALUES (?, ?, ?)").run("managed", stale, 1);
  const placement = { version: 1, sessionId: "managed", machineId: worktree.machineId, historyMachine: worktree.machineId,
    cwd, file: join(root, "session.jsonl"), logicalPath: ["src", "arrival"], stores: [worktreeKey, repoKey], nativeOrigin: null };
  writeLocal(catalog, "relocate-managed", "managed", placement);
  const rows = () => ({ projects: catalog.prepare("SELECT * FROM projects").all(), bindings: catalog.prepare("SELECT * FROM session_bindings").all(),
    placements: catalog.prepare("SELECT * FROM roam_cursors").all() });
  const saved = rows();
  const implicit = { sessionId: "managed", explicitCwd: false, mode: "read-only" } as const;
  expect(resolveProject(outside, implicit)).toMatchObject({ cwd: outside, realPath: cwd, worktreeRoot: cwd, dbPath: worktree.file, repoDbPath: repo.file });
  expect(resolveProject(outside, { ...implicit, explicitCwd: true })).toMatchObject({ cwd: outside, realPath: outside, storage: "native", dbPath: join(outside, ".spider", "project.db") });
  expect(rows()).toEqual(saved);
  writeLocal(catalog, "relocate-managed", "managed", { ...placement, version: 0 });
  expect(() => resolveProject(outside, implicit)).toThrow(/legacy-record-unconverted/);
  catalog.prepare("INSERT INTO roam_cursors VALUES ('', ?, 0)").run('spider-local:relocate-managed:["malformed",');
  expect(resolveProject(outside, { ...implicit, sessionId: "ordinary" }).dbPath).toBe(join(outside, ".spider", "project.db"));
  expect(catalog.prepare("SELECT * FROM session_bindings").all()).toEqual(saved.bindings);
  expect(readdirSync(outside)).toEqual([]);
});

it.each(["bound", "unbound"] as const)("refuses an unconverted %s placement without native fallback", kind => {
  const { catalog, cwd, outside, root, worktree } = linkedProjectFixture();
  const bound = join(root, "bound"); mkdirSync(bound);
  writeRoamMachineRole(catalog, { version: 1, role: "box", machineId: worktree.machineId, hubMachineId: "22222222-2222-4222-8222-222222222222" });
  const sessionId = "legacy";
  writeLocal(catalog, "relocate-managed", sessionId, {
    sessionId, machineId: worktree.machineId, historyMachine: worktree.machineId, cwd,
    repoKey: "fixture-repo", workspaceId: "arrival", repository: "fixture-repo",
    file: join(root, "session.jsonl"), stores: ["global", repoKey, worktreeKey],
  });
  if (kind === "bound") catalog.prepare("INSERT INTO session_bindings VALUES (?, ?, ?)").run(sessionId, bound, 1);
  for (const mode of ["read-only", "register"] as const) {
    expect(() => resolveProject(outside, { sessionId, explicitCwd: false, mode })).toThrow(/legacy-record-unconverted/);
  }
  expect(readdirSync(outside)).toEqual([]);
  expect(readdirSync(bound)).toEqual([]);
});

it("keeps a native placement's bound context separate from its launch cwd", () => {
  const { catalog, cwd, outside, root, worktree, repo } = linkedProjectFixture("native");
  writeLocal(catalog, "relocate-managed", "returned", { version: 1, sessionId: "returned", machineId: worktree.machineId,
    cwd: outside, stores: [worktreeKey, repoKey] });
  catalog.prepare("INSERT INTO session_bindings VALUES (?, ?, ?)").run("returned", join(root, "obsolete-binding"), 1);
  const info = resolveProject(outside, { sessionId: "returned", explicitCwd: false });
  expect(info).toMatchObject({ cwd: outside, realPath: cwd, projectKey: cwd, dbPath: worktree.file, repoDbPath: repo.file });
  const worktreeDb = openProject(info.projectKey), repoDb = openRepo(info);
  try { expect([worktreeDb.raw.name, repoDb.raw.name]).toEqual([worktree.file, repo.file]); }
  finally { worktreeDb.close(); repoDb.close(); }
  expect(resolveProject(outside, { sessionId: "returned" }).dbPath).toBe(join(outside, ".spider", "project.db"));
  expect(readdirSync(outside)).toEqual([]);
});

it.each(["state removed", "folder removed", "bound elsewhere"] as const)("keeps a native placement usable after %s", change => {
  const { catalog, cwd, outside, root, worktree } = linkedProjectFixture("native");
  const opts = { sessionId: "returned", explicitCwd: false } as const;
  writeLocal(catalog, "relocate-managed", "returned", { version: 1, sessionId: "returned", machineId: worktree.machineId,
    cwd, stores: [worktreeKey, repoKey] });
  expect(resolveProject(outside, opts).storeKeys).toEqual({ worktree: worktreeKey, repo: repoKey });

  const bound = join(root, "bound");
  if (change === "bound elsewhere") {
    mkdirSync(bound);
    catalog.prepare("INSERT INTO session_bindings VALUES (?, ?, ?)").run("returned", bound, 1);
  }
  if (change === "folder removed") rmSync(cwd, { recursive: true });
  else rmSync(dirname(worktree.file), { recursive: true });
  const target = change === "folder removed" ? outside : change === "bound elsewhere" ? bound : cwd;
  for (const mode of ["register", "read-only"] as const) {
    const info = resolveProject(outside, { ...opts, mode });
    expect(info).toMatchObject({ cwd: outside, realPath: target, storage: "native", dbPath: join(target, ".spider", "project.db") });
    expect(info.storeKeys).toBeUndefined();
  }
  expect(() => verifyStoreLink(catalog, worktreeKey)).toThrow(/store link/i);
});

it.each(["without link tables", "with an unrelated association"] as const)("opens and resolves existing native stores under a catalog writer %s", variant => {
  const catalog = openGlobal(), root = realpathSync(dirname(catalog.raw.name));
  const cwd = join(root, "native"); mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  const info = resolveProject(cwd);
  openProjectByPath(cwd).close(); openRepo(info).close();
  if (variant === "with an unrelated association") {
    const other = join(root, "arrival"); mkdirSync(other);
    registerLinkedFolder(catalog, other);
  }
  const publisher = openDb(catalog.raw.name, { checkpointOnClose: false });
  const timeout = catalog.raw.pragma("busy_timeout", { simple: true });
  catalog.raw.pragma("busy_timeout = 0");
  try {
    publisher.raw.transaction(() => {
      for (const [open, path] of [
        [() => openProjectByPath(cwd), info.dbPath], [() => openRepo(info), info.repoDbPath],
        [() => openProject(info.projectKey), info.dbPath],
      ] as const) {
        const db = open();
        try { expect(db.raw.name).toBe(path); } finally { db.close(); }
      }
      expect(resolveProject(cwd)).toEqual(info);
    }).immediate();
  } finally { catalog.raw.pragma(`busy_timeout = ${timeout}`); publisher.close(); }
});

it("selects only committed associations for reads and fences writable opens during publication", () => {
  const catalog = openGlobal(), root = realpathSync(dirname(catalog.raw.name));
  const cwd = join(root, "publication"); mkdirSync(cwd);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const before = resolveProject(cwd);
  catalog.raw.transaction(() => {
    registerLinkedFolder(catalog, cwd);
    expect(resolveProject(cwd, { mode: "read-only" })).toEqual(before);
    expect(openRepoReadOnly(before)).toBeUndefined();
  }).immediate();
  const after = resolveProject(cwd, { mode: "read-only" });
  expect(after.dbPath).not.toBe(before.dbPath);
  expect(() => openRepoReadOnly(before)).toThrow(/store link changed/i);
  const publisher = openDb(catalog.raw.name, { checkpointOnClose: false });
  const timeout = catalog.raw.pragma("busy_timeout", { simple: true });
  catalog.raw.pragma("busy_timeout = 0");
  try {
    publisher.raw.transaction(() => {
      for (const open of [() => openProject(after.projectKey).close(), () => openProjectByPath(cwd).close(), () => openRepo(after).close()])
        expect(open).toThrowError(expect.objectContaining({ code: "SQLITE_BUSY" }));
      const reader = openRepoReadOnly(after)!;
      try { expect(reader.raw.name).toBe(after.repoDbPath); } finally { reader.close(); }
    }).immediate();
  } finally { catalog.raw.pragma(`busy_timeout = ${timeout}`); publisher.close(); }
  const writer = openProject(after.projectKey);
  try { expect(writer.raw.name).toBe(after.dbPath); } finally { writer.close(); }
  expect(readdirSync(cwd)).toEqual([]);
});

it("does not reopen a private DB from a projects row after its association is lost", () => {
  const { catalog, cwd, worktree } = linkedProjectFixture();
  const { projectKey } = resolveProject(cwd);
  catalog.exec("DROP TABLE roam_folder_associations; DROP TABLE roam_store_links");
  renameSync(worktree.file, `${worktree.file}.original`);
  expect(() => openProject(projectKey).close()).toThrow(/missing folder association/i);
  expect(existsSync(worktree.file)).toBe(false);
  expect(readdirSync(cwd)).toEqual([]);
});

it("shares a verified native repo by Git common directory without sharing project stores", () => {
  const { cwd, root, repo } = linkedProjectFixture("native");
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "init"], { cwd });
  const sibling = join(root, "sibling");
  execFileSync("git", ["worktree", "add", "--detach", sibling], { cwd });
  const info = resolveProject(sibling);
  expect(info).toMatchObject({ projectKey: sibling, cwd: sibling, realPath: sibling, worktreeRoot: sibling,
    repoKey: "fixture-repo", repoDbPath: repo.file, dbPath: join(sibling, ".spider", "project.db"), storage: "native" });
  expect(info.storeKeys).toBeUndefined();
  const read = openRepoReadOnly(info)!;
  try { expect(read.raw.name).toBe(repo.file); } finally { read.close(); }
  expect(existsSync(join(sibling, ".spider"))).toBe(false);
});

it("keeps native paths usable when strict store proof fails after a replacement", () => {
  const { catalog, cwd, repo } = linkedProjectFixture("native");
  const before = resolveProject(cwd);
  expect(before.storeKeys).toEqual({ worktree: worktreeKey, repo: repoKey });
  renameSync(repo.file, `${repo.file}.original`);
  copyFileSync(`${repo.file}.original`, repo.file);
  expect(() => verifyStoreLink(catalog, repoKey)).toThrow(/store link/i);
  const after = resolveProject(cwd);
  expect(after).toMatchObject({ storage: "native", dbPath: before.dbPath, repoDbPath: before.repoDbPath, repoKey: join(cwd, ".git") });
  expect(after.storeKeys).toBeUndefined();
  const writer = openRepo(after);
  try { expect(writer.raw.name).toBe(repo.file); } finally { writer.close(); }
  const handle = openRepoReadOnly(after)!;
  try { expect(handle.raw.name).toBe(repo.file); } finally { handle.close(); }
});

it("derives fresh native project paths instead of reopening a stale linked locator from projects", () => {
  const catalog = openGlobal(), root = realpathSync(dirname(catalog.raw.name));
  paths.globalRoot = root;
  const cwd = join(root, "native-cwd"); mkdirSync(cwd);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const file = join(root, "old-context", ".spider", "project.db");
  registerLinkedFolder(catalog, cwd, { project: file, repo: join(root, "old-context", ".spider", "repo.db") });
  const linked = resolveProject(cwd);
  expect(linked.dbPath).toBe(file);
  renameSync(file, `${file}.original`);
  const opened = openProject(linked.projectKey);
  try { expect(opened.raw.name).toBe(join(cwd, ".spider", "project.db")); } finally { opened.close(); }
  expect(existsSync(file)).toBe(false);
});

it("gives another worktree of a private arrival its own project store and the shared repo store", () => {
  const { cwd, root, repo, worktree } = linkedProjectFixture();
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "init"], { cwd });
  const sibling = join(root, "sibling"), file = join(sibling, ".spider", "project.db");
  execFileSync("git", ["worktree", "add", "--detach", sibling], { cwd });
  expect(repoRoot(sibling)).toBe(dirname(repo.file));
  const info = resolveProject(sibling);
  expect(info).toMatchObject({ projectKey: sibling, worktreeRoot: sibling, dbPath: file, repoDbPath: repo.file, storage: "native" });
  expect(info.storeKeys).toBeUndefined();
  const sessions = (db: dbCore.Db) => { try { return db.prepare("SELECT id FROM sessions").pluck().all(); } finally { db.close(); } };
  const own = openProjectByPath(sibling);
  try {
    expect(own.raw.name).toBe(file);
    own.prepare("INSERT INTO sessions(id,started_at) VALUES ('sibling-session',1)").run();
  } finally { own.close(); }
  const shared = openRepo(info);
  try { expect(shared.raw.name).toBe(repo.file); } finally { shared.close(); }
  expect(sessions(openProject(info.projectKey))).toEqual(["sibling-session"]);
  expect(sessions(dbCore.openDbReadOnly(worktree.file)!)).toEqual(["linked"]);
  expect(resolveProject(cwd)).toMatchObject({ dbPath: worktree.file, storage: "private" });
  expect(existsSync(join(cwd, ".git", "spider"))).toBe(false);
});

it("keeps a sibling worktree writable on a box when the arrival's project store is gone", () => {
  const { catalog, cwd, root, repo, worktree } = linkedProjectFixture();
  markCatalogAsBox(catalog, root);
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "init"], { cwd });
  const sibling = join(root, "sibling");
  execFileSync("git", ["worktree", "add", "--detach", sibling], { cwd });
  renameSync(worktree.file, `${worktree.file}.gone`);
  const info = resolveProject(sibling);
  for (const [scope, file] of [["worktree", join(sibling, ".spider", "project.db")], ["repo", repo.file]] as const) {
    const db = openForWrite(info, scope);
    try { expect(db.raw.name).toBe(file); } finally { db.close(); }
  }
  expect(() => resolveProject(cwd)).toThrow(/store link/i);
  expect(existsSync(worktree.file)).toBe(false);
});

it("does not derive a database filename from an unverified repo identity", () => {
  const base = realpathSync(dirname(scratchDbPath("unknown-repo")));
  const bogus = join(base, "not-git"); mkdirSync(bogus);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", base);
  expect(() => openRepo(bogus).close()).toThrow(/repo identity/i);
  expect(openRepoReadOnly(bogus)).toBeUndefined();
  expect(readdirSync(bogus)).toEqual([]);
});


it.each(["a box", "an unreadable second role read"] as const)("uses the catalog role for stale native fallback on %s", condition => {
  const { catalog, cwd, root, worktree } = linkedProjectFixture("native");
  const machineId = catalog.prepare("SELECT machine_id FROM roam_meta").pluck().get() as string;
  if (condition === "a box") {
    claimMachineIdentity(root, machineId);
    writeRoamMachineRole(catalog, { version: 1, role: "box", machineId, hubMachineId: "22222222-2222-4222-8222-222222222222" });
  }
  writeLocal(catalog, "relocate-managed", "managed", { version: 1, sessionId: "managed", machineId, cwd, stores: [worktreeKey, repoKey] });
  renameSync(worktree.file, worktree.file + ".old");
  // The role read is a second read-only open after the resolver's snapshot.
  const open = dbCore.openDbReadOnly;
  let calls = 0;
  const fault = condition === "an unreadable second role read" ? vi.spyOn(dbCore, "openDbReadOnly").mockImplementation(file => {
    if (file === catalog.raw.name && ++calls % 2 === 0) throw new Error("role read failed");
    return open(file);
  }) : undefined;
  try {
    if (condition === "a box") {
      expect(() => resolveProject(cwd, { mode: "read-only" })).toThrow(/box.*native/i);
      expect(() => resolveProject(cwd, { mode: "read-only", sessionId: "managed", explicitCwd: false })).toThrow(/box.*native/i);
    } else {
      expect(resolveProject(cwd, { mode: "read-only" }).storage).toBe("native");
      expect(resolveProject(cwd, { mode: "read-only", sessionId: "managed", explicitCwd: false }).storage).toBe("native");
    }
    expect(existsSync(worktree.file)).toBe(false);
  } finally { fault?.mockRestore(); }
});

function markCatalogAsBox(catalog: ReturnType<typeof openGlobal>, root: string): string {
  const machineId = catalog.prepare("SELECT machine_id FROM roam_meta").pluck().get() as string;
  claimMachineIdentity(root, machineId);
  writeRoamMachineRole(catalog, { version: 1, role: "box", machineId, hubMachineId: "22222222-2222-4222-8222-222222222222" });
  return machineId;
}

it("refuses stale native folder and placement links in a box catalog opened from a different root", () => {
  const { catalog, cwd, root, worktree } = linkedProjectFixture("native");
  const machineId = markCatalogAsBox(catalog, root);
  writeLocal(catalog, "relocate-managed", "managed", { version: 1, sessionId: "managed", machineId, cwd, stores: [worktreeKey, repoKey] });
  const source = openDb(catalog.raw.name, { fileMustExist: true, checkpointOnClose: false });
  try {
    const other = scratchDbPath("non-roaming-default");
    paths.globalRoot = dirname(other);
    setGlobalDbPathForTests(other);
    openGlobal();
    renameSync(worktree.file, worktree.file + ".old");
    expect(() => resolveProjectReadOnlyIn(source, cwd)).toThrow(/box.*native/i);
    expect(() => resolveProjectReadOnlyIn(source, cwd, "managed")).toThrow(/box.*native/i);
    expect(existsSync(worktree.file)).toBe(false);
  } finally { source.close(); }
});

it.each(["directory", "database", "sidecar"] as const)("refuses ordinary native resolution when the linked %s is writable by other users", kind => {
  const { cwd, repo } = linkedProjectFixture("native");
  const target = kind === "directory" ? dirname(repo.file) : kind === "database" ? repo.file : `${repo.file}-journal`;
  if (kind === "sidecar") writeFileSync(target, "");
  chmodSync(target, kind === "directory" ? 0o770 : 0o660);
  expect(() => resolveProject(cwd, { mode: "read-only" })).toThrow(
    `Cannot use linked store ${repoKey}: ${target} is writable by other users. Restrict its permissions and retry.`,
  );
});

it.each(["worktree", "repo"] as const)("refuses the fenced native %s DB after box cutover without an association", scope => {
  const catalog = openGlobal(), root = realpathSync(dirname(catalog.raw.name));
  paths.globalRoot = root;
  markCatalogAsBox(catalog, root);
  const cwd = join(root, "native-cwd");
  mkdirSync(cwd);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const project = resolveProject(cwd);
  openProject(project.projectKey).close();
  openRepo(project).close();
  const file = scope === "worktree" ? project.dbPath : project.repoDbPath;
  const key = scope === "worktree" ? worktreeKey : repoKey;
  const db = openDbAt(file, scope);
  try {
    db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
    fenceReplicaForMapping(db, key, { file: join(root, "private-db"), device: "1", inode: "1", clearOnCancel: false });
  } finally { db.close(); }
  const error = `Cannot open fenced native store on a box: ${file}. Use the linked private store.`;
  const expectRefusal = (open: () => { close(): void } | undefined) => expect(() => open()?.close()).toThrow(error);
  expect(() => resolveProject(cwd)).toThrow(error);
  expect(() => resolveProject(cwd, { mode: "read-only" })).toThrow(error);
  if (scope === "worktree") {
    expectRefusal(() => openProjectByPath(cwd));
    expectRefusal(() => openProject(project.projectKey));
    expectRefusal(() => openProjectReadOnly(project));
  } else {
    expectRefusal(() => openRepo(project));
    expectRefusal(() => openRepoReadOnly(project));
  }
});
