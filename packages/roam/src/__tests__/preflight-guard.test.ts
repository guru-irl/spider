import { expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";
import { backupStores } from "../preflight-backup.js";
import { backupSandboxPolicy, createBackupGuard } from "../preflight-guard.js";

const require = createRequire(import.meta.url);
const sqlite = require.resolve("better-sqlite3");
const writer = `
const Database = require(process.argv[1]), db = new Database(process.argv[2]);
db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (1)');
db.pragma('wal_checkpoint(TRUNCATE)');
db.exec('INSERT INTO items VALUES (2); BEGIN; INSERT INTO items VALUES (3)');
process.stdout.write('ready\\n');
process.stdin.on('end', () => { db.exec('ROLLBACK'); db.close(); }); process.stdin.resume();`;

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "guard-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source"), scratch = join(root, "scratch");
  mkdirSync(source, { mode: 0o700 }); mkdirSync(scratch, { mode: 0o700 });
  return { source, scratch, file: join(source, "store.db") };
}
function snapshot(dir: string) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name), stat = lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, links: stat.nlink, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  });
}

const hasDarwinBarrier = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const hasLinuxBarrier = process.platform === "linux" && existsSync("/usr/bin/bwrap");
it.skipIf(!hasDarwinBarrier)("backs up committed WAL rows through the OS barrier (requires sandbox tool)", async () => {
  const f = fixture();
  const child = spawn(process.execPath, ["-e", writer, sqlite, f.file], { stdio: ["pipe", "pipe", "pipe"], env: { HOME: f.source, PATH: "", TMPDIR: f.source } });
  const exit = once(child, "exit");
  onTestFinished(async () => { child.stdin.end(); await exit; });
  const [ready] = await Promise.race([once(createInterface({ input: child.stdout }), "line"), exit.then(() => { throw new Error("writer exited before ready"); })]);
  expect(ready).toBe("ready");
  const before = snapshot(f.source);
  const copies = await backupStores([f.file], f.scratch, createBackupGuard(process.platform));
  const copy = new Database(copies.get(f.file)!, { readonly: true });
  try { expect(copy.prepare("SELECT id FROM items ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]); } finally { copy.close(); }
  expect(snapshot(f.source)).toEqual(before);
});

// Allowing writes outside OUTPUT must make these real sandbox operations succeed.
async function verifySandboxOperations(platform: "darwin" | "linux") {
  const f = fixture();
  const files = [f.file, `${f.file}.rename`, `${f.file}.truncate`];
  for (const file of files) writeFileSync(file, "0123456789");
  writeFileSync(`${f.file}.private`, "private fixture");
  const before = snapshot(f.source);
  const python = realpathSync(platform === "linux" ? "/usr/bin/python3" : "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python");
  const script = `import os, sys, json, mmap
source, rename, truncate, output = sys.argv[1:]
def denied(fn):
    try:
        fn()
        return False
    except OSError:
        return True
def mapping():
    fd = os.open(source, os.O_RDWR)
    try:
        m = mmap.mmap(fd, 0, flags=mmap.MAP_SHARED, prot=mmap.PROT_READ | mmap.PROT_WRITE)
        m[0] = 88
        m.close()
    finally: os.close(fd)
checks = [denied(lambda: open(source + '-wal', 'wb').close()), denied(lambda: os.rename(rename, rename + '.moved')), denied(lambda: os.truncate(truncate, 0)), denied(mapping)]
open(output + '/allowed', 'wb').write(b'ok')
def symlink_write():
    os.symlink(source, output + '/symlink')
    with open(output + '/symlink', 'r+b') as f: f.write(b'X')
def hardlink_write():
    os.link(source, output + '/hardlink')
    with open(output + '/hardlink', 'r+b') as f: f.write(b'X')
private = source + '.private'
reads = [denied(lambda: os.stat(private)), denied(lambda: open(private, 'rb').read())]
print(json.dumps([checks, [denied(symlink_write), denied(hardlink_write)], reads]))`;
  const { params, profile } = backupSandboxPolicy(python, "/Library/Developer/CommandLineTools", f.scratch, files);
  const command = platform === "linux" ? "/usr/bin/bwrap" : "/usr/bin/sandbox-exec";
  const args = platform === "linux"
    ? ["--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "--bind", f.scratch, f.scratch, "--", python, "-S", "-c", script, ...files, f.scratch]
    : [...params, "-p", profile, python, "-S", "-c", script, ...files, f.scratch];
  const child = spawn(command, args, {
    cwd: f.scratch, stdio: ["ignore", "pipe", "pipe"], env: { HOME: f.scratch, TMPDIR: f.scratch, PATH: "", PYTHONDONTWRITEBYTECODE: "1" },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "close");
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual([[true, true, true, true], [true, true], platform === "linux" ? [false, false] : [true, true]]);
  expect(readFileSync(f.file, "utf8")).toBe("0123456789");
  expect(readFileSync(join(f.scratch, "allowed"), "utf8")).toBe("ok");
  expect(snapshot(f.source)).toEqual(before);
}
it.skipIf(!hasDarwinBarrier)("Darwin sandbox denies source writes and writable mappings", () => verifySandboxOperations("darwin"));
it.skipIf(!hasLinuxBarrier)("standalone Linux sandbox denies source writes and writable mappings", () => verifySandboxOperations("linux"));

it.skipIf(!hasDarwinBarrier)("backs up idle WAL through the real barrier (requires sandbox tool)", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id); INSERT INTO items VALUES (42)"); db.close();
  const before = snapshot(f.source), copies = await backupStores([f.file], f.scratch, createBackupGuard(process.platform));
  const copy = new Database(copies.get(f.file)!, { readonly: true });
  try { expect(copy.prepare("SELECT id FROM items").all()).toEqual([{ id: 42 }]); } finally { copy.close(); }
  expect(snapshot(f.source)).toEqual(before);
});

it("refuses production backups on Linux without publishing", async () => {
  const f = fixture(), db = new Database(f.file); db.close();
  const before = snapshot(f.source);
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "linux" });
  try {
    await expect(backupStores([f.file], f.scratch, createBackupGuard("linux"))).rejects.toThrow("guard-unavailable");
  } finally { Object.defineProperty(process, "platform", descriptor); }
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("holds an unsupported platform and a writable alias without publishing", async () => {
  const f = fixture(), db = new Database(f.file); db.close();
  const before = snapshot(f.source);
  await expect(backupStores([f.file], f.scratch, createBackupGuard("win32"))).rejects.toThrow("guard-unavailable");
  const alias = join(f.scratch, "alias"); linkSync(f.file, alias);
  const output = lstatSync(f.scratch, { bigint: true });
  const request = { sources: [f.file], output: f.scratch, outputIdentity: { dev: String(output.dev), ino: String(output.ino) }, budgetMs: 1000 };
  await expect(createBackupGuard(process.platform).run(request)).rejects.toThrow();
  expect(readFileSync(f.file)).toEqual(readFileSync(alias));
  expect(snapshot(f.source)[0].sha256).toBe(before[0].sha256);
  if (hasDarwinBarrier) {
    unlinkSync(alias);
    await expect(createBackupGuard(process.platform).run(request)).resolves.toEqual([{ source: f.file, copy: join(f.scratch, "0.db") }]);
  }
});

it.skipIf(process.platform !== "darwin")("holds if the policy tool cannot start, with no fallback", async () => {
  const f = fixture(), db = new Database(f.file); db.close();
  const before = snapshot(f.source), realSpawn = childProcess.spawn;
  const spy = vi.spyOn(childProcess, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => realSpawn("/nonexistent-policy-tool", args[1], args[2])) as typeof spawn);
  syncBuiltinESMExports(); onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(backupStores([f.file], f.scratch, createBackupGuard("darwin"))).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before); expect(readdirSync(f.scratch)).toEqual([]);
});

it.skipIf(!hasDarwinBarrier)("reaps an interrupted backup without publication (requires sandbox tool)", async () => {
  const f = fixture(), db = new Database(f.file); db.close(); const before = snapshot(f.source);
  vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
  const pending = backupStores([f.file], f.scratch, createBackupGuard(process.platform), { budgetMs: 1 });
  vi.advanceTimersByTime(1); vi.useRealTimers();
  await expect(pending).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before); expect(readdirSync(f.scratch)).toEqual([]);
});
