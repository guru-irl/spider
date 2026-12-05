import { finalSkillBody, newSkillReview } from "./helpers/skill.js";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OrganismWorker } from "../worker.js";
import { ORGANISM_DEFAULTS } from "../config.js";
import { CURATOR_DEFAULTS } from "../curator.js";
import { SkillStore } from "../skill-usage.js";
import { buildLearningGraph } from "../learning-graph.js";
import { listPending, addMemory } from "@spider/memory";
import { openDbAt, paths } from "@spider/db-core";
import type { Db } from "@spider/db-core";
import type { WorkerDeps } from "../worker.js";
import type { DigestModel } from "../types.js";

const DAY = 86_400_000;

// Only consolidation's system prompt contains "summary". Every other pass gets
// the memory/todo/skill branch. See task-15 brief for the exact shape.
const fakeModel: DigestModel = {
  complete: async (system) =>
    system.includes("selfName")
      ? JSON.stringify({ summary: "shipped auth", selfName: "auth-refactor" })
      : JSON.stringify({
          memory: [
            { category: "insight", content: "prefers small PRs", scope: "repo", justification: "Durable repo-specific practice useful to future agents.", evidence: "packages/organism/src/passes/learning.ts:1" },
            { category: "convention", content: "uses PKCE for auth", scope: "repo", justification: "Durable repo-specific practice useful to future agents.", evidence: "packages/organism/src/passes/learning.ts:1" },
          ],
          todos: [{ text: "Add a regression case for the callback to catch missing state." },
            { text: "Add a regression case for the callback to catch missing state." }],
          skills: [{ name: "auth-flow", category: "security", body: finalSkillBody("auth-flow", "Use PKCE.") }],
        }),
};

