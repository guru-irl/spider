import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openDbAt } from "@spider/db-core";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registryDirectories, repositoryDirectories } from "../conversations/repository.js";
import { readProgress, releaseLease, takeLease } from "../conversations/store.js";
import { sweepRepository, type SweepOptions } from "../conversations/sweep.js";
import { headerLine, sessionDir, stored, userEntry, writeLines } from "./helpers/sessions.js";
import { makeContentDb } from "./helpers/tmpdb.js";

const originalAt = "2026-01-01T00:00:00.000Z";
const forkAt = "2026-01-02T00:00:00.000Z";
const entry = userEntry("shared-entry", "the shared message", originalAt);
let fixture: ReturnType<typeof makeContentDb>;
let root: string;
let app: string;

beforeEach(() => {
  fixture = makeContentDb();
  root = sessionDir();
  app = join(root, "app");
  mkdirSync(app);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fixture.cleanup();
  rmSync(root, { recursive: true, force: true });
});

function session(cwd: string, id: string, opts: { dir?: string; filename?: string; timestamp?: string } = {}): string {
  const dir = opts.dir ?? dirname(SessionManager.create(cwd).getSessionFile()!);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, opts.filename ?? `${id}.jsonl`);
  writeLines(file, [headerLine(id, cwd, opts.timestamp ?? originalAt),
    userEntry(id, `message in ${id}`, originalAt)]);
  return file;
}

function sweep(directories = [app], sessionDirectory?: string, options?: Partial<SweepOptions>) {
  return sweepRepository(fixture.repoDb, { directories, sessions: { cwd: app, sessionDirectory } }, { owner: "sweeper", ...options });
}

it("indexes only sessions whose first-line cwd is one of the repository's directories", async () => {
  const wt = join(app, "wt"), sibling = join(root, "app-wt");
  mkdirSync(wt);
  mkdirSync(sibling);
  session(app, "main");
  expect(dirname(session(wt, "worktree"))).toBe(dirname(session(sibling, "sibling")));

  expect(await sweep([app, wt])).toEqual({ status: "swept", files: 2, inserted: 2, droppedPositions: 0 });
  expect(stored(fixture.repoDb).map(row => row.session_id).sort()).toEqual(["main", "worktree"]);
});

it("counts a removed worktree recorded in the registry", async () => {
  const gone = join(root, "gone");
  session(gone, "removed");
  const global = openDbAt(join(root, "global.db"), "global");
  try {
    global.prepare("INSERT INTO projects (project_key, real_path, repo_key, db_path, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(gone, gone, "repo", join(root, "gone.db"), 1, 1);
    const directories = repositoryDirectories({ cwd: app, projectKey: app }, registryDirectories(global, "repo"));
    expect(await sweep(directories)).toMatchObject({ status: "swept", files: 1, inserted: 1 });
    expect(stored(fixture.repoDb).map(row => row.session_id)).toEqual(["removed"]);
  } finally { global.close(); }
});

it("skips the sweep while another owner holds the lease", async () => {
  const db = fixture.repoDb;
  expect(takeLease(db, "sweep", "other", 100, 10)).toBe(true);
  expect(takeLease(db, "sweep", "other", 105, 10)).toBe(true);
  releaseLease(db, "sweep", "not-the-owner");
  expect(await sweep([app], undefined, { now: () => 114 })).toEqual({ status: "busy", files: 0, inserted: 0, droppedPositions: 0 });
  expect(await sweep([app], undefined, { now: () => 116 })).toMatchObject({ status: "swept" });
  expect(takeLease(db, "sweep", "other", 117, 10)).toBe(true);
});

it("drops the reading position of a deleted file and keeps its rows", async () => {
  const file = session(app, "deleted");
  await sweep();
  expect(readProgress(fixture.repoDb, "deleted")?.path).toBe(file);
  rmSync(file);

  expect(await sweep()).toEqual({ status: "swept", files: 0, inserted: 0, droppedPositions: 1 });
  expect(readProgress(fixture.repoDb, "deleted")).toBeUndefined();
  expect(stored(fixture.repoDb).map(row => row.text)).toEqual(["message in deleted"]);
});

it("reads the oldest sessions first", async () => {
  const original = session(app, "original", { filename: "z-original.jsonl" });
  const fork = session(app, "fork", { filename: "a-fork.jsonl" });
  writeLines(original, [headerLine("original", app, originalAt), entry]);
  writeLines(fork, [headerLine("fork", app, forkAt), entry]);

  expect(await sweep()).toMatchObject({ files: 2, inserted: 1 });
  expect(stored(fixture.repoDb).map(row => row.session_id)).toEqual(["original"]);
});

it("lists a shared custom session directory once and keeps only this repository's sessions", async () => {
  const custom = join(root, "shared"), wt = join(root, "wt");
  session(app, "main", { dir: custom });
  session(wt, "worktree", { dir: custom });
  session(join(root, "outside"), "outside", { dir: custom });

  expect(await sweep([app, wt], custom)).toMatchObject({ files: 2, inserted: 2 });
  expect(stored(fixture.repoDb).map(row => row.session_id).sort()).toEqual(["main", "worktree"]);
});
