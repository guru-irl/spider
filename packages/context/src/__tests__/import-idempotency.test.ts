import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { paths } from "@spider/db-core";
import { makeContentDb } from "./helpers/tmpdb";
import { importSessions } from "../import";

let cx: ReturnType<typeof makeContentDb>;
let f = "";

afterEach(() => {
  cx?.cleanup();
  try {
    if (f) rmSync(f);
  } catch {
    // ignore
  }
});

const digest = async () => ({
  candidates: [{ kind: "memory" as const, category: "convention", content: "prefer vitest" }],
  summary: "s",
});

function mkctx() {
  cx = makeContentDb();
  return { db: cx.db, repoDb: cx.repoDb, cwd: process.cwd(), sessionId: "cur" };
}

describe("importSessions idempotency", () => {
  it("checks complete messages before digest, summaries before storage, and the preview before cutting", async () => {
    const ctx = mkctx();
    const dir = paths.scratch("project", process.cwd());
    mkdirSync(dir, { recursive: true });
    f = join(dir, `imp-secret-${randomUUID()}.jsonl`);
    const secret = "ghp_" + "z".repeat(20);
    writeFileSync(f, JSON.stringify({ role: "user", content: `front ${"x".repeat(2100)} ${secret}` }));
    let received = "";
    await importSessions(ctx, { session: f }, async t => {
      received = JSON.stringify(t.messages);
      return { candidates: [], summary: `summary ${secret}`, suggestedName: `name ${secret}` };
    });
    expect(received).not.toContain(secret);
    const rows = {
      content: ctx.db.prepare("SELECT * FROM content").all(),
      fts: ctx.db.prepare("SELECT * FROM content_fts").all(),
      queue: ctx.db.prepare("SELECT * FROM embed_queue").all(),
      sessions: ctx.db.prepare("SELECT * FROM sessions").all(),
      sessionFts: ctx.db.prepare("SELECT * FROM sessions_fts").all(),
    };
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows)).toContain("[REDACTED:");
    expect(rows.queue.length).toBe(rows.content.length);
  });

  it("rejects a transcript too large to inspect before digest or persistence", async () => {
    const ctx = mkctx();
    const dir = paths.scratch("project", process.cwd());
    mkdirSync(dir, { recursive: true });
    f = join(dir, `imp-large-${randomUUID()}.jsonl`);
    writeFileSync(f, JSON.stringify({ role: "user", content: "x".repeat(4 * 1024 * 1024 + 1) }));
    let called = false;
    await expect(importSessions(ctx, { session: f }, async () => { called = true; return { candidates: [] }; })).rejects.toThrow();
    expect(called).toBe(false);
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as any).n).toBe(0);
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM content").get() as any).n).toBe(0);
  });

  it("stages candidates on first import and skips on re-import (no dupes)", async () => {
    const ctx = mkctx();
    const dir = paths.scratch("project", process.cwd());
    mkdirSync(dir, { recursive: true });
    f = join(dir, `imp-${randomUUID()}.jsonl`);
    writeFileSync(f, JSON.stringify({ role: "user", content: "we prefer vitest" }));

    const first = await importSessions(ctx, { session: f }, digest);
    expect(first.imported).toBe(1);
    expect(first.staged).toBeGreaterThan(0);

    const memCount = () => (ctx.repoDb.prepare("SELECT COUNT(*) n FROM memory WHERE source='import'").get() as any).n;
    expect(memCount()).toBe(1);
    expect((ctx.repoDb.prepare("SELECT status FROM memory WHERE source='import'").get() as any).status).toBe("staged");

    const second = await importSessions(ctx, { session: f }, digest);
    expect(second.skipped).toBe(1);
    expect(memCount()).toBe(1);
  });

  it("commit:true activates candidates for a single trusted import", async () => {
    const ctx = mkctx();
    const dir = paths.scratch("project", process.cwd());
    mkdirSync(dir, { recursive: true });
    f = join(dir, `imp2-${randomUUID()}.jsonl`);
    writeFileSync(f, JSON.stringify({ role: "user", content: "hi" }));

    await importSessions(ctx, { session: f, commit: true }, digest);
    expect((ctx.repoDb.prepare("SELECT status FROM memory WHERE source='import'").get() as any).status).toBe("active");
  });
});
