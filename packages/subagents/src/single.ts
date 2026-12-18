import { checkedLaunch, type CheckedLaunch } from "./worker-policy";
import type { Runner } from "./runner";
import type { RunRow } from "./run-store";

export function runSingle(
  runner: Runner,
  spec: CheckedLaunch & { agent: string; task?: string; name?: string; model?: string; skill?: string; thinking?: string; context: "fresh" | "fork"; async?: boolean }
): Promise<RunRow> | RunRow {
  const opts = { ...checkedLaunch(spec), agent: spec.agent, task: spec.task ?? "", name: spec.name, model: spec.model, skill: spec.skill, thinking: spec.thinking, context: spec.context };
  return spec.async ? runner.runAsync(opts) : runner.runForeground(opts);
}
