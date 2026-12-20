import { expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { runInNewContext } from "node:vm";
import Database from "better-sqlite3";
import { BACKUP_WORKER, backupStores, type BackupGuard } from "../preflight-backup";
const require = createRequire(import.meta.url);
const sqlite = require.resolve("better-sqlite3");
const binding = require.resolve("better-sqlite3/build/Release/better_sqlite3.node");
const writerSource = `
const Database = require(process.argv[1]);
const db = new Database(process.argv[2]);
db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (1)');
db.pragma('wal_checkpoint(TRUNCATE)');
db.exec('INSERT INTO items VALUES (2); BEGIN; INSERT INTO items VALUES (3)');
process.stdout.write('ready\\n');
process.stdin.on('end', () => { db.exec('ROLLBACK'); db.close(); });
process.stdin.resume();
`;

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "spider-backup-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source"), scratch = join(root, "scratch");
  mkdirSync(source, { mode: 0o700 }); mkdirSync(scratch, { mode: 0o700 });
  for (const dir of [root, source, scratch]) chmodSync(dir, 0o700);
  return { root, source, scratch, file: join(source, "store.db") };
}
function snapshot(dir: string) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name), stat = lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  });
}
function guard(clock = false, large = false, noSpace = false, inject = ""): BackupGuard { // Fixture launcher only; this is not an OS write barrier.
  return { async run(request) {
    // The fixture clock advances only at backup steps; the real guard owns the wall-clock deadline.
    const clockSetup = `let tick = 0; globalThis.setTimeout = () => 0; process.hrtime.bigint = () => BigInt(tick) * 1000000n;
const D = require(process.argv[1]), backup = D.prototype.backup;
D.prototype.backup = function(file, opts) { return backup.call(this, file, { ...opts, progress(info) { tick++; return opts.progress(info); } }); };`;
    const largeSetup = `const D = require(process.argv[1]), pragma = D.prototype.pragma, backup = D.prototype.backup;
D.prototype.pragma = function(sql, opts) { return sql === 'page_count' ? 1000000 : pragma.call(this, sql, opts); };
D.prototype.backup = function(file, opts) { return backup.call(this, file, { ...opts, progress(info) { return opts.progress({ ...info, totalPages: 1000000 }); } }); };`;
    const child = spawn(process.execPath, ["-e", inject + (clock ? clockSetup : large ? largeSetup : noSpace ? `{ require('node:fs').statfsSync = () => ({ bavail: 0n, bsize: 1n }); }` : "") + BACKUP_WORKER, sqlite, binding], { stdio: ["pipe", "pipe", "pipe"], env: { HOME: request.output, PATH: "", TMPDIR: request.output } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const exited = once(child, "close");
    child.stdin.end(JSON.stringify(request));
    const [code] = await exited;
    if (code !== 0) throw new Error(stderr || "backup child failed");
    return JSON.parse(stdout);
  } };
}

// Run the embedded worker with real SQLite and a controlled source stat, without a child process.
function changedIdentityGuard(field: "uid" | "dev" | "ino" | null): BackupGuard {
  return { run(request) {
    return new Promise((resolve, reject) => {
      let seen = 0;
      const workerFs = { ...fs,
        readFileSync: (path: fs.PathOrFileDescriptor, ...args: unknown[]) => path === 0
          ? JSON.stringify(request) : Reflect.apply(fs.readFileSync, fs, [path, ...args]),
        lstatSync: (path: fs.PathLike, ...args: unknown[]) => {
          const stat = Reflect.apply(fs.lstatSync, fs, [path, ...args]);
          return path === request.sources[0] && ++seen === 2 && field !== null
            ? Object.defineProperty(Object.create(stat), field, { value: stat[field] + 1n }) : stat;
        },
      };
      const workerProcess = {
        argv: ["node", sqlite, binding], getuid: process.getuid, hrtime: process.hrtime,
        stdout: { write: (text: string) => resolve(JSON.parse(text)) },
        stderr: { write: () => {} },
        set exitCode(code: number) { if (code !== 0) reject(new Error("backup child failed")); },
        exit: () => reject(new Error("backup child exited")),
      };
      runInNewContext(BACKUP_WORKER, {
        require: (id: string) => id === "node:fs" ? workerFs : id === sqlite ? Database : require(id),
        process: workerProcess, Buffer, setTimeout, clearTimeout,
      });
    });
  } };
}

it("backs up committed WAL rows, not a pending transaction, without touching the live store", async () => {
  const f = fixture();
  const child = spawn(process.execPath, ["-e", writerSource, sqlite, f.file], { stdio: ["pipe", "pipe", "pipe"], env: { HOME: f.source, PATH: "", TMPDIR: f.source } });
  const exit = once(child, "exit");
  onTestFinished(async () => { child.stdin.end(); await exit; });
  const [ready] = await Promise.race([once(createInterface({ input: child.stdout }), "line"), exit.then(() => { throw new Error("writer exited before ready"); })]);
  expect(ready).toBe("ready");
  const before = snapshot(f.source);
  const copies = await backupStores([f.file], f.scratch, guard());
  const copy = copies.get(f.file);
  const rows = copy ? (() => { const db = new Database(copy, { readonly: true, fileMustExist: true });
    try { return (db.prepare("SELECT id FROM items ORDER BY id").all() as { id: number }[]).map(row => row.id); }
    finally { db.close(); } })() : [];
  expect(rows).toEqual([1, 2]);
  expect(snapshot(f.source)).toEqual(before);
});
// A pre-open refusal would prevent the guard from backing up an idle WAL database.
it("backs up an idle WAL database from a private copy without creating sidecars", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (42)"); db.close();
  const before = snapshot(f.source);
  expect(before.map(entry => entry.name)).toEqual(["store.db"]);
  expect([...readFileSync(f.file).subarray(18, 20)]).toEqual([2, 2]);
  const copies = await backupStores([f.file], f.scratch, guard());
  const copy = new Database(copies.get(f.file)!, { readonly: true });
  try { expect(copy.prepare("SELECT id FROM items").all()).toEqual([{ id: 42 }]); } finally { copy.close(); }
  expect(snapshot(f.source)).toEqual(before);
});
it.each([
  ["group-writable source", "file", 0o660], ["other-writable source", "file", 0o602],
  ["group-writable ancestor", "root", 0o770], ["other-writable ancestor", "root", 0o702],
] as const)("refuses an idle WAL database with a %s", async (_label, target, mode) => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER)"); db.close();
  chmodSync(f[target], mode);
  let calls = 0;
  await expect(backupStores([f.file], f.scratch, { async run() { calls++; return []; } })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(readdirSync(f.source)).toEqual(["store.db"]);
  expect(readdirSync(f.scratch)).toEqual([]);
});
it("backs up an idle WAL source with unchanged worker identity", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER)"); db.close();
  const before = snapshot(f.source);
  const copies = await backupStores([f.file], f.scratch, changedIdentityGuard(null));
  expect(copies.has(f.file)).toBe(true);
  expect(snapshot(f.source)).toEqual(before);
});
it.each(["uid", "dev", "ino"] as const)("refuses an idle WAL source whose %s changes in the worker", async field => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER)"); db.close();
  const before = snapshot(f.source);
  await expect(backupStores([f.file], f.scratch, changedIdentityGuard(field))).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(f.scratch)).toEqual([]);
});
it("does not create another sidecar if one appears before the worker opens an idle WAL store", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER)"); db.close();
  await expect(backupStores([f.file], f.scratch, { async run(request) {
    writeFileSync(`${f.file}-wal`, ""); // Simulates a different writer, not a backup-owned file.
    return guard().run(request);
  } })).rejects.toThrow();
  expect(readdirSync(f.source).sort()).toEqual(["store.db", "store.db-wal"]);
  expect(readdirSync(f.scratch)).toEqual([]);
});
it.each(["content", "sidecar"]) ("holds an idle copy when source %s changes during copying", async change => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER)"); db.close();
  const inject = `{
    const fs = require('node:fs'), original = fs.copyFileSync;
    fs.copyFileSync = function(source, target, flags) {
      original(source, target, flags);
      fs.appendFileSync(source + ${JSON.stringify(change === "sidecar" ? "-wal" : "")}, 'x');
    };
  }`;
  await expect(backupStores([f.file], f.scratch, guard(false, false, false, inject))).rejects.toThrow();
  expect(readdirSync(f.scratch)).toEqual([]);
  if (change === "sidecar") expect(readFileSync(`${f.file}-wal`, "utf8")).toBe("x");
  else expect(readFileSync(f.file).subarray(-1).toString()).toBe("x");
});
it.each([{ suffixes: ["-wal"] }, { suffixes: ["-shm"] }])("refuses an idle WAL source with missing sidecars $suffixes before opening", async ({ suffixes }) => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (1)"); db.close();
  for (const suffix of suffixes) writeFileSync(f.file + suffix, "");
  const before = snapshot(f.source);
  expect(before.map(entry => entry.name)).toEqual(["store.db", ...suffixes.map(suffix => `store.db${suffix}`)].sort());
  let calls = 0;
  await expect(backupStores([f.file], f.scratch, { async run(request) { calls++; return guard().run(request); } }))
    .rejects.toThrow("would create sidecar");
  expect(calls).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
  expect(snapshot(f.source)).toEqual(before);
});
it.each(["SQLITE_BUSY", "ENOSPC"])("does not publish partial copies on %s", async code => {
  const f = fixture();
  const db = new Database(f.file); db.close();
  let published: ReadonlyMap<string, string> = new Map();
  await expect(backupStores([f.file], f.scratch, { async run({ output }) {
    writeFileSync(join(output, "0.db"), "partial", { mode: 0o600 });
    throw Object.assign(new Error("injected"), { code });
  } }).then(value => { published = value; })).rejects.toThrow();
  expect(published.size).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
});
it.each([
  ["group", "source", 0o770], ["group", "root", 0o770],
  ["other", "source", 0o702], ["other", "root", 0o702],
] as const)("refuses a %s-writable %s directory before launching", async (_kind, location, mode) => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  chmodSync(f[location], mode);
  let calls = 0;
  await expect(backupStores([f.file], f.scratch, { async run({ output }) {
    calls++; const copy = join(output, "0.db"); copyFileSync(f.file, copy); chmodSync(copy, 0o600);
    return [{ source: f.file, copy }];
  } })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
});

