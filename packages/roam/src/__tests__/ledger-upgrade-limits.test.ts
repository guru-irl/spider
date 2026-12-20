import { createHash } from "node:crypto";
import fs, { chmodSync, closeSync, constants, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { openDb } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import { assertEvidenceBudget, assertPreservedCutover, collectOffline, collectToFile, copyCommittedDatabase, cutoverFileDigest, inspectBundleFile, type SourceList } from "../ledger-upgrade-inventory";
import { confirmedManifest, verifyCollectedSources } from "../ledger-upgrade";
import { main } from "../cli";

const MACHINE = "11111111-1111-4111-8111-111111111111";
const RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TIME = "2026-01-01T00:00:00.000Z";

function fixture() {
  const global = createReplica("global", MACHINE);
  global.db.close();
  renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const outside = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "collector-limits-"));
  onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
  const root = join(global.root, "agent-tmp");
  mkdirSync(root);
  const source: SourceList = { version: 1, machine: MACHINE, globalRoot: global.root,
    projects: [], repos: [], transcriptRoots: [root], additional: [] };
  const collect = (transcriptLimit?: number) => collectOffline(source, { cohort: "fixture", scratchRoot: outside, transcriptLimit });
  const header = (id: string) => JSON.stringify({ type: "session", version: 3, id, cwd: global.root, timestamp: TIME });
  return { global, outside, root, source, collect, header };
}

it("skips terminal capture JSONL while retaining a real child transcript", () => {
  const f = fixture();
  const dir = join(f.root, "subagent-sessions", RUN);
  mkdirSync(dir, { recursive: true });
  const child = join(dir, `${RUN}.jsonl`);
  writeFileSync(child, `${f.header("child")}\n`);
  writeFileSync(join(f.root, "integer.jsonl"), '{"t":726,"s":"out","line":"work","plain":"work"}\n');
  writeFileSync(join(f.root, "fraction.jsonl"), '{"t":1713.5,"s":"out","line":"work","plain":"work"}\n');
  const part = f.collect();
  expect(part.headers).toEqual([expect.objectContaining({ path: child, id: "child" })]);
  expect(part.errors.filter(error => error.code.startsWith("transcript"))).toEqual([]);
  expect(part.transcriptDiscovery?.skippedNonSessions).toBe(2);
});

