import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { commandEnv } from "./command-env";

interface GitResolution { root?: string; common?: string; checkedAt: number; fingerprint: string }
const gitResolutions = new Map<string, GitResolution>();
function gitFingerprint(cwd: string, root?: string): string {
  const entry = (path: string) => {
    try {
      const s = lstatSync(join(path, '.git'));
      return (s.isDirectory() ? [s.dev, s.ino, s.mode] : [s.dev, s.ino, s.mtimeMs, s.ctimeMs, s.size]).join(':');
    }
    catch { return ''; }
  };
  let directory = '';
  try { const s = statSync(cwd); directory = `${s.dev}:${s.ino}`; } catch { /* Missing cwd is also cached. */ }
  return `${directory}|${entry(cwd)}|${root && root !== cwd ? entry(root) : ''}`;
}
export function discoverGit(cwd: string): GitResolution {
  const absolute = resolve(cwd), previous = gitResolutions.get(absolute), now = Date.now();
  if (previous && now >= previous.checkedAt && now - previous.checkedAt < 60_000
    && previous.fingerprint === gitFingerprint(absolute, previous.root)) return previous;
  let cacheable = true;
  let outsideWorktree = false;
  const query = (argument: string): string | undefined => {
    try {
      const out = execFileSync('git', ['rev-parse', argument], { env: { ...commandEnv(), LC_ALL: 'C' },
        cwd: absolute, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      // Git emits relative paths from its physical cwd, which can differ from
      // the logical cwd passed to spawn when it is a directory symlink.
      return out ? realpathSync(isAbsolute(out) ? out : resolve(realpathSync(absolute), out)) : undefined;
    } catch (error) {
      const failure = error as { status?: number | null; signal?: string | null; stderr?: string | Buffer };
      const stderr = String(failure.stderr ?? '').trim();
      if (failure.status === 128 && !failure.signal) {
        if (/fatal: not a git repository/i.test(stderr)) return undefined;
        // A repo-key lookup starts inside Git's common directory. Git can
        // identify that directory even when it cannot supply a worktree root.
        if (argument === '--show-toplevel' && stderr === 'fatal: this operation must be run in a work tree') {
          outsideWorktree = true;
          return undefined;
        }
      }
      cacheable = false;
      return undefined;
    }
  };
  let root = query('--show-toplevel');
  if (!root) { try { root = realpathSync(absolute); } catch { /* Preserve the caller's fallback for a missing cwd. */ } }
  const value = { root, common: query('--git-common-dir'), checkedAt: now, fingerprint: gitFingerprint(absolute, root) };
  if (cacheable && (!outsideWorktree || value.common !== undefined)) gitResolutions.set(absolute, value);
  else gitResolutions.delete(absolute);
  return value;
}
/** A creation decision must not rely on the cached, best-effort resolver. */
export function discoverGitForCreation(cwd: string): { root: string; common?: string } {
  const absolute = resolve(cwd), physical = realpathSync(absolute);
  if (absolute !== physical || !lstatSync(physical).isDirectory()) throw new Error("Unsafe folder for store creation");
  const query = (argument: string): string => {
    const result = execFileSync("git", ["rev-parse", argument], { cwd: physical, env: { ...commandEnv(), LC_ALL: "C" },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (!result || result.includes("\n")) throw new Error("Ambiguous Git directory");
    return realpathSync(isAbsolute(result) ? result : resolve(physical, result));
  };
  let root: string;
  try { root = query("--show-toplevel"); }
  catch (error) {
    const failure = error as { status?: number | null; signal?: string | null; stderr?: string | Buffer };
    if (failure.status === 128 && !failure.signal && /^fatal: not a git repository(?: \(or any of the parent directories\))?: \.git$/i.test(String(failure.stderr ?? "").trim())) {
      if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR) throw error;
      const ceilings = (process.env.GIT_CEILING_DIRECTORIES ?? "").split(delimiter).filter(Boolean).map(dir => realpathSync(dir));
      for (let at = physical; ; at = dirname(at)) {
        if (lstatSync(join(at, ".git"), { throwIfNoEntry: false })) throw new Error("Unverified Git metadata");
        if (ceilings.includes(at) || dirname(at) === at) break;
      }
      return { root: physical };
    }
    throw error;
  }
  const common = query("--git-common-dir");
  if (!lstatSync(root).isDirectory() || !lstatSync(common).isDirectory()) throw new Error("Invalid Git directories");
  return { root, common };
}

/** Test-only. Clear discovery after changing git's environment or fixture topology. */
export function resetProjectResolutionCacheForTests(): void { gitResolutions.clear(); }
export function gitCommonDir(cwd: string): string | undefined { return discoverGit(cwd).common; }

/** Native state path for callers that cannot depend on the catalog. */
export function nativeProjectRoot(cwd: string): string {
  return join(discoverGit(cwd).root ?? cwd, ".spider");
}
