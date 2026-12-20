import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import fs, { appendFileSync, chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import Database from "better-sqlite3";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { assertVisibleProcMounts, planSettle, productionHolders, runSettleCli, settleOne, settleStores } from "../store-settle";
import { main } from "../cli";
import { collectOffline } from "../ledger-upgrade-inventory";

function fixture(): string {
  const root = mkdtempSync(join(process.env.TMPDIR!, "settle-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "store.db");
}
function leftover(path: string): void {
  execFileSync(process.execPath, ["-e", `
    const Database = require('better-sqlite3');
    const db = new Database(process.argv[1]);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE data (value INTEGER); INSERT INTO data VALUES (1)');
    db.pragma('wal_checkpoint(TRUNCATE)');
    process.exit(0);
  `, path]);
}
const noHolders = { holders: () => new Map<string, readonly number[]>() };

it("plans a cold empty WAL and SHM without opening the store", () => {
  const path = fixture(); leftover(path);
  expect(statSync(`${path}-wal`).size).toBe(0);
  expect(existsSync(`${path}-shm`)).toBe(true);
  const before = readFileSync(path);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "settle" }]);
  expect(readFileSync(path)).toEqual(before);
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(existsSync(`${path}-shm`)).toBe(true);
});

it("settles an SHM without a WAL", () => {
  const path = fixture(); leftover(path);
  unlinkSync(`${path}-wal`);
  const before = readFileSync(path);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "settle" }]);
  expect(settleOne(path, noHolders).kind).toBe("settled");
  expect(existsSync(`${path}-shm`)).toBe(false);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(readFileSync(path)).toEqual(before);
});

it("refuses overlapping store and sidecar paths before any action", () => {
  const path = fixture(); leftover(path);
  expect(() => planSettle([path, `${path}-wal`], noHolders)).toThrow("overlapping-paths");
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(existsSync(`${path}-shm`)).toBe(true);
});

it("holds an absent store even when its parent is missing", () => {
  const path = join(dirname(fixture()), "missing", "store.db");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "not-regular" }]);
});

it("classifies a store with no sidecars as clean", () => {
  const path = fixture();
  const db = new Database(path); db.exec("CREATE TABLE data (value INTEGER)"); db.close();
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "clean" }]);
});

it("holds a store not owned by the current user", () => {
  const path = fixture(); leftover(path);
  const uid = process.getuid!();
  const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
  onTestFinished(() => spy.mockRestore());
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "owner" }]);
});

it("refuses unsafe sidecar links", () => {
  const path = fixture(); leftover(path);
  unlinkSync(`${path}-wal`);
  symlinkSync(path, `${path}-wal`);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "symlink" }]);
  unlinkSync(`${path}-wal`);
  linkSync(path, `${path}-wal`);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "multi-link" }]);
});

it("holds nonempty WALs and hot journals without opening them", () => {
  const path = fixture(); leftover(path);
  appendFileSync(`${path}-wal`, "pending");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "wal-nonempty" }]);
  const wal = readFileSync(`${path}-wal`), before = readFileSync(path);
  expect(settleOne(path, noHolders)).toEqual({ path, kind: "held-after", reason: "wal-nonempty" });
  expect(readFileSync(`${path}-wal`)).toEqual(wal);
  expect(readFileSync(path)).toEqual(before);
  unlinkSync(`${path}-wal`);
  writeFileSync(`${path}-journal`, "hot");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "hot-journal" }]);
  unlinkSync(`${path}-journal`);
  writeFileSync(`${path}-mj-test`, "hot");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "hot-journal" }]);
});

it("refuses symbolic and hard-linked main files", () => {
  const path = fixture(); leftover(path);
  const alias = `${path}.alias`;
  symlinkSync(path, alias);
  expect(planSettle([alias], noHolders)).toEqual([{ path: alias, kind: "hold", reason: "symlink" }]);
  unlinkSync(alias);
  linkSync(path, alias);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "multi-link" }]);
});

