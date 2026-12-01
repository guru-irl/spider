// packages/db-core/src/registry.ts
import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { join, dirname } from "node:path";
import { openDb, openDbReadOnly, assertTestDbPath, type Db } from "./db";
import { migrate, SCHEMA_VERSION } from "./migrate";
import { paths, type Scope, worktreeRoot, repoRoot, gitCommonDir } from "./paths";
import { getBinding, bindSession } from "./bindings";
export { openRoamStoreReadOnly, roamReplicaPath } from "./roam/reads";

export interface ProjectInfo {
  projectKey: string;
  realPath: string;
  gitCommonDir?: string;
  repoKey?: string;
  dbPath: string;
  name?: string;
}

type RegistryConnection = { handle: Db; dev: number; ino: number; openDb: typeof openDb; close(): void };
// A rebuilt extension reloads this module without restarting the process.
const REGISTRIES = Symbol.for("spider.db-core.registry-connections.v2");
const host = globalThis as typeof globalThis & { [REGISTRIES]?: Map<string, RegistryConnection> };
const registries = host[REGISTRIES] ??= new Map<string, RegistryConnection>();

let _globalDbPathOverride: string | null = null;
/** Test-only: inject a scratch global DB path. Pass null to reset. */
export function setGlobalDbPathForTests(path: string | null): void {
  if (_globalDbPathOverride !== null && path !== _globalDbPathOverride) {
    registries.get(_globalDbPathOverride)?.close();
  }
  _globalDbPathOverride = path;
}
function globalDbPath(): string {
  return _globalDbPathOverride ?? join(paths.globalRoot, "spider.db");
}

export { repoRoot } from "./paths";

/**
 * Borrow the shared registry connection. `close()` does nothing.
 * Use `db.transaction(fn)`, not manual transactions. Do not change connection
 * state with pragmas, functions, extensions, ATTACH, or temporary tables.
 * Do not keep an iterator open across calls.
 */
export function openGlobal(): Db {
  const path = globalDbPath();
  const existing = registries.get(path);
  if (existing?.handle.raw.open) {
    assertTestDbPath(path);
    const identity = statSync(path, { throwIfNoEntry: false });
    if (identity && identity.dev === existing.dev && identity.ino === existing.ino && existing.openDb === openDb) {
      accessSync(path, constants.R_OK | constants.W_OK);
      // Another process may have upgraded or repaired the registry since we opened it.
      migrate(existing.handle, "global");
      return existing.handle;
    }
    registries.delete(path);
  } else {
    existing?.close();
  }
  assertTestDbPath(path);
  if (existsSync(path)) accessSync(path, constants.R_OK | constants.W_OK);
  // SQLite owns checkpointing; do not force a TRUNCATE behind a reader.
  const db = openDbAt(path, "global", { checkpointOnClose: false });
  let identity: Stats;
  try { identity = statSync(path); } catch (error) { db.close(); throw error; }
  // Callers borrow the handle, including callers that outlast the bind. Only
  // process shutdown closes the underlying connection, not a session reload.
  const handle: Db = { ...db, close() {} };
  function close() {
    if (registries.get(path)?.handle === handle) registries.delete(path);
    process.off("exit", close);
    if (db.raw.open) db.close();
  }
  registries.set(path, { handle, dev: identity.dev, ino: identity.ino, openDb, close });
  process.once("exit", close);
  return handle;
}

/** No create, migration, pragma, or checkpoint on snapshot reads. */
function openRegistryReadOnly(): Db | undefined {
  const path = globalDbPath();
  assertTestDbPath(path);
  // SQLite may reuse a descriptor from the shared writer.
  if (existsSync(path)) accessSync(path, constants.R_OK);
  return openDbReadOnly(path);
}
export const openGlobalReadOnly = (): Db | undefined => openRegistryReadOnly();
export const openRoamingCatalogReadOnly = (): Db | undefined => openRegistryReadOnly();
export const openRepoReadOnly = (repoKey: string): Db | undefined =>
  openDbReadOnly(join(repoKey, "spider", "repo.db"));
export const openDbReadOnlyAt = (dbPath: string): Db | undefined => openDbReadOnly(dbPath);