// Removing the source mode check would allow another user to alter backup inputs.
it.each([
  ["database", "", 0o664], ["WAL", "-wal", 0o666],
  ["SHM", "-shm", 0o662], ["journal", "-journal", 0o666],
] as const)("refuses a writable source %s before launching", async (_label, suffix, mode) => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  if (suffix) writeFileSync(f.file + suffix, "");
  chmodSync(f.file + suffix, mode);
  let calls = 0;
  await expect(backupStores([f.file], f.scratch, { async run({ output }) {
    calls++; const copy = join(output, "0.db"); copyFileSync(f.file, copy); chmodSync(copy, 0o600);
    return [{ source: f.file, copy }];
  } })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
});

it.each(["", "-wal", "-shm", "-journal"])("refuses source %s made writable during backup", async suffix => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  if (suffix) writeFileSync(f.file + suffix, "", { mode: 0o600 });
  chmodSync(f.file + suffix, 0o600);
  await expect(backupStores([f.file], f.scratch, { async run({ output }) {
    const copy = join(output, "0.db"); copyFileSync(f.file, copy); chmodSync(copy, 0o600);
    chmodSync(f.file + suffix, 0o666);
    return [{ source: f.file, copy }];
  } })).rejects.toThrow();
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("refuses a group-writable scratch ancestor before creating output", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  const ancestor = join(f.root, "ancestor"), scratch = join(ancestor, "scratch");
  mkdirSync(ancestor, { mode: 0o700 }); mkdirSync(scratch, { mode: 0o700 }); chmodSync(ancestor, 0o770);
  let calls = 0;
  await expect(backupStores([f.file], scratch, { async run() { calls++; return []; } })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(readdirSync(scratch)).toEqual([]);
});

it("does not write into a replacement output directory", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  let replacement = "";
  await expect(backupStores([f.file], f.scratch, { async run(request) {
    replacement = request.output;
    renameSync(request.output, `${request.output}-old`); mkdirSync(request.output, { mode: 0o700 });
    return guard().run(request);
  } })).rejects.toThrow();
  expect(replacement).not.toBe("");
  expect(readdirSync(replacement)).toEqual([]);
});