it.each([
  { name: "unproved.jsonl", kind: "file" },
  { name: "notes.txt", kind: "placed-file" },
  { name: "subagent-sessions", kind: "directory" },
  { name: "worker", kind: "child" },
] as const)("holds an unproved $kind symlink named $name without following it", ({ name, kind }) => {
  const f = fixture(), target = join(f.outside, "target");
  if (kind === "file" || kind === "placed-file") writeFileSync(target, `${f.header("target")}\n`);
  else { mkdirSync(target); writeFileSync(join(target, `${RUN}.jsonl`), `${f.header(RUN)}\n`); }
  const parent = kind === "child" ? join(f.root, "subagent-sessions") : f.root;
  if (kind === "child") mkdirSync(parent);
  const link = join(parent, name); symlinkSync(target, link);
  if (kind === "placed-file") {
    const db = openDb(join(f.global.root, "spider.db"), { fileMustExist: true });
    try { writeLocal(db, "relocate-managed", "owner", { version: 1, sessionId: "owner", machineId: MACHINE,
      historyMachine: MACHINE, logicalPath: null, cwd: f.global.root, file: link,
      stores: ["worktree:fixture:workspace", "repo:fixture"], nativeOrigin: null }); }
    finally { db.close(); }
  }
  let followed = false;
  const originalOpen = fs.openSync, originalReadDir = fs.readdirSync;
  const accessed = (path: unknown) => typeof path === "string" && (path === link || path.startsWith(`${link}/`));
  const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
    if (accessed(path)) { followed = true; throw new Error("Followed transcript link"); }
    return (originalOpen as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.openSync);
  const readdirSpy = vi.spyOn(fs, "readdirSync").mockImplementation(((path: Parameters<typeof fs.readdirSync>[0], ...args: unknown[]) => {
    if (accessed(path)) { followed = true; throw new Error("Followed transcript link"); }
    return (originalReadDir as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { openSpy.mockRestore(); readdirSpy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const part = f.collect();
  expect(part.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "unsafe-transcript", path: link, detail: "Unproved transcript symlink" }),
  ]));
  expect(part.headers).toEqual([]);
  expect(followed).toBe(false);
});

it("ignores a path-excluded symlink without following it", () => {
  const f = fixture(), link = join(f.root, "notes.txt"), target = join(f.outside, "target");
  writeFileSync(target, "not a transcript"); symlinkSync(target, link);
  const original = fs.openSync; let followed = false;
  const spy = vi.spyOn(fs, "openSync").mockImplementation(((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
    if (path === link) { followed = true; throw new Error("Followed excluded link"); }
    return (original as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.openSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const part = f.collect();
  expect(part.errors.filter(error => error.path === link)).toEqual([]);
  expect(followed).toBe(false);
});

it("ignores links in excluded subtrees but scans an explicitly selected root", () => {
  const f = fixture(), excluded = join(f.root, "worktree"), selected = join(excluded, "node_modules");
  mkdirSync(selected, { recursive: true });
  const link = join(selected, "unproved.jsonl"), target = join(f.outside, "target");
  writeFileSync(target, `${f.header("target")}\n`); symlinkSync(target, link);
  const original = fs.readdirSync; let traversedExcluded = false, followed = false;
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((path: Parameters<typeof fs.readdirSync>[0], ...args: unknown[]) => {
    if (path === excluded) { traversedExcluded = true; throw new Error("Traversed excluded worktree"); }
    if (path === link) { followed = true; throw new Error("Followed transcript link"); }
    return (original as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const excludedPart = f.collect();
  expect(excludedPart.errors.filter(error => error.path === link || error.code.startsWith("transcript"))).toEqual([]);
  f.source.transcriptRoots.push(selected);
  const selectedPart = f.collect();
  expect(selectedPart.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "unsafe-transcript", path: link, detail: "Unproved transcript symlink" }),
  ]));
  expect(traversedExcluded).toBe(false);
  expect(followed).toBe(false);
});

it("skips a standard-named JSONL whose first line is not a session", () => {
  const f = fixture(), file = join(f.root, `2026-01-01T00-00-00-000Z_${RUN}.jsonl`);
  writeFileSync(file, '{"type":"message","id":"not-a-session"}\n');
  const part = f.collect();
  expect(part.headers.some(header => header.path === file)).toBe(false);
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
  expect(part.transcriptDiscovery?.skippedNonSessions).toBe(1);
});

it("scans a multi-megabyte transcript line with linear newline-search work", () => {
  const f = fixture(), file = join(f.root, "long.jsonl");
  const prefix = '{"type":"message","id":"turn"';
  const entry = { type: "message", id: "turn", parentId: null, timestamp: TIME, payload: "" };
  const lead = JSON.stringify(entry).slice(0, -2);
  // Put the first byte of a multibyte character at the end of a read chunk.
  entry.payload = `${"x".repeat(65535 - Buffer.byteLength(lead))}🌍${"x".repeat(4 * 1024 * 1024)}`;
  const content = `${f.header("long")}\n${JSON.stringify(entry)}\n`;
  writeFileSync(file, content);
  const original = String.prototype.indexOf, concat = Buffer.concat;
  let scanned = 0, concatenated = 0;
  const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, search, position) {
    if (search === "\n" && this.startsWith(prefix)) scanned += this.length;
    return original.call(this, search, position);
  });
  const concatSpy = vi.spyOn(Buffer, "concat").mockImplementation((buffers, length) => {
    concatenated += buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0);
    return concat(buffers, length);
  });
  onTestFinished(() => { spy.mockRestore(); concatSpy.mockRestore(); });
  const part = f.collect();
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
  expect(part.headers).toContainEqual(expect.objectContaining({ path: file, id: "long",
    contentSha256: createHash("sha256").update(content).digest("hex") }));
  // Repeatedly searching a growing string scans quadratic total characters.
  expect(scanned).toBeLessThan(4 * Buffer.byteLength(content));
  expect(concatenated).toBeLessThan(8 * Buffer.byteLength(content));
});

it("accepts fractional session metadata but rejects a rounded version literal", () => {
  const f = fixture(), good = join(f.root, "good.jsonl"), bad = join(f.root, "bad.jsonl");
  const base = `"type":"session","id":"session","cwd":${JSON.stringify(f.global.root)},"timestamp":"${TIME}"`;
  writeFileSync(good, `{${base},"version":3,"elapsedMs":1713.5}\n`);
  writeFileSync(bad, `{${base},"version":3.00000000000000000001}\n`);
  const part = f.collect();
  expect(part.headers).toEqual([expect.objectContaining({ path: good, id: "session" })]);
  expect(part.errors.filter(error => error.path === bad)).toEqual([]);
  expect(part.transcriptDefects?.filter(defect => defect.path === bad)).toEqual([]);
});

it("discovers roaming sessions and skips old non-session headers", () => {
  const f = fixture(), sessions = join(f.global.root, "sessions"), roaming = join(sessions, "roaming");
  mkdirSync(roaming, { recursive: true });
  f.source.transcriptRoots = [sessions];
  const file = join(roaming, `${RUN}.jsonl`);
  writeFileSync(file, `${f.header(RUN)}\n`);
  writeFileSync(join(roaming, "old.jsonl"), `${JSON.stringify({ id: "old", cwd: f.global.root, timestamp: TIME })}\n`);
  const part = f.collect();
  expect(part.headers).toEqual([expect.objectContaining({ path: file, id: RUN })]);
  expect(part.transcriptDiscovery?.skippedNonSessions).toBe(1);
  expect(part.errors.filter(error => error.code.startsWith("transcript"))).toEqual([]);
});

it("retains a genuine versionless Pi v1 session header", () => {
  const f = fixture(), sessions = join(f.global.root, "sessions"), project = join(sessions, "project");
  mkdirSync(project, { recursive: true });
  f.source.transcriptRoots = [sessions];
  const file = join(project, `2026-01-01T00-00-00-000Z_${RUN}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "session", id: RUN, cwd: f.global.root, timestamp: TIME })}\n`);
  const part = f.collect();
  expect(part.headers).toEqual([expect.objectContaining({ path: file, id: RUN, version: 1 })]);
  expect(part.errors.filter(error => error.code.startsWith("transcript"))).toEqual([]);
});

it("does not traverse unrelated worktrees or node_modules under an agent temp root", () => {
  const f = fixture(), other = join(f.root, "worktree");
  mkdirSync(join(other, "node_modules"), { recursive: true });
  writeFileSync(join(other, "node_modules", "output.jsonl"), '{"t":1.5}\n');
  const original = fs.readdirSync;
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((path: Parameters<typeof fs.readdirSync>[0], ...args: unknown[]) => {
    if (path === other) throw new Error("Unrelated worktree was traversed");
    return (original as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const part = f.collect();
  expect(part.errors.filter(error => error.code.startsWith("transcript"))).toEqual([]);
});

it("counts session candidates, not unrelated files, toward the discovery limit", () => {
  const f = fixture(), dir = join(f.root, "subagent-sessions", RUN);
  mkdirSync(dir, { recursive: true });
  const child = join(dir, `${RUN}.jsonl`);
  writeFileSync(child, `${f.header("child")}\n`);
  for (let i = 0; i < 4; i++) writeFileSync(join(f.root, `session-${i}.jsonl`), `${f.header(`session-${i}`)}\n`);
  for (let i = 0; i < 30; i++) writeFileSync(join(f.root, `output-${i}.jsonl`), '{"t":1.5,"line":"output"}\n');
  const part = f.collect(5);
  expect(part.headers).toHaveLength(5);
  expect(part.headers).toEqual(expect.arrayContaining([expect.objectContaining({ path: child })]));
  expect(part.transcriptDiscovery?.skippedNonSessions).toBe(30);
  expect(part.errors.filter(error => error.code.startsWith("transcript"))).toEqual([]);
  writeFileSync(join(f.root, "session-extra.jsonl"), `${f.header("extra")}\n`);
  const over = f.collect(5);
  expect(over.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "transcript-root-unreadable", detail: "Transcript discovery limit exceeded" })]));
  expect(() => f.collect(250001)).toThrow("Invalid transcript limit");
  expect(() => f.collect(0)).toThrow("Invalid transcript limit");
});

it("does not follow a foreign placement even if it names local history", () => {
  const f = fixture(), directory = join(f.root, "worktree"), file = join(directory, "foreign.jsonl");
  mkdirSync(directory);
  writeFileSync(file, `${f.header("foreign")}\n`);
  const db = openDb(join(f.global.root, "spider.db"), { fileMustExist: true });
  writeLocal(db, "relocate-managed", "foreign", { version: 1, sessionId: "foreign",
    machineId: "22222222-2222-4222-8222-222222222222", historyMachine: MACHINE, logicalPath: null,
    cwd: f.global.root, file, stores: ["worktree:fixture:workspace", "repo:fixture"], nativeOrigin: null });
  db.close();
  const part = f.collect();
  expect(part.headers.some(header => header.path === file)).toBe(false);
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "foreign-placement", detail: "foreign" })]));
});

