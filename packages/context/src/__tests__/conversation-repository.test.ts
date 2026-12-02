import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openDbAt } from "@spider/db-core";
import { membership, registryDirectories, repositoryDirectories } from "../conversations/repository";
import { listSessionFiles } from "../transcript";

const roots: string[] = [];
let root: string;
const agentRoot = process.env.PI_CODING_AGENT_DIR!;

beforeEach(() => {
  const scratch = resolve(".spider/scratch/conversation-repository");
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, "case-"));
  roots.push(root);
  const agent = mkdtempSync(join(agentRoot, "case-"));
  roots.push(agent);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function session(cwd: string, dir?: string): string {
  const manager = SessionManager.create(cwd, dir);
  manager.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
  return manager.getSessionFile()!;
}

it("membership compares whole paths", () => {
  const app = join(root, "app"), wt = join(app, "wt");
  mkdirSync(wt, { recursive: true });
  const isMember = membership([app, wt]);
  expect(isMember(app)).toBe(true);
  expect(isMember(wt)).toBe(true);
  expect(isMember(join(root, "app-wt"))).toBe(false);
  expect(isMember(join(app, "sub"))).toBe(false);
});

it("membership resolves symbolic links", () => {
  const app = join(root, "app"), link = join(root, "link");
  mkdirSync(app);
  symlinkSync(app, link, "dir");
  expect(membership([app])(link)).toBe(true);
  expect(membership([link])(app)).toBe(true);
});

it("registryDirectories returns the folders registered for the repository", () => {
  const db = openDbAt(join(root, "global.db"), "global");
  try {
    const insert = db.prepare("INSERT INTO projects (project_key, real_path, repo_key, db_path, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)");
    const a = join(root, "a"), b = join(root, "b"), other = join(root, "other");
    insert.run(a, a, "repo", join(root, "a.db"), 1, 1);
    insert.run(b, b, "repo", join(root, "b.db"), 1, 1);
    insert.run(other, other, "other", join(root, "other.db"), 1, 1);
    expect(registryDirectories(db, "repo").sort()).toEqual([a, b].sort());
    expect(registryDirectories(undefined, "repo")).toEqual([]);
    expect(registryDirectories(db, undefined)).toEqual([]);
  } finally { db.close(); }
});

it("repositoryDirectories includes linked worktrees from git", () => {
  const app = join(root, "app"), wt = join(root, "wt"), recorded = join(root, "removed"), project = join(root, "project");
  mkdirSync(app);
  execFileSync("git", ["init", "-q"], { cwd: app });
  execFileSync("git", ["config", "user.name", "test"], { cwd: app });
  execFileSync("git", ["config", "user.email", "test@test"], { cwd: app });
  execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: app, stdio: "ignore" });
  execFileSync("git", ["worktree", "add", wt], { cwd: app, stdio: "ignore" });
  const alias = join(root, "alias");
  symlinkSync(app, alias, "dir");
  const result = repositoryDirectories({ cwd: app, projectKey: project, repoKey: "repo" }, [recorded, app, alias, wt]);
  expect(result.sort()).toEqual([realpathSync(app), realpathSync(wt), resolve(recorded), resolve(project)].sort());
});

it("repositoryDirectories falls back to the registry when git fails", () => {
  const removed = join(root, "removed"), recorded = join(root, "recorded");
  const result = repositoryDirectories({ cwd: removed, projectKey: removed, repoKey: "repo" }, [recorded]);
  expect(result.sort()).toEqual([resolve(removed), resolve(recorded)].sort());
});

it("repositoryDirectories outside Git", () => {
  const project = join(root, "project"), recorded = join(root, "recorded");
  // cwd is itself a Git worktree: an attempted Git lookup would add it to the result.
  const result = repositoryDirectories({ cwd: process.cwd(), projectKey: project }, [recorded]);
  expect(result.sort()).toEqual([resolve(project), resolve(recorded)].sort());
});

it("listSessionFiles lists pi's folder for each directory", () => {
  const a = join(root, "a"), b = join(root, "b"), c = join(root, "c");
  const first = session(a), second = session(b), sibling = session(c);
  expect(listSessionFiles([a, b], { cwd: a }).sort()).toEqual([first, second].sort());
  expect(listSessionFiles([a, b], { cwd: a })).not.toContain(sibling);
  // Pi passes its default directory as the selected session directory.
  const defaultDir = dirname(first);
  expect(listSessionFiles([a, b], { cwd: a, sessionDirectory: defaultDir }).sort()).toEqual([first, second].sort());
});

it("listSessionFiles lists a custom session directory once", () => {
  const a = join(root, "a"), b = join(root, "b"), custom = join(root, "custom");
  const first = session(a, custom), second = session(b, custom);
  session(a, join(custom, "nested"));
  expect(listSessionFiles([a, b], { cwd: a, sessionDirectory: custom }).sort()).toEqual([first, second].sort());
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", custom);
  expect(listSessionFiles([a, b], { cwd: a }).sort()).toEqual([first, second].sort());
});
