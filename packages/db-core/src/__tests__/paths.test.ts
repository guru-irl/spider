// packages/db-core/src/__tests__/paths.test.ts
import { afterEach, describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { paths, projectRoot, repoRoot, worktreeRoot } from "../paths";
import { cleanupScratch, scratchDbPath } from "../testutil";

afterEach(() => { vi.unstubAllEnvs(); cleanupScratch(); });

describe("paths (zero temp-dir)", () => {
  it("roots the global tree under the explicit override when configured", () => {
    const root = process.env.SPIDER_GLOBAL_ROOT
      ? resolve(process.env.SPIDER_GLOBAL_ROOT)
      : join(homedir(), ".pi", "agent", "spider");
    expect(paths.globalRoot).toBe(root);
    expect(paths.models).toBe(join(root, "models"));
  });

  it("roots a project tree under <cwd>/.spider", () => {
    expect(paths.projectRoot("/repo/x")).toBe(join("/repo/x", ".spider"));
  });

  it("scratch dirs never touch /tmp or $TMPDIR", () => {
    const g = paths.scratch("global");
    const p = paths.scratch("project", "/repo/x");
    for (const s of [g, p]) {
      expect(s).not.toMatch(/(^|\/)tmp(\/|$)/);
      expect(s).not.toContain("/var/tmp");
    }
    expect(g).toBe(join(paths.globalRoot, "scratch"));
    expect(p).toBe(join("/repo/x", ".spider", "scratch"));
  });

  it("leaves missing relative paths relative and has no repo root outside Git", () => {
    const missing = relative(process.cwd(), join(dirname(scratchDbPath("missing")), "not present"));
    expect(worktreeRoot(missing)).toBe(missing);
    expect(projectRoot(missing)).toBe(join(missing, ".spider"));
    expect(repoRoot(missing)).toBeUndefined();
    expect(paths.logs("repo", missing)).toBe(join(missing, ".spider", "logs"));
  });

  it("keeps a native project's state at the Git root and repo state at its separate common dir", () => {
    const parent = realpathSync(dirname(scratchDbPath("native")));
    const root = join(parent, "checkout"), common = join(parent, "separate-git-dir");
    const child = join(root, "nested"), alias = join(parent, "checkout alias");
    mkdirSync(child, { recursive: true });
    execFileSync("git", ["init", "-q", "--separate-git-dir", common], { cwd: root });
    symlinkSync(child, alias, "dir");
    for (const cwd of [child, alias, relative(process.cwd(), child)]) {
      expect(worktreeRoot(cwd)).toBe(root);
      expect(projectRoot(cwd)).toBe(join(root, ".spider"));
      expect(repoRoot(cwd)).toBe(join(common, "spider"));
      expect(paths.logs("worktree", cwd)).toBe(join(root, ".spider", "logs"));
      expect(paths.scratch("repo", cwd)).toBe(join(common, "spider", "scratch"));
    }
  });

  it("logs dirs live under the matching root", () => {
    expect(paths.logs("global")).toBe(join(paths.globalRoot, "logs"));
    expect(paths.logs("project", "/repo/x")).toBe(join("/repo/x", ".spider", "logs"));
  });
});