it("does not duplicate a transcript when listed roots overlap", () => {
  const f = fixture(), dir = join(f.root, "subagent-sessions", RUN);
  mkdirSync(dir, { recursive: true });
  const child = join(dir, `${RUN}.jsonl`);
  writeFileSync(child, `${f.header("child")}\n`);
  f.source.transcriptRoots.push(f.root);
  const part = f.collect();
  expect(part.headers).toEqual([expect.objectContaining({ path: child })]);
});

it("collects a valid worktree database larger than 256 MiB", () => {
  const f = fixture(), work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.close();
  const size = 256 * 1024 * 1024 + 4096;
  truncateSync(path, size);
  f.source.projects.push({ path, project: work.root });
  const part = f.collect(), file = part.files.find(item => item.path === path);
  expect(file?.errors.some(error => error.code === "source-too-large")).toBe(false);
  expect(file).toMatchObject({ kind: "present", scope: "worktree", inventory: { tables: { sessions: { rows: [] } } } });
  expect(statSync(path).size).toBe(size);
});

it("does not modify a source when a snapshot is replaced before opening", () => {
  const f = fixture(), roam = join(f.global.root, "roam"), journal = join(roam, "journal.db");
  mkdirSync(roam);
  const db = openDb(journal);
  db.exec("CREATE TABLE evidence(id INTEGER)"); db.close();
  const descriptor = openSync(journal, "r+");
  try { writeSync(descriptor, Buffer.from([2, 2]), 0, 2, 18); } finally { closeSync(descriptor); }
  const before = readFileSync(journal), original = fs.openSync;
  let substituted = false;
  const spy = vi.spyOn(fs, "openSync").mockImplementation(((path: Parameters<typeof fs.openSync>[0], flags: Parameters<typeof fs.openSync>[1], mode?: Parameters<typeof fs.openSync>[2]) => {
    if (!substituted && typeof path === "string" && path.includes("spider-collector-") && flags === (constants.O_RDWR | constants.O_NOFOLLOW)) {
      substituted = true; unlinkSync(path); linkSync(journal, path);
    }
    return original(path, flags, mode);
  }) as typeof fs.openSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  let part: ReturnType<typeof collectOffline> | undefined;
  try { part = f.collect(); } catch { /* Assert the source is unchanged even on refusal. */ }
  expect(substituted).toBe(true);
  expect(readFileSync(journal)).toEqual(before);
  expect(part?.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "journal-unavailable" })]));
});

it("retains and inspects a journal beyond 100,000 rows without losing pending operations", () => {
  const f = fixture(), roam = join(f.global.root, "roam");
  mkdirSync(roam);
  const db = openDb(join(roam, "journal.db"));
  db.exec(`CREATE TABLE evidence(id INTEGER PRIMARY KEY, body_json TEXT NOT NULL);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100001)
    INSERT INTO evidence SELECT i, '{"padding":"' || hex(zeroblob(90)) || '"}' FROM n;
    CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT);
    INSERT INTO roam_operations VALUES ('pending-operation', NULL)`);
  db.close();
  truncateSync(join(roam, "journal.db"), 120 * 1024 * 1024);
  const part = f.collect();
  expect(part.errors.some(error => error.code === "journal-unavailable")).toBe(false);
  expect(part.journal?.tables.evidence?.rows).toHaveLength(100001);
  expect(part.journal?.tables.evidence?.rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: 100001 })]));
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "pending-operation", detail: "pending-operation" })]));
  part.files.find(file => file.path === join(f.global.root, "spider.db"))!.errors.push({ code: "fixture-hold" });
  const digest = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const bundle = { version: 1, cohort: "fixture", parts: [{ sha256: digest, content: part }], writers: [], stores: [], holders: [], resolutions: [] };
  const path = join(f.outside, "bundle.json");
  writeFileSync(path, JSON.stringify(bundle), { mode: 0o600 });
  expect(statSync(path).size).toBeGreaterThan(16 * 1024 * 1024);
  expect(inspectBundleFile(path).verdicts).toEqual([expect.objectContaining({ file: join(f.global.root, "spider.db"), candidate: false })]);
  expect(() => confirmedManifest(path, join(f.outside, "plan.json"))).toThrow("Inventory contains a held file or dependency");
});

it("does not load global rows after the catalog snapshot exceeds its safe size", () => {
  const f = fixture(), path = join(f.global.root, "spider.db");
  const db = openDb(path, { fileMustExist: true });
  const proto = Object.getPrototypeOf(db.raw.prepare("SELECT 1")) as { all: (...args: unknown[]) => unknown };
  const original = proto.all;
  let loaded = 0;
  const spy = vi.spyOn(proto, "all").mockImplementation(function (this: { source: string }, ...args) {
    if (/SELECT \* FROM roam_meta/i.test(this.source)) loaded++;
    return original.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  db.close();
  truncateSync(path, 256 * 1024 * 1024 + 4096);
  const part = f.collect();
  expect(part.catalog).toBeNull();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "catalog-unavailable",
    detail: expect.stringMatching(/catalog.*size.*limit/i) })]));
  expect(part.files.find(file => file.path === path)).toMatchObject({ kind: "refused",
    errors: expect.arrayContaining([expect.objectContaining({ code: "evidence-limit" })]) });
  expect(loaded).toBe(0);
});

