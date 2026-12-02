import { homedir } from "node:os";
import { dirname, join, isAbsolute, resolve } from "node:path";
import { nativeProjectRoot } from "./native-paths";
import { resolveCatalogPaths, resolveCatalogRepoRoot, type ProjectInfo } from "./registry";

export { discoverGit, gitCommonDir, resetProjectResolutionCacheForTests } from "./native-paths";

export type Scope = "global" | "repo" | "worktree" | "project";

// Tests set this before modules load so every default global-tier path — including
// future openGlobal() call sites — stays inside process-scoped project scratch.
// Outside that explicit override, production retains the normal ~/.pi location.
const configuredGlobalRoot = process.env.SPIDER_GLOBAL_ROOT;
// Keep this predicate in sync with scripts/postinstall.mjs. That pre-build
// script cannot import this TypeScript module. Empty strings remain unset.
if (configuredGlobalRoot && (
  !isAbsolute(configuredGlobalRoot)
  || (process.platform === "win32" && /^[\\/](?![\\/])/.test(configuredGlobalRoot))
)) {
  throw new Error(
    `paths: SPIDER_GLOBAL_ROOT must be absolute; received ${JSON.stringify(configuredGlobalRoot)}`,
  );
}
if (process.env.VITEST && !configuredGlobalRoot) {
  throw new Error(
    "paths: refusing to resolve the real global root under Vitest; " +
    "vitest.setup.ts must set SPIDER_GLOBAL_ROOT before test modules load",
  );
}
const GLOBAL_ROOT = configuredGlobalRoot
  ? resolve(configuredGlobalRoot)
  : join(homedir(), ".pi", "agent", "spider");

/** Resolve the worktree root from the local catalog if it exists, else use Git/cwd.
 * If the catalog cannot be opened, uses native paths only if `<global root>/roam` is absent.
 * Throws if a folder association cannot be verified. */
export function worktreeRoot(cwd: string): string { return resolveCatalogPaths(cwd).worktreeRoot; }

/** Resolve the state directory from the local catalog if it exists, else use Git/cwd.
 * If the catalog cannot be opened, uses native paths only if `<global root>/roam` is absent.
 * Throws if a folder association cannot be verified. */
export function projectRoot(cwd: string): string { return resolveCatalogPaths(cwd).stateRoot; }

/** Read the local catalog if it exists, else use Git. Standalone folders have no repo root.
 * If the catalog cannot be opened, uses native paths only if `<global root>/roam` is absent.
 * Throws if a folder association cannot be verified. */
export function repoRoot(cwd: string): string | undefined { return resolveCatalogRepoRoot(cwd); }

type PathProject = string | Pick<ProjectInfo, "stateRoot" | "storage" | "repoKey" | "repoDbPath">;

function scopedPath(scope: Scope, cwd: PathProject | undefined, leaf: "scratch" | "logs"): string {
  if (scope === "global") return join(GLOBAL_ROOT, leaf);
  if (!cwd) throw new Error("paths: non-global scope requires cwd");
  const info = typeof cwd === "string" ? resolveCatalogPaths(cwd) : cwd;
  if (info.storage === "private") return join(info.stateRoot, leaf === "scratch" ? "agent-tmp" : leaf);
  if (scope === "repo") {
    if (info.repoKey !== undefined) return join(dirname(info.repoDbPath), leaf);
    // Native repo lookup used to fall back via a second worktree lookup.
    // Keep that recovery when Git's first failure was transient.
    return join(typeof cwd === "string" ? nativeProjectRoot(cwd) : info.stateRoot, leaf);
  }
  return join(info.stateRoot, leaf);
}

export const paths: {
  globalRoot: string;
  models: string;
  projectRoot: typeof projectRoot;
  /** For non-global scope, requires cwd and reads the local catalog if it exists.
   * If the catalog cannot be opened, uses native paths only if `<global root>/roam` is absent.
   * Throws if a folder association cannot be verified. */
  scratch: (scope: Scope, cwd?: PathProject) => string;
  /** For non-global scope, requires cwd and reads the local catalog if it exists.
   * If the catalog cannot be opened, uses native paths only if `<global root>/roam` is absent.
   * Throws if a folder association cannot be verified. */
  logs: (scope: Scope, cwd?: PathProject) => string;
} = {
  globalRoot: GLOBAL_ROOT,
  models: join(GLOBAL_ROOT, "models"),
  projectRoot: projectRoot,
  scratch: (scope, cwd) => scopedPath(scope, cwd, "scratch"),
  logs: (scope, cwd) => scopedPath(scope, cwd, "logs"),
};
