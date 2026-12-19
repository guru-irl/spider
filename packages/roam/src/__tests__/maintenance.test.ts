import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as registry from "@spider/herdr/sessions/registry";
import * as processIdentity from "../../../subagents/src/process-identity";
import { beginPause, endPause, readPause, withAdmission } from "../maintenance";

const runA = "a1111111-1111-4111-8111-111111111111";
const runB = "22222222-2222-4222-8222-222222222222";

function fixture(durable = false): string {
  const scratch = join(realpathSync(process.cwd()), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "maintenance-"));
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  // Avoid inspecting or signaling real processes while keeping the real lock.
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  if (!durable) {
    const open = fsPromises.open;
    vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (typeof path === "string" && path.startsWith(root + "/")) handle.sync = async () => {};
      return handle;
    });
    syncBuiltinESMExports();
  }
  return root;
}

it("serializes competing runs and lets only the owner release the pause", async () => {
  const root = fixture();
  const results = await Promise.allSettled([beginPause(root, runA), beginPause(root, runB)]);
  const winners = results.filter(result => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  const pause = readPause(root)!;
  expect([runA, runB]).toContain(pause.run);
  await expect(beginPause(root, pause.run)).resolves.toEqual(pause);
  await expect(endPause(root, pause.run === runA ? runB : runA)).rejects.toThrow();
  expect(readPause(root)).toEqual(pause);
  await endPause(root, pause.run);
  expect(readPause(root)).toBeNull();
});

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it("denies paused initialization and releases the lock before a service parks", async () => {
  const root = fixture(), stopped = deferred();
  let starts = 0;
  const start = async () => { starts++; return { lifetime: stopped.promise }; };
  await beginPause(root, runA);
  const denied = await withAdmission(root, start), parked = deferred();
  const caller = (async () => { await parked.promise; return denied; })();
  try {
    expect(starts).toBe(0);
    await endPause(root, runA);
  } finally { parked.release(); }
  expect(await caller).toEqual({ admitted: false, run: runA });
  const service = await withAdmission(root, start);
  expect(service.admitted).toBe(true);
  expect(starts).toBe(1);
  await beginPause(root, runB);
  await endPause(root, runB);
  stopped.release();
});

it("waits for initialization before publishing a pause", async () => {
  const root = fixture(), entered = deferred(), finish = deferred();
  const events: string[] = [];
  const started = withAdmission(root, async () => {
    events.push("start"); entered.release(); await finish.promise; events.push("initialized"); return 42;
  });
  try {
    await entered.promise;
    const pause = beginPause(root, runA).then(value => { events.push("paused"); return value; });
    expect(readPause(root)).toBeNull();
    expect(events).toEqual(["start"]);
    finish.release();
    expect(await started).toEqual({ admitted: true, value: 42 });
    await pause;
    expect(events).toEqual(["start", "initialized", "paused"]);
    expect(await withAdmission(root, async () => 99)).toEqual({ admitted: false, run: runA });
  } finally { finish.release(); await started.catch(() => {}); }
});

it("reobserves the same run after publication succeeds but its reply is lost", async () => {
  const root = fixture(true), marker = join(root, "roam", "maintenance.json");
  const rename = fsPromises.rename;
  const spy = vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
    await rename(from, to);
    if (to === marker) throw new Error("lost publication reply");
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(beginPause(root, runA)).rejects.toThrow("lost publication reply");
  spy.mockRestore(); syncBuiltinESMExports();
  expect(readPause(root)).toEqual({ version: 1, run: runA });
  await expect(beginPause(root, runB)).rejects.toThrow();
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA });
});

it.each([
  ["invalid JSON", "not json"],
  ["wrong version", JSON.stringify({ version: 2, run: runA })],
  ["invalid run", JSON.stringify({ version: 1, run: "not-a-uuid" })],
  ["extra fields", JSON.stringify({ version: 1, run: runA, extra: true })],
])("refuses initialization for %s", async (_label, data) => {
  const root = fixture();
  writeFileSync(join(root, "roam", "maintenance.json"), data, { mode: 0o600, flag: "wx" });
  let starts = 0;
  expect(() => readPause(root)).toThrow();
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  await expect(beginPause(root, runA)).rejects.toThrow();
  await expect(endPause(root, runA)).rejects.toThrow();
  expect(starts).toBe(0);
});

