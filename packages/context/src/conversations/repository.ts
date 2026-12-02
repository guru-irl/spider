import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Db } from "@spider/db-core";

export interface RepositoryTarget { cwd: string; projectKey: string; repoKey?: string }

export function registryDirectories(globalDb: Db | undefined, repoKey: string | undefined): string[] {
  if (!globalDb || !repoKey) return [];
  const rows = globalDb.prepare("SELECT project_key FROM projects WHERE repo_key = ?").all(repoKey) as Array<{ project_key: string }>;
  return rows.map(row => row.project_key);
}

export function normalizeDirectory(directory: string): string {
  try { return realpathSync(directory); } catch { return resolve(directory); }
}

export function repositoryDirectories(target: RepositoryTarget, registry: string[]): string[] {
  let worktrees: string[] = [];
  if (target.repoKey) {
    try {
      const output = execFileSync("git", ["-C", target.cwd, "worktree", "list", "--porcelain"], {
        encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"],
      });
      worktrees = output.split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
    } catch { /* A removed cwd must not prevent a registry sweep. */ }
  }
  return [...new Set([...worktrees, ...registry, target.projectKey].map(normalizeDirectory))];
}

export function membership(directories: string[]): (cwd: string) => boolean {
  const members = new Set(directories.map(normalizeDirectory));
  return cwd => members.has(normalizeDirectory(cwd));
}