it.each(["rows", "bytes"] as const)("holds an oversized journal by %s before loading its rows", problem => {
  const f = fixture(), roam = join(f.global.root, "roam"), journal = join(roam, "journal.db");
  mkdirSync(roam);
  const db = openDb(journal);
  db.exec("CREATE TABLE evidence(id INTEGER PRIMARY KEY, body TEXT)");
  if (problem === "rows") db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200001)
    INSERT INTO evidence SELECT i, 'x' FROM n`);
  else db.exec("INSERT INTO evidence VALUES (1, printf('%.*c', 25165824, 'x'))");
  const proto = Object.getPrototypeOf(db.raw.prepare("SELECT 1")) as { iterate: (...args: unknown[]) => unknown };
  const original = proto.iterate;
  let loaded = 0;
  const spy = vi.spyOn(proto, "iterate").mockImplementation(function (this: { source: string }, ...args) {
    if (/SELECT \* FROM "evidence"/i.test(this.source)) loaded++;
    return original.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  db.close();
  const part = f.collect();
  expect(part.journal).toBeNull();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "journal-unavailable", path: journal,
    detail: expect.stringMatching(/evidence.*(row|size).*limit/i) })]));
  if (problem === "rows") expect(part.errors.find(error => error.code === "journal-unavailable")?.detail).toContain("--format 2");
  expect(loaded).toBe(0);
});

it.each(["rows", "bytes"] as const)("holds an oversized worktree inventory by %s before loading its rows", problem => {
  const f = fixture(), work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  if (problem === "rows") work.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200001)
    INSERT INTO run_events(id,session_id,ts,type) SELECT i,'parent',1,'test' FROM n`);
  else work.db.exec("INSERT INTO run_events(id,session_id,ts,type,payload) VALUES (1,'parent',1,'test',printf('%.*c',25165824,'x'))");
  const proto = Object.getPrototypeOf(work.db.raw.prepare("SELECT 1")) as { all: (...args: unknown[]) => unknown };
  const original = proto.all;
  let loaded = 0;
  const spy = vi.spyOn(proto, "all").mockImplementation(function (this: { source: string }, ...args) {
    if (/SELECT \* FROM run_events/i.test(this.source)) loaded++;
    return original.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  work.db.close();
  f.source.projects.push({ path, project: work.root });
  const part = f.collect(), file = part.files.find(item => item.path === path)!;
  expect(file.kind).toBe("refused");
  expect(file.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "evidence-limit",
    detail: expect.stringMatching(/evidence.*(row|size).*limit/i) })]));
  expect(loaded).toBe(0);
});

it("holds when separate database projections exceed the aggregate part budget", () => {
  const f = fixture(), work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.exec("INSERT INTO run_events(id,session_id,ts,type,payload) VALUES (1,'parent',1,'test',printf('%.*c',12582912,'x'))");
  work.db.close();
  f.source.projects.push({ path, project: work.root });
  const roam = join(f.global.root, "roam"), journal = join(roam, "journal.db");
  mkdirSync(roam);
  const db = openDb(journal);
  db.exec("CREATE TABLE evidence(body TEXT); INSERT INTO evidence VALUES (printf('%.*c',12582912,'x'))");
  db.close();
  const part = f.collect();
  expect(part.files.find(file => file.path === path)?.kind).toBe("present");
  expect(part.journal).toBeNull();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "journal-unavailable", path: journal,
    detail: expect.stringMatching(/evidence.*size.*limit/i) })]));
});

it("does not hold for invalid UTF-8 in an unused transcript copy", () => {
  const f = fixture(), file = join(f.root, "invalid-utf8.jsonl");
  writeFileSync(file, Buffer.concat([Buffer.from(`${f.header("session")}\n{"type":"message","id":"turn","parentId":null,"timestamp":"${TIME}","text":"`),
    Buffer.from([0xc3, 0x28]), Buffer.from('"}\n')]));
  const part = f.collect();
  expect(part.headers.some(header => header.path === file)).toBe(false);
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
});

it("does not hold for missing history in an unused transcript copy", () => {
  const f = fixture(), file = join(f.root, "session.jsonl");
  writeFileSync(file, `${f.header("session")}\n${JSON.stringify({ type: "message", id: "turn", parentId: "missing", timestamp: TIME, message: {} })}\n`);
  const part = f.collect();
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
});

it("does not hold for duplicate identity fields in an unused transcript copy", () => {
  const f = fixture(), file = join(f.root, "session.jsonl");
  writeFileSync(file, `${f.header("session")}\n{"type":"message","id":"first","id":"second","parentId":null,"timestamp":"${TIME}"}\n`);
  const part = f.collect();
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
});

it("does not hold for corrupt JSONL in an unused transcript copy", () => {
  const f = fixture(), file = join(f.root, "session.jsonl");
  writeFileSync(file, `${f.header("session")}\n{"type":"message"\n`);
  const part = f.collect();
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
});

it.each(["empty", "truncated final line", "malformed middle line"] as const)(
  "does not hold the machine for an unneeded standard-named %s file", kind => {
    const f = fixture(), sessions = join(f.global.root, "sessions"), dir = join(sessions, "project");
    mkdirSync(dir, { recursive: true }); f.source.transcriptRoots = [sessions];
    const file = join(dir, `2026-01-01T00-00-00-000Z_${RUN}.jsonl`);
    const entry = JSON.stringify({ type: "message", id: "turn", parentId: null, timestamp: TIME, message: {} });
    const content = kind === "empty" ? "" : kind === "truncated final line" ? `${f.header(RUN)}\n${entry}\n{"type":"mess` :
      `${f.header(RUN)}\nnot json\n${entry}\n`;
    writeFileSync(file, content);
    expect(f.collect().errors.filter(error => /transcript/.test(error.code))).toEqual([]);
  },
);

it("does not hold for a truncated session copy in a scratch transcript root", () => {
  const f = fixture(), scratch = join(f.global.root, ".spider", "scratch");
  mkdirSync(scratch, { recursive: true }); f.source.transcriptRoots = [scratch];
  writeFileSync(join(scratch, "export.jsonl"), `${f.header("copy")}\n{"type":"mess`);
  expect(f.collect().errors.filter(error => /transcript/.test(error.code))).toEqual([]);
});

it("accepts a complete header without a final newline, as Pi does", () => {
  const f = fixture(), file = join(f.root, `2026-01-01T00-00-00-000Z_${RUN}.jsonl`);
  writeFileSync(file, f.header(RUN));
  const part = f.collect();
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
  expect(part.headers).toContainEqual(expect.objectContaining({ path: file, id: RUN }));
});

it("accepts a complete final entry without a newline, as Pi does", () => {
  const f = fixture(), file = join(f.root, `2026-01-01T00-00-00-000Z_${RUN}.jsonl`);
  const entry = JSON.stringify({ type: "message", id: "turn", parentId: null, timestamp: TIME, message: {} });
  writeFileSync(file, `${f.header(RUN)}\n${entry}`);
  const part = f.collect();
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
  expect(part.headers).toContainEqual(expect.objectContaining({ path: file, id: RUN }));
});


