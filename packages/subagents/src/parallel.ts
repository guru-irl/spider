import type { RunLedgerTarget } from "./schemas";
import { checkedLaunch, type CheckedLaunch } from "./worker-policy";
import type { Runner, RunOpts } from "./runner";
import type { RunRow } from "./run-store";

export async function runParallel(
  runner: Runner,
  tasks: Array<CheckedLaunch & { agent: string; task: string; ledger?: RunLedgerTarget; name?: string; count?: number; model?: string; thinking?: string; context?: "fresh" | "fork" }>,
  opts: { context: "fresh" | "fork"; skill?: string }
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
  return expanded.map((e) => runner.runAsync(e));
}
