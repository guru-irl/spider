import type { Db } from "@spider/db-core";
import { inferredClock, pollClock, type AttemptClock } from "./account-clock.js";
import { resolveAccount, type ChargeKey, type DashboardSources } from "./account-scope.js";
import type { AccountPoll, CountedCall } from "./account-series.js";
import type { DashboardQueryContext, Period } from "./dashboard-contract.js";
import { safeTimestamp } from "./dashboard-selection.js";

export type FitCharge = CountedCall & { readonly id: string };
export type FitRows = { polls: Iterable<AccountPoll>; calls: Iterable<FitCharge> };
type CounterKey = (login: string | null, reset: string | null) => ChargeKey | undefined;
export type DashboardFitInput = {
  /** Always All, even when the requested scope is a single account. */
  all?: DashboardSources & { counterKey?: CounterKey };
  /** Use only for a published projection. Never fall back to local charges for a partial cut. */
  projected?: boolean;
  /** Alternate snapshot projection, half-open timestamp range. Use opaque account IDs for
   * both poll.login and call.key.account. Include failures, unknowns and uncertainty bounds. */
  read?(period: Period): FitRows;
  /** Intersection across required collectors, including selection and membership validity. */
  complete?(key: ChargeKey, period: Period): readonly Period[];
  /** Independently identified non-agent activity. Exclude whole affected intervals. */
  external?(key: ChargeKey, period: Period): readonly Period[];
  /** Required payers for combining provider observations, never display labels. */
  members?: readonly string[];
};

type Attempt = AttemptClock & {
  source: string; id: string; sequence: number | null; state: AccountPoll["state"]; login: string | null;
  reset: string | null; at: number | null; sampled: number | null; epoch: string | null;
  cadence: number | null; credits: number | null; entitlement: number | null; remaining: number | null;
};
type Reading = Pick<Attempt, "source" | "login" | "reset" | "credits" | "entitlement" | "remaining"> & { at: number };
const valid = (n: number | null): n is number => n !== null && safeTimestamp(n);

// Match both sides. An unclaimed reading, a duplicate or an attempt whose
// reading vanished is a barrier, not permission to join its neighbours.
function* attempts(db: Db, all: DashboardSources, key: CounterKey, projected: boolean, range: Period): Iterable<AccountPoll> {
  const source = projected ? "coalesce(source,'')" : "'local'";
  const readings = db.prepare(`SELECT ${source} AS source,ts AS at,account_login AS login,reset_date AS reset,
    credits_used AS credits,entitlement,remaining FROM ${all.counters} WHERE ts>=? AND ts<?`);
  const polls = db.prepare(`SELECT ${source} AS source,attempt_id AS id,source_sequence AS sequence,state,login,
    reset_date AS reset,coalesce(sampled_at,started_at) AS at,started_at AS startedAt,sampled_at AS sampled,finished_at AS finishedAt,
    clock_epoch AS epoch,start_mono AS startMono,finish_mono AS finishMono,
    uncertainty_ms AS uncertaintyMs,interval_ms AS cadence,credits_used AS credits,entitlement,remaining
    FROM ${all.attempts} WHERE (coalesce(sampled_at,started_at)>=? AND coalesce(sampled_at,started_at)<?)
      OR coalesce(sampled_at,started_at) IS NULL`);
  const pending = new Map<string, Reading>();
  const token = (source: string, at: number) => JSON.stringify([source, at]);
  function barrier(r: Reading): AccountPoll {
    return { source: r.source, at: r.at, id: "", state: "legacy", login: null, sequence: null,
      resetEnd: null, uncertaintyMs: null, intervalMs: null, credits: null };
  }
  for (const r of readings.iterate(range.start, range.end) as Iterable<Reading>) {
    const id = token(r.source, r.at);
    if (pending.has(id)) yield barrier(r);
    pending.set(id, r);
    if (pending.size > MAX_POLLS) {
      for (const unpaired of pending.values()) yield barrier(unpaired);
      return;
    }
  }
  for (const p of polls.iterate(range.start, range.end) as Iterable<Attempt>) {
    const k = key(p.login, p.reset), id = token(p.source, p.sampled ?? NaN), r = pending.get(id);
    if (r && p.state === "ok") pending.delete(id);
    const rk = r && key(r.login, r.reset);
    // Relative wall/monotonic agreement alone does not bound UTC uncertainty.
    const matched = k && rk && k.accountId === rk.accountId && k.resetKey === rk.resetKey && r
      && r.credits === p.credits && r.entitlement === p.entitlement && r.remaining === p.remaining;
    const uncertaintyMs = matched && p.epoch && valid(p.startedAt) && valid(p.sampled) && valid(p.finishedAt) && valid(p.uncertaintyMs)
      && p.startedAt <= p.sampled && p.sampled <= p.finishedAt ? pollClock(p)?.radius ?? null : null;
    yield { source: p.source, id: p.id, sequence: p.sequence, state: p.state, at: p.at ?? NaN, intervalMs: p.cadence,
      login: k?.accountId ?? null, resetEnd: k ? Date.parse(k.resetKey) : null, uncertaintyMs,
      credits: p.credits, entitlement: p.entitlement, remaining: p.remaining };
  }
  for (const r of pending.values()) yield barrier(r);
}

