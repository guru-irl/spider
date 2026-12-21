import { spawn } from "node:child_process";
import fs, { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import * as registry from "@spider/herdr/sessions/registry";
import * as processIdentity from "../../../subagents/src/process-identity";
import { beginPause, endPause, readPause, readPauseGeneration, withAdmission } from "../maintenance";

const runA = "a1111111-1111-4111-8111-111111111111";
const runB = "22222222-2222-4222-8222-222222222222";

function fixture(durable = false): string {
  const scratch = join(realpathSync(process.cwd()), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "maintenance-"));
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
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
  for (const run of ["", "run-a", runA.toUpperCase(), `${runA}\n`]) await expect(beginPause(root, run)).rejects.toThrow();
  const results = await Promise.allSettled([beginPause(root, runA), beginPause(root, runB)]);
  const winners = results.filter(result => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  const pause = readPause(root);
  if (!pause || !("run" in pause)) throw new Error("Expected a readable pause");
  expect([runA, runB]).toContain(pause.run);
  await expect(beginPause(root, pause.run)).resolves.toEqual({ ...pause, status: "paused" });
  await expect(endPause(root, pause.run === runA ? runB : runA)).rejects.toThrow();
  expect(readPause(root)).toEqual(pause);
  await endPause(root, pause.run);
  expect(readPause(root)).toBeNull();
  await expect(withAdmission(root, async () => { throw new Error("startup failed"); })).rejects.toThrow("startup failed");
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
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused" });
});

it.each([
  ["invalid JSON", "not json"], ["wrong version", JSON.stringify({ version: 2, run: runA })],
  ["invalid run", JSON.stringify({ version: 1, run: "not-a-uuid" })], ["extra fields", JSON.stringify({ version: 1, run: runA, extra: true })],
])("refuses initialization for %s", async (_label, data) => {
  const root = fixture();
  writeFileSync(join(root, "roam", "maintenance.json"), data, { mode: 0o600, flag: "wx" });
  let starts = 0;
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  await expect(beginPause(root, runA)).rejects.toThrow();
  await expect(endPause(root, runA)).rejects.toThrow();
  expect(starts).toBe(0);
});

it.each(["symlink", "dangling symlink", "hard link", "public mode"])("does not admit an unsafe %s marker", async kind => {
  const root = fixture(), marker = join(root, "roam", "maintenance.json"), other = join(root, "other");
  writeFileSync(other, JSON.stringify({ version: 1, run: runA }), { mode: 0o600, flag: "wx" });
  if (kind === "symlink" || kind === "dangling symlink") symlinkSync(kind === "symlink" ? other : join(root, "missing"), marker);
  else if (kind === "hard link") linkSync(other, marker);
  else { writeFileSync(marker, JSON.stringify({ version: 1, run: runA }), { mode: 0o600 }); chmodSync(marker, 0o644); }
  let starts = 0;
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  expect(starts).toBe(0);
});

it("does not admit an unsafe roaming root or lock directory", async () => {
  const root = fixture(), roam = join(root, "roam"), other = join(root, "other");
  mkdirSync(other, { mode: 0o700 });
  rmSync(roam, { recursive: true }); symlinkSync(other, roam);
  let starts = 0;
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  rmSync(roam); mkdirSync(roam, { mode: 0o700 }); writeFileSync(join(roam, "config.json"), "{}", { mode: 0o600 }); await beginPause(root, runA);
  rmSync(join(roam, "locks"), { recursive: true }); symlinkSync(other, join(roam, "locks"));
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  await expect(beginPause(root, runA)).rejects.toThrow();
  await expect(endPause(root, runA)).rejects.toThrow();
  expect(readPause(root)).toEqual({ version: 1, run: runA });
  expect(starts).toBe(0);
  chmodSync(roam, 0o777);
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
});

it.each([["group", 0o770], ["other", 0o777]] as const)("closes the fence when the global root is %s-writable", async (_kind, mode) => {
  const root = fixture();
  chmodSync(root, mode);
  let starts = 0;
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  await expect(beginPause(root, runA)).rejects.toThrow();
  await expect(endPause(root, runA)).rejects.toThrow();
  expect(starts).toBe(0);
});

it("refuses admission under a group-writable non-sticky ancestor", async () => {
  const parent = fixture(), ancestor = join(parent, "ancestor"), root = join(ancestor, "global");
  mkdirSync(ancestor, { mode: 0o700 }); mkdirSync(root, { mode: 0o700 }); mkdirSync(join(root, "roam"), { mode: 0o700 });
  chmodSync(ancestor, 0o770);
  let starts = 0;
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  expect(starts).toBe(0);
  expect(existsSync(join(root, "roam", "locks"))).toBe(false);
});

