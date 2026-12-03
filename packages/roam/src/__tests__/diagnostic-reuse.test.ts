import { expect, it, onTestFinished, vi } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDb } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { createDiagnosticSnapshotReader } from "../diagnostic-snapshot";

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("diagnostic-reuse")), "roam-reuse-"));
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { force: true, recursive: true }); });
  const tmp = join(root, "tmp"); mkdirSync(tmp); vi.stubEnv("TMPDIR", tmp);
  const reader = createDiagnosticSnapshotReader(), open = vi.fn(reader.open);
  const values = reader.memo(db => db.prepare("SELECT value FROM fixture ORDER BY value").pluck().all());
  const ageStamps = (...paths: string[]) => {
    const latest = Math.max(...paths.map(file => statSync(file).ctimeMs));
    vi.spyOn(Date, "now").mockReturnValue(Math.ceil(latest) + 60_000);
  };
  return { root, tmp, reader, open, read: (file: string) => values(file, open), ageStamps };
}

it("reuses verified discovery facts without retaining a private copy", () => {
  const f = fixture(), file = join(f.root, "closed.db"), writer = openDb(file);
  try { writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('stored')"); }
  finally { writer.close(); }
  f.ageStamps(file);
  expect(f.read(file)).toEqual(["stored"]);
  expect(readdirSync(f.tmp)).toEqual([]);
  expect(f.read(file)).toEqual(["stored"]);
  expect(f.open).toHaveBeenCalledTimes(1);
  expect(readdirSync(f.tmp)).toEqual([]);
}, 5000);

it("does not reuse a snapshot when only the WAL changes", () => {
  const f = fixture(), file = join(f.root, "frozen.db"), writer = openDb(join(f.root, "writer.db"));
  const suffixes = ["", "-wal", "-shm"], sources = suffixes.map(suffix => file + suffix);
  try {
    writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('visible')");
    for (const suffix of suffixes) copyFileSync(writer.raw.name + suffix, file + suffix);
    f.ageStamps(...sources);
    expect(f.read(file)).toEqual(["visible"]);
    expect(f.read(file)).toEqual(["visible"]);
    expect(f.open).toHaveBeenCalledTimes(1);
    // The writer's newly committed frames reach the copy before its index.
    const index = readFileSync(file + "-shm");
    writer.exec("INSERT INTO fixture VALUES ('unpublished')");
    copyFileSync(writer.raw.name + "-wal", file + "-wal");
    expect(readFileSync(file + "-shm")).toEqual(index);
    expect(() => f.read(file)).toThrow(expect.objectContaining({ code: "diagnostic-snapshot-wal-unpublished" }));
    copyFileSync(writer.raw.name + "-shm", file + "-shm");
    expect(f.read(file)).toEqual(["unpublished", "visible"]);
  } finally { writer.close(); }
  expect(readdirSync(f.tmp)).toEqual([]);
}, 5000);

it("does not cache facts inside the source timestamp window", () => {
  const f = fixture(), file = join(f.root, "store.db"), writer = openDb(file);
  try {
    writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('committed')");
    const files = [file, file + "-wal", file + "-shm"], latest = Math.max(...files.map(path => statSync(path).ctimeMs));
    vi.spyOn(Date, "now").mockReturnValue(Math.ceil(latest));
    const before = files.map(path => readFileSync(path));
    expect(f.read(file)).toEqual(["committed"]);
    expect(f.read(file)).toEqual(["committed"]);
    expect(f.open).toHaveBeenCalledTimes(2);
    expect(files.map(path => readFileSync(path))).toEqual(before);
  } finally { writer.close(); }
  expect(readdirSync(f.tmp)).toEqual([]);
}, 5000);

it("can borrow an open verified copy only while its source is unchanged", () => {
  const f = fixture(), file = join(f.root, "store.db"), writer = openDb(file);
  try {
    writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('committed')");
    const files = [file, file + "-wal", file + "-shm"];
    f.ageStamps(...files);
    const before = files.map(path => readFileSync(path)), db = f.reader.open(file)!;
    try {
      expect(f.reader.unchanged(file, db)).toBe(true);
      expect(files.map(path => readFileSync(path))).toEqual(before);
      writer.exec("INSERT INTO fixture VALUES ('later')");
      f.ageStamps(...files);
      expect(f.reader.unchanged(file, db)).toBe(false);
      expect(f.read(file)).toEqual(["committed", "later"]);
      expect(db.prepare("SELECT value FROM fixture").pluck().all()).toEqual(["committed"]);
    } finally { db.close(); }
  } finally { writer.close(); }
  expect(readdirSync(f.tmp)).toEqual([]);
}, 5000);
