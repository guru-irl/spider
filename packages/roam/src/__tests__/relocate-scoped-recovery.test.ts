import { expect, it } from "vitest";
import { readSessionState } from "@spider/db-core/roam/state";
import {
  compareMovedState, homeOf, homeHistory, makeScopedComparison, ordinaryCursor, transferTiers,
  type ComparisonSide, type ComparisonTier,
} from "./fixtures/relocate-scoped";

function todoText(side: ComparisonSide, uuid: string): unknown {
  return side.worktree.prepare("SELECT text FROM todos WHERE uuid = ?").pluck().get(uuid);
}
function head(side: ComparisonSide, tier: ComparisonTier): number {
  return side[tier].prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
}
function historyIds(side: ComparisonSide): string[] {
  return side.worktree.prepare("SELECT change_id FROM roam_changes ORDER BY change_id").pluck().all() as string[];
}

it("normal sync fills the unrelated gap after scoped apply and a lost reply", async () => {
  for (const dropped of [...transferTiers.toReversed(), null]) {
    const c = makeScopedComparison({ oldEvents: 2000 });
    const id = c.plan.source.sessionId;
    try {
      await c.baseline();
      expect(c.scoped.worktree.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(2000);
      c.publish();
      expect((await c.prepare()).kind).toBe("verified");
      // A real normal batch advances this cursor through just the first moved
      // put after the scope was frozen. It leaves the unrelated gap in place.
      const cursors = () => transferTiers.map(tier => ordinaryCursor(c.source, c.scoped, tier));
      if (dropped === null) {
        const [global, worktree, repo] = cursors();
        await c.sync(c.scoped, "worktree", true);
        expect(cursors()).toEqual([global, worktree + 1, repo]);
      }
      const beforeDelivery = cursors();
      const reply = await c.deliver(dropped ? { tier: dropped, boundary: "reply" } : undefined);
      c.scoped.reopen();
      expect(todoText(c.scoped, "unrelated-todo"), `before catch-up, lost ${dropped ?? "no"} reply`).toBeUndefined();
      expect(cursors()).toEqual(beforeDelivery);
      expect(reply.kind).toBe(dropped ? "uncertain" : "verified");
      if (dropped !== "global") {
        expect(todoText(c.scoped, "new-todo")).toBe("moved delta");
        expect(todoText(c.scoped, "old-todo")).toBeUndefined();
      }
      await c.sync(c.full);
      await c.reconcile();
      c.scoped.reopen();
      c.full.reopen();
      expect(todoText(c.scoped, "unrelated-todo"), "ordinary catch-up must fill the gap").toBe("unrelated delta");
      expect(c.scoped.worktree.prepare("SELECT summary FROM run_events WHERE uuid='unrelated-tail'").pluck().get()).toBe("final unrelated event");
      expect(c.scoped.worktree.prepare("SELECT deleted FROM roam_versions WHERE entity = 'todos' AND row_key = 'old-todo'").pluck().get()).toBe(1);
      expect(homeOf(c.scoped.global, id)).toEqual(c.moving);
      expect(homeHistory(c.scoped, id).map(row => row.body)).toEqual([
        { session_id: id, machine_id: c.plan.source.machineId, epoch: 1, move_id: null, updated_at: 10, state: "running", destination: null },
        { session_id: id, machine_id: c.plan.source.machineId, epoch: 2, move_id: c.plan.moveId, updated_at: 20,
          state: "moving", destination: c.plan.destinationPlacement.machineId },
      ]);
      const ids = historyIds(c.scoped);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual(historyIds(c.full));
      const cut = head(c.source, "worktree");
      expect(ordinaryCursor(c.source, c.scoped, "worktree")).toBe(cut);
      expect(c.scoped.worktree.prepare("SELECT through_seq FROM roam_receipts ORDER BY through_seq DESC LIMIT 1").pluck().get()).toBe(cut);
      compareMovedState(c.scoped, c.full, id);
    } finally { c.close(); }
  }
});

it("recovers on either side of every store commit", async () => {
  for (const tier of transferTiers) for (const boundary of ["before", "reply"] as const) {
    const c = makeScopedComparison();
    const id = c.plan.source.sessionId;
    try {
      await c.baseline();
      c.publish();
      expect((await c.prepare()).kind).toBe("verified");
      expect(await c.deliver({ tier, boundary })).toEqual({ kind: "uncertain", reason: "apply" });
      c.scoped.reopen();
      const committed = transferTiers.slice(0, transferTiers.indexOf(tier) + (boundary === "reply" ? 1 : 0));
      expect(transferTiers.filter(key => c.receipt(c.scoped, key) !== null)).toEqual(committed);
      expect(homeOf(c.scoped.global, id)).toEqual(committed.includes("global") ? c.moving : c.plan.source);
      expect(todoText(c.scoped, "new-todo")).toBe(committed.includes("worktree") ? "moved delta" : undefined);
      expect(c.scoped.repo.prepare("SELECT content FROM memory WHERE uuid='new-repo'").pluck().get())
        .toBe(committed.includes("repo") ? "New bound repo fact" : undefined);
      if (committed.length < transferTiers.length) expect(() => c.proveReadBack()).toThrow();
      await c.sync(c.full);
      if (boundary === "before") {
        expect((await c.deliver()).kind).toBe("verified");
        expect(transferTiers.every(key => c.receipt(c.scoped, key))).toBe(true);
      }
      await c.reconcile();
      c.scoped.reopen();
      c.proveReadBack();
      if (boundary === "reply") expect(transferTiers.filter(key => c.receipt(c.scoped, key) !== null)).toEqual(committed);
      expect(todoText(c.scoped, "unrelated-todo")).toBe("unrelated delta");
      compareMovedState(c.scoped, c.full, id);
    } finally { c.close(); }
  }
  const c = makeScopedComparison();
  try {
    await c.baseline(); c.publish();
    expect((await c.prepare()).kind).toBe("verified");
    expect(await c.deliver({ tier: "worktree", boundary: "missing-receipt" })).toEqual({ kind: "uncertain", reason: "read-back" });
    c.scoped.reopen();
    expect(c.receipt(c.scoped, "worktree")).toBeNull();
    expect(todoText(c.scoped, "new-todo")).toBe("moved delta");
    expect((await c.deliver()).kind).toBe("verified");
  } finally { c.close(); }
});

it("late moving publication cannot outrun undo", async () => {
  const c = makeScopedComparison({ phase: "mark-moving" });
  const id = c.plan.source.sessionId;
  try {
    await c.baseline();
    const membership = readSessionState(c.scoped.worktree, id);
    c.publish();
    expect((await c.prepare()).kind).toBe("verified");
    const restored = c.undoAtHub();
    expect(restored).toMatchObject({ state: "running", epoch: 3, machineId: c.plan.source.machineId,
      destination: null, moveId: c.plan.moveId, updatedAt: c.plan.startedAt });
    expect(homeOf(c.scoped.global, id)).toEqual(c.plan.source);
    const late = await c.deliver();
    expect(late.kind).toBe("verified");
    if (late.kind !== "verified") throw new Error("fixture expected to observe a late moving home");
    expect(homeOf(c.scoped.global, id)).toEqual(c.moving);
    expect(readSessionState(c.scoped.worktree, id)).toEqual(membership);
    expect(homeOf(c.source.global, id)).toEqual(restored);
    // Fixture stand-in for the hub check; replace when the production check is wired.
    expect(c.hubAcknowledges(late.value[0])).toBe(false);
    await c.sync(c.scoped);
    await c.sync(c.full);
    c.scoped.reopen();
    expect(homeOf(c.scoped.global, id)).toEqual(restored);
    const history = homeHistory(c.scoped, id);
    expect(history.map(row => row.body?.epoch)).toEqual([1, 2, 3]);
    expect((await c.deliver()).kind).not.toBe("verified");
    expect(homeOf(c.scoped.global, id)).toEqual(restored);
    expect(homeHistory(c.scoped, id)).toEqual(history);
    expect(readSessionState(c.scoped.worktree, id)).toEqual(membership);
    compareMovedState(c.scoped, c.full, id);
  } finally { c.close(); }
});
