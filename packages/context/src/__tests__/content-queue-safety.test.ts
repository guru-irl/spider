import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { paths } from "@spider/db-core";
import { drainEmbedQueue } from "@spider/memory";
import { ContentStore } from "../content-store";
import { fetchAndConvert } from "../fetch";
import { importSessions } from "../import";
import { makeContentDb } from "./helpers/tmpdb";

let ctx: ReturnType<typeof makeContentDb>;
let file = "";
afterEach(() => { ctx?.cleanup(); if (file) rmSync(file, { force: true }); vi.unstubAllGlobals(); });

it("updates a file with harmless token code and drains an old queue row", async () => {
  ctx = makeContentDb();
  const dir = paths.scratch("worktree", process.cwd());
  mkdirSync(dir, { recursive: true });
  file = join(dir, `safe-${randomUUID()}.ts`);
  const store = new ContentStore(ctx.db);
  writeFileSync(file, "const alpha = 1;");
  store.indexContent({ path: file });
  const text = "const token = randomUUID();\nconst bravo = 2;";
  writeFileSync(file, text);
  const result = store.indexContent({ path: file });
  expect(store.ftsSearch("alpha", 5)).toHaveLength(0);
  expect(store.ftsSearch("bravo", 5)[0]?.chunk).toContain(text);
  ctx.db.prepare("DELETE FROM embed_queue").run();
  ctx.db.prepare("INSERT INTO embed_queue(owner_kind,owner_id,text,enqueued_at,tries) VALUES('content',?,?,1,0)")
    .run(String(result.ids[0]), text);
  const seen: string[] = [];
  const n = await drainEmbedQueue(ctx.db, { model: "fixture", dim: 384, async embed(texts) {
    seen.push(...texts); return texts.map(() => new Float32Array(384).fill(0.1));
  } });
  expect(n).toBe(1);
  expect(seen).toEqual([text]);
  expect(ctx.db.prepare("SELECT count(*) n FROM vector_map WHERE owner_kind='content'").get()).toEqual({ n: 1 });
  expect(ctx.db.prepare("SELECT count(*) n FROM embed_queue").get()).toEqual({ n: 0 });
});

it("keeps searchable chunks that cannot safely be queued after cleaning", () => {
  ctx = makeContentDb();
  const store = new ContentStore(ctx.db);
  const result = store.indexContent({ content: "curl -u :$\nuniqueword", source: "doc" });
  expect(store.ftsSearch("uniqueword", 5)).toHaveLength(1);
  expect(result.chunkCount).toBe(1);
  expect(ctx.db.prepare("SELECT count(*) n FROM embed_queue").get()).toEqual({ n: 0 });
});

it("accepts an unchanged identity flagged only for naming an environment variable", () => {
  ctx = makeContentDb();
  const store = new ContentStore(ctx.db);
  store.indexContent({ content: "useful words", source: "https://example.test/GITHUB_TOKEN" });
  expect(store.ftsSearch("useful", 5)).toHaveLength(1);
});

it("fetches a URL with an unchanged environment-variable name", async () => {
  vi.stubGlobal("fetch", async () => new Response("public documentation"));
  const result = await fetchAndConvert("https://example.test/GITHUB_TOKEN", undefined, { cwd: process.cwd() });
  expect(result.markdown).toBe("public documentation");
});

it("imports a transcript with unchanged environment-variable names in its path and ID", async () => {
  ctx = makeContentDb();
  const dir = paths.scratch("worktree", process.cwd());
  mkdirSync(dir, { recursive: true });
  file = join(dir, `GITHUB_TOKEN-${randomUUID()}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", id: "GITHUB_TOKEN", cwd: dir }) + "\n" + JSON.stringify({ role: "user", content: "useful words" }));
  const result = await importSessions({ db: ctx.db, repoDb: ctx.repoDb, cwd: dir, sessionId: "current" }, { session: file }, async () => ({ candidates: [] }));
  expect(result.imported).toBe(1);
});
