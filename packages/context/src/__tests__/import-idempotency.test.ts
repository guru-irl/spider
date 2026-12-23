import { describe, it, expect, afterEach, onTestFinished } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { paths } from "@spider/db-core";
import { makeContentDb } from "./helpers/tmpdb";
import { importSessions } from "../import";
import { runImport } from "../actions/import";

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
    const result = await importSessions(ctx, { session: f }, async () => { called = true; return { candidates: [] }; });
    expect(result.perSession[0]).toMatchObject({ status: "failed" });
    expect(called).toBe(false);
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as any).n).toBe(0);
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM content").get() as any).n).toBe(0);
  });

  it("reports bad files and continues without staging a failed index", async () => {
    const ctx = mkctx();
    const root = paths.scratch("worktree", process.cwd());
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "import-errors-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const make = (name: string, text: string) => {
      const path = join(dir, `${name}.jsonl`);
      writeFileSync(path, JSON.stringify({ type: "session", id: name, cwd: dir }) + "\n" + JSON.stringify({ role: "user", content: text }));
      return path;
    };
    const files = [make("first", "ordinary first"), make("oversized", "x".repeat(4 * 1024 * 1024 + 1)), join(dir, "missing.jsonl"), make("bad-index", "failindex"), make("last", "ordinary last")];
    ctx.db.exec("CREATE TRIGGER fail_specific_index BEFORE INSERT ON content WHEN NEW.chunk LIKE '%failindex%' BEGIN SELECT RAISE(ABORT, 'fixture index failure'); END");
    const result = await importSessions(ctx, { sessions: files }, async t => ({ candidates: [{ kind: "memory", category: "insight", content: `notes for ${t.sessionId}` }] }));
    expect(result.imported).toBe(2);
    expect(result.staged).toBe(2);
    expect(result.perSession.map(s => s.status)).toEqual(["imported", "failed", "failed", "failed", "imported"]);
    expect(result.perSession[2]).toMatchObject({ error: expect.stringMatching(/read/i) });
    expect(ctx.repoDb.prepare("SELECT content FROM memory WHERE source = 'import' ORDER BY content").all()).toEqual([
      { content: "notes for first" }, { content: "notes for last" },
    ]);
    expect(ctx.db.prepare("SELECT source FROM content ORDER BY source").all()).toEqual([
      { source: "session:first" }, { source: "session:last" },
    ]);
  });

  it("includes failed files in the import action summary", async () => {
    const ctx = mkctx();
    const result = await runImport({ session: join(paths.scratch("worktree", process.cwd()), `missing-${randomUUID()}.jsonl`) }, ctx);
    expect(result.text).toMatch(/1 failed/);
    expect(result.details.perSession[0].status).toBe("failed");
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