it.each(["dev", "ino"] as const)("refuses a mismatched output %s before the worker writes", async field => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  let entries: string[] | undefined;
  await expect(backupStores([f.file], f.scratch, { async run(request) {
    const outputIdentity = { ...request.outputIdentity, [field]: String(BigInt(request.outputIdentity[field]) + 1n) };
    try { return await guard().run({ ...request, outputIdentity }); }
    catch (error) { entries = readdirSync(request.output); throw error; }
  } })).rejects.toThrow();
  expect(entries).toEqual([]);
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("allows self-owned entries in sticky writable directories", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  chmodSync(f.root, 0o1777); chmodSync(f.source, 0o1777);
  expect((await backupStores([f.file], f.scratch, { async run({ output }) {
    const copy = join(output, "0.db"); copyFileSync(f.file, copy); chmodSync(copy, 0o600);
    return [{ source: f.file, copy }];
  } })).has(f.file)).toBe(true);
});

it("refuses a foreign-owned entry in a sticky ancestor", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  chmodSync(f.root, 0o1777);
  const lstat = fs.lstatSync, uid = process.getuid!();
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = Reflect.apply(lstat, fs, [path, options]);
    return String(path) === f.source && !options?.bigint
      ? Object.defineProperty(Object.create(stat), "uid", { value: uid === 0 ? 1 : 0 }) : stat;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  let calls = 0;
  await expect(backupStores([f.file], f.scratch, { async run({ output }) {
    calls++; const copy = join(output, "0.db"); copyFileSync(f.file, copy); chmodSync(copy, 0o600);
    return [{ source: f.file, copy }];
  } })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("refuses a source directory made writable while the guard runs", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  await expect(backupStores([f.file], f.scratch, { async run({ output }) {
    const copy = join(output, "0.db"); copyFileSync(f.file, copy); chmodSync(copy, 0o600);
    chmodSync(f.source, 0o770); return [{ source: f.file, copy }];
  } })).rejects.toThrow();
  expect(readdirSync(f.scratch)).toEqual([]);
});

it.each(["uid", "dev", "ino"] as const)("refuses a source whose %s changes during the worker copy", async field => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  await expect(backupStores([f.file], f.scratch, changedIdentityGuard(field))).rejects.toThrow("backup child failed");
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("refuses a source swapped for a link while the guard runs", async () => {
  const f = fixture();
  const db = new Database(f.file); db.close();
  let published: ReadonlyMap<string, string> = new Map();
  await expect(backupStores([f.file], f.scratch, { async run({ output }) {
    renameSync(f.file, `${f.file}.moved`);
    symlinkSync(`${f.file}.moved`, f.file);
    const copy = join(output, "0.db"); writeFileSync(copy, "fake", { mode: 0o600 });
    return [{ source: f.file, copy }];
  } }).then(value => { published = value; })).rejects.toThrow();
  expect(published.size).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
});
it("requires a guard and refuses aliased or overlapping sources", async () => {
  const f = fixture();
  const db = new Database(f.file); db.close();
  await expect(backupStores([f.file], f.scratch, undefined as unknown as BackupGuard)).rejects.toThrow();
  await expect(backupStores([f.file, f.file], f.scratch, guard())).rejects.toThrow();
  await expect(backupStores([f.file], f.source, guard())).rejects.toThrow();
  expect(readdirSync(f.scratch)).toEqual([]);
});
it("refuses a replaced source directory even when the file inode survives", async () => {
  const f = fixture();
  const db = new Database(f.file); db.exec("CREATE TABLE items (id INTEGER)"); db.close();
  await expect(backupStores([f.file], f.scratch, { async run(request) {
    renameSync(f.source, `${f.source}-old`); mkdirSync(f.source, { mode: 0o700 });
    renameSync(join(`${f.source}-old`, "store.db"), f.file);
    return guard().run(request);
  } })).rejects.toThrow();
  expect(readdirSync(f.scratch)).toEqual([]);
});
it("publishes the complete store set even if the caller changes its array", async () => {
  const f = fixture(), files = [f.file, join(f.source, "other.db")];
  files.forEach((file, i) => { const db = new Database(file); db.exec(`CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (${i + 1})`); db.close(); });
  const request = [...files], copies = await backupStores(request, f.scratch, { async run(input) { const rows = await guard().run(input); request.length = 0; return rows; } });
  expect([...copies.keys()]).toEqual(files);
  expect(files.map(file => { const db = new Database(copies.get(file)!, { readonly: true });
    try { return db.prepare("SELECT id FROM items").get(); } finally { db.close(); } })).toEqual([{ id: 1 }, { id: 2 }]);
});
it("rejects a sidecar also declared as a separate source before launching", async () => {
  const f = fixture();
  const db = new Database(f.file);
  onTestFinished(() => { db.close(); });
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER)");
  let calls = 0;
  await expect(backupStores([f.file, `${f.file}-wal`], f.scratch, { async run() { calls++; return []; } })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
});
it("holds on an invalid index even when quick_check reports ok", async () => {
  const f = fixture(), db = new Database(f.file); db.unsafeMode(true);
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX idx ON t(v); INSERT INTO t(v) VALUES ('x'),('x'); PRAGMA writable_schema=ON; UPDATE sqlite_master SET sql='CREATE UNIQUE INDEX idx ON t(v)' WHERE name='idx'; PRAGMA writable_schema=RESET");
  expect(db.pragma("quick_check", { simple: true })).toBe("ok"); db.close();
  await expect(backupStores([f.file], f.scratch, guard())).rejects.toThrow();
  expect(readdirSync(f.scratch)).toEqual([]);
});

// Removing the destination headroom would accept the first backup despite insufficient space.
it("requires source size plus ten percent and a fixed margin at the destination", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("CREATE TABLE items (id INTEGER)"); db.close();
  const bytes = BigInt(lstatSync(f.file).size), margin = 16n * 1024n * 1024n;
  let available = margin + bytes + bytes / 20n;
  const spy = vi.spyOn(fs, "statfsSync").mockImplementation((() => ({ bavail: available, bsize: 1n })) as unknown as typeof fs.statfsSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(backupStores([f.file], f.scratch, guard())).rejects.toThrow("Insufficient backup space");
  expect(readdirSync(f.scratch)).toEqual([]);
  available = margin + (bytes * 11n + 9n) / 10n;
  const copies = await backupStores([f.file], f.scratch, guard());
  expect(copies.has(f.file)).toBe(true);
});

// A private idle input and the final backup both need destination space.
it("reserves space for the idle WAL input as well as the backup", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER)"); db.close();
  const bytes = BigInt(lstatSync(f.file).size), margin = 16n * 1024n * 1024n;
  const spy = vi.spyOn(fs, "statfsSync").mockImplementation((() => ({ bavail: margin + (bytes * 3n) / 2n, bsize: 1n })) as unknown as typeof fs.statfsSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(backupStores([f.file], f.scratch, guard())).rejects.toThrow("Insufficient backup space");
  expect(readdirSync(f.scratch)).toEqual([]);
});

// A worker that ignores the caller's budget, or transfers the whole DB in one step, publishes instead.
it("holds a multi-page backup when the supplied budget expires between batches", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("CREATE TABLE items (data BLOB); WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<300) INSERT INTO items SELECT zeroblob(4096) FROM n");
  db.close();
  const before = snapshot(f.source);
  await expect(backupStores([f.file], f.scratch, guard(true), { budgetMs: 2 })).rejects.toThrow("Backup time budget exhausted");
  expect(readdirSync(f.scratch)).toEqual([]);
  expect(snapshot(f.source)).toEqual(before);
  const copies = await backupStores([f.file], f.scratch, guard(true), { budgetMs: 100 });
  expect(copies.has(f.file)).toBe(true);
});

