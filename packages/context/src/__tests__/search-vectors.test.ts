import { afterEach, expect, it, vi } from "vitest";
import { makeContentDb } from "./helpers/tmpdb";
import { unifiedSearch } from "../search";
import { addMemory, upsertVector, recall, enqueueEmbed, drainEmbedQueue, getVectorState } from "@spider/memory";
import { ContentStore } from "../content-store";

const provider = vi.hoisted(() => ({ current: null as import("@spider/memory").Embedder | null }));

// Replace only inference/provider initialization; storage, KNN, recall and search are real.
vi.mock("@spider/memory", async importOriginal => {
  const actual = await importOriginal<typeof import("@spider/memory")>();
  const fixture = {
    model: "fixture", dim: 384,
    async embed(texts: string[]) { return texts.map(() => { const v = new Float32Array(384); v[0] = 1; return v; }); },
  };
  return { ...actual, resolveEmbedder: async () => fixture, getReadyEmbedder: () => provider.current ?? fixture, isEmbedderLoaded: () => true };
});

vi.mock("fastembed", () => ({ FlagEmbedding: { init() { throw new Error("real provider init forbidden"); } } }));

const guard = vi.hoisted(() => ({ workers: 0 }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn() { guard.workers++; throw new Error("real worker forbidden in search fixture"); },
}));

let ctx: ReturnType<typeof makeContentDb>;
afterEach(() => { provider.current = null; ctx?.cleanup(); expect(guard.workers).toBe(0); });

it("recall and unified search hydrate native-only hits for each vector owner", async () => {
  ctx = makeContentDb();
  const v = new Float32Array(384); v[0] = 1;
  const memory = addMemory(ctx.repoDb, "repo", { category: "insight", content: "fixture orchard" });
  const content = new ContentStore(ctx.db).indexContent({ content: "fixture meadow", source: "fixture" });
  ctx.db.prepare("INSERT INTO sessions(id, name, summary, started_at) VALUES ('s1', 'fixture', 'fixture forest', 1)").run();
  upsertVector(ctx.repoDb, "memory", memory.uuid, v, "fixture");
  upsertVector(ctx.db, "content", String(content.ids[0]), v, "fixture");
  upsertVector(ctx.db, "session", "s1", v, "fixture");
  const query = "noftsword";
  const recalled = await recall(ctx.repoDb, "repo", query, {
    model: "fixture", dim: 384, async embed() { return [v]; },
  });
  expect(recalled.map(r => r.uuid)).toEqual([memory.uuid]);
  const searched = await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, { query });
  expect(searched.map(r => r.key).sort()).toEqual([
    `content:${content.ids[0]}`, `memory:${memory.uuid}`, "session:s1",
  ].sort());
  expect(searched.every(r => r.snippet.includes("fixture"))).toBe(true);
});

it.each([
  { first: "recall", late: "success" },
  { first: "search", late: "rejection" },
] as const)("returns words for a burst after stalled $first and ignores late $late", async ({ first, late }) => {
  ctx = makeContentDb();
  const lexical = addMemory(ctx.repoDb, "repo", { category: "insight", content: "needle lexical match" });
  const semantic = addMemory(ctx.repoDb, "repo", { category: "insight", content: "different vocabulary" });
  const vector = new Float32Array(384); vector[0] = 1;
  upsertVector(ctx.repoDb, "memory", semantic.uuid, vector, "fixture");
  let resolve!: (vectors: Float32Array[]) => void;
  let reject!: (error: Error) => void;
  const delayed = new Promise<Float32Array[]>((yes, no) => { resolve = yes; reject = no; });
  let sends = 0;
  const embedder = { model: "fixture", dim: 384, embed: () => ++sends === 1 ? delayed : Promise.resolve([vector]) };
  provider.current = embedder;
  const words = async (tool: "recall" | "search", query = "needle") => tool === "recall"
    ? (await recall(ctx.repoDb, "repo", query, embedder)).map(row => row.uuid)
    : (await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, { query, kinds: ["memory"] })).map(row => row.id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("word results exceeded 1.1 s")), 1100); });
    const initial = words(first);
    await Promise.resolve();
    const burst = Array.from({ length: 100 }, (_, i) => words(i % 2 ? "recall" : "search"));
    const results = await Promise.race([Promise.all([initial, ...burst]), deadline]);
    expect(results).toHaveLength(101);
    for (const result of results) expect(result).toEqual([lexical.uuid]);
    const afterDeadline = await Promise.all(Array.from({ length: 100 }, (_, i) => words(i % 2 ? "search" : "recall")));
    for (const result of afterDeadline) expect(result).toEqual([lexical.uuid]);
    expect(sends).toBe(1);
    const repoReads = vi.spyOn(ctx.repoDb, "prepare");
    const worktreeReads = vi.spyOn(ctx.db, "prepare");
    if (late === "success") resolve([vector]); else reject(new Error("late inference failure"));
    await new Promise<void>(done => setImmediate(done));
    expect(repoReads).not.toHaveBeenCalled();
    expect(worktreeReads).not.toHaveBeenCalled();
    repoReads.mockRestore(); worktreeReads.mockRestore();
    expect(await words(first, "nonlexicalquery")).toEqual([semantic.uuid]);
    expect(sends).toBe(2);
  } finally {
    clearTimeout(timer);
    resolve([vector]);
  }
}, 5000);