function fixture() {
  let root: string | undefined;
  const close: Array<() => void> = [];
  onTestFinished(() => {
    for (const done of close.reverse()) done();
    if (root) rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  root = mkdtempSync(join(paths.scratch("worktree", process.cwd()), "organism-smoke-"));
  const db = openDbAt(join(root, "worktree.db"), "worktree");
  close.push(() => db.close());
  const repoDb = openDbAt(join(root, "repo.db"), "repo");
  close.push(() => repoDb.close());
  const globalDb = openDbAt(join(root, "global.db"), "global");
  close.push(() => globalDb.close());
  return { root, db, repoDb, globalDb };
}

/** Seed one session's activity: run, run_event, tracked event, completed todo. */
function seedSession(db: Db, sessionId: string): void {
  db.prepare(`INSERT INTO sessions (id, reason, started_at) VALUES (?, 'shutdown', 1)`).run(sessionId);
  db.prepare(`INSERT INTO runs (id, session_id, agent, status) VALUES (?, ?, 'worker', 'done')`).run(
    `r-${sessionId}`,
    sessionId
  );
  db.prepare(
    `INSERT INTO run_events (run_id, session_id, ts, type, summary) VALUES (?, ?, 2, 'tool_result', 'ran the auth refactor')`
  ).run(`r-${sessionId}`, sessionId);
  db.prepare(
    `INSERT INTO events (session_id, ts, phase, tool, description) VALUES (?, 3, 'after', 'exec', 'applied PKCE auth flow')`
  ).run(sessionId);
  db.prepare(
    `INSERT INTO todos (session_id, seq, text, done, created_at) VALUES (?, 1, 'wire up PKCE', 1, 4)`
  ).run(sessionId);
}

function writeTranscript(root: string, sessionId: string): string {
  const path = join(root, `transcript-${sessionId}.jsonl`);
  const lines = [
    { role: "user", content: "the auth flow should use PKCE, please keep PRs small" },
    { role: "assistant", content: "understood — refactoring auth to PKCE now" },
    { role: "user", content: "great, ship it" },
  ];
  writeFileSync(`${path}.new`, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  renameSync(`${path}.new`, path);
  return path;
}

function makeWorker(ctx: ReturnType<typeof fixture>, overrides?: Partial<WorkerDeps>): OrganismWorker {
  return new OrganismWorker({
    db: ctx.repoDb,
    worktreeDb: ctx.db,
    globalDb: ctx.globalDb,
    project: { projectKey: "k", realPath: process.cwd(), dbPath: "x" } as never,
    getEmbedder: async () => null,
    makeModel: () => fakeModel,
    skillReview: newSkillReview,
    todoReview: { reviewer: async () => ({ verdict: "add", reason: "New follow-up" }) },
    org: ORGANISM_DEFAULTS,
    curator: CURATOR_DEFAULTS,
    ...overrides,
  });
}

describe("Phase-6 integration smoke", () => {
  it("(A) drains a session into staged memory + skills and self-names the session", async () => {
    const ctx = fixture();
    seedSession(ctx.db, "s1");
    const transcriptPath = writeTranscript(ctx.root, "s1");

    const w = makeWorker(ctx);
    const summary = await w.runDrain("s1", "shutdown", { transcriptPath });

    // Staged memory is visible AND fully accounted for by the summary.
    expect(listPending(ctx.repoDb, "repo").length).toBeGreaterThan(0);
    expect(listPending(ctx.repoDb, "repo").length).toBe(summary.memoryStaged);

    // The learning pass staged at least one skill candidate.
    expect(ctx.repoDb.prepare("SELECT count(*) n FROM skill_review_queue").get()).toEqual({ n: 1 });

    expect(summary.todosAdded).toBe(1);
    expect(ctx.db.prepare("SELECT text FROM todos WHERE session_id='s1' AND done=0").all()).toEqual([
      { text: "Add a regression case for the callback to catch missing state." },
    ]);

    // Consolidation self-named the session.
    const row = ctx.db.prepare("SELECT name FROM sessions WHERE id = 's1'").get() as { name: string };
    expect(row.name).toBe("auth-refactor");
  });

  it("(B) enforces the per-drain auto-write budget (caps writes, counts drops)", async () => {
    const ctx = fixture();
    seedSession(ctx.db, "s2");
    const transcriptPath = writeTranscript(ctx.root, "s2");

    const w = makeWorker(ctx, { org: { ...ORGANISM_DEFAULTS, autoWriteBudget: 2 } });
    const capped = await w.runDrain("s2", "shutdown", { transcriptPath });

    expect(capped.memoryStaged + capped.skillsStaged).toBeLessThanOrEqual(2);
    expect(capped.dropped).toBeGreaterThan(0);
    expect(capped.todoReviewDropped).toBeUndefined();
    expect(capped.todosAdded).toBe(1);
  });

  it("(C) curator decays idle skills, never touching pinned/protected", async () => {
    const ctx = fixture();
    const now = Date.now();
    ctx.repoDb
      .prepare(`INSERT INTO skills (name, source, use_count, last_used_at, created_at) VALUES ('fresh40','auto',1,?,?)`)
      .run(now - 40 * DAY, now - 40 * DAY);
    ctx.repoDb
      .prepare(`INSERT INTO skills (name, source, use_count, last_used_at, created_at) VALUES ('old100','auto',1,?,?)`)
      .run(now - 100 * DAY, now - 100 * DAY);
    ctx.repoDb
      .prepare(
        `INSERT INTO skills (name, source, pinned, protected, use_count, last_used_at, created_at) VALUES ('pinnedOld','auto',1,0,1,?,?)`
      )
      .run(now - 200 * DAY, now - 200 * DAY);
    ctx.repoDb
      .prepare(
        `INSERT INTO skills (name, source, pinned, protected, use_count, last_used_at, created_at) VALUES ('builtin','user',0,1,1,?,?)`
      )
      .run(now - 200 * DAY, now - 200 * DAY);

    const w = makeWorker(ctx);
    const decay = await w.runCurate(now, { force: true });

    expect(decay.toStale).toContain("fresh40");
    expect(decay.toArchived).toContain("old100");
    expect(decay.skipped).toEqual(expect.arrayContaining(["pinnedOld", "builtin"]));

    const store = new SkillStore(ctx.repoDb);
    expect(store.get("pinnedOld")!.state).toBe("active");
    expect(store.get("builtin")!.state).toBe("active");
  });

  it("(D) builds and persists the learning graph as insights rows", () => {
    const ctx = fixture();
    const store = new SkillStore(ctx.repoDb);
    if (store.get("auth-flow") === undefined) store.upsert({ name: "auth-flow", category: "security" });
    addMemory(ctx.repoDb, "repo", { category: "convention", content: "the auth flow uses PKCE" });

    const g = buildLearningGraph(ctx.repoDb, ctx.repoDb, { persist: true });
    expect(g.nodes.length).toBeGreaterThan(0);

    const rows = ctx.repoDb
      .prepare("SELECT COUNT(*) c FROM insights WHERE kind IN ('node','edge')")
      .get() as { c: number };
    expect(rows.c).toBeGreaterThan(0);
  });

  it("(E) uses a scratch path under spider dir — never /tmp", () => {
    const ctx = fixture();
    const scratch = paths.scratch("worktree", process.cwd());
    expect(scratch).not.toContain("/tmp");
    // Test-owned worktree scratch stays under .spider/scratch, not .git/spider.
    expect(scratch).toContain("spider");

    const transcriptPath = writeTranscript(ctx.root, "s-scratch");
    expect(transcriptPath).not.toContain("/tmp");
    expect(transcriptPath.startsWith(scratch)).toBe(true);
  });
});
