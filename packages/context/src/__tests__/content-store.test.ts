import { describe, it, expect, afterEach, onTestFinished, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import fs, { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { MAX_SCRUB_BYTES, paths } from "@spider/db-core";
import { upsertVector } from "@spider/memory";
import { ContentStore } from "../content-store";
import { makeContentDb } from "./helpers/tmpdb";

describe("ContentStore", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  it("indexes content into content + content_fts and finds it by FTS", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const store = new ContentStore(db);
    const r = store.indexContent({ content: "# Caching\nWe cache responses with an LRU.", source: "notes" });
    expect(r.chunkCount).toBeGreaterThan(0);
    const hits = store.ftsSearch("cache", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.toLowerCase()).toContain("cache");
  });

  it("redacts the full body before splitting and queues only the safe chunks", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const secret = "ghp_" + "z".repeat(20);
    const body = `# ${secret}\n${"a".repeat(70_000)}\n${secret}\nend`;
    const result = new ContentStore(db).indexContent({ content: body, source: "doc" });
    const content = db.prepare("SELECT heading, chunk, hash FROM content WHERE source = ?").all("doc") as any[];
    const fts = db.prepare("SELECT heading, chunk FROM content_fts").all() as any[];
    const queue = db.prepare("SELECT owner_id, text FROM embed_queue WHERE owner_kind = 'content'").all() as any[];
    expect(queue).toHaveLength(result.chunkCount);
    expect(JSON.stringify({ content, fts, queue })).not.toContain(secret);
    expect(JSON.stringify({ content, fts, queue })).toContain("[REDACTED:");
    expect(content[0].hash).toBe(createHash("sha256").update(body).digest("hex"));
  });

  it("rejects unsafe identity and oversized replacement without changing old rows", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const store = new ContentStore(db);
    const secret = "ghp_" + "q".repeat(20);
    store.indexContent({ content: "previous safe content", source: "doc" });
    const before = JSON.stringify({
      rows: db.prepare("SELECT * FROM content").all(),
      fts: db.prepare("SELECT rowid, * FROM content_fts").all(),
      queue: db.prepare("SELECT * FROM embed_queue").all(),
    });
    expect(() => store.indexContent({ content: "new", source: secret })).toThrow(/name.*credential/i);
    expect(() => store.indexContent({ content: "new", source: "doc", path: secret })).toThrow(/path.*credential/i);
    expect(() => store.indexContent({ content: "x".repeat(MAX_SCRUB_BYTES + 1), source: "doc" })).toThrow(/split/i);
    expect(JSON.stringify({
      rows: db.prepare("SELECT * FROM content").all(),
      fts: db.prepare("SELECT rowid, * FROM content_fts").all(),
      queue: db.prepare("SELECT * FROM embed_queue").all(),
    })).toBe(before);
  });

  it("cleans a large nested credential before storage, word indexing, or queueing", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const value = "x".repeat(5000);
    const store = new ContentStore(db);
    store.indexContent({ content: JSON.stringify({ accessToken: [value] }), source: "doc" });
    const stored = JSON.stringify({
      content: db.prepare("SELECT chunk FROM content").all(),
      words: db.prepare("SELECT chunk FROM content_fts").all(),
      queue: db.prepare("SELECT text FROM embed_queue").all(),
    });
    expect(stored).not.toContain(value.slice(0, 100));
    expect(stored).toContain("[REDACTED:");
  });

  it("rolls back replacement when queue insertion fails", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const store = new ContentStore(db);
    const indexed = store.indexContent({ content: "prior anchor", source: "doc" });
    upsertVector(db, "content", String(indexed.ids[0]), new Float32Array(384).fill(0.25), "fixture");
    const snapshot = () => ({
      rows: db.prepare("SELECT * FROM content").all(),
      fts: db.prepare("SELECT rowid, * FROM content_fts").all(),
      queue: db.prepare("SELECT * FROM embed_queue").all(),
      vectors: db.prepare("SELECT * FROM vector_map").all(),
      native: db.prepare("SELECT rowid FROM vectors").all(),
    });
    const before = JSON.stringify(snapshot());
    expect(snapshot().vectors).toHaveLength(1);
    expect(snapshot().native).toHaveLength(1);
    db.prepare("CREATE TRIGGER fail_queue BEFORE INSERT ON embed_queue BEGIN SELECT RAISE(ABORT, 'queue failure'); END").run();
    expect(() => store.indexContent({ content: "replacement", source: "doc" })).toThrow("queue failure");
    expect(JSON.stringify(snapshot())).toBe(before);
  });

  it("hashes original file bytes and refuses an oversized file", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const dir = paths.scratch("project", process.cwd());
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `index-${randomUUID()}.txt`);
    cleanups.push(() => rmSync(file, { force: true }));
    const bytes = Buffer.from([0x61, 0xff, 0x62]);
    writeFileSync(file, bytes);
    const store = new ContentStore(db);
    store.indexContent({ path: file, source: "bytes" });
    expect((db.prepare("SELECT hash FROM content WHERE source = 'bytes'").get() as any).hash)
      .toBe(createHash("sha256").update(bytes).digest("hex"));
    writeFileSync(file, Buffer.alloc(MAX_SCRUB_BYTES + 1, 0x61));
    expect(() => store.indexContent({ path: file, source: "bytes" })).toThrow(/split/i);
    expect((db.prepare("SELECT hash FROM content WHERE source = 'bytes'").get() as any).hash)
      .toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("refuses a file that grows past the limit after the descriptor stat", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const dir = paths.scratch("project", process.cwd());
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `growing-${randomUUID()}.txt`);
    cleanups.push(() => rmSync(file, { force: true }));
    writeFileSync(file, "small");
    const store = new ContentStore(db);
    store.indexContent({ content: "previous", source: "doc" });
    const realStat = fs.fstatSync;
    const spy = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
      const st = realStat(fd);
      writeFileSync(file, Buffer.alloc(MAX_SCRUB_BYTES + 1, 0x61));
      return st;
    }) as typeof fs.fstatSync);
    const restore = () => { spy.mockRestore(); syncBuiltinESMExports(); };
    onTestFinished(restore);
    syncBuiltinESMExports();
    try { expect(() => store.indexContent({ path: file, source: "doc" })).toThrow(); }
    finally { restore(); }
    expect(store.ftsSearch("previous", 5)).toHaveLength(1);
  });

  it("re-indexing the same source replaces prior chunks (no dupes)", () => {
    const { db, cleanup } = makeContentDb();
    cleanups.push(cleanup);
    const store = new ContentStore(db);
    store.indexContent({ content: "alpha", source: "s" });
    store.indexContent({ content: "bravo", source: "s" });
    const hits = store.ftsSearch("alpha", 5);
    expect(hits.length).toBe(0);
    expect(store.ftsSearch("bravo", 5).length).toBe(1);
  });
});
