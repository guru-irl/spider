import { expect, it, onTestFinished } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installLedgerSchema, paths, openDb, openDbAt } from "@spider/db-core";
import { importSessions } from "../import";
import type { SessionDigest } from "../digest";
import { WORKTREE_SCHEMA_V15 } from "../../../db-core/src/schema";

function fixture() {
  const root = paths.scratch("project", process.cwd());
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "import-legacy-"));
  const db = openDb(join(dir, "worktree.db"));
  const repoDb = openDbAt(join(dir, "repo.db"), "repo");
  onTestFinished(() => {
    db.close();
    repoDb.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec(WORKTREE_SCHEMA_V15);
  installLedgerSchema(db);
  const file = join(dir, "session.jsonl");
  writeFileSync(file, [
    JSON.stringify({ type: "session", id: "imported-session", cwd: dir }),
    JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: "Historical todo: document the old approach." }] } }),
  ].join("\n") + "\n");
  return { db, repoDb, file, ctx: { db, repoDb, cwd: dir, sessionId: "current" } };
}

// A previously produced digest can still contain task suggestions at runtime.
const oldDigest = (async () => ({
  candidates: [
    { kind: "memory", category: "convention", content: "prefer vitest" },
    { kind: "todo", content: "create a new task" },
    { kind: "skill", content: "prefer small changes" },
  ],
  summary: "Historical todo: document the old approach.",
})) as unknown as SessionDigest;

it("imports transcript and learning without discovering or writing legacy task candidates", async () => {
  const { db, repoDb, file, ctx } = fixture();
  const result = await importSessions(ctx, { session: file }, oldDigest);

  expect(result.imported).toBe(1);
  expect(result.staged).toBe(2);
  expect.soft(result.perSession[0].candidates).toBe(2);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('todos', 'todos_fts')").all()).toEqual([]);
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
  expect(repoDb.prepare("SELECT content, status FROM memory WHERE source = 'import' ORDER BY content").all()).toEqual([
    { content: "prefer small changes", status: "staged" },
    { content: "prefer vitest", status: "staged" },
  ]);
  expect(db.prepare("SELECT chunk FROM content WHERE source = ?").all("session:imported-session"))
    .toEqual([{ chunk: "user: Historical todo: document the old approach." }]);
  expect(db.prepare("SELECT summary FROM sessions WHERE id = ?").get("import:imported-session"))
    .toEqual({ summary: "Historical todo: document the old approach." });
});

it("refuses a legacy database source without importing anything", async () => {
  const { db, repoDb, file, ctx } = fixture();
  await expect(importSessions(ctx, { session: file, sourceMode: "todos-db" }, oldDigest))
    .rejects.toThrow(/source mode 'todos-db' not yet implemented/);
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
  expect(db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  expect(db.prepare("SELECT id FROM content").all()).toEqual([]);
  expect(repoDb.prepare("SELECT uuid FROM memory").all()).toEqual([]);
});