it("admits under a sticky ancestor with a self-owned next entry", async () => {
  const parent = fixture(), ancestor = join(parent, "sticky"), root = join(ancestor, "global");
  mkdirSync(ancestor, { mode: 0o700 }); mkdirSync(root, { mode: 0o700 }); mkdirSync(join(root, "roam"), { mode: 0o700 });
  chmodSync(ancestor, 0o1777);
  expect(await withAdmission(root, async () => "ready")).toEqual({ admitted: true, value: "ready" });
});

it("refuses admission if the global root changes while the roam inode survives", async () => {
  const parent = fixture(), root = join(parent, "global"), moved = join(parent, "old-global"), roam = join(root, "roam");
  mkdirSync(root, { mode: 0o700 }); mkdirSync(roam, { mode: 0o700 });
  const lstat = fsPromises.lstat; let swapped = false, starts = 0;
  const spy = vi.spyOn(fsPromises, "lstat").mockImplementation((async (path, ...args) => {
    if (path === roam && !swapped) {
      swapped = true; renameSync(root, moved); mkdirSync(root, { mode: 0o700 }); renameSync(join(moved, "roam"), roam);
    }
    return lstat(path, ...args);
  }) as typeof fsPromises.lstat);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  expect(swapped).toBe(true);
  expect(starts).toBe(0);
});

it("refuses admission if a paused roam directory is swapped during lock acquisition", async () => {
  const root = fixture(), roam = join(root, "roam"), moved = join(root, "removed-roam");
  await beginPause(root, runA);
  const lstat = fsPromises.lstat; let swapped = false, starts = 0;
  const spy = vi.spyOn(fsPromises, "lstat").mockImplementation((async (path, ...args) => {
    if (path === roam && !swapped) { swapped = true; renameSync(roam, moved); }
    return lstat(path, ...args);
  }) as typeof fsPromises.lstat);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const result = await withAdmission(root, async () => { starts++; return "ready"; }).then(() => "admitted", () => "refused");
  expect(result).toBe("refused");
  expect(starts).toBe(0);
  expect(existsSync(join(moved, "maintenance.json"))).toBe(true);
});

it("does not acquire a lock when the paused roam directory is already missing", async () => {
  const root = fixture(), roam = join(root, "roam");
  await beginPause(root, runA);
  renameSync(roam, join(root, "removed-roam"));
  const lock = vi.spyOn(registry, "withProcessLock");
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => "ready")).rejects.toThrow();
  await expect(beginPause(root, runA)).rejects.toThrow();
  await expect(endPause(root, runA)).rejects.toThrow();
  expect(lock).not.toHaveBeenCalled();
  expect(existsSync(roam)).toBe(false);
});

it("reports an unconfirmed pause after publication if directory sync fails", async () => {
  const root = fixture(true), dir = join(root, "roam"), open = fsPromises.open, rename = fsPromises.rename; let failFile = true, published = false;
  const marker = join(dir, "maintenance.json");
  const renameSpy = vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => { await rename(from, to); if (to === marker) published = true; });
  const spy = vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if ((failFile && typeof path === "string" && path.startsWith(join(dir, "maintenance.json."))) || (!failFile && published && path === dir)) handle.sync = async () => { throw new Error("sync failed"); };
    return handle;
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); renameSpy.mockRestore(); syncBuiltinESMExports(); });
  await expect(beginPause(root, runA)).rejects.toThrow("sync failed"); expect(readPause(root)).toBeNull(); failFile = false;
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused-unconfirmed" });
  expect(readPause(root)).toEqual({ version: 1, run: runA });
  spy.mockRestore(); renameSpy.mockRestore(); syncBuiltinESMExports();
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused" });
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
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused" });
});

