import Database from "better-sqlite3";
import type { Db } from "@spider/db-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { collectStats } from "../control/stats-cmd.js";

// The UI barrel imports terminal adapters. Keep the actual pure aggregator while
// leaving those unrelated adapters out of this SQLite test's import graph.
vi.mock("@spider/ui", async () => {
  const { summarizeStats } = await import("../../../ui/src/screens/stats-collect.js");
  return { summarizeStats };
});

function memoryDb(): Database.Database {
  const db = new Database(":memory:");
  onTestFinished(() => {
    db.close();
  });
  return db;
}

function databases() {
  const worktree = memoryDb();
  const repo = memoryDb();
  const global = memoryDb();
  worktree.exec("CREATE TABLE content (chunk TEXT); CREATE TABLE runs (id INTEGER); CREATE TABLE sessions (id INTEGER)");
  repo.exec("CREATE TABLE memory (id INTEGER)");
  global.exec("CREATE TABLE model_stats (model TEXT, ms INTEGER, ok INTEGER, tokens INTEGER)");
  return { worktree, repo, global };
}

function collect(worktree: Database.Database, repo: Database.Database, global: Database.Database) {
  const queries: string[] = [];
  // Observe even failed prepare calls: collectStats deliberately catches some SQL errors.
  const observed = { prepare(sql: string) { queries.push(sql); return worktree.prepare(sql); } } as Db;
  const summary = collectStats({ worktreeDb: observed, repoDb: repo as unknown as Db }, global as unknown as Db);
  return { summary, queries };
}

describe("collectStats", () => {
  it.each([
    { storage: "absent", present: false },
    { storage: "present", present: true },
  ])("omits retired rows when todo storage is $storage", ({ present }) => {
    const { worktree, repo, global } = databases();
    worktree.exec("INSERT INTO content VALUES ('hello world'), ('four'); INSERT INTO runs VALUES (1), (2); INSERT INTO sessions VALUES (1)");
    repo.exec("INSERT INTO memory VALUES (1), (2), (3)");
    global.exec("INSERT INTO model_stats VALUES ('copilot/fast', 100, 1, 500), ('copilot/fast', 300, 0, 700)");
    if (present) worktree.exec("CREATE TABLE todos (id INTEGER); INSERT INTO todos VALUES (1), (2)");

    const { summary, queries } = collect(worktree, repo, global);
    expect(queries.join("\n")).not.toMatch(/\btodos\b/i);
    expect(summary.rowCounts).toEqual({ content: 2, memory: 3, runs: 2, sessions: 1 });
    expect(summary.tokenSavings).toEqual({ indexedChunks: 2, estTokensSaved: 4 });
    expect(summary.models).toEqual([{ model: "copilot/fast", calls: 2, okRate: 0.5, avgMs: 200, tokens: 1200 }]);
  });

  it("reports zero for the remaining empty tables", () => {
    const { worktree, repo, global } = databases();
    const { summary, queries } = collect(worktree, repo, global);
    expect(queries.join("\n")).not.toMatch(/\btodos\b/i);
    expect(summary.rowCounts).toEqual({ content: 0, memory: 0, runs: 0, sessions: 0 });
    expect(summary.tokenSavings).toEqual({ indexedChunks: 0, estTokensSaved: 0 });
    expect(summary.models).toEqual([]);
  });
});