export const MAX_POLLS = 32768;
type Charge = {
  id: string; ts: number; aic: number | null; account: string | null; reset: string | null;
  kind: "inferred" | "direct" | null; uncertainty: number | null; blocked: number | null;
  possible_overlap: number | null; possible_undercount: number | null;
};
type LocalCharge = Charge & {
  earliest: number | null; observed: number | null; observedMono: number | null;
  lStart: number | null; lEnd: number | null; lMono: number | null; lFinish: number | null; lBound: number | null;
  rStart: number | null; rEnd: number | null; rMono: number | null; rFinish: number | null; rBound: number | null;
};
function localBound(row: LocalCharge): number | null {
  return inferredClock(row.ts, row.earliest, row.observed, row.observedMono, row.uncertainty,
    { startedAt: row.lStart, finishedAt: row.lEnd, startMono: row.lMono, finishMono: row.lFinish, uncertaintyMs: row.lBound },
    { startedAt: row.rStart, finishedAt: row.rEnd, startMono: row.rMono, finishMono: row.rFinish, uncertaintyMs: row.rBound });
}
// A known foreign provider cannot charge this counter. A missing raw
// provider (including redacted metadata) is not proof of a foreign call.
const mayBillCopilot = `(c.raw_provider IS NULL OR lower(trim(c.raw_provider)) IN ('','github-copilot') OR c.provider='github-copilot')`;
function localCharges(all: DashboardSources): string {
  const counted = all.countedUsageSql("c.ts>=? AND c.ts<?",
    "c.id,c.ts,c.aic,c.run_id,c.source_file,c.is_report,c.source_generation,c.copied,c.aggregate,c.raw_provider,c.provider,c.source_kind", "calls_period_read");
  return `SELECT c.id,c.ts,c.aic,c.possible_overlap,c.possible_undercount,h.kind,h.account,l.reset_date AS reset,
    o.uncertainty_ms AS uncertainty,
    CASE WHEN o.proof='run-origin' THEN m.started_at ELSE o.request_started_at END AS earliest,
    CASE WHEN o.proof='run-origin' THEN o.observed_at ELSE w.observed_at END AS observed,
    CASE WHEN o.proof='run-origin' THEN o.observed_mono ELSE w.observed_mono END AS observedMono,
    l.started_at AS lStart,l.finished_at AS lEnd,l.start_mono AS lMono,l.finish_mono AS lFinish,l.uncertainty_ms AS lBound,
    r.started_at AS rStart,r.finished_at AS rEnd,r.start_mono AS rMono,r.finish_mono AS rFinish,r.uncertainty_ms AS rBound,
    CASE WHEN h.kind='inferred' AND h.at=c.ts AND o.at=c.ts AND c.raw_provider='github-copilot' AND c.source_kind='transcript'
      AND NOT (c.copied OR c.aggregate OR o.copied OR o.aggregate) AND l.state='ok' AND r.state='ok'
      AND o.request_started_at<=c.ts AND l.clock_epoch=r.clock_epoch AND l.source_sequence+1=r.source_sequence
      AND lower(trim(l.login))=h.account AND lower(trim(r.login))=h.account AND substr(l.reset_date,1,10)=substr(r.reset_date,1,10)
      AND NOT EXISTS (SELECT 1 FROM call_conflicts x WHERE x.retained_id=c.id AND x.retained_generation=c.source_generation)
      THEN 0 ELSE 1 END AS blocked
    FROM (${counted}) c
    LEFT JOIN call_occurrences o ON o.call_id=c.id AND o.source_generation=c.source_generation AND o.retained=1
    LEFT JOIN account_history h ON h.occurrence=o.occurrence
    LEFT JOIN poll_attempts l ON l.attempt_id=h.left_id LEFT JOIN poll_attempts r ON r.attempt_id=h.right_id
    LEFT JOIN live_witnesses w ON w.entry_key=o.entry_key
    LEFT JOIN runs_meta m ON o.proof='run-origin' AND m.id=c.run_id
    WHERE ${mayBillCopilot}`;
}
function* charges(db: Db, sql: string, key: CounterKey, range: Period): Iterable<FitCharge> {
  for (const row of db.prepare(sql).iterate(range.start, range.end) as Iterable<LocalCharge | Charge>) {
    const k = row.blocked === 0 && key(row.account, row.reset);
    const uncertaintyMs = "earliest" in row ? localBound(row) : row.uncertainty;
    const common = { id: row.id, at: row.ts, aic: row.aic, uncertaintyMs,
      overlap: row.possible_overlap !== 0 || row.possible_undercount !== 0 };
    if (k && (row.kind === "inferred" || row.kind === "direct")) {
      yield { ...common, key: { account: k.accountId, resetEnd: Date.parse(k.resetKey) }, kind: row.kind };
    } else yield { ...common, key: null, kind: "unknown" };
  }
}

