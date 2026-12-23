import type { AgentSnapshot, RunEvent, RunRow, RunSource, RunCostFormatter } from "./types";
import { isAgentActive } from "./types";

const RETENTION_MS = 10_000;

export function projectRow(row: RunRow): AgentSnapshot {
  return {
    runId: row.id,
    parentRunId: row.parent_run_id ?? undefined,
    name: row.name ?? row.role ?? row.agent,
    agent: row.agent,
    role: row.role ?? undefined,
    status: row.status,
    phase: row.phase ?? undefined,
    model: row.model ?? undefined,
    thinking: row.thinking ?? undefined,
    task: row.task ?? undefined,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    stepCount: row.step_count ?? 0,
    tokenCount: row.token_count ?? 0,
    cost: row.cost ?? 0,
    usageCosts: row.usageCosts,
    costText: row.costText,
    compactionCount: row.compactionCount,
  };
}

type Listener = () => void;

export class AgentStore {
  private agents = new Map<string, AgentSnapshot>();
  private listeners = new Set<Listener>();
  private off?: () => void;
  private now: () => number;

  constructor(private src: RunSource, now: () => number = Date.now, private formatRunCost?: RunCostFormatter) { this.now = now; }

  start(): void {
    for (const row of this.src.listActive()) this.agents.set(row.id, projectRow(row));
    this.off = this.src.subscribe((e) => this.ingest(e));
  }

  stop(): void { this.off?.(); this.off = undefined; }

  onChange(fn: Listener): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  snapshot(): AgentSnapshot[] {
    this.expireFinished();
    return [...this.agents.values()];
  }

  /** Look up one run even if it has been evicted from the live snapshot (reads the row).
   *  The run view can read a finished run after it leaves the table. */
  getById(id: string): AgentSnapshot | undefined {
    const cached = this.agents.get(id);
    const row = cached ? undefined : this.src.getRun(id);
    const snap = cached ?? (row ? projectRow(row) : undefined);
    return snap && this.formatRunCost && snap.usageCosts
      ? { ...snap, costText: this.formatRunCost(snap.usageCosts) } : snap;
  }

  hasActive(): boolean {
    for (const agent of this.agents.values()) if (isAgentActive(agent.status)) return true;
    return false;
  }

  private ingest(e: RunEvent): void {
    const id = e.runId;
    if (id) {
      const row = this.src.getRun(id);
      if (row) this.agents.set(id, projectRow(row));
    }
    this.emit();
  }

  /** Drop expired rows and tell a live view whether it needs to repaint. */
  expireFinished(): boolean {
    const before = this.agents.size;
    const cutoff = this.now() - RETENTION_MS;
    for (const [id, a] of this.agents) {
      if (!isAgentActive(a.status) && a.endedAt !== undefined && a.endedAt < cutoff) this.agents.delete(id);
    }
    return this.agents.size !== before;
  }

  private emit(): void { for (const fn of this.listeners) { try { fn(); } catch { /* isolate */ } } }
}
