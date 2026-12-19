import { listPending } from "@spider/memory";
import { expect, it, onTestFinished, vi } from "vitest";
import { applyDigest } from "../apply.js";
import { parseCandidates } from "../aux-model.js";
import { drainSession } from "../drain.js";
import { DrainRetryStore } from "../drain-retry.js";
import { SkillStore } from "../skill-usage.js";
import { skillReviewQueueStatus } from "../skill-review-queue.js";
import { finalSkillBody } from "./helpers/skill.js";
import { makeOrgDb } from "./helpers/tmpdb.js";

it("keeps memory and skill learning from an old result without writing work", async () => {
  const { db, repoDb, cleanup } = makeOrgDb();
  onTestFinished(cleanup);
  const reviewer = vi.fn(async () => ({ verdict: "add", reason: "New follow-up" }));
  const deps = {
    db: repoDb, globalDb: repoDb, worktreeDb: db, scope: "repo" as const, sessionId: "s",
    skills: new SkillStore(repoDb), skillReview: { reviewer: async () => "" }, todoReview: { reviewer },
  };
  const legacy = {
    memory: [{ category: "convention" as const, content: "Use stable keys for retries", scope: "repo" as const,
      justification: "Durable project convention useful to future agents.", evidence: "src/retry.ts:12" }],
    skills: [{ name: "trace-writers", body: finalSkillBody("trace-writers") }],
    todos: [{ text: "Check the manifest for missing files" }],
  };
  const changes = () => db.prepare("SELECT total_changes() AS count").get();
  const before = changes();
  await applyDigest(deps, legacy, { max: 2, used: 0 });
  expect(listPending(repoDb, "repo")).toHaveLength(1);
  expect(skillReviewQueueStatus(repoDb).pending).toBe(1);
  expect(changes()).toEqual(before);
  expect(reviewer).not.toHaveBeenCalled();
  expect(parseCandidates(JSON.stringify(legacy), { strict: true })).not.toHaveProperty("todos");
});

it("requests only bounded completed evidence for the draining session", () => {
  const { db, cleanup } = makeOrgDb();
  onTestFinished(cleanup);
  const readCompletedWork = vi.fn(() => Array.from({ length: 6 }, () => "\u0001".repeat(300)));
  const input = drainSession(db, "s", "shutdown", { readCompletedWork });
  expect(readCompletedWork).toHaveBeenCalledWith("s", 5);
  expect(input.completedWork).toHaveLength(5);
  expect(Buffer.byteLength(JSON.stringify(input.completedWork))).toBeLessThanOrEqual(8192);
});

it("retries old snapshots without carrying work suggestions into the next retry", () => {
  const { db, cleanup } = makeOrgDb();
  onTestFinished(cleanup);
  const store = new DrainRetryStore(db);
  const bundle = { ...drainSession(db, "s", "shutdown"), todos: [{ text: "old suggestion", done: false }] };
  Reflect.deleteProperty(bundle, "completedWork");
  db.prepare("INSERT INTO organism_deferred_drain VALUES (?, ?, ?)").run("s", JSON.stringify([
    { bundle, passes: ["runMemoryTodo", "learning"] },
  ]), Date.now());
  const pending = store.next()!;
  expect(pending.passes).toEqual(["runMemory", "learning"]);
  expect(pending.bundle.completedWork).toEqual([]);
  store.failure(pending.bundle, pending.passes, "learning", "offline", true);
  const row = db.prepare("SELECT snapshots FROM organism_deferred_drain").get() as { snapshots: string };
  expect(JSON.parse(row.snapshots)).toHaveLength(1);
  expect(row.snapshots).not.toContain("old suggestion");
});