it.each(["symlink", "hard link", "public mode"])("does not admit an unsafe %s marker", async kind => {
  const root = fixture(), marker = join(root, "roam", "maintenance.json"), other = join(root, "other");
  writeFileSync(other, JSON.stringify({ version: 1, run: runA }), { mode: 0o600, flag: "wx" });
  if (kind === "symlink") symlinkSync(other, marker);
  else if (kind === "hard link") linkSync(other, marker);
  else { writeFileSync(marker, JSON.stringify({ version: 1, run: runA }), { mode: 0o600 }); chmodSync(marker, 0o644); }
  let starts = 0;
  expect(() => readPause(root)).toThrow();
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  expect(starts).toBe(0);
});

it("does not admit an unsafe roaming root or lock directory", async () => {
  const root = fixture(), roam = join(root, "roam"), other = join(root, "other");
  mkdirSync(other, { mode: 0o700 });
  rmSync(roam, { recursive: true }); symlinkSync(other, roam);
  let starts = 0;
  expect(() => readPause(root)).toThrow();
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  rmSync(roam); mkdirSync(roam, { mode: 0o700 }); symlinkSync(other, join(roam, "locks"));
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  await expect(beginPause(root, runA)).rejects.toThrow();
  expect(readPause(root)).toBeNull();
  expect(starts).toBe(0);
});

it("refuses a global root that another user can replace", async () => {
  const root = fixture();
  chmodSync(root, 0o777);
  let starts = 0;
  expect(() => readPause(root)).toThrow();
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  expect(starts).toBe(0);
});

it("holds without authorization when initialization exceeds the lock deadline", async () => {
  const root = fixture(), entered = deferred(), finish = deferred();
  const started = withAdmission(root, async () => { entered.release(); await finish.promise; return "ready"; });
  try {
    await entered.promise;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const rejected = expect(beginPause(root, runA)).rejects.toMatchObject({ code: "lock-occupied" });
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(readPause(root)).toBeNull();
  } finally { vi.useRealTimers(); finish.release(); await started.catch(() => {}); }
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA });
});

it("rejects malformed run IDs without changing an open fence", async () => {
  const root = fixture();
  for (const run of ["", "run-a", runA.toUpperCase(), `${runA}\n`]) {
    await expect(beginPause(root, run)).rejects.toThrow();
    await expect(endPause(root, run)).rejects.toThrow();
  }
  expect(readPause(root)).toBeNull();
});

it("releases admission after initialization fails", async () => {
  const root = fixture();
  await expect(withAdmission(root, async () => { throw new Error("startup failed"); })).rejects.toThrow("startup failed");
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA });
});

it("does not clear an existing pause when its lock becomes unsafe", async () => {
  const root = fixture(), roam = join(root, "roam"), other = join(root, "other");
  await beginPause(root, runA);
  mkdirSync(other, { mode: 0o700 });
  rmSync(join(roam, "locks"), { recursive: true }); symlinkSync(other, join(roam, "locks"));
  await expect(endPause(root, runA)).rejects.toThrow();
  await expect(beginPause(root, runA)).rejects.toThrow();
  expect(readPause(root)).toEqual({ version: 1, run: runA });
});

it("keeps the fence when clearing cannot sync the directory", async () => {
  const root = fixture();
  await beginPause(root, runA);
  const spy = vi.spyOn(registry, "syncStateDirectory").mockRejectedValueOnce(new Error("sync failed"));
  await expect(endPause(root, runA)).rejects.toThrow("sync failed");
  spy.mockRestore();
  expect(readPause(root)).toEqual({ version: 1, run: runA });
  expect(await withAdmission(root, async () => "unsafe")).toEqual({ admitted: false, run: runA });
});