it("rejects Linux proc mounts that can hide holder processes", () => {
  expect(() => assertVisibleProcMounts("proc /proc proc rw,relatime 0 0\n")).not.toThrow();
  expect(() => assertVisibleProcMounts("proc /proc proc rw,hidepid=2 0 0\n")).toThrow("holder-scan-unavailable");
  expect(() => assertVisibleProcMounts("proc /proc proc rw,hidepid=invisible 0 0\n")).toThrow("holder-scan-unavailable");
  expect(() => assertVisibleProcMounts("")).toThrow("holder-scan-unavailable");
  expect(() => assertVisibleProcMounts("proc /proc proc\n")).toThrow("holder-scan-unavailable");
});

it("identifies a real holder without holding an unrelated cold store", async () => {
  const held = fixture(), cold = fixture(); leftover(held); leftover(cold);
  const child = spawn(process.execPath, ["-e", `
    const db = new (require('better-sqlite3'))(process.argv[1]);
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    process.stdout.write('ready'); process.stdin.resume();
  `, held], { stdio: ["pipe", "pipe", "pipe"] });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill(); await exited;
    }
  });
  const [ready] = await once(child.stdout, "data");
  expect(ready.toString()).toBe("ready");
  expect(planSettle([held, cold], { holders: productionHolders })).toEqual([
    { path: held, kind: "hold", reason: "held:1" },
    { path: cold, kind: "settle" },
  ]);
});

it("rechecks the WAL before opening a previously planned store", () => {
  const path = fixture(); leftover(path);
  expect(planSettle([path], noHolders)[0].kind).toBe("settle");
  appendFileSync(`${path}-wal`, "changed");
  expect(settleOne(path, noHolders)).toEqual({ path, kind: "held-after", reason: "wal-nonempty" });
  expect(readFileSync(`${path}-wal`).toString()).toBe("changed");
});

it("plans a hold if the WAL grows during the holder scan", () => {
  const path = fixture(); leftover(path);
  expect(planSettle([path], { holders: () => {
    appendFileSync(`${path}-wal`, "changed"); return new Map();
  } })).toEqual([{ path, kind: "hold", reason: "wal-nonempty" }]);
});

it("holds a WAL that grows during the final holder scan", () => {
  const path = fixture(); leftover(path);
  let scans = 0;
  const result = settleOne(path, { holders: () => {
    if (++scans === 2) appendFileSync(`${path}-wal`, "changed");
    return new Map();
  }, open: () => { throw new Error("opened-growing-wal"); } });
  expect(result).toEqual({ path, kind: "held-after", reason: "wal-nonempty" });
});

it("bounds hashing if the main file grows during the read", () => {
  const path = fixture(); leftover(path);
  const ino = statSync(path).ino, original = fs.readSync.bind(fs);
  let reads = 0;
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: unknown[]) => {
    if (fs.fstatSync(fd).ino !== ino) return Reflect.apply(original, fs, [fd, ...args]);
    if (++reads > 2) throw new Error("unbounded-read");
    const count = Reflect.apply(original, fs, [fd, ...args]);
    appendFileSync(path, "x");
    return count;
  }) as typeof fs.readSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  expect(() => settleOne(path, noHolders)).toThrow("main-changed");
});

it("refuses a main-file replacement before opening SQLite", () => {
  const path = fixture(); leftover(path);
  copyFileSync(path, `${path}.replacement`);
  let scans = 0;
  expect(() => settleOne(path, { holders: () => {
    if (++scans === 2) { renameSync(path, `${path}.original`); renameSync(`${path}.replacement`, path); }
    return new Map();
  }, open: () => { throw new Error("opened-replacement"); } })).toThrow("main-changed");
});

it("treats a main changed to a symlink during recheck as a hard error", () => {
  const path = fixture(); leftover(path);
  let scans = 0;
  expect(() => settleOne(path, { holders: () => {
    if (++scans === 2) { renameSync(path, `${path}.original`); symlinkSync(`${path}.original`, path); }
    return new Map();
  } })).toThrow("main-changed");
});