it("projects completed non-moves while retaining moves, pending and invalid omitted actions", () => {
  const f = fixture(), roam = join(f.global.root, "roam"), path = join(roam, "journal.db");
  mkdirSync(roam);
  const db = openDb(path);
  db.exec(`CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT);
    CREATE TABLE roam_operation_actions(operation_id TEXT, seq INTEGER, action TEXT, result_json TEXT);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<375898)
    INSERT INTO roam_operations SELECT 'complete-' || i, '{"ok":true}' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<406898)
    INSERT INTO roam_operation_actions SELECT 'complete-' || ((i-1)%375898+1), i, 'other', '{"ok":true}' FROM n;
    INSERT INTO roam_operation_actions VALUES ('complete-1', 1, 'other', '{bad');
    INSERT INTO roam_operation_actions VALUES ('v0-cccccccc-cccc-4ccc-8ccc-cccccccccccc', 1, 'orphan', '{}');
    INSERT INTO roam_operations VALUES ('pending', NULL), ('json-null', 'null');`);
  const op = db.prepare("INSERT INTO roam_operations VALUES (?, ?)");
  const action = db.prepare("INSERT INTO roam_operation_actions VALUES (?, 1, 'done', ?)");
  for (let i = 1; i <= 100; i++) {
    const id = `v0-00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    op.run(id, '{"ok":true}'); action.run(id, '{"ok":true}');
  }
  db.close();
  let samples = 0, actionsScanned = 0, peakHeap = process.memoryUsage().heapUsed, first = 0, last = 0;
  const byteLength = Buffer.byteLength;
  const spy = vi.spyOn(Buffer, "byteLength").mockImplementation((input, encoding) => {
    if (typeof input === "string" && (input.startsWith('{"operation_id":"complete-') ||
        input.startsWith('{"action":"other","operation_id":"complete-'))) {
      if (!samples && !actionsScanned) first = performance.now();
      if (input.startsWith('{"action"')) actionsScanned++; else samples++;
      if ((samples + actionsScanned) % 64 === 0) { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); last = performance.now(); }
    }
    return byteLength(input, encoding);
  });
  onTestFinished(() => spy.mockRestore());
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  spy.mockRestore();
  const journalBytes = Buffer.byteLength(JSON.stringify(part.journal));
  if (process.env.SLIM_MEASURE_FILE) writeFileSync(process.env.SLIM_MEASURE_FILE,
    JSON.stringify({ operations: samples, actions: actionsScanned, journalBytes, sampledPeakHeapBytes: peakHeap, scanMs: last - first }));
  expect(samples).toBe(375898);
  expect(actionsScanned).toBe(406899);
  expect(part.version).toBe(2);
  expect(part.journal?.projection).toMatchObject({ operations: { total: 376000, omittedComplete: 375898 },
    actions: { total: 407000, omitted: 406899 } });
  expect(journalBytes).toBeLessThan(2 * 1024 * 1024);
  expect(part.journal?.tables.roam_operations?.rows).toHaveLength(102);
  expect(part.journal?.tables.roam_operation_actions?.rows).toHaveLength(101);
  expect(part.journal?.tables.roam_operation_actions?.rows).toContainEqual(expect.objectContaining({ action: "orphan" }));
  expect(part.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "pending-operation", detail: "pending" }),
    expect.objectContaining({ code: "pending-operation", detail: "json-null" }),
    expect.objectContaining({ code: "journal-invalid-json", detail: "roam_operation_actions.result_json" }),
  ]));
  const global = readFileSync(join(f.global.root, "spider.db"));
  const changed = openDb(path, { fileMustExist: true });
  changed.exec(`UPDATE roam_operations SET result_json = '{"ok":false}' WHERE operation_id = 'complete-1'`);
  changed.close();
  expect(() => verifyCollectedSources(part, f.outside)).toThrow(/sources changed/i);
  expect(readFileSync(join(f.global.root, "spider.db"))).toEqual(global);
});


it("fits 376,000 completed operations and 407,000 actions in the compact journal budget", () => {
  const f = fixture(), roam = join(f.global.root, "roam"); mkdirSync(roam);
  const db = openDb(join(roam, "journal.db"));
  db.exec(`CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT);
    CREATE TABLE roam_operation_actions(operation_id TEXT, seq INTEGER, action TEXT, result_json TEXT);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<375900)
    INSERT INTO roam_operations SELECT 'complete-' || i, '{"ok":true}' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<406900)
    INSERT INTO roam_operation_actions SELECT 'complete-' || ((i-1)%375900+1), i, 'other', '{"ok":true}' FROM n`);
  const op = db.prepare("INSERT INTO roam_operations VALUES (?, ?)");
  const action = db.prepare("INSERT INTO roam_operation_actions VALUES (?, 1, 'done', ?)");
  for (let i = 1; i <= 100; i++) {
    const id = `v0-00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    op.run(id, '{"ok":true}'); action.run(id, '{"ok":true}');
  }
  db.close();
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  expect(part.journal?.projection).toMatchObject({ operations: { total: 376000, omittedComplete: 375900 },
    actions: { total: 407000, omitted: 406900 } });
  expect(part.journal?.tables.roam_operations?.rows).toHaveLength(100);
  expect(part.journal?.tables.roam_operation_actions?.rows).toHaveLength(100);
  expect(Buffer.byteLength(JSON.stringify(part.journal))).toBeLessThan(2 * 1024 * 1024);
  expect(part.errors.filter(error => error.code.startsWith("journal-") || error.code === "pending-operation")).toEqual([]);
});