// Sizes are injected; the actual SQLite files stay small.
it.each([
  ["each store", [512n * 1024n * 1024n, 1_500_000_000n, 3_000_000_000n]],
  ["combined stores", [200n * 1024n * 1024n, 200n * 1024n * 1024n, 200n * 1024n * 1024n]],
] as [string, bigint[]][])("accepts large source estimates for %s when there is space", async (_label, sizes) => {
  const f = fixture(), files = sizes.map((_, i) => join(f.source, `${i}.db`));
  files.forEach((file, i) => { const db = new Database(file); db.exec(`CREATE TABLE t(id); INSERT INTO t VALUES (${i})`); db.close(); });
  const originals = new Map(files.map((file, i) => [file, sizes[i]])), lstat = fs.lstatSync;
  const statSpy = vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = Reflect.apply(lstat, fs, [path, options]);
    const size = originals.get(String(path));
    return size !== undefined && options?.bigint ? Object.defineProperty(Object.create(stat), "size", { value: size }) : stat;
  }) as typeof fs.lstatSync);
  const spaceSpy = vi.spyOn(fs, "statfsSync").mockImplementation((() => ({ bavail: 20_000_000_000n, bsize: 1n })) as unknown as typeof fs.statfsSync);
  syncBuiltinESMExports();
  onTestFinished(() => { statSpy.mockRestore(); spaceSpy.mockRestore(); syncBuiltinESMExports(); });
  const copies = await backupStores(files, f.scratch, guard());
  expect([...copies.keys()]).toEqual(files);
});

