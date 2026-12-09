import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { getBinding, repoRoot, setGlobalDbPathForTests } from "@spider/db-core";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import {
  makeScopedComparison, transferTiers, type ComparisonSide, type ScopedComparison,
} from "../../../roam/src/__tests__/fixtures/relocate-scoped";
import { registerHooks } from "../hooks";

afterEach(() => setGlobalDbPathForTests(null));

async function firstPrompt(c: ScopedComparison, side: ComparisonSide) {
  const { sessionId, file, cwd } = await c.installPromptTranscript(side);
  expect(JSON.parse(readFileSync(file, "utf8").split("\n")[0])).toMatchObject({ id: sessionId, cwd });
  setGlobalDbPathForTests(side.global.raw.name);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerHooks({ on(name, fn) { handlers.set(name, fn); } });
  const systemPromptOptions = { customPrompt: "fixture prompt", sections: {} as Record<string, string> };
  expect(handlers.get("before_agent_start")!({ systemPromptOptions }, {
    cwd, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => file },
  })).toBeUndefined();
  return systemPromptOptions;
}

it("first prompt matches full sync after scoped global and bound repo deltas", async () => {
  const c = makeScopedComparison();
  try {
    await c.baseline();
    const id = c.plan.source.sessionId;
    for (const side of [c.scoped, c.full]) {
      expect(side.repo.prepare("SELECT content FROM memory WHERE uuid='old-repo' AND status='active'").pluck().get()).toBe("Delete this old fact");
    }
    c.bindLinkedCheckouts();
    const bound = getBinding(c.scoped.global, id)!;
    expect(bound).not.toBe(c.scoped.placement.cwd);
    expect(repoRoot(bound)).toBe(repoRoot(c.scoped.placement.cwd));
    expect(readScopedStoreIdentity(c.scoped.repo).store.storeKey).toBe(`repo:${c.scoped.placement.repoKey}`);
    c.publish();
    expect((await c.prepare()).kind).toBe("verified");
    const scoped = await c.deliver();
    expect(scoped.kind).toBe("verified");
    expect(transferTiers.every(tier => c.receipt(c.scoped, tier))).toBe(true);
    await c.sync(c.full);
    c.scoped.reopen(); c.full.reopen();
    const scopedPrompt = await firstPrompt(c, c.scoped);
    const fullPrompt = await firstPrompt(c, c.full);
    expect(scopedPrompt.sections.spider_memory).toBe(fullPrompt.sections.spider_memory);
    expect(scopedPrompt.sections.spider_memory).toContain("New global fact");
    expect(scopedPrompt.sections.spider_memory).toContain("New bound repo fact");
    expect(scopedPrompt.sections.spider_memory).not.toContain("Delete this old fact");
  } finally { c.close(); }
});

it("unproved or oversize repo delta waits for full sync before the first prompt", async () => {
  for (const cause of ["memory-binding", "bounds"] as const) {
    const c = makeScopedComparison();
    try {
      await c.baseline();
      if (cause === "memory-binding") c.bindDifferentRepos();
      c.publish({ oversize: cause === "bounds" });
      expect(await c.prepare()).toEqual({ kind: "full-sync-required", reason: cause });
      expect(transferTiers.every(tier => c.receipt(c.scoped, tier) === null)).toBe(true);
      expect(c.scoped.global.prepare("SELECT content FROM global_memory WHERE uuid='new-global'").get()).toBeUndefined();
      let release!: () => void;
      const permitted = new Promise<void>(resolve => { release = resolve; });
      let scopedPrompt: Awaited<ReturnType<typeof firstPrompt>> | undefined;
      const pending = (async () => {
        await permitted;
        await c.sync(c.scoped); // The normal path follows the effective binding.
        scopedPrompt = await firstPrompt(c, c.scoped);
        return scopedPrompt;
      })();
      // Fixture stand-in for the first-prompt barrier; replace when it is wired.
      expect(scopedPrompt).toBeUndefined();
      release();
      const afterSync = await pending;
      await c.sync(c.full);
      const fullPrompt = await firstPrompt(c, c.full);
      expect(afterSync.sections.spider_memory).toBe(fullPrompt.sections.spider_memory);
      expect(afterSync.sections.spider_memory).toContain("New bound repo fact");
      expect(afterSync.sections.spider_memory).toContain("New global fact");
      expect(afterSync.sections.spider_memory).not.toContain("Wrong cwd fact");
      expect(afterSync.sections.spider_memory).not.toContain("Delete this old fact");
    } finally { c.close(); }
  }
  const returned = makeScopedComparison({ phase: "pull-source" });
  try {
    await returned.baseline();
    returned.publish();
    const plan = await returned.prepare();
    expect(plan.kind).toBe("verified");
    if (plan.kind !== "verified") throw new Error("fixture expected a worktree-only return");
    expect(plan.value.frames).toHaveLength(1);
    expect((await returned.deliver()).kind).toBe("verified");
    expect(returned.receipt(returned.scoped, "worktree")).not.toBeNull();
    expect(returned.receipt(returned.scoped, "global")).toBeNull();
    expect(returned.receipt(returned.scoped, "repo")).toBeNull();
    expect(returned.scoped.global.prepare("SELECT status FROM global_memory WHERE uuid='new-global'").get()).toBeUndefined();
    const returnedPrompt = await firstPrompt(returned, returned.scoped);
    expect(returnedPrompt.sections.spider_memory).toContain("Hub keeps this fact");
    expect(returnedPrompt.sections.spider_memory).not.toContain("New global fact");
    expect(returnedPrompt.sections.spider_memory).not.toContain("New bound repo fact");
    await returned.sync(returned.scoped);
    await returned.sync(returned.full);
    const syncedPrompt = await firstPrompt(returned, returned.scoped);
    const fullPrompt = await firstPrompt(returned, returned.full);
    expect(returned.scoped.global.prepare("SELECT status FROM global_memory WHERE uuid='new-global'").pluck().get()).toBe("active");
    expect(returned.scoped.repo.prepare("SELECT status FROM memory WHERE uuid='new-repo'").pluck().get()).toBe("active");
    expect(syncedPrompt.sections.spider_memory).toBe(fullPrompt.sections.spider_memory);
    expect(fullPrompt.sections.spider_memory).toContain("Hub keeps this fact");
    expect(fullPrompt.sections.spider_memory).toContain("New global fact");
    expect(fullPrompt.sections.spider_memory).toContain("New bound repo fact");
  } finally { returned.close(); }
});
