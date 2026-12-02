// packages/host/src/control/migrate-cmd.ts
import { existsSync, mkdirSync, copyFileSync, readdirSync, statSync, readFileSync, realpathSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { openDbAt, openRepo, openRepoReadOnly, paths, resolveProject, SCHEMA_VERSION, type ProjectInfo } from "@spider/db-core";
import type { Db } from "@spider/db-core";
import DatabaseConstructor from "better-sqlite3";

export interface MigrateOptions {
  dryRun?: boolean;
  apply?: boolean;
  cwd: string;
  project?: ProjectInfo;
}

export interface MigrateResult {
  dryRun: boolean;
  applied: boolean;
  backupDir?: string;
  moved?: Record<string, number>;
  wouldMove?: Record<string, number>;
  ambiguous?: Array<{ table: string; uuid: string; reason: string }>;
  message?: string;
}

/** Repo-tier tables that should be in repo.db (C3: removed vector_map, embed_queue - those are worktree-tier) */
const REPO_TABLES = ["memory", "memory_fts", "skills", "curator_state"];

/** Worktree-tier tables that should be in project.db */
const WORKTREE_TABLES = ["sessions", "sessions_fts", "content", "content_fts", "todos", "todos_fts", 
                         "runs", "run_events", "events", "vector_map", "embed_queue"];

interface DbFile { path: string; project: ProjectInfo }

/** Find native worktrees that share this Git common directory. */
function findOldDbs(project: ProjectInfo): DbFile[] {
  const dbs: DbFile[] = [];
  const seen = new Set<string>();
  const add = (candidate: ProjectInfo) => {
    if (candidate.storage !== "native" || candidate.gitCommonDir !== project.gitCommonDir || seen.has(candidate.dbPath)) return;
    seen.add(candidate.dbPath);
    if (existsSync(candidate.dbPath)) dbs.push({ path: candidate.dbPath, project: candidate });
  };
  add(project);
  const common = project.gitCommonDir;
  if (!common) return dbs;
  add(resolveProject(dirname(common), { mode: "read-only" }));
  const worktrees = join(common, "worktrees");
  if (existsSync(worktrees)) for (const entry of readdirSync(worktrees)) {
    let cwd: string;
    try { cwd = dirname(realpathSync(readFileSync(join(worktrees, entry, "gitdir"), "utf8").trim())); }
    catch { continue; } // A stale Git worktree record does not name a local worktree.
    add(resolveProject(cwd, { mode: "read-only" }));
  }
  return dbs;
}

/** Check if a DB has already been migrated (has new schema) - I4: read-only check */
function isAlreadyMigrated(dbPath: string): boolean {
  if (!existsSync(dbPath)) return true; // doesn't exist = nothing to migrate
  
  // I4: Open read-only to avoid modifying the DB
  const db = new DatabaseConstructor(dbPath, { readonly: true, fileMustExist: true });
  try {
    // CRITICAL 1: Row-count-based, not table-existence-based
    // Check if repo-tier tables have any rows (old schema with data to migrate)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
    const tableNames = new Set(tables.map(t => t.name));
    
    // If repo tables don't exist, it's already migrated or never had them
    const hasRepoTables = REPO_TABLES.some(t => tableNames.has(t) && t !== "memory_fts");
    if (!hasRepoTables) return true;
    
    // If worktree tables don't exist, it's already split
    const hasWorktreeTables = WORKTREE_TABLES.some(t => tableNames.has(t));
    if (!hasWorktreeTables) return true;
    
    // Both types exist - check if repo tables have rows (need migration)
    // Empty tables (from PROJECT_MIGRATIONS[3]) mean already migrated
    for (const table of ["memory", "skills", "curator_state"]) {
      if (tableNames.has(table)) {
        const count = countRows(db, table);
        if (count > 0) {
          // Has rows in repo-tier table + worktree tables exist = needs migration
          return false;
        }
      }
    }
    
    // No rows in repo tables = already migrated
    return true;
  } finally {
    db.close();
  }
}

/** Create a backup of all DBs before migration */
function createBackup(dbFiles: DbFile[], repoPath?: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").split("T").join("_").split("Z")[0];
  const backupDir = join(paths.globalRoot, "backups", timestamp);
  mkdirSync(backupDir, { recursive: true });
  
  for (const dbFile of dbFiles) {
    // Use the dbFile.path to create a safe filename
    const backupName = dbFile.path.replace(/\//g, "_").replace(/^_+/, "");
    copyFileSync(dbFile.path, join(backupDir, backupName));
  }
  if (repoPath) {
    // VACUUM INTO includes committed WAL contents in a consistent SQLite snapshot.
    const db = new DatabaseConstructor(repoPath, { readonly: true, fileMustExist: true });
    try {
      const backupName = repoPath.replace(/\//g, "_").replace(/^_+/, "");
      db.prepare("VACUUM INTO ?").run(join(backupDir, backupName));
    } finally { db.close(); }
  }
  
  return backupDir;
}

/** Count rows in a table */
function countRows(db: Db | DatabaseConstructor.Database, table: string): number {
  try {
    const result = db.prepare(`SELECT COUNT(*) as n FROM ${table}`).get() as { n: number } | undefined;
    return result?.n ?? 0;
  } catch {
    return 0;
  }
}

/** Analyze what would be moved (I4: read-only analysis) */
function analyzeMove(dbFile: DbFile): Record<string, number> {
  const counts: Record<string, number> = {};
  
  // I4: Open read-only
  const db = new DatabaseConstructor(dbFile.path, { readonly: true, fileMustExist: true });
  
  try {
    for (const table of REPO_TABLES) {
      if (table === "memory_fts") continue; // Virtual table, will be rebuilt
      const count = countRows(db, table);
      if (count > 0) {
        counts[table] = count;
      }
    }
  } finally {
    db.close();
  }
  
  return counts;
}

/** Perform the actual migration */
function migrateDb(dbFile: DbFile, dryRun: boolean): { moved: Record<string, number>; ambiguous: Array<{ table: string; uuid: string; reason: string }> } {
  const moved: Record<string, number> = {};
  const ambiguous: Array<{ table: string; uuid: string; reason: string }> = [];
  
  if (dryRun) {
    // Just analyze, don't actually move (C3: ensure dry-run and apply agree)
    return { moved: analyzeMove(dbFile), ambiguous };
  }
  
  // Skip if already migrated
  if (isAlreadyMigrated(dbFile.path)) {
    return { moved, ambiguous };
  }
  
  const srcDb = openDbAt(dbFile.path, "worktree");
  
  try {
    // Create repo DB if needed
    if (dbFile.project.gitCommonDir) {
      const repoDb = openRepo(dbFile.project);
      
      try {
        // I5: Use transaction for atomicity
        repoDb.exec("BEGIN TRANSACTION");
        
        try {
          // Move repo-tier tables
          for (const table of ["memory", "skills", "curator_state"]) {
            const count = countRows(srcDb, table);
            if (count > 0) {
              // Copy rows to repo DB
              const rows = srcDb.prepare(`SELECT * FROM ${table}`).all();
              let insertedCount = 0;
              
              for (const row of rows) {
                const rowData = row as Record<string, unknown>;
                // Check for conflicts before inserting
                let conflict = false;
                let conflictUuid = "";
                
                if (table === "memory" && "uuid" in rowData) {
                  const existing = repoDb.prepare("SELECT uuid FROM memory WHERE uuid = ?").get(String(rowData.uuid));
                  if (existing) {
                    conflict = true;
                    conflictUuid = String(rowData.uuid);
                  }
                } else if (table === "skills" && "name" in rowData) {
                  const existing = repoDb.prepare("SELECT name FROM skills WHERE name = ?").get(String(rowData.name));
                  if (existing) {
                    conflict = true;
                    conflictUuid = String(rowData.name);
                  }
                } else if (table === "curator_state" && "scope" in rowData) {
                  const existing = repoDb.prepare("SELECT scope FROM curator_state WHERE scope = ?").get(String(rowData.scope));
                  if (existing) {
                    conflict = true;
                    conflictUuid = String(rowData.scope);
                  }
                }
                
                // I5: Report ALL conflicts, not just memory
                if (conflict) {
                  ambiguous.push({
                    table,
                    uuid: conflictUuid,
                    reason: "Duplicate key found across worktrees",
                  });
                } else {
                  // Build INSERT - exclude 'id' column to let SQLite auto-generate it
                  const cols = Object.keys(rowData).filter(k => k !== "id");
                  const values = cols.map(k => rowData[k]);
                  const placeholders = cols.map(() => "?").join(", ");
                  const sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`;
                  repoDb.prepare(sql).run(...values);
                  insertedCount++;
                }
              }
              
              // CRITICAL 2: Only count actually inserted rows, not conflicts
              if (insertedCount > 0) {
                moved[table] = (moved[table] ?? 0) + insertedCount;
              }
            }
          }
          
          // CRITICAL 1: Rebuild memory_fts from memory table (idempotent)
          // Delete any existing FTS rows first to avoid duplication on repeated runs
          repoDb.exec("DELETE FROM memory_fts");
          
          const memoryRows = repoDb.prepare("SELECT uuid, category, content, link FROM memory WHERE status = 'active'").all();
          for (const row of memoryRows) {
            const r = row as { uuid: string; category: string; content: string; link: string | null };
            repoDb.prepare("INSERT INTO memory_fts (uuid, category, content, link) VALUES (?, ?, ?, ?)").run(
              r.uuid, r.category, r.content, r.link
            );
          }
          
          repoDb.exec("COMMIT");
        } catch (err) {
          repoDb.exec("ROLLBACK");
          throw err;
        }
      } finally {
        repoDb.close();
      }
      
      // CRITICAL 2: Delete per-row only for rows actually copied (not wholesale drop)
      srcDb.exec("BEGIN TRANSACTION");
      try {
        for (const table of ["memory", "skills", "curator_state"]) {
          if (moved[table] && moved[table] > 0) {
            // Delete only the rows that were successfully copied
            // For rows that conflicted (in ambiguous), leave them in source
            const keyCol = table === "memory" ? "uuid" : table === "skills" ? "name" : "scope";
            const conflictKeys = new Set(
              ambiguous.filter(a => a.table === table).map(a => a.uuid)
            );
            
            // Get all keys from source
            const allKeys = srcDb.prepare(`SELECT ${keyCol} FROM ${table}`).all() as Record<string, string>[];
            
            for (const row of allKeys) {
              const key = row[keyCol];
              if (!conflictKeys.has(key)) {
                // Only delete rows that were copied (not conflicting)
                srcDb.prepare(`DELETE FROM ${table} WHERE ${keyCol} = ?`).run(key);
              }
            }
            
            // If table is now empty, drop it; otherwise keep it with conflict rows
            const remaining = countRows(srcDb, table);
            if (remaining === 0) {
              srcDb.exec(`DROP TABLE IF EXISTS ${table}`);
              if (table === "memory") {
                srcDb.exec(`DROP TABLE IF EXISTS memory_fts`);
              }
            }
          }
        }
        srcDb.exec("COMMIT");
      } catch (err) {
        srcDb.exec("ROLLBACK");
        throw err;
      }
    }
  } finally {
    srcDb.close();
  }
  
  return { moved, ambiguous };
}

export function controlMigrate(opts: MigrateOptions): MigrateResult {
  const dryRun = opts.dryRun ?? !opts.apply;
  
  const project = opts.project ?? resolveProject(opts.cwd, { mode: "read-only" });
  if (project.storage === "private") return { dryRun, applied: false, message: "Legacy migration is not available for private stores" };
  const repoPath = project.repoDbPath;
  const repoVersion = (): number | undefined => {
    const db = openRepoReadOnly(project);
    if (!db) return undefined;
    try { return Number(db.pragma("user_version")); } finally { db.close(); }
  };
  const before = repoVersion();
  if (before !== undefined && before > SCHEMA_VERSION) {
    return { dryRun, applied: false, message: `Repo DB schema v${before} is newer than this build (v${SCHEMA_VERSION}); no changes made` };
  }

  // The legacy worktree-to-repo move and the repo schema upgrade are independent.
  const dbFiles = findOldDbs(project);
  const needsMigration = dbFiles.filter(db => !isAlreadyMigrated(db.path));
  const needsRepoUpgrade = before !== undefined && before < SCHEMA_VERSION;
  if (needsMigration.length === 0 && !needsRepoUpgrade) {
    return {
      dryRun,
      applied: false,
      message: dbFiles.length === 0 && before === undefined ? "No databases found to migrate" : "All databases are already migrated (no changes needed)",
    };
  }
  
  // Create backup before making changes (only if applying)
  let backupDir: string | undefined;
  if (!dryRun) {
    backupDir = createBackup(needsMigration, needsRepoUpgrade ? repoPath : undefined);
  }
  
  // Perform migration
  const allMoved: Record<string, number> = {};
  const allAmbiguous: Array<{ table: string; uuid: string; reason: string }> = [];
  
  for (const dbFile of needsMigration) {
    const result = migrateDb(dbFile, dryRun);
    
    // Aggregate counts
    for (const [table, count] of Object.entries(result.moved)) {
      allMoved[table] = (allMoved[table] ?? 0) + count;
    }
    
    allAmbiguous.push(...result.ambiguous);
  }
  
  // openDbAt delegates to db-core's repo migration path. Do not create an
  // absent repo DB merely because control migrate was requested.
  if (!dryRun && needsRepoUpgrade && existsSync(repoPath)) {
    const db = openRepo(project);
    db.close();
  }
  const after = dryRun ? before : repoVersion();
  const schemaMessage = needsRepoUpgrade
    ? dryRun
      ? `Repo DB schema would upgrade from v${before} to v${SCHEMA_VERSION} (dry-run; no changes made)`
      : `Repo DB schema upgraded from v${before} to v${after}`
    : undefined;
  return {
    dryRun,
    applied: !dryRun && (needsMigration.length > 0 || after !== before),
    backupDir,
    moved: dryRun ? undefined : allMoved,
    wouldMove: dryRun ? allMoved : undefined,
    ambiguous: allAmbiguous.length > 0 ? allAmbiguous : undefined,
    message: schemaMessage,
  };
}
