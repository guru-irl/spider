import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Db } from "@spider/db-core";
import { listStoreLinks, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";

export interface PruneEntry { key: string; path: string }
export interface PruneResult { candidates: PruneEntry[]; unavailable: Array<PruneEntry & { check: string; repair: string }>; removed: PruneEntry[] }
export class StorePruneError extends Error {
  readonly check: string;
  constructor(readonly path: string, error: unknown) {
    super("Cannot inspect store registration", { cause: error });
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "INSPECT_FAILED";
    this.check = /^[A-Z_]{1,64}$/.test(code) ? code.toLowerCase().replaceAll("_", "-") : "inspect-failed";
  }
}

/** The registry stores a path as the disk spells it, Git as it was typed. */
const comparable = (path: string) => path.normalize("NFC").toLowerCase();

/** Git keeps listing a worktree whose disk is not mounted. Null means it cannot say. */
function listedWorktrees(gitDir: string): string[] | null {
  try {
    if (!lstatSync(join(gitDir, "HEAD")).isFile()) return null;
    const folder = join(gitDir, "worktrees");
    const names = readdirSync(gitDir).includes("worktrees") ? readdirSync(folder) : [];
    const links = names.map(name => resolve(folder, name, readFileSync(join(folder, name, "gitdir"), "utf8").trim()));
    return links.every(link => basename(link) === ".git") ? links.map(link => comparable(dirname(link))) : null;
  } catch { return null; }
}

/** A missing ancestor or a crossed symlink is not evidence of deletion, unless Git no longer lists the worktree. */
function availability(path: string, storeFolder?: ".spider" | "spider", removed?: () => boolean): "present" | "candidate" | "unavailable" {
  try { return lstatSync(path).isSymbolicLink() ? "unavailable" : "present"; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return "unavailable";
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new StorePruneError(path, error);
  }
  try {
    let parent = dirname(path);
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(parent); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || basename(parent) !== storeFolder) throw error;
      parent = dirname(parent);
      stat = lstatSync(parent);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) return "unavailable";
    accessSync(parent, constants.R_OK | constants.X_OK);
    return "candidate";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return removed?.() ? "candidate" : "unavailable";
    throw new StorePruneError(path, error);
  }
}

type Row = Record<string, string | number | null>;
/** No files or session locations are deleted. The full local audit and edits commit together. */
export function pruneMissingStores(db: Db, confirm = false): PruneResult {
  return db.raw.transaction(() => {
    const result: PruneResult = { candidates: [], unavailable: [], removed: [] };
    const links = listStoreLinks(db);
    const linkedPaths = new Set(links.map(link => link.file));
    const linkedKeys = new Set<string>(links.map(link => link.key));
    // Dropping a link would let the same key fall through to a different file.
    // Prune legacy registrations only; leave verified identities for repair.
    for (const { key, file: path } of links) {
      try { verifyStoreLink(db, key); }
      catch {
        result.unavailable.push({ key, path, check: "store-link-unverified", repair: key.startsWith("repo:")
          ? "Restore the verified store or use spider roam repo map <repo-key> <local-store>."
          : "Restore the verified worktree store. The link was not pruned." });
      }
    }
    const audit: Array<PruneEntry & { table: string; row: Row; redirect: unknown }> = [];
    const projects = db.prepare("SELECT * FROM projects ORDER BY rowid").all() as Row[];
    const worktrees = new Map<string, string[] | null>();
    const removedWorktree = (folder: string, gitDir: string): boolean => {
      // The main checkout has to be there. Without it, a missing folder could be the main checkout itself on another disk.
      // Sync also finds a repository's shared memory through its projects, so one of them has to stay.
      if (!worktrees.has(gitDir)) worktrees.set(gitDir, projects.some(row => row.git_common_dir === gitDir && join(String(row.project_key), ".git") === gitDir && existsSync(String(row.db_path))) ? listedWorktrees(gitDir) : null);
      return worktrees.get(gitDir)?.every(listed => !`${comparable(folder)}${sep}`.startsWith(listed + sep)) ?? false;
    };
    const candidate = (entry: PruneEntry, storeFolder?: ".spider" | "spider", removed?: () => boolean): boolean => {
      if (linkedPaths.has(entry.path) || linkedKeys.has(entry.key)) return false;
      const state = availability(entry.path, storeFolder, removed);
      if (state === "unavailable") result.unavailable.push({ ...entry, check: "path-unavailable", repair: "Mount or restore the path, then inspect again. Nothing was pruned." });
      if (state === "candidate") result.candidates.push(entry);
      return state === "candidate";
    };
    const remember = (entry: PruneEntry, table: string, row: Row, redirect: unknown = null) => {
      result.removed.push(entry); audit.push({ ...entry, table, row, redirect });
    };
    for (const row of projects) {
      const project = { key: `project:${row.project_key}`, path: String(row.db_path) };
      if (candidate(project, ".spider", () => row.git_common_dir !== null && removedWorktree(String(row.real_path), String(row.git_common_dir)))) {
        if (!confirm) continue;
        db.prepare("DELETE FROM projects WHERE project_key=?").run(row.project_key);
        remember(project, "projects", row);
      } else if (row.git_common_dir) {
        const repository = { key: `repository:${row.project_key}`, path: join(String(row.git_common_dir), "spider", "repo.db") };
        if (candidate(repository, "spider") && confirm) {
          db.prepare("UPDATE projects SET git_common_dir=NULL WHERE project_key=?").run(row.project_key);
          remember(repository, "projects", row);
        }
      }
    }
    for (const row of db.prepare("SELECT * FROM roam_repo_maps ORDER BY repo_key").all() as Row[]) {
      const entry = { key: `repo:${row.repo_key}`, path: String(row.path) };
      if (!candidate(entry) || !confirm) continue;
      const redirect = readLocal(db, "mapping-redirect", entry.key) ?? null;
      db.prepare("DELETE FROM roam_repo_maps WHERE repo_key=?").run(row.repo_key);
      writeLocal(db, "mapping-redirect", entry.key, undefined);
      remember(entry, "roam_repo_maps", row, redirect);
    }
    for (const row of db.prepare("SELECT * FROM roam_workspace_maps ORDER BY repo_key,workspace_id").all() as Row[]) {
      const entry = { key: `worktree:${row.repo_key}:${row.workspace_id}`, path: String(row.path) };
      const active = db.prepare(`SELECT 1 FROM roam_locations AS location WHERE EXISTS
        (SELECT 1 FROM json_each(location.stores_json) WHERE value=?) AND
        (EXISTS (SELECT 1 FROM session_homes WHERE session_id=location.session_id AND machine_id!='') OR
         EXISTS (SELECT 1 FROM roam_home_actions WHERE session_id=location.session_id AND cancelled=0 AND committed_home_json IS NULL)) LIMIT 1`).get(entry.key);
      if (active) {
        if (availability(entry.path) !== "present") result.unavailable.push({ ...entry, check: "session-in-use", repair: "Recover or finish the session action before pruning its workspace." });
        continue;
      }
      // An existing directory without a DB is a valid mapping awaiting capture.
      if (!candidate(entry) || !confirm) continue;
      const redirect = readLocal(db, "mapping-redirect", entry.key) ?? null;
      db.prepare("DELETE FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").run(row.repo_key, row.workspace_id);
      writeLocal(db, "mapping-redirect", entry.key, undefined);
      remember(entry, "roam_workspace_maps", row, redirect);
    }
    if (audit.length) writeLocal(db, "store-prune", randomUUID(), { removed: audit });
    return result;
  }).immediate();
}