it("does not cap page counts reported by SQLite during backup", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("CREATE TABLE t(id); INSERT INTO t VALUES (1)"); db.close();
  const copies = await backupStores([f.file], f.scratch, guard(false, true));
  const copy = new Database(copies.get(f.file)!, { readonly: true });
  try { expect(copy.prepare("SELECT id FROM t").all()).toEqual([{ id: 1 }]); } finally { copy.close(); }
});

// A deliberately unguarded race proves the post-open sidecar check still decides.
it("rejects sidecars that appear after the initial check without deleting them", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("CREATE TABLE t(id); INSERT INTO t VALUES (1)"); db.close();
  await expect(backupStores([f.file], f.scratch, { async run(request) {
    const rows = await guard().run(request);
    const writer = new Database(f.file); writer.pragma("journal_mode = WAL"); writer.close();
    const reader = new Database(f.file, { readonly: true, fileMustExist: true }); reader.prepare("SELECT * FROM t").all(); reader.close();
    expect(readdirSync(f.source).sort()).toEqual(["store.db", "store.db-shm", "store.db-wal"]);
    return rows;
  } })).rejects.toThrow("Backup source changed");
  expect(readdirSync(f.source).sort()).toEqual(["store.db", "store.db-shm", "store.db-wal"]);
  expect(readdirSync(f.scratch)).toEqual([]);
});

