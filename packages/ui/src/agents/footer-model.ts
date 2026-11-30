import type { AgentSnapshot, AgentStatus } from "./types";

const PRIORITY: Record<AgentStatus, number> = {
  running: 0, queued: 1, paused: 2, failed: 3, cancelled: 3, done: 4,
};

export function orderFooterAgents(agents: AgentSnapshot[]): AgentSnapshot[] {
  return [...agents].sort((x, y) => {
    const p = PRIORITY[x.status] - PRIORITY[y.status];
    if (p !== 0) return p;
    return (y.endedAt ?? y.startedAt ?? 0) - (x.endedAt ?? x.startedAt ?? 0);
  });
}
