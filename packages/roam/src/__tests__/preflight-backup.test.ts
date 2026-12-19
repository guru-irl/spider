import { expect, it, onTestFinished } from "vitest";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
  return { source, scratch, file: join(source, "store.db") };
}
function snapshot(dir: string) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name), stat = lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  });
}
function guard(): BackupGuard { // Fixture launcher only; this is not an OS write barrier.
  return { async run(request) {
    const child = spawn(process.execPath, ["-e", BACKUP_WORKER, sqlite, binding], { stdio: ["pipe", "pipe", "pipe"], env: { HOME: request.output, PATH: "", TMPDIR: request.output } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const exited = once(child, "exit");
    child.stdin.end(JSON.stringify(request));
    const [code] = await exited;
    if (code !== 0) throw new Error(stderr || "backup child failed");
    return JSON.parse(stdout);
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
it("does not create sidecars when opening an idle WAL-format source", async () => {
  const f = fixture();
  const db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (1)");
  db.close();
  const before = snapshot(f.source);
  // Emulate the guard's source write denial for this disposable directory only.
  chmodSync(f.source, 0o500);
  onTestFinished(() => chmodSync(f.source, 0o700));
  const copies = await backupStores([f.file], f.scratch, guard()).catch(() => undefined);
  if (copies) {
    const copy = new Database(copies.get(f.file)!, { readonly: true, fileMustExist: true });
    try { expect(copy.prepare("SELECT id FROM items").all()).toEqual([{ id: 1 }]); } finally { copy.close(); }
  } else expect(readdirSync(f.scratch)).toEqual([]);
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
