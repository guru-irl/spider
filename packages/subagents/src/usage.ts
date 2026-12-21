import { appendRunEvent, type Db } from "@spider/db-core";
import type { RunRow } from "./run-store";
import { isLocalRun } from "./roam-origin";

export const CLAIM_USAGE_QUERY = `INSERT INTO run_events (run_id, session_id, ts, type)
        SELECT ?, ?, ?, 'spider_usage_reported'
        WHERE NOT EXISTS (SELECT 1 FROM run_events WHERE run_id=? AND type='spider_usage_reported')`;


/** The pi usage shape, kept local because subagents does not declare a pi-ai dependency. */
export interface UsageLike {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  cacheWrite1h?: number; reasoning?: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}
export interface ModelUsage { provider: string; model: string; usage: UsageLike }
/** Accounting labels, not billing attribution: rolled-up tool usage can span models/providers. */
export const TOOL_USAGE_BUCKET = { provider: "tools", model: "unattributed" } as const;
export function sumUsage(items: readonly UsageLike[]): UsageLike {
  const total: UsageLike = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (const usage of items) {
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) total[key] += usage[key];
    for (const key of ["cacheWrite1h", "reasoning"] as const) if (usage[key] !== undefined) total[key] = (total[key] ?? 0) + usage[key];
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
      const value = usage.cost?.[key];
      if (typeof value === "number" && Number.isFinite(value)) total.cost[key] += value;
    }
  }
  return total;
}

export interface RunUsageSummary {
  usage: ModelUsage[];
  costs: { provider: string; model: string; cost: number; usage: UsageLike; at: number; aggregate: boolean }[];
  compactionCount?: number;
}

/** Count and pricing share one event scan. Missing compaction evidence stays undefined. */
export function runUsageSummary(db: Db, runId: string): RunUsageSummary {
  const grouped = new Map<string, { provider: string; model: string; items: UsageLike[] }>();
  const events = db.prepare("SELECT payload, type, ts FROM run_events WHERE run_id=? AND type IN ('spider_usage','spider_compaction') ORDER BY id").all(runId) as Array<{ payload: string; type: string; ts: number }>;
  const costs: RunUsageSummary["costs"] = [];
  let compactionCount: number | undefined;
  for (const event of events) {
    let record: ModelUsage & { purpose?: string; compactionCount?: number; count?: number; individual?: boolean; priceAt?: number };
    try { record = JSON.parse(event.payload); } catch { continue; }
    if (event.type === "spider_compaction") {
      if (Number.isSafeInteger(record?.count) && record.count! > 0) compactionCount = (compactionCount ?? 0) + record.count!;
      continue;
    }
    if (!record?.provider || !record.model || !record.usage) continue;
    costs.push({ provider: record.provider, model: record.model, cost: record.usage.cost?.total ?? 0, usage: record.usage,
      at: typeof record.priceAt === "number" && Number.isFinite(record.priceAt) ? record.priceAt : event.ts, aggregate: record.individual !== true });
    if (record.purpose === "compaction" && record.compactionCount !== undefined) compactionCount = (compactionCount ?? 0) + record.compactionCount;
    const key = JSON.stringify([record.provider, record.model]);
    let group = grouped.get(key);
    if (!group) { group = { provider: record.provider, model: record.model, items: [] }; grouped.set(key, group); }
    group.items.push(record.usage);
  }
  return { usage: [...grouped.values()].map(({ provider, model, items }) => ({ provider, model, usage: sumUsage(items) })), costs, compactionCount };
}

export function runUsage(db: Db, runId: string): ModelUsage[] {
  return runUsageSummary(db, runId).usage;
}

/** A refused synchronous sink leaves usage retryable, including on an older host. */
export function reportRunUsage(db: Db, run: RunRow, sink: (run: RunRow, usage: ModelUsage[]) => boolean): boolean {
  if (!isLocalRun(db, run.id) || !["done", "failed", "cancelled"].includes(run.status)) return false;
  const refused = Symbol("refused usage sink");
  try {
    if (db.prepare("SELECT 1 FROM run_events WHERE run_id=? AND type='spider_usage_reported'").get(run.id)) return false;
    db.openForWrite?.();
    return db.transaction(() => {
      // Insert before any read or session append to acquire the write lock without a
      // read-to-write upgrade. Refusal/exception rolls the marker back. Session JSONL
      // cannot share this transaction: a crash after append is recovered by the host's
      // durable note/provider/model dedup. Tool-result fallback is at-most-once: its
      // marker commits before pi persists the result, so a crash in that gap can lose it.
      const marked = db.withRetry(() => db.prepare(CLAIM_USAGE_QUERY)
        .run(run.id, run.session_id, Date.now(), run.id).changes);
      if (!marked) return false;
      if (!sink(run, runUsage(db, run.id))) throw refused;
      return true;
    })();
  } catch (error) { if (error === refused) return false; throw error; }
}
export function recordRunUsage(db: Db, runId: string, record: ModelUsage, purpose?: string, compactionCount?: number, aggregate = false, priceAt?: number): void {
  if (!isLocalRun(db, runId)) return;
  db.transaction(() => {
    // Write first so a concurrent child reporter cannot turn a read lock into a failed upgrade.
    const { totalTokens, input, output, cacheRead, cacheWrite } = record.usage;
    const changed = db.prepare("UPDATE runs SET token_count=token_count+? WHERE id=?").run(totalTokens || input + output + cacheRead + cacheWrite, runId).changes;
    if (!changed) return;
    const run = db.prepare("SELECT session_id FROM runs WHERE id=?").get(runId) as { session_id: string };
    appendRunEvent(db, { runId, sessionId: run.session_id, ts: Date.now(), type: "spider_usage",
      payload: { type: "spider_usage", ...record, ...(purpose ? { purpose } : {}), ...(compactionCount === undefined ? {} : { compactionCount }),
        ...(!aggregate && purpose !== "subagent" ? { individual: true } : {}),
        ...(typeof priceAt === "number" && Number.isFinite(priceAt) ? { priceAt } : {}) } });
  })();
}

export function warnUsage(db: Db, run: Pick<RunRow, "id" | "session_id">, error: unknown): void {
  try {
    appendRunEvent(db, { runId: run.id, sessionId: run.session_id, ts: Date.now(), type: "warning",
      summary: `Usage accounting failed: ${String(error)}` });
  } catch { /* a broken DB may also reject the diagnostic */ }
}

/** Optional accounting must never block finalization, notification or adoption. */
export function safelyReportUsage(db: Db, run: RunRow, report?: (run: RunRow) => void): void {
  try { if (isLocalRun(db, run.id)) report?.(run); } catch (error) { warnUsage(db, run, error); }
}
