import { expect, it } from "vitest";
import { orderFooterAgents } from "../agents/footer-model";
import type { AgentSnapshot, AgentStatus } from "../agents/types";

function run(runId: string, status: AgentStatus, startedAt: number, endedAt?: number): AgentSnapshot {
  return { runId, name: runId, agent: "worker", status, stepCount: 0, tokenCount: 0, recentActivity: [], startedAt, endedAt };
}

it("sorts active agents before finished agents and shows the most recent of each status first", () => {
  const agents = [
    run("done", "done", 1, 13), run("running-old", "running", 2), run("paused", "paused", 3),
    run("failed", "failed", 7, 9), run("running-new", "running", 4), run("cancelled", "cancelled", 6, 11),
    run("queued", "queued", 8),
  ];
  expect(orderFooterAgents(agents).map(row => row.runId)).toEqual([
    "running-new", "running-old", "queued", "paused", "cancelled", "failed", "done",
  ]);
});

it("orders waiting after running and before queued", () => {
  const agents = [run("queued", "queued", 3), run("running", "running", 1), run("waiting", "waiting", 2)];
  expect(orderFooterAgents(agents).map(row => row.runId)).toEqual(["running", "waiting", "queued"]);
});