export function resolveProject(cwd: string, opts?: { sessionId?: string; explicitCwd?: boolean }): ProjectInfo {
  // Resolution order: explicit cwd > session binding > cwd's worktree root
  let resolvedCwd = cwd;
  const isExplicit = opts?.explicitCwd ?? true; // default to explicit for backward compat
  
  // If not explicit and we have a sessionId, check for binding
  if (!isExplicit && opts?.sessionId) {
    const g = openGlobal();
    try {
      const binding = getBinding(g, opts.sessionId);
      if (binding) {
        resolvedCwd = binding;
      } else {
        // No binding exists - check if we should auto-bind (promotes, never switches)
        // Auto-bind when resolving from a non-repo cwd (container or loose directory)
        const cwdIsRepo = gitCommonDir(cwd) !== undefined;
        if (!cwdIsRepo) {
          // Resolving from non-repo container - auto-bind to the resolved worktree
          const targetRoot = worktreeRoot(cwd);
          bindSession(g, opts.sessionId, targetRoot);
        }
      }
    } finally {
      g.close();
    }
  }
  
  const realPath = realpathSync(resolvedCwd);
  const gcd = gitCommonDir(resolvedCwd);
  const projectKey = worktreeRoot(resolvedCwd);
  const repoKey = gcd;
  const dbPath = join(paths.projectRoot(realPath), "project.db");
  const info: ProjectInfo = { projectKey, realPath, gitCommonDir: gcd, repoKey, dbPath };
  registerProject(info);
  return info;
}

export function registerProject(info: ProjectInfo): void {
  const g = openGlobal();
  try {
    const now = Date.now();
    g.withRetry(() => {
      g.prepare(
        `INSERT INTO projects (project_key, real_path, git_common_dir, repo_key, db_path, name, created_at, last_seen_at)
         VALUES (@project_key, @real_path, @git_common_dir, @repo_key, @db_path, @name, @now, @now)
         ON CONFLICT(project_key) DO UPDATE SET
           real_path = excluded.real_path,
           git_common_dir = excluded.git_common_dir,
           repo_key = excluded.repo_key,
           db_path = excluded.db_path,
           last_seen_at = excluded.last_seen_at`
      ).run({
        project_key: info.projectKey,
        real_path: info.realPath,
        git_common_dir: info.gitCommonDir ?? null,
        repo_key: info.repoKey ?? null,
        db_path: info.dbPath,
        name: info.name ?? null,
        now,
      });
    });
  } finally {
    g.close();
  }
}

export function openProject(projectKey: string): Db {
  const g = openGlobal();
  let dbPath: string;
  try {
    const row = g.prepare("SELECT db_path FROM projects WHERE project_key = ?").get(projectKey) as
      | { db_path: string } | undefined;
    if (!row) throw new Error(`openProject: unknown project_key ${projectKey}`);
    dbPath = row.db_path;
  } finally {
    g.close();
  }
  return openDbAt(dbPath, "worktree");
}

/** Open a repo-tier DB by its repo_key (git common dir). */
export function openRepo(repoKey: string): Db {
  const dbPath = join(repoKey, "spider", "repo.db");
  return openDbAt(dbPath, "repo");
}

/** Open a WAL Db at an explicit absolute path and migrate it (A3). Scope is inferred
 *  from the path (the global spider.db) unless passed explicitly. Used by import,
 *  cross-project reads, and tests that need an explicit-path open. */
export function openDbAt(absPath: string, scope?: Scope, options: { checkpointOnClose?: boolean } = {}): Db {
  assertTestDbPath(absPath);
  mkdirSync(dirname(absPath), { recursive: true });
  const db = openDb(absPath, { ...options, maxCoreSchemaVersion: SCHEMA_VERSION });
  const resolved: Scope = scope ?? (absPath === join(paths.globalRoot, "spider.db") ? "global" : "worktree");
  // Map "project" to "worktree" for the deprecated alias
  const actualScope = resolved === "project" ? "worktree" : resolved;
  try {
    migrate(db, actualScope);
    return db;
  } catch (error) {
    db.raw.close();
    throw error;
  }
}

/** Open a project's DB by its real path (explicit-path open; no registry key needed) (A3). */
export function openProjectByPath(realPath: string): Db {
  const dbPath = join(paths.projectRoot(realpathSync(realPath)), "project.db");
  return openDbAt(dbPath, "worktree");
}
