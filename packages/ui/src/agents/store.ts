import type { AgentSnapshot, HandoffEdge, RunEvent, RunRow, RunSource, RunCostFormatter, StoredRunEvent } from "./types";
import { isAgentActive } from "./types";

const RETENTION_MS = 10_000;
const TAIL_CAP = 20;
const MAX_HANDOFFS = 64;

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
    recentActivity: [],
    recentActivityErrors: [],
  };
}

export function applyEvent(snap: AgentSnapshot, e: RunEvent): AgentSnapshot {
  const next = { ...snap, recentActivity: [...snap.recentActivity], recentActivityErrors: snap.recentActivity.map((_, i) => snap.recentActivityErrors?.[i]) };
  let feedLine: string | undefined;
  const isError = e.type === "tool_result" ? (e.payload as { isError?: unknown } | undefined)?.isError === true : undefined;
  if (e.type === "tool_intent") {
    next.activityTool = e.tool ?? next.activityTool;
    feedLine = e.summary ?? e.tool;
    if (feedLine) next.activity = feedLine;
  } else if ((e.type === "tool_result" || e.type === "log") && e.summary) {
    feedLine = e.summary;
    next.activity = e.summary;
  }
  // NOTE: status/handoff events deliberately do NOT feed the activity tail. They
  // carry the run *name* as their summary, which previously flooded recentActivity
  // (and the footer's activity column) with the agent name repeated over and over.
  if (feedLine) {
    next.activityIsError = isError;
    next.recentActivity.push(feedLine);
    next.recentActivityErrors.push(isError);
    if (next.recentActivity.length > TAIL_CAP) { next.recentActivity.shift(); next.recentActivityErrors.shift(); }
  }
  return next;
}

type Listener = () => void;

export class AgentStore {
  private agents = new Map<string, AgentSnapshot>();
  private pins = new Set<string>();
  private handoffs: HandoffEdge[] = [];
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
    // Pinned agents float to the top in lists that use snapshot order.
    const all = [...this.agents.values()];
    return all.sort((a, b) => (this.pins.has(b.runId) ? 1 : 0) - (this.pins.has(a.runId) ? 1 : 0));
  }

  /** Pin state is session-lived (survives grid close/reopen) and exempts a run from
   *  retention eviction, so a pinned agent stays in the session's lists after it finishes. */
  togglePin(id: string): boolean { if (this.pins.has(id)) { this.pins.delete(id); this.emit(); return false; } this.pins.add(id); this.emit(); return true; }
  isPinned(id: string): boolean { return this.pins.has(id); }
  pinnedIds(): string[] { return [...this.pins]; }

  /** Look up one run even if it has been evicted from the live snapshot (reads the row).
   *  The detail view uses this so drilling into a just-finished run isn't a blank screen. */
  getById(id: string): AgentSnapshot | undefined {
    const cached = this.agents.get(id);
    const row = cached ? undefined : this.src.getRun(id);
    const snap = cached ?? (row ? projectRow(row) : undefined);
    return snap && this.formatRunCost && snap.usageCosts
      ? { ...snap, costText: this.formatRunCost(snap.usageCosts) } : snap;
  }

  edges(): HandoffEdge[] { return this.handoffs; }

  /** Full chronological event log for one run (assistant text + tool calls/results). */
  events(runId: string): StoredRunEvent[] { return this.src.listEvents?.(runId) ?? []; }

  hasActive(): boolean {
    for (const agent of this.agents.values()) if (isAgentActive(agent.status)) return true;
    return false;
  }

  private ingest(e: RunEvent): void {
    if (e.type === "handoff" && e.payload && typeof e.payload === "object") {
      const p = e.payload as { from?: string; to?: string; phase?: string };
      if (p.from && p.to) {
        this.handoffs.push({ from: p.from, to: p.to, phase: p.phase, ts: e.ts });
        // Cap to the last MAX_HANDOFFS to prevent unbounded growth
        if (this.handoffs.length > MAX_HANDOFFS) {
          this.handoffs.shift();
        }
      }
    }
    const id = e.runId;
    if (id) {
      const existing = this.agents.get(id);
      const row = this.src.getRun(id);
      if (row) {
        // Fold the event even on first sight (when existing is undefined)
        const merged = applyEvent(existing ?? projectRow(row), e);
        const base = projectRow(row);
        base.activity = merged.activity ?? base.activity;
        base.activityTool = merged.activityTool ?? base.activityTool;
        base.activityIsError = merged.activityIsError;
        base.recentActivity = merged.recentActivity;
        base.recentActivityErrors = merged.recentActivityErrors;
        this.agents.set(id, base);
      } else if (existing) {
        // Row deleted but we have a cached snapshot; apply event to it
        const merged = applyEvent(existing, e);
        this.agents.set(id, merged);
      }
    }
    this.emit();
  }

  /** Drop expired rows and tell a live view whether it needs to repaint. */
  expireFinished(): boolean {
    const before = this.agents.size;
    const cutoff = this.now() - RETENTION_MS;
    for (const [id, a] of this.agents) {
      if (this.pins.has(id)) continue; // pinned runs are never evicted
      if (!isAgentActive(a.status) && a.endedAt !== undefined && a.endedAt < cutoff) this.agents.delete(id);
    }
    return this.agents.size !== before;
  }

  private emit(): void { for (const fn of this.listeners) { try { fn(); } catch { /* isolate */ } } }
}
