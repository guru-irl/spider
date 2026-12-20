import { createHash } from "node:crypto";
import fs, { closeSync, constants, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { openDb } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { collectOffline, inspectBundleFile, type SourceList } from "../ledger-upgrade-inventory";
import { confirmedManifest } from "../ledger-upgrade";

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
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "transcript-unreadable", path: bad })]));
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

it("holds a session with invalid UTF-8 in a body line", () => {
  const f = fixture(), file = join(f.root, "invalid-utf8.jsonl");
  writeFileSync(file, Buffer.concat([Buffer.from(`${f.header("session")}\n{"type":"message","id":"turn","parentId":null,"timestamp":"${TIME}","text":"`),
    Buffer.from([0xc3, 0x28]), Buffer.from('"}\n')]));
  const part = f.collect();
  expect(part.headers.some(header => header.path === file)).toBe(false);
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "transcript-unreadable", path: file })]));
});

it("holds a session whose entry refers to missing history", () => {
  const f = fixture(), file = join(f.root, "session.jsonl");
  writeFileSync(file, `${f.header("session")}\n${JSON.stringify({ type: "message", id: "turn", parentId: "missing", timestamp: TIME, message: {} })}\n`);
  const part = f.collect();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "transcript-unreadable", path: file })]));
});

it("holds a session entry with duplicate identity fields", () => {
  const f = fixture(), file = join(f.root, "session.jsonl");
  writeFileSync(file, `${f.header("session")}\n{"type":"message","id":"first","id":"second","parentId":null,"timestamp":"${TIME}"}\n`);
  const part = f.collect();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "transcript-unreadable", path: file })]));
});

it("holds a session whose valid header is followed by corrupt JSONL", () => {
  const f = fixture(), file = join(f.root, "session.jsonl");
  writeFileSync(file, `${f.header("session")}\n{"type":"message"\n`);
  const part = f.collect();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "transcript-unreadable", path: file })]));
});