it("validates compact summaries and event projections at the bundle boundary", () => {
  const f = fixture(), work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.close();
  f.source.projects.push({ path, project: work.root });
  mkdirSync(join(f.global.root, "roam"));
  const journal = openDb(join(f.global.root, "roam", "journal.db"));
  journal.exec("CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT); CREATE TABLE roam_operation_actions(operation_id TEXT, seq INTEGER, action TEXT, result_json TEXT)");
  journal.close();
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  const inventory = part.files.find(file => file.path === path)!.inventory!;
  const events = inventory.tables.run_events!;
  expect(events.rows).toHaveLength(0);
  expect(events.projection).toMatchObject({ kind: "locators-v1", total: 0, owners: [] });
  const publish = () => {
    const { digest: _, ...body } = inventory;
    inventory.digest = createHash("sha256").update(canonicalScopedJson(body)).digest("hex");
    const digest = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
    const bundle = { version: 1, cohort: "fixture", parts: [{ sha256: digest, content: part }], writers: [], stores: [], holders: [], resolutions: [] };
    const file = join(f.outside, "bundle.json");
    writeFileSync(file, JSON.stringify(bundle), { mode: 0o600 });
    return () => inspectBundleFile(file);
  };
  expect(publish()).not.toThrow();
  const directory = part.machineDirectory;
  delete (part as Partial<typeof part>).machineDirectory;
  expect(publish()).toThrow();
  part.machineDirectory = directory;
  const projection = events.projection as unknown as Record<string, unknown>;
  projection.total = 1;
  expect(publish()).toThrow();
  projection.owners = [["uuid", ""]];
  expect(publish()).toThrow();
  projection.owners = null;
  projection.total = 2_000_001;
  expect(publish()).not.toThrow();
  projection.total = 10_000_001;
  expect(publish()).toThrow();
  projection.owners = [];
  projection.total = 0;
  projection.allRowsSha256 = "invalid";
  expect(publish()).toThrow();
  projection.allRowsSha256 = "a".repeat(64);
  delete projection.owners;
  expect(publish()).toThrow();
  projection.owners = [];
  const locator = Object.fromEntries(events.columns.map(column => [column, null]));
  Object.assign(locator, { id: 7, type: "child_transcript", uuid: "event", run_id: RUN, session_id: "parent", payload: "{}" });
  events.rows.push(locator); projection.total = 1;
  expect(publish()).not.toThrow();
  events.rows.push({ ...locator }); projection.total = 2; projection.owners = null;
  expect(publish()).toThrow();
  events.rows.pop(); projection.total = 1;
  expect(publish()).not.toThrow(); // A missing owner index is a conservative hold, not a prefix.
  events.rows.length = 0; projection.total = 0; projection.owners = [];
  const journalProjection = part.journal!.projection!;
  journalProjection.operations.total = 1;
  expect(publish()).toThrow();
  journalProjection.operations.total = 0;
  const savedActions = part.journal!.tables.roam_operation_actions;
  delete part.journal!.tables.roam_operation_actions;
  journalProjection.actions.total = 1; journalProjection.actions.omitted = 1;
  expect(publish()).toThrow();
  part.journal!.tables.roam_operation_actions = savedActions;
  journalProjection.actions.total = 0; journalProjection.actions.omitted = 0;
  part.journal!.tables.roam_operations!.rows.push(
    { operation_id: "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", result_json: "{}" },
    { operation_id: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", result_json: "{}" });
  journalProjection.operations.total = 2;
  expect(publish()).toThrow();
  part.journal!.tables.roam_operations!.rows.length = 0;
  journalProjection.operations.total = 0;
  journalProjection.mentioned = ["not-in-scope"];
  expect(publish()).toThrow();
  journalProjection.mentioned = [];
  part.journal!.tables.roam_operations!.rows.push({ operation_id: "not-a-move", result_json: "null" });
  journalProjection.operations.total = 1;
  part.errors.push({ code: "pending-operation", path: part.journal!.path, detail: "not-a-move" });
  expect(publish()).not.toThrow();
  part.errors = part.errors.filter(issue => issue.code !== "pending-operation");
  expect(publish()).toThrow();
  part.journal!.tables.roam_operations!.rows.length = 0;
  journalProjection.operations.total = 0;
  part.journal!.tables.freeze_journal = { columns: ["session_id", "state"], rows: [{ session_id: "stuck", state: "freezing" }] };
  part.errors.push({ code: "pending-freeze", path: part.journal!.path, detail: "stuck" });
  expect(publish()).not.toThrow();
  part.errors = part.errors.filter(issue => issue.code !== "pending-freeze");
  expect(publish()).toThrow();
  delete part.journal!.tables.freeze_journal;
  delete (part.journal as { projection?: unknown }).projection;
  expect(publish()).toThrow();
});


it("detects a changed omitted operation on local source recheck before writing", () => {
  const f = fixture(), roam = join(f.global.root, "roam"), path = join(roam, "journal.db");
  mkdirSync(roam);
  let db = openDb(path);
  db.exec(`CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT);
    CREATE TABLE roam_operation_actions(operation_id TEXT, seq INTEGER, action TEXT, result_json TEXT);
    INSERT INTO roam_operations VALUES ('omitted', '{"ok":true}');
    INSERT INTO roam_operation_actions VALUES ('omitted', 1, 'done', '{"ok":true}');`);
  db.close();
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  expect(part.journal?.tables.roam_operations?.rows).toHaveLength(0);
  expect(() => verifyCollectedSources(part, f.outside)).not.toThrow();
  const global = readFileSync(join(f.global.root, "spider.db"));
  db = openDb(path, { fileMustExist: true });
  db.exec(`UPDATE roam_operations SET result_json = '{"ok":false}' WHERE operation_id = 'omitted'`);
  db.close();
  expect(() => verifyCollectedSources(part, f.outside)).toThrow(/sources changed/i);
  db = openDb(path, { fileMustExist: true });
  db.exec(`UPDATE roam_operations SET result_json = '{"ok":true}' WHERE operation_id = 'omitted'`);
  db.close();
  const actionBaseline = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  expect(() => verifyCollectedSources(actionBaseline, f.outside)).not.toThrow();
  db = openDb(path, { fileMustExist: true });
  db.exec(`UPDATE roam_operation_actions SET result_json = '{"ok":false}' WHERE operation_id = 'omitted'`);
  db.close();
  expect(() => verifyCollectedSources(actionBaseline, f.outside)).toThrow(/sources changed/i);
  expect(readFileSync(join(f.global.root, "spider.db"))).toEqual(global);
});


it("compares retained cutover history through the already fenced database without serializing it", () => {
  const work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.close();
  const backup = readFileSync(path), db = openDb(path, { fileMustExist: true });
  try {
    db.exec("DROP TABLE IF EXISTS todos_fts; DROP TABLE todos");
    expect(() => assertPreservedCutover(backup, db.raw, [], "generation", "worktree")).not.toThrow();
    expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  } finally { db.close(); }
});


it("preflights every compact journal table before loading the first journal row", () => {
  const f = fixture(), roam = join(f.global.root, "roam"), path = join(roam, "journal.db");
  mkdirSync(roam);
  const db = openDb(path);
  db.exec(`CREATE TABLE aaa(body TEXT); INSERT INTO aaa VALUES ('small');
    CREATE TABLE zzz(body TEXT); INSERT INTO zzz VALUES (printf('%.*c', 9437184, 'x'))`);
  const proto = Object.getPrototypeOf(db.raw.prepare("SELECT 1")) as { iterate: (...args: unknown[]) => unknown };
  const original = proto.iterate; let loaded = 0;
  const spy = vi.spyOn(proto, "iterate").mockImplementation(function (this: { source: string }, ...args) {
    if (/SELECT \* FROM "aaa"/i.test(this.source)) loaded++;
    return original.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  db.close();
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  expect(part.journal).toBeNull();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "journal-unavailable", detail: expect.stringMatching(/row.*size.*limit/i) })]));
  expect(loaded).toBe(0);
});


