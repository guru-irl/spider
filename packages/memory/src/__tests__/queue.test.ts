import { describe, it, expect, afterEach, vi } from "vitest";
import { makeMemDb } from "./helpers/tmpdb";
import { enqueueEmbed, drainEmbedQueue } from "../embeddings/queue";
import { knn, getVectorState } from "../embeddings/vectors";
import type { Embedder } from "../embeddings/embedder";

let ctx: ReturnType<typeof makeMemDb>;
afterEach(() => { vi.useRealTimers(); ctx?.cleanup(); });

const fakeEmbedder: Embedder = {
  model: "BGE-small-en-v1.5", dim: 384,
  async embed(texts) { return texts.map(t => { const v = new Float32Array(384); v[0] = t.length; v[1] = t.includes("a") ? 1 : 0; return v; }); },
};

function queueMemory(id: string, text: string): void {
  ctx.db.prepare("INSERT OR IGNORE INTO memory(uuid, category, content, status, created_at) VALUES (?, 'insight', ?, 'active', 1)").run(id, text);
  enqueueEmbed(ctx.db, "memory", id, text);
}

describe("embed queue", () => {
  it("cleans old unsafe jobs for inference while rejecting new unsafe inputs", async () => {
    ctx = makeMemDb();
    const secret = ["pass", "word"].join("") + "=" + "madeup12".repeat(4);
    const unsafe = "plain ".repeat(11_000) + "\n" + secret;
    ctx.db.prepare("INSERT INTO memory(uuid, category, content, status, created_at) VALUES ('old', 'insight', 'ordinary fact', 'active', 1)").run();
    expect(() => enqueueEmbed(ctx.db, "memory", "old", unsafe)).toThrow(/remove.*credential/i);
    expect(ctx.db.prepare("SELECT count(*) n FROM embed_queue").get()).toEqual({ n: 0 });
    ctx.db.prepare("INSERT INTO embed_queue(owner_kind,owner_id,text,enqueued_at,tries) VALUES('memory','old',?,1,0)").run(unsafe);
    queueMemory("good", "ordinary safe text");
    const seen: string[] = [];
    const embedder = { ...fakeEmbedder, async embed(texts: string[]) { seen.push(...texts); return texts.map(() => new Float32Array(384)); } };
    expect(await drainEmbedQueue(ctx.db, embedder)).toBe(2);
    expect(seen).toHaveLength(2);
    expect(seen.join("\n")).not.toContain(secret);
    expect(seen.some(text => text.includes("[REDACTED:"))).toBe(true);
    expect(seen).toContain("ordinary safe text");
    expect(ctx.db.prepare("SELECT text FROM embed_queue WHERE owner_id='old'").get()).toBeUndefined();
    expect(ctx.db.prepare("SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH ?").get("madeup12")).toEqual({ n: 0 });
  });
  it("refuses inputs that cannot be completely inspected", async () => {
    ctx = makeMemDb();
    const oversized = "x".repeat(4 * 1024 * 1024 + 1);
    expect(() => enqueueEmbed(ctx.db, "memory", "old", oversized)).toThrow(/shorten/i);
    ctx.db.prepare("INSERT INTO memory(uuid, category, content, status, created_at) VALUES ('old', 'insight', 'ordinary fact', 'active', 1)").run();
    ctx.db.prepare("INSERT INTO embed_queue(owner_kind,owner_id,text,enqueued_at,tries) VALUES('memory','old',?,1,0)").run(oversized);
    queueMemory("good", "ordinary safe text");
    const seen: string[] = [];
    expect(await drainEmbedQueue(ctx.db, { ...fakeEmbedder, async embed(texts) { seen.push(...texts); return texts.map(() => new Float32Array(384)); } })).toBe(1);
    expect(seen).toEqual(["ordinary safe text"]);
    expect(ctx.db.prepare("SELECT text = ? AS original, tries FROM embed_queue WHERE owner_id='old'").get(oversized)).toEqual({ original: 1, tries: 5 });
  });
  it("does not commit an old embedding when the queued text is replaced during inference", async () => {
    ctx = makeMemDb();
    queueMemory("old", "safe original text");
    const unsafe = "plain ".repeat(11_000) + "\n" + ["pass", "word"].join("") + "=" + "madeup12".repeat(4);
    let finish!: (vectors: Float32Array[]) => void;
    const pending = drainEmbedQueue(ctx.db, { ...fakeEmbedder, embed: () => new Promise(resolve => { finish = resolve; }) });
    ctx.db.prepare("UPDATE embed_queue SET text = ?, enqueued_at = 99 WHERE owner_id='old'").run(unsafe);
    finish([new Float32Array(384)]);
    expect(await pending).toBe(0);
    expect(ctx.db.prepare("SELECT count(*) n FROM vector_map").get()).toEqual({ n: 0 });
    const seen: string[] = [];
    expect(await drainEmbedQueue(ctx.db, { ...fakeEmbedder, async embed(texts) { seen.push(...texts); return texts.map(() => new Float32Array(384)); } })).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain(unsafe.slice(-32));
    expect(seen[0]).toContain("[REDACTED:");
    expect(ctx.db.prepare("SELECT count(*) n FROM embed_queue").get()).toEqual({ n: 0 });
  });
  it("embeds cleaned legacy notes without changing their source memories", async () => {
    ctx = makeMemDb();
    const notes = ["Use --password-store=basic for the browser.", "npm publish --token $NPM_TOKEN", "Compaction reserve tokens: reserve enough room."];
    for (const [i, text] of notes.entries()) {
      ctx.db.prepare("INSERT INTO memory(uuid,category,content,status,created_at) VALUES (?, 'insight', ?, 'active', 1)").run(String(i), text);
      ctx.db.prepare("INSERT INTO embed_queue(owner_kind,owner_id,text,enqueued_at,tries) VALUES('memory',?,?,1,0)").run(String(i), text);
    }
    const seen: string[] = [];
    const count = await drainEmbedQueue(ctx.db, { ...fakeEmbedder, async embed(texts) { seen.push(...texts); return texts.map(() => new Float32Array(384)); } });
    expect(count).toBe(3);
    expect(seen).toHaveLength(3);
    expect(ctx.db.prepare("SELECT content FROM memory ORDER BY uuid").all()).toEqual(notes.map(content => ({ content })));
    expect(ctx.db.prepare("SELECT count(*) n FROM vector_map WHERE owner_kind='memory'").get()).toEqual({ n: 3 });
    expect(ctx.db.prepare("SELECT count(*) n FROM embed_queue").get()).toEqual({ n: 0 });
  });

  it("cleans individual retries and preserves original text if inference fails", async () => {
    ctx = makeMemDb();
    const secret = "ghp_" + "z".repeat(24);
    const notes = [`old credential ${secret}`, "Use --password-store=basic."];
    for (const [i, text] of notes.entries()) {
      ctx.db.prepare("INSERT INTO memory(uuid,category,content,status,created_at) VALUES (?, 'insight', 'fixture', 'active', 1)").run(String(i));
      ctx.db.prepare("INSERT INTO embed_queue(owner_kind,owner_id,text,enqueued_at,tries) VALUES('memory',?,?,1,0)").run(String(i), text);
    }
    const calls: string[][] = [];
    const failing = { ...fakeEmbedder, async embed(texts: string[]) { calls.push(texts); throw Error("fixture inference failure"); } };
    expect(await drainEmbedQueue(ctx.db, failing)).toBe(0);
    expect(calls.map(texts => texts.length)).toEqual([2, 1, 1]);
    expect(JSON.stringify(calls)).not.toContain(secret);
    expect(ctx.db.prepare("SELECT text,tries FROM embed_queue ORDER BY owner_id").all()).toEqual(notes.map(text => ({ text, tries: 1 })));
    const received: string[] = [];
    expect(await drainEmbedQueue(ctx.db, { ...fakeEmbedder, async embed(texts) { received.push(...texts); return texts.map(() => new Float32Array(384)); } })).toBe(2);
    expect(JSON.stringify(received)).not.toContain(secret);
    expect(ctx.db.prepare("SELECT count(*) n FROM vector_map").get()).toEqual({ n: 2 });
  });

  it("repairs missing native rows in bounded idempotent batches without an embedder", async () => {
    ctx = makeMemDb();
    ctx.db.loadVec();
    const v = new Float32Array(384); v[0] = 1;
    const blob = Buffer.from(v.buffer);
    const insert = ctx.db.prepare("INSERT INTO vector_map(owner_kind, owner_id, model, dim, embedding) VALUES (?, ?, 'fixture', ?, ?)");
    for (const [i, kind] of ["memory", "content", "session", "run", "memory"].entries()) {
      if (kind === "memory") ctx.db.prepare("INSERT INTO memory(uuid,category,content,status,created_at) VALUES (?, 'insight', 'fixture', 'active', 1)").run(String(i));
      insert.run(kind, String(i), 384, blob);
    }
    for (const id of ["small", "missing", "truncated"]) ctx.db.prepare("INSERT INTO memory(uuid,category,content,status,created_at) VALUES (?, 'insight', 'fixture', 'active', 1)").run(id);
    insert.run("memory", "small", 3, Buffer.from(new Float32Array(3).buffer));
    insert.run("memory", "missing", 384, null);
    insert.run("memory", "truncated", 384, Buffer.alloc(4));
    ctx.db.exec("INSERT INTO vectors(rowid, embedding) SELECT rowid, embedding FROM vector_map WHERE rowid = 1");
    queueMemory( "pending", "fixture pending text");
    const count = () => ctx.db.prepare("SELECT COUNT(*) AS n FROM vectors").get();
    expect(await drainEmbedQueue(ctx.db, null, 2)).toBe(0);
    expect(count()).toEqual({ n: 3 });
    await drainEmbedQueue(ctx.db, null, 2);
    expect(count()).toEqual({ n: 5 });
    await drainEmbedQueue(ctx.db, null, 2);
    expect(count()).toEqual({ n: 5 });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM vector_map").get()).toEqual({ n: 8 });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM embed_queue").get()).toEqual({ n: 1 });
    expect(getVectorState(ctx.db)).toEqual({ mapped: 8, indexed: 5, missing: 2, pending: 1, retried: 0, dead: 0 });
    for (const kind of ["memory", "content", "session", "run"] as const) {
      expect(knn(ctx.db, v, 10, kind).length).toBeGreaterThan(0);
    }
  });
  it("drains queued rows into vectors", async () => {
    ctx = makeMemDb();
    queueMemory( "m1", "banana");
    const n = await drainEmbedQueue(ctx.db, fakeEmbedder, 10);
    expect(n).toBe(1);
    const remaining = ctx.db.prepare("SELECT COUNT(*) c FROM embed_queue").get() as { c: number };
    expect(remaining.c).toBe(0);
    expect(knn(ctx.db, await fakeEmbedder.embed(["banana"]).then(v => v[0]), 1, "memory")[0].ownerId).toBe("m1");
  });
  it("leaves rows and returns 0 when embedder is null (FTS degrade)", async () => {
    ctx = makeMemDb();
    queueMemory( "m2", "cherry");
    expect(await drainEmbedQueue(ctx.db, null, 10)).toBe(0);
    expect((ctx.db.prepare("SELECT COUNT(*) c FROM embed_queue").get() as { c: number }).c).toBe(1);
  });
});