it("times out while another process holds the maintenance lock", async () => {
  const root = fixture(), waiting = deferred(), proceed = deferred();
  // Load the actual lock with Vite's compiler, without depending on built artifacts.
  const source = `
    import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
    import { existsSync, readFileSync } from 'node:fs';
    import fs from 'node:fs/promises';
    import { sep } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const open = fs.open;
    fs.open = async (...args) => {
      const handle = await open(...args);
      if (typeof args[0] === 'string' && args[0].startsWith(process.argv[1] + sep)) handle.sync = async () => {};
      return handle;
    };
    syncBuiltinESMExports();
    const { transformSync } = createRequire(import.meta.resolve('vite'))('rolldown/experimental');
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
          const candidate = new URL(specifier.endsWith('.js') ? specifier.slice(0, -3) + '.ts' : specifier + '.ts', context.parentURL);
          if (existsSync(candidate)) return next(candidate.href, context);
        }
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: transformSync(url, readFileSync(new URL(url), 'utf8')).code };
        return next(url, context);
      }
    });
    const { withProcessLock } = await import(pathToFileURL(process.argv[2]).href);
    await withProcessLock(process.argv[1], 'roam-maintenance', async () => {
      process.stdout.write('1');
      await new Promise(resolve => process.stdin.once('data', resolve));
    }, { identity: { pid: process.pid, startIdentity: 'fixture-start' }, probe: async () => ({ kind: 'live', startIdentity: 'fixture-start' }) });
  `;
  const registryPath = fileURLToPath(new URL("../../../herdr/src/sessions/registry.ts", import.meta.url));
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source, join(root, "roam"), registryPath], {
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, SPIDER_GLOBAL_ROOT: root }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const releaseChild = () => { if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end("release"); };
  onTestFinished(async () => { proceed.release(); releaseChild(); await exited; });
  const ready = new Promise<string>(resolve => child.stdout.once("data", chunk => resolve(String(chunk))));
  expect(await Promise.race([ready, exited.then(result => { throw new Error(`Lock holder exited: ${JSON.stringify(result)} ${stderr}`); })])).toBe("1");
  vi.useFakeTimers({ toFake: ["Date"] });
  const delay = vi.spyOn(timers, "setTimeout").mockImplementation((() => { waiting.release(); return proceed.promise; }) as typeof timers.setTimeout);
  syncBuiltinESMExports();
  const attempt = beginPause(root, runA).then(() => null, error => error);
  try {
    expect(await Promise.race([waiting.promise.then(() => ({ kind: "waiting" })), attempt.then(value => ({ kind: "settled", value }))])).toEqual({ kind: "waiting" });
    expect(readPause(root)).toBeNull();
    vi.setSystemTime(Date.now() + 5000); proceed.release();
    expect(await attempt).toMatchObject({ code: "lock-occupied", message: "The operation lock is busy" });
    expect(readPause(root)).toBeNull();
  } finally { delay.mockRestore(); syncBuiltinESMExports(); vi.useRealTimers(); proceed.release(); releaseChild(); await Promise.all([exited, attempt]); }
  expect(await exited).toEqual({ code: 0, signal: null });
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused" });
});

it("holds on unlink failure and never restores after failed release sync", async () => {
  const root = fixture(true), marker = join(root, "roam", "maintenance.json"), unlink = fsPromises.unlink;
  await beginPause(root, runA);
  const deny = vi.spyOn(fsPromises, "unlink").mockImplementation(async path => { if (path === marker) throw new Error("unlink failed"); return unlink(path); });
  syncBuiltinESMExports();
  await expect(endPause(root, runA)).rejects.toThrow("unlink failed");
  expect(readPause(root)).toEqual({ version: 1, run: runA });
  deny.mockRestore(); syncBuiltinESMExports();
  const open = fsPromises.open; let restores = 0;
  vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
    if (typeof path === "string" && path.startsWith(marker + ".")) { restores++; throw new Error("restore attempted"); } return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  vi.spyOn(registry, "syncStateDirectory").mockRejectedValueOnce(new Error("sync failed")).mockRejectedValueOnce(new Error("sync failed again"));
  await expect(endPause(root, runA)).resolves.toBe("released-unconfirmed");
  expect(readPause(root)).toBeNull(); expect(restores).toBe(0);
  await expect(endPause(root, runA)).resolves.toBe("released-unconfirmed");
  await expect(endPause(root, runA)).resolves.toBe("released");
});

it.each(["EACCES", "EIO"])("reports a closed fence on %s", async code => {
  const root = fixture(), marker = join(root, "roam", "maintenance.json");
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (path === marker) throw Object.assign(new Error("denied"), { code });
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  expect(readPause(root)).toEqual({ closed: true });
  await expect(withAdmission(root, async () => "unsafe")).rejects.toThrow();
});

it("retains a durable generation across pause cycles and rejects other owners", async () => {
  const root = fixture();
  expect(readPauseGeneration(root)).toBe(0);
  await beginPause(root, runA);
  expect(readPauseGeneration(root)).toBe(1);
  await expect(beginPause(root, runB)).rejects.toThrow();
  expect(readPauseGeneration(root)).toBe(1);
  await beginPause(root, runA);
  expect(readPauseGeneration(root)).toBe(2);
  await endPause(root, runA);
  expect(readPauseGeneration(root)).toBe(2);
  await beginPause(root, runB);
  expect(readPauseGeneration(root)).toBe(3);
});

