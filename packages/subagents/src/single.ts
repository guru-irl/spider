import type { RunLedgerTarget } from "./schemas";
import type { Runner, RunOpts } from "./runner";
import type { RunRow } from "./run-store";

export function runSingle(
  runner: Runner,
  spec: { agent: string; task?: string; ledger?: RunLedgerTarget; name?: string; model?: string; skill?: string; thinking?: string; context: "fresh" | "fork"; async?: boolean }
): Promise<RunRow> | RunRow {
  const opts: RunOpts = {
    binding: spec.ledger && { stageId: "single", target: spec.ledger },
    agent: spec.agent, task: spec.task ?? "", name: spec.name, model: spec.model, skill: spec.skill, thinking: spec.thinking, context: spec.context,
  };
  return spec.async ? runner.runAsync(opts) : runner.runForeground(opts);
}
