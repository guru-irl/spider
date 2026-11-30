// packages/host/src/agents/actions.ts
import type { AgentActions } from "@spider/ui";
import { steerOwnedRun, type OwnedSteerContext } from "@spider/subagents";

// `interrupt` and `resume` still have no per-run control surface.
export function createAgentActions(
  _pi: unknown,
  ctx: {
    ui: { notify(t: string, level: "info" | "error"): void };
    dispatch?: (action: string, args: Record<string, unknown>) => Promise<unknown>;
    steer: OwnedSteerContext;
  },
) {
  const unavailable = (command: string) => {
    try {
      ctx.ui.notify(`agent ${command} unavailable`, "error");
    } catch { /* toast is best-effort; never throw from an interaction key */ }
  };
  return {
    message: async (runId, text) => (await steerOwnedRun(runId, text, ctx.steer)).details,
    interrupt: () => unavailable("interrupt"),
    resume: () => unavailable("resume"),
    follow: () => { /* UI-local pin; no runtime call */ },
    kill: async (runId: string) => {
      if (!ctx.dispatch) throw new Error("kill unavailable");
      const result = await ctx.dispatch("kill", { id: runId });
      if (!result || typeof result !== "object") return;
      const response = result as { error?: unknown; isError?: unknown; content?: unknown; details?: { error?: unknown } };
      if (typeof response.error === "string" && response.error) throw new Error(response.error);
      if (response.isError === true) {
        const message = typeof response.content === "string" && response.content ? response.content
          : typeof response.details?.error === "string" && response.details.error ? response.details.error : "kill failed";
        throw new Error(message);
      }
    },
  } satisfies AgentActions;
}
