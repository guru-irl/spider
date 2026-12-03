import { expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDb } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { openDiagnosticSnapshot } from "../diagnostic-snapshot";

// Stand in for the Mac system interfaces, not the database or snapshot checks.
const mac = vi.hoisted(() => ({ files: new Map<string, () => string>(), clone: undefined as undefined | ((source: string, dest: string) => void) }));
vi.mock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), platform: () => "darwin" }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, lstatSync(path: string, options?: { bigint?: boolean }) {
    return Reflect.apply(fs.lstatSync, undefined, [mac.files.get(path)?.() ?? path, options]);
  } };
});
vi.mock("node:child_process", async importOriginal => {
  const cp = await importOriginal<typeof import("node:child_process")>();
  return { ...cp, execFileSync(binary: string, args: string[], options?: object) {
    if (binary !== "/bin/cp" || args[0] !== "-c") return Reflect.apply(cp.execFileSync, undefined, [binary, args, options]);
    const [optionEnd, source, dest] = args.slice(1);
    expect(optionEnd).toBe("--");
    expect(mac.files.has(source)).toBe(true);
    if (!mac.clone) throw new Error("This filesystem cannot clone");
    mac.clone(source, dest);
  } };
});

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("diagnostic-clone")), "roam-clone-"));
  onTestFinished(() => { mac.files.clear(); mac.clone = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { force: true, recursive: true }); });
  const tmp = join(root, "tmp"); mkdirSync(tmp); vi.stubEnv("TMPDIR", tmp);
  const file = (directory: string) => join(root, directory, "store.db");
  const writer = (directory: string, value: string) => {
    const path = file(directory);
    mkdirSync(dirname(path));
    const db = openDb(path);
    try {
      db.pragma("synchronous = OFF"); // Fixture writes are not testing crash recovery.
      // One page-backed value gets the source above the clone crossover.
      db.exec("CREATE TABLE fixture(value TEXT); CREATE TABLE pad(bytes BLOB); INSERT INTO pad VALUES(zeroblob(8 * 1024 * 1024))");
      db.prepare("INSERT INTO fixture VALUES (?)").run(value);
      db.pragma("wal_checkpoint(TRUNCATE)");
      return db;
    } catch (error) { db.close(); throw error; }
  };
  const alias = (path: string, target: () => string) => {
    const { dev, ino } = statSync(path, { bigint: true });
    const inodePath = `/.vol/${dev}/${ino}`;
    mac.files.set(inodePath, target);
    return inodePath;
  };
  const read = () => {
    const db = openDiagnosticSnapshot(file("current"));
    try {
      expect(db).toBeDefined();
      if (process.platform !== "win32") expect(statSync(db!.raw.name).mode & 0o777).toBe(0o600);
      return db!.prepare("SELECT value FROM fixture ORDER BY value").pluck().all();
    } finally { db?.close(); }
  };
  return { root, tmp, file, writer, alias, read };
}

it.each([false, true])("clones the pinned inode when the source path is replaced (restored: %s)", restored => {
  const f = fixture();
  f.writer("current", "original").close();
  f.writer("alternate", "replacement").close();
  const current = f.file("current"), alternate = f.file("alternate"), saved = f.file("saved");
  const originalStats = statSync(current), replacementStats = statSync(alternate);
  vi.spyOn(Date, "now").mockReturnValue(Math.ceil(Math.max(originalStats.ctimeMs, replacementStats.ctimeMs)) + 100);
  let original = current;
  const originalAlias = f.alias(current, () => original);
  f.alias(alternate, () => current);
  const clone = vi.fn((source: string, copy: string) => {
    if (source !== originalAlias) { copyFileSync(current, copy); return; }
    // Moving the parent leaves the pinned inode's own stamps unchanged.
    renameSync(dirname(current), dirname(saved));
    renameSync(dirname(alternate), dirname(current));
    original = saved;
    copyFileSync(mac.files.get(source)!(), copy);
    if (restored) {
      renameSync(dirname(current), dirname(alternate));
      renameSync(dirname(saved), dirname(current));
      original = current;
    }
  });
  mac.clone = clone;
  expect(f.read()).toEqual([restored ? "original" : "replacement"]);
  expect(clone).toHaveBeenCalledTimes(restored ? 1 : 2);
  expect(readdirSync(f.tmp)).toEqual([]);
}, 5000);

it.each([false, true])("reads the published WAL without changing sources (clone supported: %s)", supported => {
  const f = fixture(), writer = f.writer("current", "checkpoint");
  try {
    writer.exec("INSERT INTO fixture VALUES ('committed')");
    const file = f.file("current");
    f.alias(file, () => file);
    const paths = [file, `${file}-wal`, `${file}-shm`];
    const hashes = () => paths.map(path => createHash("sha256").update(readFileSync(path)).digest("hex"));
    const before = hashes();
    const clone = vi.fn((source: string, copy: string) => {
      if (!supported) throw new Error("This filesystem cannot clone");
      copyFileSync(mac.files.get(source)!(), copy);
    });
    mac.clone = clone;
    expect(f.read()).toEqual(["checkpoint", "committed"]);
    expect(clone).toHaveBeenCalledTimes(1);
    expect(hashes()).toEqual(before);
    expect(readdirSync(f.tmp)).toEqual([]);
  } finally { writer.close(); }
}, 5000);
