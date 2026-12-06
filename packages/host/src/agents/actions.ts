// packages/host/src/agents/actions.ts
import type { SteerReply } from "@spider/herdr/contracts";
import { isLocalRun } from "@spider/db-core/roam/run-origin";
import { getReplyableChild, steerOwnedRun, type OwnedSteerContext } from "@spider/subagents";

export interface AgentActions {
  message(runId: string, text: string): Promise<SteerReply>;
  kill?(runId: string): Promise<void>;
}

export function createAgentActions(ctx: {
  dispatch?: (action: string, args: Record<string, unknown>) => Promise<unknown>;
  steer: OwnedSteerContext;
}): AgentActions {
  const { dispatch, steer } = ctx;
  return {
    message: async (runId, text) => (await steerOwnedRun(runId, text, steer)).details,
    kill: dispatch && (async (runId: string) => {
      if (steer.isCurrent?.() === false) throw new Error("Session ownership is not available; run /spider roam doctor.");
      const db = steer.db;
      const run = db?.prepare(
        "SELECT status FROM runs WHERE id = ? AND session_id = ? AND status IN ('queued', 'running', 'paused', 'waiting')",
      ).get(runId, steer.sessionId) as { status: string } | undefined;
      if (!db || !run || !isLocalRun(db, runId)) throw new Error("This run is no longer active and owned by this session.");
      if (run.status === "waiting" && !getReplyableChild(steer.sessionId, runId)) throw new Error("The owning session has no live RPC pipe.");
      const result = await dispatch("kill", { id: runId });
      if (!result || typeof result !== "object") return;
      const response = result as { error?: unknown; isError?: unknown; content?: unknown; details?: { error?: unknown } };
      if (typeof response.error === "string" && response.error) throw new Error(response.error);
      if (response.isError === true) {
        const message = typeof response.content === "string" && response.content ? response.content
          : typeof response.details?.error === "string" && response.details.error ? response.details.error : "kill failed";
        throw new Error(message);
      }
    }),
  };
}