it("returns word hits when inference output is invalid or fails", async () => {
  ctx = makeContentDb();
  const memory = addMemory(ctx.repoDb, "repo", { category: "insight", content: "needle lexical match" });
  const semantic = addMemory(ctx.repoDb, "repo", { category: "insight", content: "different vocabulary" });
  upsertVector(ctx.repoDb, "memory", semantic.uuid, new Float32Array(384), "fixture");
  const invalid = new Float32Array(384); invalid[0] = NaN;
  const outputs: unknown[] = [[], [new Float32Array(2)], [invalid], [Array(384).fill(1)], null];
  const methods = [
    ...outputs.map(output => async () => output as Float32Array[]),
    async () => { throw new Error("fixture failure"); },
    () => { throw new Error("synchronous fixture failure"); },
  ];
  for (const embed of methods) {
    const embedder = { model: "fixture", dim: 384, embed };
    provider.current = embedder;
    expect((await recall(ctx.repoDb, "repo", "needle", embedder)).map(row => row.uuid)).toEqual([memory.uuid]);
    expect((await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, { query: "needle", kinds: ["memory"] })).map(row => row.id)).toEqual([memory.uuid]);
  }
});

it("returns word hits when a vector table is absent", async () => {
  ctx = makeContentDb();
  const memory = addMemory(ctx.repoDb, "repo", { category: "insight", content: "needle lexical match" });
  ctx.repoDb.exec("DROP TABLE vector_map");
  expect((await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, { query: "needle", kinds: ["memory"] })).map(row => row.id)).toEqual([memory.uuid]);
});

it("discards all vector hits when a KNN lookup fails", async () => {
  ctx = makeContentDb();
  const word = addMemory(ctx.repoDb, "repo", { category: "insight", content: "needle memory words" });
  const semantic = addMemory(ctx.repoDb, "repo", { category: "insight", content: "different vocabulary" });
  const content = new ContentStore(ctx.db).indexContent({ content: "needle content words", source: "fixture" });
  const vector = new Float32Array(384); vector[0] = 1;
  upsertVector(ctx.repoDb, "memory", semantic.uuid, vector, "fixture");
  upsertVector(ctx.db, "content", String(content.ids[0]), vector, "fixture");
  const embedder = { model: "fixture", dim: 384, async embed() { return [vector]; } };
  provider.current = embedder;
  const failKnn = (db: typeof ctx.db) => {
    const prepare = db.prepare.bind(db);
    return vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.includes("FROM vectors v JOIN vector_map") || sql.includes("SELECT rowid, owner_kind, owner_id, embedding FROM vector_map")) throw new Error("fixture KNN failure");
      return prepare(sql);
    });
  };
  const worktree = failKnn(ctx.db);
  const searched = await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, { query: "needle", kinds: ["memory", "content"] });
  expect(new Set(searched.map(row => row.key))).toEqual(new Set([`memory:${word.uuid}`, `content:${content.ids[0]}`]));
  worktree.mockRestore();
  const repo = failKnn(ctx.repoDb);
  expect((await recall(ctx.repoDb, "repo", "needle", embedder)).map(row => row.uuid)).toEqual([word.uuid]);
  repo.mockRestore();
});

it("content deletion removes queued, mapped and native vectors before id reuse", () => {
  ctx = makeContentDb(); const store = new ContentStore(ctx.db);
  const row = store.indexContent({ content: "old fixture", source: "old" });
  const v = new Float32Array(384); v[0] = 1;
  upsertVector(ctx.db, "content", String(row.ids[0]), v, "fixture");
  enqueueEmbed(ctx.db, "content", String(row.ids[0]), "old fixture");
  expect(store.deleteBySource("old")).toBe(1);
  expect(getVectorState(ctx.db)).toMatchObject({ mapped: 0, indexed: 0, pending: 0 });
  expect(store.indexContent({ content: "new fixture", source: "new" }).ids).toEqual(row.ids);
  expect(getVectorState(ctx.db)).toMatchObject({ mapped: 0, indexed: 0 });
});

it("purges orphan content before calling inference", async () => {
  ctx = makeContentDb();
  enqueueEmbed(ctx.db, "content", "1234", "gone fixture");
  let calls = 0;
  await drainEmbedQueue(ctx.db, { model: "fixture", dim: 384, async embed() { calls++; throw new Error("orphan was embedded"); } });
  expect(calls).toBe(0);
  expect(getVectorState(ctx.db)).toMatchObject({ mapped: 0, pending: 0, retried: 0 });
});