it("reports held-after when another connection remains open", () => {
  const path = fixture(); leftover(path);
  let other: Database.Database | undefined;
  onTestFinished(() => { other?.close(); });
  const result = settleOne(path, { ...noHolders, open(file) {
    const first = new Database(file, { fileMustExist: true });
    other = new Database(file, { fileMustExist: true });
    other.prepare("SELECT count(*) FROM sqlite_schema").get();
    return first;
  } });
  expect(result).toEqual({ path, kind: "held-after", reason: "sidecars-remain" });
  expect(existsSync(`${path}-wal`) || existsSync(`${path}-shm`)).toBe(true);
});

it("stops the batch if the main file changes", () => {
  const root = dirname(fixture()), first = join(root, "a.db"), second = join(root, "b.db");
  leftover(first); leftover(second);
  const entries = planSettle([first, second], noHolders);
  expect(() => settleStores(entries, { ...noHolders, open(path) {
    const db = new Database(path, { fileMustExist: true });
    return { prepare: (sql: string) => db.prepare(sql), close() {
      db.close(); if (path === first) appendFileSync(path, "changed");
    } };
  } })).toThrow("main-changed: concurrent writer or unexpected write; run stopped");
  expect(existsSync(`${second}-wal`)).toBe(true);
  expect(existsSync(`${second}-shm`)).toBe(true);
});

it("returns a canonical deploy artifact containing settled hashes and holds", () => {
  const ready = fixture(), hot = fixture(); leftover(ready); leftover(hot);
  appendFileSync(`${hot}-wal`, "pending");
  const hash = createHash("sha256").update(readFileSync(ready)).digest("hex");
  const entries = planSettle([hot, ready], noHolders);
  expect(settleStores(entries, noHolders)).toEqual({ version: 1,
    settled: [{ path: ready, mainSha256: hash }], held: [{ path: hot, reason: "wal-nonempty" }] });
  expect(existsSync(`${ready}-shm`)).toBe(false);
  expect(existsSync(`${hot}-wal`)).toBe(true);
});

it("plans privately and requires the digest before acting", async () => {
  const path = fixture(); leftover(path);
  const root = join(path, ".."), input = join(root, "paths.txt");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  const run = (output: string, confirm?: string) => main(["roam", "stores", "settle", "--paths-file", input, "--out", output, ...(confirm ? ["--confirm", confirm] : [])], io);
  const preview = join(root, "plan.json");
  expect(await run(preview)).toBe(0);
  const plan = JSON.parse(readFileSync(preview, "utf8"));
  expect(plan.entries).toEqual([{ path, kind: "settle" }]);
  expect(plan.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(statSync(preview).mode & 0o777).toBe(0o600);
  expect(out.join("")).toContain(plan.digest);
  expect(Buffer.byteLength(out.join(""))).toBeLessThanOrEqual(2048);
  expect(out.join("")).not.toContain(path);
  expect(await run(join(root, "wrong.json"), "0".repeat(64))).toBe(1);
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(await run(join(root, "confirmed.json"), plan.digest)).toBe(0);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
  expect(err.join("")).not.toContain(path);
});

it("reports post-plan hold reasons in bounded path-free output", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), planFile = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  let output = "", other: Database.Database | undefined;
  onTestFinished(() => { other?.close(); });
  const io = { out: (text: string) => { output = text; }, err: (text: string) => { throw new Error(text); } };
  expect(runSettleCli(["--paths-file", input, "--out", planFile], io, noHolders)).toBe(0);
  const { digest } = JSON.parse(readFileSync(planFile, "utf8"));
  const deps = { ...noHolders, open(file: string) {
    const db = new Database(file, { fileMustExist: true });
    other = new Database(file, { fileMustExist: true });
    other.prepare("SELECT count(*) FROM sqlite_schema").get();
    return db;
  } };
  expect(runSettleCli(["--paths-file", input, "--out", join(root, "result.json"), "--confirm", digest], io, deps)).toBe(0);
  expect(JSON.parse(output).results).toEqual({ settled: 0, held: 1, reasons: { "sidecars-remain": 1 } });
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(2048);
  expect(output).not.toContain(path);
});

