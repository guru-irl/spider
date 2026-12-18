import { SCHEMA_VERSION, getBinding, type Db } from "@spider/db-core";
import { parseLocationStores } from "@spider/db-core/roam/catalog";
import { storeScope } from "@spider/db-core/roam/codec";
import { openRoamPathReadOnly, roamStorePath } from "@spider/db-core/roam/reads";
import { listStoreKeys } from "../store-inventory";
import { readManagedHome } from "./home";
import type { SessionId } from "./types";

/** A stale registration can outlive its checkout. Unsafe paths still throw.
 * Opening a closed WAL-mode store read-only can create -wal and -shm files.
 */
export function readAvailableProjectDb<T>(file: string, read: (db: Db) => T): T | undefined {
  let db: Db | undefined;
  try {
    db = openRoamPathReadOnly(file);
    return db ? read(db) : undefined;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code && /^(?:ENOENT|EACCES|EPERM|EIO|SQLITE_(?:CANTOPEN|PERM|READONLY|IOERR|CORRUPT|NOTADB|BUSY|LOCKED)(?:_.*)?)$/.test(code)) return undefined;
    if (code === "SQLITE_ERROR" && /^no such (?:table|column): /.test(message)) return undefined;
    throw error;
  } finally { db?.close(); }
}

export function skippedProjectDbNotice(count: number): string {
  return `Skipped ${count} project ${count === 1 ? "database" : "databases"} that could not be read.`;
}

/** An exact hit selects a session; ownership and move admission are checked elsewhere. */
export function lookupExactRelocateSession(globalDb: Db, target: string): { sessionId: string } | null {
  const location = globalDb.prepare("SELECT stores_json FROM roam_locations WHERE session_id = ?")
    .get(target) as { stores_json: string } | undefined;
  if (location) {
    try {
      parseLocationStores(JSON.parse(location.stores_json));
      return { sessionId: target };
    } catch { /* A deleted or malformed location is not evidence. */ }
  }

  const binding = getBinding(globalDb, target);
  if (!binding) return null;
  const project = globalDb.prepare("SELECT db_path FROM projects WHERE project_key = ?")
    .get(binding) as { db_path: string } | undefined;
  const local = globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id = 1")
    .get() as { machine_id: string } | undefined;
  if (!project || !local?.machine_id) return null;
  try {
    const found = readAvailableProjectDb(project.db_path, db => {
      if (Number(db.pragma("user_version")) !== SCHEMA_VERSION) return false;
      const meta = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id = 1")
        .get() as { machine_id: string; store_key: string | null } | undefined;
      if (!meta || meta.machine_id !== local.machine_id) return false;
      if (meta.store_key !== null) {
        try { if (storeScope(meta.store_key) !== "worktree") return false; }
        catch { return false; }
      }
      const row = db.prepare("SELECT id, origin_machine FROM sessions WHERE id = ?")
        .get(target) as { id: string; origin_machine: string } | undefined;
      return row?.id === target && row.origin_machine === local.machine_id;
    });
    return found ? { sessionId: target } : null;
  } catch (error) {
    if (/^STORE_PATH_(?:SYMLINK|TYPE|NONCANONICAL|OWNER)$/.test((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

type CatalogSession = { id: string; name: string | null };

/** A name or location alone is not evidence that a session is managed. */
export function managedSessionCatalog(db: Db): CatalogSession[] {
  const managed = (db.prepare("SELECT session_id FROM session_homes ORDER BY session_id").all() as { session_id: string }[])
    .flatMap(row => {
      try {
        const home = readManagedHome(db, row.session_id as SessionId);
        return home ? [home] : [];
      } catch { return []; } // A malformed row is not a managed target.
    });
  const names = new Map(v0SessionCatalog(db).sessions.map(row => [row.id, row.name]));
  return managed.map(home => ({ id: home.sessionId, name: names.get(home.sessionId) ?? null }));
}

/** Registration supplies fresh project paths; roaming supplies previously moved sessions. */
export function v0SessionCatalog(globalDb: Db): { sessions: CatalogSession[]; skippedProjectDbs: number } {
  const catalog = new Map<string, CatalogSession>();
  const skipped = new Set<string>();
  for (const row of globalDb.prepare("SELECT session_id FROM roam_locations").all() as { session_id: string }[]) {
    catalog.set(row.session_id, { id: row.session_id, name: null });
  }
  const read = (file: string) => {
    const rows = readAvailableProjectDb(file, db => db.prepare("SELECT id,name FROM sessions").all() as CatalogSession[]);
    if (!rows) skipped.add(file);
    else for (const row of rows) catalog.set(row.id, row);
  };
  // resolveProject/registerProject records this path even before capture assigns a store key.
  for (const row of globalDb.prepare("SELECT DISTINCT db_path FROM projects").all() as { db_path: string }[]) {
    read(row.db_path);
  }
  for (const key of listStoreKeys(globalDb).filter(key => key.startsWith("worktree:"))) {
    read(roamStorePath(globalDb, key));
  }
  return { sessions: [...catalog.values()], skippedProjectDbs: skipped.size };
}
