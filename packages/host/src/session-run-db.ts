import { existsSync } from "node:fs";
import { cutoverBeforePiResolution } from "@spider/roam/relocate/context-cutover";
import { paths, openProjectReadOnly, openRoamingCatalogReadOnly, resolveProject, openForWrite, openEmptyStore, openExistingStore, type Db, type ProjectInfo } from "@spider/db-core";
import { resolveSessionReplica } from "@spider/db-core/roam/catalog";
import { readLocalStorePlacement } from "@spider/db-core/roam/store-links";

export function openSessionHistoryDb(sessionCwd: string, sessionId: string): { db: Db; dbPath: string } {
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
    if (!db) throw new Error("Session history database is unavailable");
    return { db, dbPath: project.dbPath };
  } finally { global?.close(); }
}

/** Resolve a session-owned project; a child always uses its own explicit cwd. */
export function resolveSessionRunProject(sessionCwd: string, sessionId: string, mode: "register" | "read-only" = "read-only"): ProjectInfo {
  if (!cutoverBeforePiResolution(paths.globalRoot, sessionId)) throw new Error("legacy-record-unconverted: session run store");
  return resolveSessionProject(sessionCwd, sessionId, mode);
}

function resolveSessionProject(cwd: string, sessionId: string, mode: "register" | "read-only"): ProjectInfo {
  return resolveProject(cwd, { sessionId, explicitCwd: process.env.PI_SUBAGENT_CHILD === "1", mode });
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

/** Long-lived readers must see the first write without waiting for a reload.
 * Keep prepared statements on the real connection once it appears. */
export function liveStore(project: ProjectInfo, scope: "worktree" | "repo", sessionId?: string): Db & { openForWrite(): void } {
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
      if (!writing) db = openForWrite(project, scope, sessionId, db);
      writing = true;
    },
    get raw() { return current().raw; },
    prepare: sql => current().prepare(sql),
    exec: sql => current().exec(sql),
    transaction: fn => current().transaction(fn),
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
  sessionCwd: string, sessionId: string, resolvedProject?: ProjectInfo | (() => ProjectInfo),
  access: "write" | "existing" | "deferred" = "write",
): { db: Db; dbPath: string; project: ProjectInfo } {
  let dbPath: string | undefined;
  try {
    const project = typeof resolvedProject === "function" ? resolvedProject()
      : resolvedProject ?? resolveSessionRunProject(sessionCwd, sessionId);
    dbPath = project.dbPath;
    const owner = process.env.PI_SUBAGENT_CHILD === "1" ? undefined : sessionId;
    const db = access === "write" ? openForWrite(project, "worktree", owner)
      : access === "deferred" ? liveStore(project, "worktree", owner)
      : openExistingStore(project, "worktree") ?? openEmptyStore("worktree");
    return { db, dbPath, project };
  } catch (cause) {
    throw new Error(`cannot open session run DB (${dbPath ?? sessionCwd}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
