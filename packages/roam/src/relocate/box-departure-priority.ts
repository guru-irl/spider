// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { setPriority } from "node:os";

export type DeparturePriorityIssue = "nice-unavailable" | "ionice-missing" | "ionice-unavailable";

/** A one-shot agent may lower its own priority. The hub and supervisor may not. */
export function lowerBoxDeparturePriority(ionice = "/usr/bin/ionice"): DeparturePriorityIssue | undefined {
  if (process.platform !== "linux") return;
  let niceIssue: DeparturePriorityIssue | undefined;
  let tasks = [String(process.pid)];
  try {
    // Linux sets both priorities per thread. Lower the main thread first so
    // later threads inherit its priority, then include those already started by Node.
    setPriority(19);
    tasks = readdirSync("/proc/self/task");
    for (const task of tasks) if (Number(task) !== process.pid) setPriority(Number(task), 19);
  } catch { niceIssue = "nice-unavailable"; }
  const result = spawnSync(ionice, ["-c3", "-p", ...tasks], { stdio: "ignore", timeout: 2_000 });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "ionice-missing";
  return result.status === 0 ? niceIssue : "ionice-unavailable";
}
