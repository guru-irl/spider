import type { RunLedgerTarget } from "./schemas";
import { checkedLaunch, type CheckedLaunch } from "./worker-policy";
import type { Runner, RunOpts } from "./runner";
import type { RunRow } from "./run-store";

export async function runParallel(
  runner: Runner,
  tasks: Array<CheckedLaunch & { agent: string; task: string; ledger?: RunLedgerTarget; name?: string; count?: number; model?: string; thinking?: string; context?: "fresh" | "fork" }>,
  opts: { concurrency?: number; context: "fresh" | "fork"; skill?: string; async?: boolean }
): Promise<RunRow[]> {
  const expanded: RunOpts[] = [];
  for (const t of tasks) {
    for (let c = 0; c < (t.count ?? 1); c++) {
      const childIndex = expanded.length;
      expanded.push({
        binding: t.ledger && { stageId: `parallel-${childIndex}`, target: t.ledger },
        agent: t.agent, task: t.task, name: t.name, model: t.model, thinking: t.thinking,
        ...checkedLaunch(t), skill: opts.skill, context: t.context ?? opts.context, childIndex,
      });
    }
  }
  // Async: spawn every subagent in the background and return the running rows (with ids)
  // immediately — the caller (main agent) gets its run ids without blocking.
  if (opts.async) {
    return expanded.map((e) => runner.runAsync(e));
  }
  const limit = Math.max(1, opts.concurrency ?? 4);
  const results: RunRow[] = new Array(expanded.length);
  let next = 0;
  async function worker() {
    while (next < expanded.length) {
      const i = next++;
      results[i] = await runner.runForeground(expanded[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, expanded.length) }, () => worker()));
  return results;
}
