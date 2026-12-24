import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as identities from "@spider/herdr/jobs/handoff";
import { openDb } from "@spider/db-core";
import * as backgroundJob from "../../../context/src/background-job";
import { inspectBackgroundScratch, localWriterBlockers } from "../relocate/local-writers";
import type { RelocateAdapterOptions, SessionId } from "../relocate/types";

const session = "fixture-session" as SessionId;
afterEach(() => { vi.restoreAllMocks(); });
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "writer-guard-"));
  // Later cleanup hooks close the handles before this directory is removed.
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "bg"), { mode: 0o700 });
  return root;
}
function job(root: string, name: string, changes: Record<string, unknown>, mtime = new Date()) {
  const dir = join(root, "bg", name), file = join(dir, "job.json");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(file, JSON.stringify({ schema: 1, id: name, cwd: root, ownerSessionId: session,
    argv: ["node"], windowsHide: false, startedAt: new Date().toISOString(), ...changes }), { mode: 0o600 });
  utimesSync(file, mtime, mtime);
}

it("ignores stray files, old PID-less records, and jobs without this owner", async () => {
  const root = fixture();
  writeFileSync(join(root, "bg", ".DS_Store"), "metadata");
  job(root, "unstarted", {}, new Date(Date.now() - 60_000));
  job(root, "ownerless", { ownerSessionId: undefined, childPid: 43210 });
  job(root, "other", { ownerSessionId: "other-session", childPid: 43210 });
  vi.spyOn(identities, "processStartIdentity").mockReturnValue(`posix:${new Date(Date.now() - 10_000).toUTCString()}`);
  expect(await inspectBackgroundScratch(session, root, true)).toEqual([]);
});

it("blocks a job still starting, but not a completed PID-less job", async () => {
  const root = fixture();
  job(root, "starting", {});
  job(root, "failed", {});
  writeFileSync(join(root, "bg", "failed", "exit.json"), JSON.stringify({ schema: 1, state: "exited", exitCode: 1, signal: null }));
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["starting"]);
});

it("blocks when a recorded job's process probe times out", async () => {
  const root = fixture();
  job(root, "slow-probe", { childPid: 43210, childStartIdentity: "birth" });
  vi.spyOn(identities, "processStartIdentity").mockImplementation(() => { throw new Error("ps timed out"); });
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["slow-probe"]);
});

it("still checks a valid manifest when the exit record cannot be read", async () => {
  const root = fixture();
  job(root, "live", { childPid: 43210, childStartIdentity: "birth" });
  mkdirSync(join(root, "bg", "live", "exit.json"));
  vi.spyOn(identities, "processStartIdentity").mockReturnValue("birth");
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["live"]);
});

it("blocks a move while an exited supervisor's process group still has a writer", async () => {
  const root = fixture();
  // The orphan holds stdout open and waits on fd 3. Closing fd 3 drains it
  // even after the detached shell leader has exited. No signals or sleeps.
  const leader = spawn("/bin/sh", ["-c", "(IFS= read -r line <&3) & exit 0"], {
    cwd: root, detached: true, stdio: ["ignore", "pipe", "ignore", "pipe"],
  });
  const pipe = leader.stdio[3] as import("node:stream").Duplex;
  const closed = once(leader, "close");
  onTestFinished(async () => { pipe.end(); await closed; });
  expect(await once(leader, "exit")).toEqual([0, null]);
  job(root, "orphan", { supervisorPid: leader.pid });
  // A receipt means the leader and direct child are done, not the whole group.
  writeFileSync(join(root, "bg", "orphan", "exit.json"), JSON.stringify({ schema: 1, state: "exited", exitCode: 0, signal: null }));
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["orphan"]);
});

it("blocks when the recorded supervisor is gone but its group cannot be checked", async () => {
  const root = fixture();
  job(root, "group", { supervisorPid: 43210, supervisorStartIdentity: "old-birth" });
  vi.spyOn(identities, "processStartIdentity").mockReturnValue(null);
  const group = vi.spyOn(backgroundJob, "groupHasLiveMembers").mockReturnValue(null);
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["group"]);
  group.mockReturnValue(false);
  expect(await inspectBackgroundScratch(session, root, true)).toEqual([]);
});

