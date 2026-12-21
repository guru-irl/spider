// packages/host/src/agents/run-source.ts
import { bus, type Db } from "@spider/db-core";
import { formatDuration, type RunEvent, type RunRow, type RunSource, type RunUsageCosts } from "@spider/ui";
import { runUsageSummary, sumUsage } from "@spider/subagents";

const RETENTION_MS = 10_000;

function duration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : formatDuration(ms);
}

export function createRunSource(db: Db, sessionId: string): RunSource & { listNotices(runId: string): string[] } {
  // A dock mounted before the first run switches from an empty snapshot
  // to the real store. Never reuse statements across that switch.
  const statement = (sql: string) => {
    let cached: ReturnType<Db["prepare"]> | undefined;
    return () => {
      if (!cached || cached.database !== db.raw) cached = db.prepare(sql);
      return cached;
    };
  };
  const listStmt = statement(
    `SELECT * FROM runs WHERE session_id = ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY started_at ASC`);
  const getStmt = statement(`SELECT * FROM runs WHERE id = ? AND session_id = ?`);
  const noticesStmt = statement(`SELECT type, tool,
    CASE WHEN type NOT IN ('message', 'tool_result') THEN substr(summary, 1, 2000) END AS summary,
    CASE WHEN type IN ('message', 'tool_result') AND json_valid(payload) THEN json_extract(payload, '$.durationMs') END AS ms
    FROM run_events WHERE run_id = ? AND +session_id = ? AND (
      (type IN ('warning', 'handoff', 'escalation') AND summary IS NOT NULL) OR
      (type IN ('message', 'tool_result') AND CASE WHEN json_valid(payload) THEN
        json_type(payload, '$.durationMs') IN ('integer', 'real') AND json_extract(payload, '$.durationMs') >= 0 END)
    ) ORDER BY id DESC LIMIT 20`);
  const costs = new Map<string, { tokens: number | undefined; cost: number; usageCosts: RunUsageCosts; compactionCount?: number }>();
  const withCost = (row: RunRow): RunRow => {
    let cached = costs.get(row.id);
    if (!cached || cached.tokens !== row.token_count) {
      const summary = runUsageSummary(db, row.id);
      cached = { tokens: row.token_count, cost: sumUsage(summary.usage.map(r => r.usage)).cost.total, usageCosts: summary.costs, compactionCount: summary.compactionCount };
      costs.set(row.id, cached);
    }
    return { ...row, cost: cached.cost, usageCosts: cached.usageCosts, compactionCount: cached.compactionCount };
  };
  return {
    listActive(): RunRow[] {
      return (listStmt().all(sessionId, Date.now() - RETENTION_MS) as RunRow[]).map(withCost);
    },
    getRun(runId: string): RunRow | undefined {
      const row = getStmt().get(runId, sessionId) as RunRow | undefined;
      return row ? withCost(row) : undefined;
    },
    listNotices(runId: string): string[] {
      const rows = noticesStmt().all(runId, sessionId) as { type: string; tool: string | null; summary: string | null; ms: number | null }[];
      return rows.reverse().flatMap(({ type, tool, summary, ms }) => {
        if (ms !== null && Number.isFinite(ms)) return [type === 'message' ? `response time ${duration(ms)}`
          : `tool time ${duration(ms)}${tool ? ` · ${tool}` : ''}`];
        return summary ? [`${type}: ${summary}`] : [];
      });
    },
    subscribe(fn: (e: RunEvent) => void): () => void {
      return bus.on((e) => {
        if (e.sessionId !== sessionId) return;
        // Successful unpriced compactions leave token_count unchanged. Invalidate
        // before the store reads the row, without adding any render-time DB query.
        if (e.runId && (e.type === "spider_usage" || e.type === "spider_compaction")) costs.delete(e.runId);
        fn(e);
      });
    },
  };
}