it.each(["malformed", "symlink", "public", "overflow"])("holds for an unsafe %s generation", async kind => {
  const root = fixture(), file = join(root, "roam", "maintenance-generation.json");
  const data = kind === "malformed" ? "not json" : JSON.stringify({ version: 1, generation: kind === "overflow" ? Number.MAX_SAFE_INTEGER : 1 });
  if (kind === "symlink") { const other = join(root, "other"); writeFileSync(other, data, { mode: 0o600 }); symlinkSync(other, file); }
  else writeFileSync(file, data, { mode: kind === "public" ? 0o644 : 0o600 });
  if (kind === "overflow") expect(readPauseGeneration(root)).toBe(Number.MAX_SAFE_INTEGER);
  else expect(readPauseGeneration(root)).toBeNull();
  await expect(beginPause(root, runA)).rejects.toThrow();
  expect(readPause(root)).toBeNull();
});

it("does not publish a pause when generation durability fails", async () => {
  const root = fixture(true), open = fsPromises.open;
  const spy = vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if (typeof path === "string" && path.startsWith(join(root, "roam", "maintenance-generation.json."))) handle.sync = async () => { throw new Error("generation sync failed"); };
    return handle;
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(beginPause(root, runA)).rejects.toThrow("generation sync failed");
  expect(readPause(root)).toBeNull();
});

it("keeps generation closed if final publication fails, then recovers on retry", async () => {
  const root = fixture(), rename = fsPromises.rename, file = join(root, "roam", "maintenance-generation.json");
  let generations = 0;
  const spy = vi.spyOn(fsPromises, "rename").mockImplementation(async (source, target) => {
    if (target === file && ++generations === 2) throw new Error("generation finalize failed");
    await rename(source, target);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused-unconfirmed" });
  expect(readPause(root)).toEqual({ version: 1, run: runA });
  expect(readPauseGeneration(root)).toBeNull();
  spy.mockRestore(); syncBuiltinESMExports();
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused" });
  expect(readPauseGeneration(root)).toBe(2);
  await endPause(root, runA);
  expect(readPauseGeneration(root)).toBe(2);
});

it("does not publish the marker when generation directory sync fails", async () => {
  const root = fixture(true), dir = join(root, "roam"), open = fsPromises.open, rename = fsPromises.rename;
  let generationPublished = false, failed = false;
  const renameSpy = vi.spyOn(fsPromises, "rename").mockImplementation(async (source, target) => {
    await rename(source, target);
    if (target === join(dir, "maintenance-generation.json")) generationPublished = true;
  });
  const openSpy = vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if (path === dir && generationPublished && !failed) handle.sync = async () => { failed = true; throw new Error("generation directory sync failed"); };
    return handle;
  });
  syncBuiltinESMExports();
  onTestFinished(() => { openSpy.mockRestore(); renameSpy.mockRestore(); syncBuiltinESMExports(); });
  await expect(beginPause(root, runA)).rejects.toThrow("generation directory sync failed");
  expect(readPause(root)).toBeNull();
  expect(readPauseGeneration(root)).toBeNull();
  openSpy.mockRestore(); renameSpy.mockRestore(); syncBuiltinESMExports();
  await expect(beginPause(root, runA)).resolves.toEqual({ version: 1, run: runA, status: "paused" });
  expect(readPauseGeneration(root)).toBe(2);
});


it.each([
  ["pending", JSON.stringify({ version: 1, generation: 7, pending: true })],
  ["unreadable", "not json"],
])("does not start without a marker when generation is %s", async (_kind, data) => {
  const root = fixture();
  writeFileSync(join(root, "roam", "maintenance-generation.json"), data, { mode: 0o600 });
  let starts = 0;
  await expect(withAdmission(root, async () => { starts++; })).rejects.toThrow();
  expect(starts).toBe(0);
});

it("repairs a pending generation on a pause retry before admitting again", async () => {
  const root = fixture();
  writeFileSync(join(root, "roam", "maintenance-generation.json"), JSON.stringify({ version: 1, generation: 7, pending: true }), { mode: 0o600 });
  await expect(withAdmission(root, async () => "unsafe")).rejects.toThrow();
  await expect(beginPause(root, runA)).resolves.toMatchObject({ status: "paused" });
  expect(readPauseGeneration(root)).toBe(8);
  expect(await withAdmission(root, async () => "unsafe")).toEqual({ admitted: false, run: runA });
  await endPause(root, runA);
  expect(await withAdmission(root, async () => "ready")).toEqual({ admitted: true, value: "ready" });
});