it("checks a conflicting receipt PID without treating a recycled PID as a writer", async () => {
  const root = fixture();
  job(root, "conflict", { childPid: 43210, childStartIdentity: "manifest-birth" });
  writeFileSync(join(root, "bg", "conflict", "exit.json"), JSON.stringify({ schema: 1, state: "exited",
    exitCode: 0, signal: null, childPid: 43211, childStartIdentity: "receipt-birth" }));
  let birth = "receipt-birth";
  vi.spyOn(identities, "processStartIdentity").mockImplementation(pid => pid === 43211 ? birth : null);
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["conflict"]);
  birth = "reused-birth";
  expect(await inspectBackgroundScratch(session, root, true)).toEqual([]);
});

it("blocks moves while an exited subagent's group still has a writer", async () => {
  const root = fixture(), state = join(root, ".spider");
  mkdirSync(state);
  const db = openDb(join(state, "project.db"));
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE runs (id TEXT, session_id TEXT, pid INTEGER, pid_start_time TEXT, started_at INTEGER, status TEXT)");
  const started = Date.now();
  // Hold the detached leader until its birth is recorded. Then its child
  // inherits the group and keeps stdout open until we close fd 3.
  const leader = spawn("/bin/sh", ["-c", "IFS= read -r line <&3; (IFS= read -r line <&3) & exit 0"], {
    cwd: root, detached: true, stdio: ["ignore", "pipe", "ignore", "pipe"],
  });
  const pipe = leader.stdio[3] as import("node:stream").Duplex;
  const exited = once(leader, "exit"), closed = once(leader, "close");
  onTestFinished(async () => { pipe.end(); await closed; });
  if (leader.pid === undefined) throw new Error("Detached leader did not spawn");
  const birth = identities.processStartIdentity(leader.pid);
  expect(birth).not.toBeNull();
  pipe.write("exit\n");
  expect(await exited).toEqual([0, null]);
  expect(() => process.kill(leader.pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  expect(() => process.kill(-leader.pid!, 0)).not.toThrow();

  db.prepare("INSERT INTO runs VALUES ('orphan', ?, ?, ?, ?, 'running')").run(session, leader.pid, birth, started);
  const blockers = () => localWriterBlockers(session, root, [], {} as RelocateAdapterOptions);
  const current = await blockers();
  db.prepare("UPDATE runs SET pid_start_time=NULL").run();
  const legacy = await blockers();
  db.prepare("UPDATE runs SET started_at=1").run();
  expect(await blockers()).toEqual([]);
  const writer = [`PID ${leader.pid} (pi; this session)`];
  expect({ current, legacy }).toEqual({ current: writer, legacy: writer });
});

it("ignores dead and recycled subagent runs but blocks a matching live child", async () => {
  const root = fixture(), state = join(root, ".spider");
  mkdirSync(state);
  const db = openDb(join(state, "project.db"));
  try {
    db.exec("CREATE TABLE runs (id TEXT, session_id TEXT, pid INTEGER, pid_start_time TEXT, status TEXT)");
    const insert = db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, 'running')");
    insert.run("dead", session, 43210, "old");
    insert.run("reused", session, 43211, "old");
    insert.run("live", session, 43212, "current");
    insert.run("foreign", session, 43213, "old");
    insert.run("unknown", session, 43214, "old");
    vi.spyOn(identities, "processStartIdentity").mockImplementation(pid => {
      if (pid === 43210) return null;
      if (pid === 43213) throw Object.assign(new Error("permission denied"), { code: "EPERM" });
      if (pid === 43214) throw new Error("process probe failed");
      return "current";
    });
    vi.spyOn(backgroundJob, "groupHasLiveMembers").mockImplementation(pid => pid !== 43210);
    expect(await localWriterBlockers(session, root, [], {} as RelocateAdapterOptions)).toEqual(["PID 43212 (pi; this session)", "PID 43214 (pi; this session)"]);
  } finally { db.close(); }
});

it("checks a legacy run store without a process birth column", async () => {
  const root = fixture(), state = join(root, ".spider");
  mkdirSync(state);
  const db = openDb(join(state, "project.db"));
  try {
    db.exec("CREATE TABLE runs (id TEXT, session_id TEXT, pid INTEGER, status TEXT)");
    db.prepare("INSERT INTO runs VALUES (?, ?, ?, 'running')").run("gone", session, 43210);
    vi.spyOn(identities, "processStartIdentity").mockReturnValue(null);
    const group = vi.spyOn(backgroundJob, "groupHasLiveMembers").mockReturnValue(null);
    expect(await localWriterBlockers(session, root, [], {} as RelocateAdapterOptions)).toEqual(["PID 43210 (pi; this session)"]);
    group.mockReturnValue(false);
    expect(await localWriterBlockers(session, root, [], {} as RelocateAdapterOptions)).toEqual([]);
  } finally { db.close(); }
});

it("blocks a live owned process using the operating system's birth identity", async () => {
  const root = fixture();
  job(root, "live", { childPid: process.pid });
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["live"]);
});