it.each([0, -1, 0.5, Infinity, 2147483648])("refuses an invalid budget %s before starting a worker", async budgetMs => {
  const f = fixture(), db = new Database(f.file); db.close();
  let calls = 0;
  await expect(backupStores([f.file], f.scratch, { async run() { calls++; return []; } }, { budgetMs }))
    .rejects.toThrow("Invalid backup time budget");
  expect(calls).toBe(0);
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("supplies a bounded multi-minute default to the guard", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  let budgetMs = 0;
  const copies = await backupStores([f.file], f.scratch, { async run(request) { budgetMs = request.budgetMs; return guard().run(request); } });
  expect(copies.has(f.file)).toBe(true);
  expect(budgetMs).toBeGreaterThanOrEqual(60_000);
  expect(budgetMs).toBeLessThanOrEqual(1_800_000);
});

it("accepts a large reported copy size with a valid SQLite header", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id)"); db.close();
  const lstat = fs.lstatSync;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = Reflect.apply(lstat, fs, [path, options]);
    return options?.bigint && String(path).startsWith(`${f.scratch}/backup-`) && String(path).endsWith(".db")
      ? Object.defineProperty(Object.create(stat), "size", { value: 3_000_000_000n }) : stat;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect((await backupStores([f.file], f.scratch, guard())).has(f.file)).toBe(true);
});

it("holds and removes partial output if space runs out in the worker", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE t(id); INSERT INTO t VALUES (1)"); db.close();
  const before = snapshot(f.source);
  await expect(backupStores([f.file], f.scratch, guard(false, false, true))).rejects.toThrow("Insufficient backup space");
  expect(readdirSync(f.scratch)).toEqual([]);
  expect(snapshot(f.source)).toEqual(before);
});

it("refuses an incomplete source header read before launching SQLite", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(id)"); db.close();
  const before = snapshot(f.source), read = fs.readSync;
  let first = true, calls = 0;
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
    if (first) { first = false; return 18; }
    return Reflect.apply(read, fs, args);
  }) as typeof fs.readSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(backupStores([f.file], f.scratch, { async run() { calls++; return []; } })).rejects.toThrow("Invalid backup source header");
  expect(calls).toBe(0);
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(f.scratch)).toEqual([]);
});