it("scans omitted and unrelated journal fields for all location mentions and holds", () => {
  const f = fixture(), roam = join(f.global.root, "roam"); mkdirSync(roam);
  const global = openDb(join(f.global.root, "spider.db"), { fileMustExist: true });
  global.prepare("INSERT INTO roam_locations(session_id, stores_json, home_json, file, cwd) VALUES (?, '[]', NULL, ?, ?)")
    .run("session-alpha", join(f.root, "alpha.jsonl"), f.global.root);
  global.prepare("INSERT INTO roam_locations(session_id, stores_json, home_json, file, cwd) VALUES (?, '[]', NULL, ?, ?)")
    .run("session-beta", join(f.root, "beta.jsonl"), f.global.root);
  global.prepare("INSERT INTO roam_locations(session_id, stores_json, home_json, file, cwd) VALUES (?, '[]', NULL, NULL, NULL)")
    .run("no-file");
  global.close();
  const db = openDb(join(roam, "journal.db"));
  db.exec(`CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT, note TEXT);
    INSERT INTO roam_operations VALUES ('non-move', '{"ok":true}', 'prefix-session-alpha-suffix');
    CREATE TABLE roam_operation_actions(operation_id TEXT, seq INTEGER, action TEXT, result_json TEXT);
    INSERT INTO roam_operation_actions VALUES ('non-move', 1, 'other', '{"value":"session-beta"}');
    CREATE TABLE roam_peer_reservations(alias_key TEXT, machine_id TEXT);
    INSERT INTO roam_peer_reservations VALUES ('bad alias', 'bad-machine');
    CREATE TABLE roam_journal_sweep(id INTEGER); INSERT INTO roam_journal_sweep VALUES (1);
    CREATE TABLE freeze_journal(session_id TEXT, state TEXT); INSERT INTO freeze_journal VALUES ('other', 'frozen');`);
  db.close();
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  expect(part.journal?.projection).toMatchObject({ locationIds: ["session-alpha", "session-beta"],
    mentioned: ["session-alpha", "session-beta"], operations: { total: 1, omittedComplete: 1 }, actions: { total: 1, omitted: 1 } });
  expect(part.journal?.tables.roam_journal_sweep?.rows).toHaveLength(1);
  expect(part.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "pending-freeze" }), expect.objectContaining({ code: "invalid-peer" }),
    expect.objectContaining({ code: "location-origin-unproved", detail: "session-alpha" }),
  ]));
});


it("charges UTF-8 escaping, nested metadata, separators and the final newline to the part budget", () => {
  const evidence = { a: ["\n", "é"], b: null };
  // {"a":["\\n","é"],"b":null} plus newline is 27 UTF-8 bytes.
  expect(() => assertEvidenceBudget(evidence, 27)).not.toThrow();
  expect(() => assertEvidenceBudget(evidence, 26)).toThrow(/evidence.*limit/i);
});


it("selects compact offline collection explicitly without changing the format-one default", async () => {
  const f = fixture(), roam = join(f.global.root, "roam"); mkdirSync(roam);
  const db = openDb(join(roam, "journal.db"));
  db.exec(`CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT); INSERT INTO roam_operations VALUES ('done', '{"ok":true}');
    CREATE TABLE roam_operation_actions(operation_id TEXT, seq INTEGER, action TEXT, result_json TEXT)`);
  db.close();
  const sources = join(f.outside, "sources.json"), output = join(f.outside, "part.json");
  writeFileSync(sources, JSON.stringify(f.source), { mode: 0o600 });
  const lines: string[] = [], io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) };
  const command = ["control", "migrate", "collect", "--cohort", "fixture", "--sources", sources, "--out", output];
  expect(await main([...command, "--format", "2"], io), lines.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8"));
  expect(part.version).toBe(2);
  expect(part.journal.projection.operations).toEqual({ total: 1, omittedComplete: 1 });
  expect(part.journal.tables.roam_operations.rows).toEqual([]);
  for (const file of part.files) if (file.kind === "present" && file.inventory.tables.run_events) {
    expect(file.inventory.tables.run_events.projection).toMatchObject({ kind: "locators-v1" });
  }
  const bundle = join(f.outside, "bundle.json"), digest = createHash("sha256").update(readFileSync(output)).digest("hex");
  writeFileSync(bundle, JSON.stringify({ version: 1, cohort: "fixture", parts: [{ sha256: digest, content: part }],
    writers: [], stores: [], holders: [], resolutions: [] }), { mode: 0o600 });
  expect(inspectBundleFile(bundle).verdicts).toEqual(expect.arrayContaining([
    expect.objectContaining({ file: join(f.global.root, "spider.db"), candidate: false }),
  ]));
  expect(() => inspectBundleFile(bundle, { compactBytes: statSync(bundle).size - 1 })).toThrow(/bundle.*limit/i);
  expect(() => inspectBundleFile(bundle, { compactBytes: statSync(bundle).size })).not.toThrow();
  expect(await main([...command.slice(0, -1), join(f.outside, "bad.json"), "--format", "3"], io)).toBe(2);
});


it("applies independent scaled committed-file and scratch budgets before copying", () => {
  const f = fixture(), source = join(f.outside, "source.db"), copy = join(f.outside, "copy.db");
  const bytes = Buffer.alloc(128 * 1024, 17); writeFileSync(source, bytes, { mode: 0o600 });
  expect(() => copyCommittedDatabase(source, copy, { database: 64 * 1024, scratch: 256 * 1024 })).toThrow(/oversized/i);
  expect(() => copyCommittedDatabase(source, copy, { database: 256 * 1024, scratch: 64 * 1024 })).toThrow(/oversized/i);
  expect(() => statSync(copy)).toThrow();
  const result = copyCommittedDatabase(source, copy, { database: 256 * 1024, scratch: 256 * 1024 });
  expect(result).toEqual({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  expect(readFileSync(copy)).toEqual(bytes);
  expect(statSync(copy).mode & 0o777).toBe(0o600);
  expect(() => copyCommittedDatabase(source, copy)).toThrow();
});


it("refuses unsafe committed sources and SQLite sidecars before copying", () => {
  const f = fixture(), source = join(f.outside, "committed.db"), copy = join(f.outside, "copy.db");
  writeFileSync(source, "bytes", { mode: 0o600 });
  chmodSync(source, 0o666);
  expect(() => copyCommittedDatabase(source, copy)).toThrow(/unsafe/i);
  chmodSync(source, 0o600);
  const alias = join(f.outside, "alias.db"); linkSync(source, alias);
  expect(() => copyCommittedDatabase(source, copy)).toThrow(/unsafe/i);
  unlinkSync(alias);
  const link = join(f.outside, "link.db"); symlinkSync(source, link);
  expect(() => copyCommittedDatabase(link, copy)).toThrow(/unsafe/i);
  const wal = `${source}-wal`; writeFileSync(wal, "unaccounted");
  expect(() => copyCommittedDatabase(source, copy)).toThrow(/sidecar/i);
  expect(() => statSync(copy)).toThrow();
});


it("rejects nanosecond-only identity changes during a committed copy", () => {
  const f = fixture(), source = join(f.outside, "source.db"), copy = join(f.outside, "copy.db");
  writeFileSync(source, "bytes", { mode: 0o600 });
  const original = fs.fstatSync; let bigintCalls = 0;
  const spy = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
    const result = original(fd, options as { bigint: true });
    if (options?.bigint && ++bigintCalls === 2) return new Proxy(result, {
      get(target, key, receiver) { return key === "ctimeNs" ? target.ctimeNs + 1n : Reflect.get(target, key, receiver); },
    });
    return result;
  }) as typeof fs.fstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  expect(() => copyCommittedDatabase(source, copy)).toThrow(/changed/i);
});


