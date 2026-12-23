import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { paths } from "@spider/db-core";
import { upsertVector } from "@spider/memory";
import { makeContentDb } from "./helpers/tmpdb";
import { ContentStore } from "../content-store";
import { refreshStaleContent } from "../freshness";

let ctx: ReturnType<typeof makeContentDb>;
let file: string;

afterEach(() => {
  ctx?.cleanup();
  try {
    if (file) rmSync(file);
  } catch {
    // Ignore cleanup errors
  }
});

describe("refreshStaleContent", () => {
  it("re-indexes a file-backed source when its on-disk content changed", () => {
    ctx = makeContentDb();
    const dir = paths.scratch("project", process.cwd());
    mkdirSync(dir, { recursive: true });
    file = join(dir, `fresh-${randomUUID()}.md`);
    writeFileSync(file, "# One\nalpha");
    const store = new ContentStore(ctx.db);
    const indexed = store.indexContent({ path: file, source: "doc" });
    upsertVector(ctx.db, "content", String(indexed.ids[0]), new Float32Array(384).fill(0.25), "fixture");
    expect(store.ftsSearch("alpha", 5).length).toBe(1);
    writeFileSync(file, "# One\nbravo");
    const n = refreshStaleContent(store);
    expect(n).toBe(1);
    expect(store.ftsSearch("alpha", 5).length).toBe(0);
    expect(store.ftsSearch("bravo", 5).length).toBe(1);
    const queue = ctx.db.prepare("SELECT text FROM embed_queue WHERE owner_kind = 'content'").all() as Array<{ text: string }>;
    expect(queue).toHaveLength(1);
    expect(queue[0].text).toContain("bravo");
    expect(queue[0].text).not.toContain("alpha");
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM vector_map WHERE owner_kind = 'content'").get() as any).n).toBe(0);
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM vectors").get() as any).n).toBe(0);
  });
});
