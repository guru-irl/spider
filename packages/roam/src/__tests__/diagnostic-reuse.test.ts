import { expect, it, onTestFinished, vi } from "vitest";
import { closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { openDb } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { createDiagnosticSnapshotReader } from "../diagnostic-snapshot";
import { performSnapshotFileRequest, type SnapshotFileRequest } from "../diagnostic-snapshot-files";

// Keep the simulated mmap stamps in the same process as the raw reader.
vi.mock("../diagnostic-snapshot-process", () => ({ snapshotFileRequest: (request: SnapshotFileRequest) => performSnapshotFileRequest(request) }));

const times = vi.hoisted(() => new Map<string, { mtimeNs: bigint; ctimeNs: bigint }>());
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const override = (stat: BigIntStats | undefined) => stat && Object.assign(stat, times.get(`${stat.dev}:${stat.ino}`));
  const wrap = (stat: typeof fs.lstatSync | typeof fs.fstatSync) => (pathOrFd: string | number, options?: { bigint?: boolean }) => {
    const result = Reflect.apply(stat, undefined, [pathOrFd, options]);
    return options?.bigint ? override(result) : result;
  };
  return { ...fs, lstatSync: wrap(fs.lstatSync), fstatSync: wrap(fs.fstatSync) };
});

function setTimes(file: string, timestamps: Pick<BigIntStats, "mtimeNs" | "ctimeNs">) {
  const { dev, ino } = lstatSync(file, { bigint: true });
  times.set(`${dev}:${ino}`, timestamps);
}

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("diagnostic-reuse")), "roam-reuse-"));
  onTestFinished(() => { times.clear(); vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { force: true, recursive: true }); });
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
});

it("does not keep facts for a store that changed after its copy was taken", () => {
  const f = fixture(), file = join(f.root, "live.db"), writer = openDb(file);
  try {
    writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('first')");
    const values = f.reader.memo(db => db.prepare("SELECT value FROM fixture ORDER BY value").pluck().all());
    const sources = [file, `${file}-wal`, `${file}-shm`];
    f.ageStamps(...sources);
    const copy = f.reader.open(file)!;
    try {
      writer.exec("INSERT INTO fixture VALUES ('second')");
      f.ageStamps(...sources);
      values.remember(file, copy);
    } finally { copy.close(); }
    expect(values(file)).toEqual(["first", "second"]);
  } finally { writer.close(); }
});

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
});

it("does not reuse facts or an open copy after an unstamped SHM header change", () => {
  const f = fixture(), file = join(f.root, "frozen.db"), writer = openDb(join(f.root, "writer.db"));
  try {
    writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('visible')");
    for (const suffix of ["", "-wal", "-shm"]) copyFileSync(writer.raw.name + suffix, file + suffix);
    const shm = `${file}-shm`;
    const { mtimeNs, ctimeNs, size } = lstatSync(shm, { bigint: true });
    f.ageStamps(file, `${file}-wal`, shm);
    expect(f.read(file)).toEqual(["visible"]);
    const copy = f.reader.open(file)!;
    try {
      expect(f.reader.unchanged(file, copy)).toBe(true);
      // A write to only one copy of the index header is a torn publication.
      // Keep the observed stamp fixed, as an mmap write can do.
      const first = readFileSync(shm)[0];
      const fd = openSync(shm, "r+");
      try { writeSync(fd, Buffer.from([first ^ 1]), 0, 1, 0); } finally { closeSync(fd); }
      setTimes(shm, { mtimeNs, ctimeNs });
      expect(lstatSync(shm, { bigint: true }).size).toBe(size);
      expect(f.reader.unchanged(file, copy)).toBe(false);
      expect(() => f.read(file)).toThrow(expect.objectContaining({ code: "diagnostic-snapshot-changing" }));
    } finally { copy.close(); }
  } finally { writer.close(); }
  expect(readdirSync(f.tmp)).toEqual([]);
});

it.each([
  { name: "recent coarse", fraction: 0n, ageMs: 100, opens: 2 },
  { name: "old coarse", fraction: 0n, ageMs: 2600, opens: 1 },
  { name: "recent fine", fraction: 1n, ageMs: 100, opens: 1 },
])("applies the right reuse window for $name timestamps", ({ fraction, ageMs, opens }) => {
  const f = fixture(), file = join(f.root, "closed.db"), writer = openDb(file);
  try { writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('stored')"); }
  finally { writer.close(); }
  const second = 1_000_000_000n;
  const time = lstatSync(file, { bigint: true }).ctimeNs / second * second + fraction;
  setTimes(file, { mtimeNs: time, ctimeNs: time });
  vi.spyOn(Date, "now").mockReturnValue(Number(time / 1_000_000n) + ageMs);
  expect(f.read(file)).toEqual(["stored"]);
  expect(f.read(file)).toEqual(["stored"]);
  expect(f.open).toHaveBeenCalledTimes(opens);
  expect(readdirSync(f.tmp)).toEqual([]);
});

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
});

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
});