it("checks a large cold cutover backup without materializing its bytes", () => {
  const work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.close();
  truncateSync(path, 2 * 1024 * 1024);
  const original = Buffer.alloc;
  const spy = vi.spyOn(Buffer, "alloc").mockImplementation(((size: number, ...args: unknown[]) => {
    if (size > 256 * 1024) throw new Error("Scaled snapshot memory limit");
    return (original as (...values: unknown[]) => Buffer)(size, ...args);
  }) as typeof Buffer.alloc);
  onTestFinished(() => spy.mockRestore());
  expect(cutoverFileDigest(path, work.storeKey)).toMatch(/^[a-f0-9]{64}$/);
});


it("compares a private backup file with the fenced target without a backup buffer", () => {
  const work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.close();
  const backupPath = join(work.root, "backup.db");
  writeFileSync(backupPath, readFileSync(path), { mode: 0o600 });
  const db = openDb(path, { fileMustExist: true });
  try {
    db.exec("DROP TABLE IF EXISTS todos_fts; DROP TABLE todos");
    expect(() => assertPreservedCutover(backupPath, db.raw, [], "generation", "worktree")).not.toThrow();
    expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  } finally { db.close(); }
});


it("budgets a compact journal independently of conservative project estimates", () => {
  const f = fixture(), work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.exec(`ALTER TABLE sessions ADD COLUMN extra TEXT;
    INSERT INTO sessions(id,started_at,origin_machine,extra) VALUES ('parent',1,'${MACHINE}',printf('%.*c',16777216,'x'))`);
  work.db.close();
  f.source.projects.push({ path, project: work.root });
  const observed = inspectLegacyFile(path, "worktree", { scratchRoot: f.outside, nativeProject: work.root, format: 2, evidenceBudget: true });
  if (observed.kind !== "present") throw new Error("Missing fixture inventory");
  const inventory = observed.inventory;
  expect(inventory.tables.run_events?.projection?.total).toBe(0);
  const backup = join(f.outside, "fixture-backup.db");
  fs.copyFileSync(path, backup); chmodSync(backup, 0o600);
  const recovery = new Map([[path, { inventory, path: backup, sha256: createHash("sha256").update(readFileSync(backup)).digest("hex") }]]);
  const roam = join(f.global.root, "roam"); mkdirSync(roam);
  const db = openDb(join(roam, "journal.db"));
  db.exec(`CREATE TABLE evidence(body TEXT);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5)
    INSERT INTO evidence SELECT printf('%.*c',8388608,'x') FROM n`);
  db.close();
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2, recovery });
  expect(part.files.find(file => file.path === path)?.kind).toBe("present");
  expect(part.journal).not.toBeNull();
  expect(part.journal?.tables.evidence?.rows).toHaveLength(5);
  expect(part.errors.some(error => error.code === "journal-unavailable")).toBe(false);
});


it("charges retained journal bytes rather than multiplying unchanged payloads", () => {
  const f = fixture(), roam = join(f.global.root, "roam"); mkdirSync(roam);
  const db = openDb(join(roam, "journal.db"));
  db.exec(`CREATE TABLE evidence(id INTEGER PRIMARY KEY, body TEXT);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<6)
    INSERT INTO evidence SELECT i, printf('%.*c',4194304,'x') FROM n`);
  db.close();
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside, format: 2 });
  expect(part.journal).not.toBeNull();
  expect(part.journal?.tables.evidence?.rows).toHaveLength(6);
  expect(part.errors.some(error => error.code === "journal-unavailable")).toBe(false);
});


it("names the manifest when a compact part exceeds its byte limit", () => {
  const f = fixture(), file = join(f.outside, "oversized-bundle.json");
  const fd = openSync(file, "w", 0o600);
  try {
    writeSync(fd, '{"version":1,"cohort":"fixture","parts":[{"sha256":"x","content":{"version":2,"padding":"');
    const chunk = Buffer.alloc(8 * 1024 * 1024, 120);
    for (let i = 0; i < 17; i++) writeSync(fd, chunk);
    writeSync(fd, '"}}],"writers":[],"stores":[],"holders":[],"resolutions":[]}');
  } finally { closeSync(fd); }
  expect(() => inspectBundleFile(file)).toThrow(`Evidence part size exceeds limit: ${file}`);
});


it("names the output when collection exceeds the compact part limit", () => {
  const f = fixture(), work = createReplica("worktree", MACHINE), path = work.db.raw.name;
  work.db.exec(`ALTER TABLE sessions ADD COLUMN extra TEXT;
    INSERT INTO sessions(id,started_at,origin_machine,extra) VALUES ('parent',1,'${MACHINE}',printf('%.*c',16777216,'x'))`);
  work.db.close();
  f.source.projects.push({ path, project: work.root });
  const roam = join(f.global.root, "roam"); mkdirSync(roam);
  const db = openDb(join(roam, "journal.db"));
  db.exec(`CREATE TABLE evidence(body TEXT);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<15)
    INSERT INTO evidence SELECT printf('%.*c',8388608,'x') FROM n`);
  db.close();
  const sources = join(f.outside, "sources.json"), output = join(f.outside, "part.json");
  writeFileSync(sources, JSON.stringify(f.source), { mode: 0o600 });
  expect(() => collectToFile("fixture", sources, output, 2)).toThrow(`Evidence part size exceeds limit: ${output}`);
  expect(fs.existsSync(output)).toBe(false);
});
