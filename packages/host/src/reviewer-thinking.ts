import { appendPrivateWorktreeLog, assertTestConfigPath, type ThinkingResolution } from "@spider/db-core";

/** Effective thinking is diagnostic metadata, never part of the reviewer's verdict. */
export function reviewerThinkingDiagnostic(cwd: string, reviewer: "memory" | "skill", model: string): (info: ThinkingResolution) => void {
  return info => {
    if (!info.notice) return;
    const line = JSON.stringify({ ts: Date.now(), reviewer, model, ...info }) + "\n";
    appendPrivateWorktreeLog(cwd, "reviewer-thinking.jsonl", line, assertTestConfigPath);
  };
}
