import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openDbAt } from "@spider/db-core";
import { chmodSync, fstatSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { catchUpFile } from "../conversations/catch-up.js";
import { registryDirectories, repositoryDirectories } from "../conversations/repository.js";
import { readProgress, releaseLease, takeLease } from "../conversations/store.js";
import { sweepRepository, type SweepOptions } from "../conversations/sweep.js";
import { appendLines, headerLine, sessionDir, stored, userEntry, writeLines } from "./helpers/sessions.js";
import { makeContentDb } from "./helpers/tmpdb.js";

// Count bytes returned by actual filesystem reads, not buffer capacity or
// reads by SQLite's native driver.
const io = vi.hoisted(() => ({ onRead: undefined as ((fd: number, position: number, bytes: number) => void) | undefined }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const { promisify } = await import("node:util");
  const readAsync = promisify(fs.read);
  return {
    ...fs,
    readSync: (...args: unknown[]) => {
      const bytes = Reflect.apply(fs.readSync, undefined, args) as number;
      if (typeof args[0] === "number" && typeof args[4] === "number") io.onRead?.(args[0], args[4], bytes);
      return bytes;
    },
    read: Object.assign(fs.read.bind(undefined), {
      [promisify.custom]: async (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await readAsync(fd, buffer, offset, length, position);
        io.onRead?.(fd, position, result.bytesRead);
        return result;
      },
    }),
  };
});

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
  io.onRead = undefined;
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

it("matches paths reached through a symbolic link", async () => {
  const wt = join(root, "actual-worktree"), link = join(root, "linked-worktree");
  mkdirSync(wt);
  symlinkSync(wt, link, "dir");
  session(wt, "linked");

  expect(await sweep([app, link])).toMatchObject({ status: "swept", files: 1, inserted: 1 });
  expect(stored(fixture.repoDb).map(row => row.session_id)).toEqual(["linked"]);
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

it("takes over a lease left too far in the future", () => {
  const db = fixture.repoDb;
  expect(takeLease(db, "sweep", "dead-owner", 1_000, 100)).toBe(true);
  expect(takeLease(db, "sweep", "new-owner", 100, 100)).toBe(true);
  expect(db.prepare("SELECT owner, expires_at FROM conversation_lease WHERE name = 'sweep'").get())
    .toEqual({ owner: "new-owner", expires_at: 200 });
});

it("renews its lease at every catch-up pause", async () => {
  const file = session(app, "long");
  appendLines(file, [userEntry("next", "second row", originalAt), userEntry("last", "third row", originalAt)]);
  let now = 100;
  const attempts: boolean[] = [];
  const other = openDbAt(fixture.repoDb.raw.name, "repo");
  try {
    expect(await sweep([app], undefined, { batchRows: 1, now: () => now, leaseMs: 100, async pause() {
      now += 60;
      attempts.push(takeLease(other, "sweep", "other", now, 100));
    } })).toMatchObject({ status: "swept", inserted: 3 });
    expect(attempts).toEqual([false, false, false]);
  } finally { other.close(); }
});

it("cancels catch-up on lease loss without releasing the new owner's lease", async () => {
  const file = session(app, "long");
  appendLines(file, [userEntry("next", "second row", originalAt)]);
  let now = 100;
  const other = openDbAt(fixture.repoDb.raw.name, "repo");
  try {
    expect(await sweep([app], undefined, { batchRows: 1, now: () => now, leaseMs: 100, async pause() {
      now = 200;
      expect(takeLease(other, "sweep", "other", now, 100)).toBe(true);
    } })).toMatchObject({ status: "cancelled", inserted: 1 });
    expect(other.prepare("SELECT owner, expires_at FROM conversation_lease WHERE name = 'sweep'").get())
      .toEqual({ owner: "other", expires_at: 300 });
  } finally { other.close(); }
});

it("keeps the reading position when the session folder is unreadable", async () => {
  const file = session(app, "inaccessible");
  expect(await sweep()).toMatchObject({ files: 1, inserted: 1 });
  const parent = dirname(file);
  const mode = statSync(parent).mode & 0o777;
  const before = readProgress(fixture.repoDb, "inaccessible");
  expect(before?.path).toBe(file);
  try {
    chmodSync(parent, 0o000);
    expect(() => statSync(file)).toThrow(expect.objectContaining({ code: "EACCES" }));
    expect(await sweep()).toMatchObject({ status: "swept", files: 0, droppedPositions: 0 });
    expect(readProgress(fixture.repoDb, "inaccessible")).toEqual(before);
  } finally { chmodSync(parent, mode); }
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

it("does not read the body of a shorter duplicate on the second sweep", async () => {
  const custom = join(root, "shared");
  mkdirSync(custom);
  const longer = join(custom, "a-longer.jsonl"), shorter = join(custom, "b-shorter.jsonl");
  // Fill the first 4 KiB exactly so header reads stop at the body boundary.
  const base = { ...headerLine("copied", app), padding: "" };
  const header = { ...base, padding: "x".repeat(4096 - 1 - Buffer.byteLength(JSON.stringify(base))) };
  writeLines(shorter, [header, entry]);
  writeLines(longer, [header, entry, userEntry("extra", "the rest of the session", originalAt)]);
  expect(await sweep([app], custom)).toMatchObject({ inserted: 2 });

  const shorterInode = statSync(shorter).ino;
  let shorterBytes = 0;
  io.onRead = (fd, position, bytes) => {
    if (fstatSync(fd).ino === shorterInode) shorterBytes += Math.max(0, position + bytes - Math.max(position, 4096));
  };
  expect(await sweep([app], custom)).toMatchObject({ status: "swept", inserted: 0 });
  expect(shorterBytes).toBe(0);
  expect(readProgress(fixture.repoDb, "copied")?.path).toBe(longer);
  expect(await catchUpFile(fixture.repoDb, shorter, { isMember: () => true }))
    .toMatchObject({ status: "skipped", reason: "duplicate", inserted: 0 });
});

it("bounds bytes read by a no-change sweep of 200 sessions", async () => {
  const custom = join(root, "shared");
  mkdirSync(custom);
  for (let n = 0; n < 200; n++) {
    const id = `fixture-${n}`;
    const file = session(app, id, { dir: custom });
    const padding = { type: "model_change", padding: "" };
    const length = 80 * 1024 - statSync(file).size - Buffer.byteLength(JSON.stringify(padding)) - 1;
    appendLines(file, [{ ...padding, padding: "x".repeat(length) }]);
  }
  expect(await sweep([app], custom)).toMatchObject({ status: "swept", files: 200, inserted: 200 });

  let total = 0;
  let eofReads = 0;
  io.onRead = (_fd, position, bytes) => {
    total += bytes;
    if (position === 80 * 1024) eofReads++;
  };
  expect(await sweep([app], custom)).toMatchObject({ status: "swept", files: 200, inserted: 0 });
  expect(total).toBeGreaterThan(0);
  expect(total).toBeLessThanOrEqual(200 * 3 * 4096);
  expect(eofReads).toBe(0);
});

it("lists a shared custom session directory once and keeps only this repository's sessions", async () => {
  const custom = join(root, "shared"), wt = join(root, "wt");
  session(app, "main", { dir: custom });
  session(wt, "worktree", { dir: custom });
  session(join(root, "outside"), "outside", { dir: custom });

  expect(await sweep([app, wt], custom)).toMatchObject({ files: 2, inserted: 2 });
  expect(stored(fixture.repoDb).map(row => row.session_id).sort()).toEqual(["main", "worktree"]);
});
