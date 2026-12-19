import type { RunLedgerTarget } from "./schemas";
import { checkedLaunch, type CheckedLaunch } from "./worker-policy";
import type { Runner } from "./runner";
import type { RunRow } from "./run-store";

function interpolate(tmpl: string, vars: { task: string; previous: string }): string {
  return tmpl.replace(/\{task\}/g, vars.task).replace(/\{previous\}/g, vars.previous);
}

export async function runChain(
  runner: Runner,
  steps: Array<CheckedLaunch & { agent?: string; task?: string; ledger?: RunLedgerTarget; name?: string; model?: string; thinking?: string; context?: "fresh" | "fork" }>,
  base: { task: string; context: "fresh" | "fork"; skill?: string },
  onFirstStarted?: (row: RunRow) => void,
  onLaterStarted?: (row: RunRow) => void,
): Promise<RunRow[]> {
  const out: RunRow[] = [];
  let previous = "";
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const tmpl = s.task ?? (i === 0 ? "{task}" : "");
    const task = interpolate(tmpl, { task: base.task, previous });
    const row = await runner.runForeground({
      binding: s.ledger && { stageId: `step-${i + 1}`, target: s.ledger },
      agent: s.agent ?? "worker",
      task,
      name: s.name,
      model: s.model,
      thinking: s.thinking,
      ...checkedLaunch(s),
      skill: base.skill,
      context: s.context ?? base.context,
      phase: `step-${i + 1}`,
      remainingSteps: steps.slice(i + 1).map(step => step.name ?? step.agent ?? "worker"),
      async: true, // Foreground within the chain, but the dispatch tool returns after launch.
    }, i === 0 ? onFirstStarted : onLaterStarted);
    out.push(row);
    if (row.status !== "done") break;
    previous = row.result ?? "";
  }
  return out;
}
