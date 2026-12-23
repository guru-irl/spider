import { existsSync, lstatSync } from "node:fs";
import { cutoverBeforePiResolution } from "@spider/roam/relocate/context-cutover";
import { paths, openDb, openProjectReadOnly, openRoamingCatalogReadOnly, resolveProject, openForWrite, openEmptyStore, openExistingStore, type Db, type ProjectInfo } from "@spider/db-core";
import { resolveSessionReplica } from "@spider/db-core/roam/catalog";
import { readLocalStorePlacement } from "@spider/db-core/roam/store-links";

export function openSessionHistoryDb(sessionCwd: string, sessionId: string): { db: Db; dbPath: string; project?: ProjectInfo } {
  if (!cutoverBeforePiResolution(paths.globalRoot, sessionId)) throw new Error("legacy-record-unconverted: session history store");
  const global = openRoamingCatalogReadOnly();
  try {
    if (global && readLocalStorePlacement(global, sessionId)?.kind !== "linked" && global.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'roam_locations'").get()) {
      const known = global.prepare("SELECT 1 FROM roam_locations WHERE session_id = ?").get(sessionId);
      if (known) {
        const replica = resolveSessionReplica(global, sessionId);
        if (!replica) throw new Error("Session history replica is unavailable");
        return { db: replica.db, dbPath: replica.db.raw.name };
      }
    }
    const project = resolveSessionProject(sessionCwd, sessionId, "read-only");
    const db = openProjectReadOnly(project);
    if (!db && (project.storage !== "native" || project.storeKeys)) throw new Error("Session history database is unavailable");
    return { db: db ?? openEmptyStore("worktree"), dbPath: project.dbPath, project };
  } finally { global?.close(); }
}

/** History notifications never create a missing destination. Native project
 * history is promoted before writing; replica history uses its proved path. */
export function openExistingSessionHistoryWriter(cwd: string, sessionId: string, sessionName?: string): Db {
  const history = openSessionHistoryDb(cwd, sessionId);
  const missing = history.db.raw.memory;
  history.db.close();
  if (missing) throw new Error("Session history database is unavailable");
  if (!history.project) return openDb(history.dbPath, { fileMustExist: true });
  const db = openExistingStore(history.project, "worktree");
  if (!db) throw new Error("Session history database is unavailable");
  try { return openForWrite(history.project, "worktree", sessionId, db, sessionName); }
  catch (error) { db.close(); throw error; }
}

/** Resolve a session-owned project; a child always uses its own explicit cwd. */
export function resolveSessionRunProject(sessionCwd: string, sessionId: string, mode: "register" | "read-only" = "read-only"): ProjectInfo {
  if (!cutoverBeforePiResolution(paths.globalRoot, sessionId)) throw new Error("legacy-record-unconverted: session run store");
  return resolveSessionProject(sessionCwd, sessionId, mode);
}

function resolveSessionProject(cwd: string, sessionId: string, mode: "register" | "read-only"): ProjectInfo {
  return resolveProject(cwd, { sessionId, explicitCwd: process.env.PI_SUBAGENT_CHILD === "1", mode });
}

/** A decision store can intentionally differ from a bound session's store. */
export function ownsSessionStore(project: ProjectInfo, cwd: string, sessionId: string): boolean {
  if (!sessionId || process.env.PI_SUBAGENT_CHILD === "1") return false;
  try {
    const owner = resolveSessionRunProject(cwd, sessionId);
    return owner.dbPath === project.dbPath && owner.repoDbPath === project.repoDbPath &&
      owner.storage === project.storage && owner.storeKeys?.worktree === project.storeKeys?.worktree;
  } catch { return false; }
}

/** Local config and transcript files follow private placement, not a native memory binding. */
export function sessionStateProject(sessionCwd: string, sessionId: string, resolved: ProjectInfo): ProjectInfo | string {
  if (resolved.storage !== "private") return sessionCwd;
  const catalog = openRoamingCatalogReadOnly();
  try {
    const placement = catalog && sessionId ? readLocalStorePlacement(catalog, sessionId) : undefined;
    if (placement?.kind === "linked" && placement.worktreeKey === resolved.storeKeys?.worktree &&
        placement.repoKey === resolved.storeKeys?.repo) return resolved;
  } finally { catalog?.close(); }
  try {
    const unbound = resolveProject(sessionCwd, { explicitCwd: true, mode: "read-only" });
    return unbound.storage === "private" ? resolved : sessionCwd;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return sessionCwd;
    throw error;
  }
}