it("reports a changed main file as a hard stop without exposing its path", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), planFile = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  let output = "", error = "";
  const io = { out: (text: string) => { output += text; }, err: (text: string) => { error += text; } };
  expect(runSettleCli(["--paths-file", input, "--out", planFile], io, noHolders)).toBe(0);
  const { digest } = JSON.parse(readFileSync(planFile, "utf8")); output = "";
  const deps = { ...noHolders, open(file: string) {
    const db = new Database(file, { fileMustExist: true });
    return { prepare: (sql: string) => db.prepare(sql), close() { db.close(); appendFileSync(file, "changed"); } };
  } };
  expect(runSettleCli(["--paths-file", input, "--out", join(root, "result.json"), "--confirm", digest], io, deps)).toBe(1);
  expect(error).toContain("main-changed: concurrent writer or unexpected write; run stopped");
  expect(error).not.toContain(path);
  expect(output).toBe("");
});

it("refuses a path list readable by other users", async () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 }); chmodSync(input, 0o644);
  const io = { out: (_text: string) => {}, err: (_text: string) => {} };
  expect(await main(["roam", "stores", "settle", "--paths-file", input, "--out", output], io)).toBe(1);
  expect(existsSync(output)).toBe(false);
  expect(existsSync(`${path}-wal`)).toBe(true);
});

it("refuses an existing output or a non-private output directory", async () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "out.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  writeFileSync(output, "keep", { mode: 0o600 });
  const messages: string[] = [];
  const io = { out: (text: string) => messages.push(text), err: (text: string) => messages.push(text) };
  const args = ["roam", "stores", "settle", "--paths-file", input, "--out"];
  expect(await main([...args, output], io)).toBe(1);
  expect(readFileSync(output, "utf8")).toBe("keep");
  chmodSync(root, 0o755);
  expect(await main([...args, join(root, "unsafe.json")], io)).toBe(1);
  expect(existsSync(join(root, "unsafe.json"))).toBe(false);
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(messages.join("")).not.toContain(path);
});

it("allows the format-2 collector to retain a settled store", () => {
  const path = fixture(); leftover(path);
  const globalRoot = dirname(fixture()), scratchRoot = dirname(fixture());
  const sources = { version: 1 as const, machine: "11111111-1111-4111-8111-111111111111", globalRoot,
    projects: [], repos: [], transcriptRoots: [], additional: [{ path, scope: "global" as const }] };
  const collect = () => collectOffline(sources, { format: 2, cohort: "fixture", scratchRoot });
  const before = collect().files.find(file => file.path === path);
  expect(before).toMatchObject({ kind: "refused", errors: expect.arrayContaining([expect.objectContaining({ code: "sqlite-sidecar" })]) });
  expect(settleOne(path, noHolders).kind).toBe("settled");
  const after = collect().files.find(file => file.path === path);
  expect(after).toMatchObject({ kind: "present" });
  expect(after?.errors ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "sqlite-sidecar" })]));
});

it("settles cold sidecars with unchanged main bytes", () => {
  const path = fixture(); leftover(path);
  const before = readFileSync(path);
  const hash = createHash("sha256").update(before).digest("hex");
  const statements: string[] = [];
  const result = settleOne(path, { ...noHolders, open(file) {
    const db = new Database(file, { fileMustExist: true });
    return { prepare(sql: string) { statements.push(sql); return db.prepare(sql); }, close() { db.close(); } };
  } });
  expect(result).toEqual({ path, kind: "settled", mainSha256: hash });
  expect(statements).toEqual(["SELECT count(*) FROM sqlite_schema"]);
  expect(readFileSync(path)).toEqual(before);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
});
