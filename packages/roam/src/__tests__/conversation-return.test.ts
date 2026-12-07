// Register the fixture's /proc adapter before loading the v0 runtime.
import { contextRelocateFixture, id, mac } from "./fixtures/stopped-relocate";
import { readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import * as catchUp from "@spider/context/conversations/catch-up";
import * as transcript from "../session-file";

async function returned() {
  const f = await contextRelocateFixture({ stopped: true, siblingAgent: true });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { state: "stopped" } } });
  expect(await f.relocate(mac)).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "stopped" } } });
  return f;
}

type Fixture = Awaited<ReturnType<typeof returned>>;
async function cycle(f: Fixture) {
  expect(await f.runtime.services.sync({})).toMatchObject({ code: 0 });
  await f.runtime.sync.drain();
}
const count = (f: Fixture) => f.repo.prepare("SELECT count(*) FROM conversation_messages WHERE session_id=? AND entry_id='entry'").pluck().get(id);

it("skips a preferred copy before hashing and revisits it only after the return file changes", async () => {
  const f = await returned();
  const kept = `${f.file}.kept`;
  writeFileSync(kept, readFileSync(f.file), { mode: 0o600, flag: "wx" });
  f.repo.prepare(`INSERT INTO conversation_progress(session_id,path,header_sha256,read_bytes,tail_sha256,indexed_at)
    VALUES(?,?,?,0,?,1)`).run(id, kept, "0".repeat(64), "0".repeat(64));
  const hash = vi.spyOn(transcript, "verifyStoppedArrivalTranscript");
  await cycle(f);
  expect(hash).not.toHaveBeenCalled();
  expect(count(f)).toBe(0);

  // The terminal marker records this move, store generation and file stat.
  // Removing the preferred copy alone does not reopen the same attempt.
  unlinkSync(kept);
  await cycle(f);
  expect(hash).not.toHaveBeenCalled();
  const changed = new Date("2026-10-02T10:00:00Z");
  utimesSync(f.file, changed, changed);
  await cycle(f);
  expect(hash).toHaveBeenCalledTimes(1);
  expect(count(f)).toBe(1);
});

it.each(["nonmember cwd", "invalid header"])("does not hash a stopped return with %s", async kind => {
  const f = await returned(), old = readFileSync(f.file, "utf8");
  const end = old.indexOf("\n");
  const header = kind === "nonmember cwd" ? JSON.stringify({ ...JSON.parse(old.slice(0, end)), cwd: `${f.cwd}/other` }) : "{}";
  const newFile = `${f.file}.new`;
  writeFileSync(newFile, header + old.slice(end), { mode: 0o600, flag: "wx" });
  renameSync(newFile, f.file);
  const hash = vi.spyOn(transcript, "verifyStoppedArrivalTranscript");
  await cycle(f);
  await cycle(f);
  expect(hash).not.toHaveBeenCalled();
  expect(count(f)).toBe(0);
});

it.each(["proof error", "index busy"])("waits an hour to retry a stopped return after %s", async kind => {
  const f = await returned();
  const hash = vi.spyOn(transcript, "verifyStoppedArrivalTranscript");
  const run = catchUp.catchUpFile;
  const index = vi.spyOn(catchUp, "catchUpFile").mockImplementation((db, ...args) => {
    expect(db.pragma("busy_timeout")).toBeGreaterThan(0);
    return run(db, ...args);
  });
  if (kind === "proof error") hash.mockRejectedValueOnce(new Error("fixture proof I/O failure"));
  else index.mockResolvedValueOnce({ status: "skipped", reason: "busy", inserted: 0, badLines: 0, rewritten: false, conflicts: 5 });
  await cycle(f);
  expect(hash).toHaveBeenCalledTimes(1);
  expect(count(f)).toBe(0);
  f.advance(3_599_999);
  await cycle(f);
  expect(hash).toHaveBeenCalledTimes(1);
  f.advance(1);
  await cycle(f);
  expect(hash).toHaveBeenCalledTimes(2);
  expect(count(f)).toBe(1);
  await cycle(f);
  expect(hash).toHaveBeenCalledTimes(2);
});

it("indexes on the periodic hub cycle even after the return source is removed", async () => {
  const f = await returned();
  expect(count(f)).toBe(0);
  f.config.peers = [];
  f.runtime.sync.start();
  try {
    // The fixture schedules the first hub cycle in the immediate queue.
    await setImmediate();
    await f.runtime.sync.drain();
  } finally { f.runtime.sync.stop(); }
  expect(count(f)).toBe(1);
  expect(f.launches).toEqual([]);
});