it("ignores a completed job whose PID was reused after its receipt", async () => {
  const root = fixture(), old = new Date(Date.now() - 60_000);
  job(root, "completed", { childPid: 43210 }, old);
  const receipt = join(root, "bg", "completed", "exit.json");
  writeFileSync(receipt, JSON.stringify({ schema: 1, state: "exited", exitCode: 0, signal: null, childPid: 43210 }));
  utimesSync(receipt, old, old);
  vi.spyOn(identities, "processStartIdentity").mockReturnValue(`posix:${new Date(Date.now() - 10_000).toUTCString()}`);
  expect(await inspectBackgroundScratch(session, root, true)).toEqual([]);
});

it("does not use a newer receipt to revive an older manifest PID", async () => {
  const root = fixture();
  job(root, "recycled", { childPid: 43210 }, new Date(Date.now() - 60_000));
  writeFileSync(join(root, "bg", "recycled", "exit.json"), JSON.stringify({ schema: 1, state: "exited", exitCode: 0, signal: null, childPid: 43210 }));
  vi.spyOn(identities, "processStartIdentity").mockReturnValue(`posix:${new Date(Date.now() - 10_000).toUTCString()}`);
  expect(await inspectBackgroundScratch(session, root, true)).toEqual([]);
});

it("ignores a job record from a previous boot even if its PID is now live", async () => {
  const root = fixture();
  job(root, "previous-boot", { childPid: 43210 }, new Date("2000-01-01T00:00:00Z"));
  vi.spyOn(identities, "processStartIdentity").mockReturnValue(`posix:${new Date(Date.now() - 10_000).toUTCString()}`);
  expect(await inspectBackgroundScratch(session, root, true)).toEqual([]);
});

it("uses a saved birth identity instead of a reused PID", async () => {
  const root = fixture();
  job(root, "recycled", { childPid: 43210, childStartIdentity: "old" });
  job(root, "live", { childPid: 43211, childStartIdentity: "current" });
  vi.spyOn(identities, "processStartIdentity").mockReturnValue("current");
  expect((await inspectBackgroundScratch(session, root, true)).map(item => item.id)).toEqual(["live"]);
});

it("rejects a recycled PID while still blocking this session's live job", async () => {
  const root = fixture(), old = new Date(Date.now() - 60_000);
  job(root, "recycled", { childPid: 43210 }, old);
  job(root, "live", { childPid: 43211 });
  vi.spyOn(identities, "processStartIdentity").mockReturnValue(`posix:${new Date(Date.now() - 10_000).toUTCString()}`);
  const blockers = await inspectBackgroundScratch(session, root, true);
  expect(blockers.map(item => item.id)).toEqual(["live"]);
  expect(blockers[0].description).toContain("PID 43211");
});