/** Add the deferred startup row without changing a session that was already started. */
function ensureFirstWriteSession(db: Db, project: ProjectInfo, sessionId?: string, ctx?: unknown): void {
  if (!sessionId || project.storage !== "native") return;
  const sm = (ctx as { sessionManager?: { getSessionName?(): string | undefined } } | undefined)?.sessionManager;
  const name = sm?.getSessionName?.()?.trim() || null;
  db.prepare("INSERT OR IGNORE INTO sessions(id,name,reason,started_at) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id=?)")
    .run(sessionId, name, "first-write", Date.now(), sessionId);
}

/** Startup bookkeeping must not mutate an unregistered or incomplete native store.
 * Real writers use openForWrite, which prepares and proves the full pair. */
export function preparedForBackgroundWrites(project: ProjectInfo): boolean {
  if (project.catalogUnavailable) return false;
  // Linked projects were already proved from their folder association and both
  // store links. They need no native projects row or native sibling files.
  if (project.storeKeys) return true;
  try {
    if (!project.storeKeys && [project.dbPath, project.repoDbPath].some(file => !lstatSync(file).isFile())) return false;
    const catalog = openRoamingCatalogReadOnly();
    if (!catalog) return false;
    try {
      return !!catalog.prepare("SELECT 1 FROM projects WHERE project_key=? AND db_path=?")
        .get(project.projectKey, project.dbPath);
    } finally { catalog.close(); }
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

/** Long-lived readers must see the first write without waiting for a reload.
 * Keep prepared statements on the real connection once it appears. */
export function liveStore(project: ProjectInfo, scope: "worktree" | "repo", sessionId?: string, ctx?: unknown): Db & { openForWrite(): void } {
  const file = scope === "worktree" ? project.dbPath : project.repoDbPath;
  let db = openExistingStore(project, scope);
  let empty: Db | undefined;
  let writing = false;
  let closed = false;
  const current = () => {
    if (!db && !closed && existsSync(file)) db = openExistingStore(project, scope);
    return db ?? (empty ??= openEmptyStore(scope));
  };
  return {
    openForWrite() {
      if (closed) throw new Error("Project store is closed");
      if (!writing) {
        const sm = (ctx as { sessionManager?: { getSessionName?(): string | undefined } } | undefined)?.sessionManager;
        db = openForWrite(project, scope, sessionId, db, sm?.getSessionName?.());
        if (scope === "worktree") ensureFirstWriteSession(db, project, sessionId, ctx);
      }
      writing = true;
    },
    get raw() { return current().raw; },
    prepare: sql => current().prepare(sql),
    exec: sql => current().exec(sql),
    transaction: (fn, mode) => current().transaction(fn, mode),
    afterCommit: fn => current().afterCommit(fn),
    withRetry: fn => current().withRetry(fn),
    pragma: source => current().pragma(source),
    loadVec: () => current().loadVec(),
    close() { closed = true; empty?.close(); db?.close(); },
  };
}

/** The ordinary writer is used for run creation. A lookup can mark existing
 * runs but must never allocate a project for an empty history. */
export function openSessionRunDb(
  sessionCwd: string, sessionId: string, resolvedProject: ProjectInfo | (() => ProjectInfo) | undefined,
  access: "write" | "existing" | "deferred", ctx?: unknown,
): { db: Db; dbPath: string; project: ProjectInfo } {
  let dbPath: string | undefined;
  try {
    const project = typeof resolvedProject === "function" ? resolvedProject()
      : resolvedProject ?? resolveSessionRunProject(sessionCwd, sessionId);
    dbPath = project.dbPath;
    const owner = process.env.PI_SUBAGENT_CHILD === "1" ? undefined : sessionId;
    const name = (ctx as { sessionManager?: { getSessionName?(): string | undefined } } | undefined)?.sessionManager?.getSessionName?.();
    const db = access === "write" ? openForWrite(project, "worktree", owner, undefined, name)
      : access === "deferred" ? liveStore(project, "worktree", owner, ctx)
      : openExistingStore(project, "worktree") ?? openEmptyStore("worktree");
    try {
      if (access === "write") ensureFirstWriteSession(db, project, owner, ctx);
      return { db, dbPath, project };
    } catch (error) { db.close(); throw error; }
  } catch (cause) {
    throw new Error(`cannot open session run DB (${dbPath ?? sessionCwd}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
