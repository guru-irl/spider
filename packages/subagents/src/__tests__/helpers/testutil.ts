import { openDbAt, openForWrite, paths, resolveProject, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { vi } from "vitest";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Each test gets an isolated scratch directory under packages/subagents/.spider/scratch/<pid>/
// This prevents cross-test pollution now that projectRoot() resolves to the worktree root.
const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PROC_SCRATCH = join(pkgRoot, ".spider", "scratch", String(process.pid));

export function testScratchPath(name: string): string {
  mkdirSync(PROC_SCRATCH, { recursive: true });
  return join(PROC_SCRATCH, name);
}

export function freshDb(): Db {
  return openDbAt(testScratchPath(`subagents-${randomUUID()}.db`), "project");
}

/** A routed child writer needs the same registered project proof as production. */
export function registeredDb(): { db: Db; cwd: string; cleanup(): void } {
  const root = testScratchPath(`registered-${randomUUID()}`), cwd = join(root, "project"), globalRoot = join(root, "global");
  mkdirSync(cwd, { recursive: true });
  const previous = paths.globalRoot;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", globalRoot);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  paths.globalRoot = globalRoot;
  setGlobalDbPathForTests(join(globalRoot, "spider.db"));
  const cleanup = () => {
    setGlobalDbPathForTests(null);
    paths.globalRoot = previous;
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const project = resolveProject(cwd, { mode: "read-only" });
    const db = openForWrite(project, "worktree");
    return { db, cwd, cleanup };
  } catch (error) { cleanup(); throw error; }
}
