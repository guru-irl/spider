import type { AgentSnapshot, AgentStatus } from "./types";

const PRIORITY: Record<AgentStatus, number> = {
  running: 0, waiting: 1, queued: 2, paused: 3, failed: 4, cancelled: 4, done: 5,
};

export function orderFooterAgents(agents: AgentSnapshot[]): AgentSnapshot[] {
  return [...agents].sort((x, y) => {
    const p = PRIORITY[x.status] - PRIORITY[y.status];
    if (p !== 0) return p;
    return (y.endedAt ?? y.startedAt ?? 0) - (x.endedAt ?? x.startedAt ?? 0);
  });
}