// The projection already chose a charge globally. Re-running local selection
// or joining its ID to a local occurrence could attach another payer's proof.
function projectedCharges(db: Db): string | null {
  const columns = (table: string) => new Set(db.prepare("SELECT name FROM pragma_table_info(?)").pluck().all(table));
  const history = columns("usage_projected_account_history"), calls = columns("usage_projected_calls");
  if (!["rowid", "source", "call_id", "at", "kind", "account", "reset_date", "occurrence", "left_id", "right_id"].every(c => history.has(c))
    || !["source", "id", "ts", "aic", "copied", "aggregate", "provider", "raw_provider", "possible_overlap", "possible_undercount"].every(c => calls.has(c))
    || !columns("usage_projected_counter_snapshots").has("source") || !columns("usage_projected_poll_attempts").has("source")) return null;
  if (!columns("usage_projection_output").has("data")) return null;
  // The view's rowid pins the bound to exactly the published revision.
  // Never join the mutable fact index: it may already describe the next cut.
  return `SELECT c.id,c.ts,c.aic,c.possible_overlap,c.possible_undercount,h.kind,h.account,h.reset_date AS reset,
    json_extract(o.data,'$.uncertainty_ms') AS uncertainty,
    CASE WHEN h.kind='inferred' AND h.source=c.source AND h.at=c.ts AND h.occurrence IS NOT NULL AND h.left_id<>h.right_id
      AND NOT (c.copied OR c.aggregate) THEN 0 ELSE 1 END AS blocked FROM usage_projected_calls c
    LEFT JOIN usage_projected_account_history h ON h.call_id=c.id
    LEFT JOIN usage_projection_output o ON o.rowid=h.rowid WHERE c.ts>=? AND c.ts<? AND ${mayBillCopilot}`;
}

export function databaseRows(ctx: DashboardQueryContext, input: DashboardFitInput): (period: Period) => FitRows {
  const version = Number(ctx.db.pragma("user_version"));
  const all: DashboardFitInput["all"] = input.all ?? resolveAccount(ctx.db, version, ctx.revision).sources;
  const key = all.counterKey;
  const projected = !!input.projected;
  const relations = projected ? { ...all, attempts: "usage_projected_poll_attempts", counters: "usage_projected_counter_snapshots" } : all;
  const sql = projected ? projectedCharges(ctx.db) : localCharges(all);
  if (version < 8 || all.scope.kind !== "all" || !key || !sql) return () => ({ polls: [], calls: [] });
  return range => ({ polls: attempts(ctx.db, relations, key, projected, range), calls: charges(ctx.db, sql, key, range) });
}

/** A recent poll is not a collector watermark. Only a completed local backfill
 * with no outstanding ingest holes can cover historical calls through its cut. */
export function localCoverage(ctx: DashboardQueryContext): number | null {
  const { ingest } = ctx.status();
  if (ingest.stale || ingest.errorCode || ingest.backfill !== "complete" || ingest.lastIngestAt === null) return null;
  const incomplete = ctx.db.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM import_state
    WHERE offset<size OR parse_errors>0 OR source_error_code IS NOT NULL)
    OR EXISTS (SELECT 1 FROM pending_reports) OR EXISTS (SELECT 1 FROM incomplete_reports)`).get();
  return incomplete ? null : ingest.lastIngestAt;
}
