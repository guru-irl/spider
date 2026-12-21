import { isAbsolute } from "node:path";
import { openForWrite, openGlobalReadOnly, openProjectReadOnly, resolveProject, type Db, type ProjectInfo } from "@spider/db-core";
import { isLocalRun } from "./roam-origin";

/** A path-only run route is not permission to write an arbitrary database. */
export function routedProject(catalog: Db | undefined, file: string): ProjectInfo | undefined {
  const borrowed = catalog ? undefined : openGlobalReadOnly();
  let rows: Array<{ project_key: string; real_path: string }>;
  try { rows = ((catalog ?? borrowed)?.prepare("SELECT project_key,real_path FROM projects WHERE db_path=?").all(file) ?? []) as typeof rows; }
  finally { borrowed?.close(); }
  const projects = rows.flatMap(row => {
    try {
      const absoluteKey = isAbsolute(row.project_key);
      const project = resolveProject(absoluteKey ? row.project_key : row.real_path, { mode: "read-only", explicitCwd: true });
      return project.dbPath === file && (!absoluteKey || project.projectKey === row.project_key) ? [project] : [];
    } catch { return []; }
  });
  if (!projects.length || projects.some(project => project.projectKey !== projects[0].projectKey || project.repoDbPath !== projects[0].repoDbPath)) return;
  return projects[0];
}

/** Verify the run before preparing its worktree and returning a writable handle. */
export function openRoutedRunWriter(catalog: Db | undefined, file: string, runId: string): Db {
  const project = routedProject(catalog, file);
  if (!project) throw new Error("The run's owning project cannot be verified");
  const snapshot = openProjectReadOnly(project);
  if (!snapshot) throw new Error("The run's owning database is unavailable");
  try { if (!isLocalRun(snapshot, runId)) throw new Error("The run is not local to the owning database"); }
  finally { snapshot.close(); }
  return openForWrite(project, "worktree");
}
