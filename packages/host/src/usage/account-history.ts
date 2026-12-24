import type { Db } from "@spider/db-core";
import { COMPETING_SIBLING } from "./history-schema.js";
import type { RunBounds } from "./ledger.js";
import { runKey, type CallEvidence } from "./account-evidence.js";

export type Observation = {
  id: string; source: string; sequence: number | null; state: "legacy" | "pending" | "failed" | "ok";
  at: number; uncertaintyMs: number | null; intervalMs: number | null; resetEnd: number | null; login: string | null;
};
type Reason = "origin" | "clock" | "barrier" | "cadence" | "period" | "login" | "conflict" | "unsupported";
export type Attribution = { kind: "inferred"; account: string; support: [string, string] }
  | { kind: "unknown"; reason: Reason };
const unknown = (reason: Reason): Attribution => ({ kind: "unknown", reason });
const valid = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
function periodStart(end: number): number {
  const date = new Date(end), year = date.getUTCFullYear(), month = date.getUTCMonth();
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Date.UTC(year, month - 1, Math.min(date.getUTCDate(), last));
}

/** Eligible Copilot detail only. The caller supplies all attempts on the
 * execution source or the immediate neighborhood, including barriers. */
export function attribute(call: CallEvidence, attempts: readonly Observation[]): Attribution {
  if (!call.machine?.trim() || call.copied || call.aggregate) return unknown("origin");
  if (!valid(call.at) || !valid(call.uncertaintyMs)) return unknown("clock");
  const rows = attempts.filter(p => p.source === call.machine).sort((a, b) => a.at - b.at);
  const i = rows.findIndex(p => p.at >= call.at);
  const a = rows[i - 1], b = rows[i], prev = rows[i - 2], next = rows[i + 1];
  if (!a || !b || a.state !== "ok" || b.state !== "ok" || a.id === b.id || !valid(a.sequence)
    || b.sequence !== a.sequence + 1 || prev?.at === a.at || next?.at === b.at
    || (prev?.sequence != null && prev.sequence >= a.sequence)
    || (next?.sequence != null && next.sequence <= b.sequence)) return unknown("barrier");
  if (!valid(a.at) || !valid(b.at) || !valid(a.uncertaintyMs) || !valid(b.uncertaintyMs)
    || (prev && valid(prev.uncertaintyMs) && prev.at + prev.uncertaintyMs >= a.at - a.uncertaintyMs)
    || (next && valid(next.uncertaintyMs) && next.at - next.uncertaintyMs <= b.at + b.uncertaintyMs)
    || a.at + a.uncertaintyMs >= call.at - call.uncertaintyMs
    || b.at - b.uncertaintyMs <= call.at + call.uncertaintyMs) return unknown("clock");
  const first = a.at - a.uncertaintyMs, last = b.at + b.uncertaintyMs;
  if (!valid(a.intervalMs) || !a.intervalMs || a.intervalMs !== b.intervalMs || last - first > 2 * a.intervalMs)
    return unknown("cadence");
  if (!valid(a.resetEnd) || a.resetEnd !== b.resetEnd || a.resetEnd > 8.64e15
    || first < periodStart(a.resetEnd) || last >= a.resetEnd) return unknown("period");
  const account = a.login?.trim().toLowerCase();
  if (!account || account === "[redacted]" || account !== b.login?.trim().toLowerCase()) return unknown("login");
  return { kind: "inferred", account, support: [a.id, b.id] };
}

type LocalRow = {
  occurrence: string; at: number; uncertainty_ms: number | null; proof: "unknown" | "run-origin" | "segment"; machine: string | null;
  request_started_at: number | null; observed_at: number | null; observed_mono: number | null; clock_epoch: string | null;
  run_key: string | null; run_ended_at: number | null;
  run_id: string | null; session_id: string | null; execution_machine: string | null;
  eligible: number; conflict: number;
};
type Poll = {
  attempt_id: string; state: Observation["state"]; source_sequence: number | null; interval_ms: number | null;
  started_at: number | null; finished_at: number | null; sampled_at: number | null;
  clock_epoch: string | null; start_mono: number | null; finish_mono: number | null;
  login: string | null; reset_date: string | null; uncertainty_ms: number | null;
};
function reset(value: string | null): number | null {
  if (!value || !/^\d{4}-\d\d-\d\d(?:T00:00:00(?:\.0+)?Z)?$/.test(value)) return null;
  const end = Date.parse(value);
  return valid(end) && new Date(end).toISOString().slice(0, 10) === value.slice(0, 10) ? end : null;
}

// A recorded bound can only widen the independently observed interval.
function widen(measured: number, additional: number | null): number | null {
  if (additional === null) return measured;
  return valid(additional) ? measured + additional : null;
}

// This is a relative clock comparison, not a bound on UTC accuracy. Include
// the whole request, observed wall/monotonic disagreement and ms rounding.
// Reject discontinuities instead of assuming a correction between samples.
const monotonic = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;
function observation(p: Poll, w: LocalRow, source: string, domain: string): Observation {
  const { started_at: start, finished_at: end, sampled_at: sample, start_mono: m, finish_mono: n } = p;
  let uncertaintyMs: number | null = null;
  if (p.clock_epoch?.startsWith(domain) && p.clock_epoch.length > domain.length && valid(w.observed_at) && monotonic(w.observed_mono)
    && valid(start) && valid(end) && valid(sample) && start <= sample && sample <= end && monotonic(m) && monotonic(n) && n >= m) {
    const offset = w.observed_at - w.observed_mono;
    const drift = Math.max(Math.abs(start - m - offset), Math.abs(end - n - offset));
    if (drift <= 1000) uncertaintyMs = widen(end - start + Math.ceil(drift) + 1, p.uncertainty_ms);
  }
  return { source, id: p.attempt_id, state: p.state, sequence: p.source_sequence, login: p.login,
    at: start ?? sample ?? NaN, uncertaintyMs, intervalMs: p.interval_ms, resetEnd: reset(p.reset_date) };
}

const detail = `SELECT o.occurrence,o.at,o.request_started_at,o.uncertainty_ms,o.proof,o.machine,o.run_key,o.run_ended_at,c.run_id,c.session_id,c.execution_machine,
  CASE WHEN o.proof='run-origin' THEN o.observed_at ELSE w.observed_at END AS observed_at,
  CASE WHEN o.proof='run-origin' THEN o.observed_mono ELSE w.observed_mono END AS observed_mono,
  CASE WHEN o.proof='run-origin' THEN o.clock_epoch ELSE w.clock_epoch END AS clock_epoch,
  (c.raw_provider='github-copilot' AND c.source_kind='transcript' AND c.ts=o.at
    AND NOT (c.copied OR c.aggregate OR o.copied OR o.aggregate)) AS eligible,
  (EXISTS (SELECT 1 FROM call_conflicts x WHERE x.retained_id=o.call_id AND x.retained_generation=o.source_generation)
    OR EXISTS (SELECT 1 FROM competing_entries d WHERE d.occurrence=o.occurrence)
    OR ${COMPETING_SIBLING}) AS conflict
  FROM call_occurrences o JOIN calls c ON c.id=o.call_id AND c.source_generation=o.source_generation
  LEFT JOIN live_witnesses w ON w.entry_key=o.entry_key
  WHERE o.retained=1 AND (o.at,o.occurrence)>(?,?) AND o.at<=? ORDER BY o.at,o.occurrence LIMIT ?`;

function localReader(db: Db, source: { collector: string; generation: string; machine: string | null }) {
  const domain = `${source.collector}:${source.generation}:`;
  const nearby = ["<", ">="].map(op => db.prepare(`SELECT * FROM poll_attempts WHERE coalesce(started_at,sampled_at)${op}?
    ORDER BY coalesce(started_at,sampled_at) ${op === "<" ? "DESC" : "ASC"} LIMIT 2`));
  // A pre-upgrade or unclaimed writer may append without an attempt. Only
  // the two matching snapshots are permitted, including at endpoint ties.
  const readings = db.prepare(`SELECT s.ts,p.attempt_id FROM counter_snapshots s LEFT JOIN poll_attempts p
    ON p.attempt_id IN (?,?) AND p.sampled_at=s.ts AND p.credits_used=s.credits_used
      AND lower(trim(p.login))=lower(trim(s.account_login)) AND p.reset_date=s.reset_date
      AND p.entitlement IS s.entitlement AND p.remaining IS s.remaining
    WHERE s.ts BETWEEN ? AND ? ORDER BY s.ts LIMIT 3`);
  const runs = db.prepare(`SELECT db_path AS dbPath,id,started_at AS startedAt,ended_at AS endedAt,session_id AS sessionId
    FROM runs_meta WHERE id=? LIMIT 2`);
  return (row: LocalRow): Attribution => {
    if (!row.eligible) return unknown("unsupported");
    if (row.conflict || (row.machine && source.machine && row.machine !== source.machine)
      || (row.execution_machine && row.execution_machine !== row.machine)) return unknown("conflict");
    if (!row.clock_epoch?.startsWith(domain) || row.clock_epoch.length <= domain.length || !valid(row.at)
      || !valid(row.observed_at) || row.observed_at < row.at) return unknown("origin");
    if (!valid(row.request_started_at) || row.request_started_at > row.at) return unknown("clock");
    let earliest = row.request_started_at;
    if (row.proof === "run-origin") {
      const matches = runs.all(row.run_id) as RunBounds[];
      const run = matches[0];
      if (matches.length !== 1 || !run || !run.sessionId || run.sessionId !== row.session_id || !valid(run.startedAt)
        || !valid(run.endedAt) || runKey(run) !== row.run_key || run.endedAt !== row.run_ended_at
        || run.startedAt > row.at || run.endedAt < row.at || run.endedAt > row.observed_at)
        return unknown("origin");
      if (earliest < run.startedAt) return unknown("clock");
      earliest = run.startedAt;
    }
    // A live completion bounds the transcript timestamp. For a child require
    // the entire explicitly local run through discovery inside the bracket.
    const at = Math.floor((earliest + row.observed_at) / 2);
    const call: CallEvidence = { occurrence: row.occurrence, machine: source.collector,
      proof: row.proof === "unknown" ? "live" : row.proof, at, uncertaintyMs: widen(row.observed_at - at + 1, row.uncertainty_ms),
      directAccount: null, copied: false, aggregate: false };
    const polls = nearby.flatMap(q => q.all(at) as Poll[]);
    const result = attribute(call, polls.map(p => observation(p, row, source.collector, domain)));
    if (result.kind === "unknown") return result;
    const [left, right] = result.support;
    const a = polls.find(p => p.attempt_id === left)!, b = polls.find(p => p.attempt_id === right)!;
    if (a.clock_epoch !== b.clock_epoch) return unknown("clock");
    const pair = readings.all(left, right, a.started_at, b.finished_at) as { attempt_id: string | null }[];
    return pair.length === 2 && pair[0]?.attempt_id === left && pair[1]?.attempt_id === right ? result : unknown("barrier");
  };
}

const lost = Symbol("lost ingest fence");
/** Returns occurrences processed, not charges. The worker provides its ingest
 * fence; callers replaying an isolated ledger can use the three-argument API. */
export function reconcileHistory(db: Db, source: string, limit: number, guard: () => boolean = () => true): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error("invalid history batch size");
  if (!db.prepare("SELECT 1 FROM history_dirty LIMIT 1").get()) return 0;
  try {
    return db.raw.transaction(() => {
      const stream = db.prepare("SELECT collector,generation,machine,history_revision FROM usage_source WHERE collector=?").get(source) as
        { collector: string; generation: string; machine: string | null; history_revision: number } | undefined;
      const first = db.prepare("SELECT * FROM history_dirty ORDER BY lo LIMIT 1");
      if (!stream || !first.get() || !guard()) return 0;
      const read = localReader(db, stream), page = db.prepare(detail);
      const put = db.prepare(`INSERT OR REPLACE INTO account_assignments
        (occurrence,at,revision,kind,account,reason,left_id,right_id) VALUES (?,?,?,?,?,?,?,?)`);
      const overlap = db.prepare("SELECT max(hi) AS hi FROM history_dirty WHERE lo<=?");
      const remove = db.prepare("DELETE FROM history_dirty WHERE lo<=?");
      const resume = db.prepare("INSERT INTO history_dirty(lo,hi,after_id) VALUES (?,?,?)");
      const revision = stream.history_revision + 1;
      let count = 0, empty = 0;
      while (count < limit && empty < limit) {
        const range = first.get() as { lo: number; hi: number; after_id: string } | undefined;
        if (!range) break;
        const rows = page.all(range.lo, range.after_id, range.hi, limit - count + 1) as LocalRow[];
        if (!rows.length) empty++;
        const more = rows.length > limit - count;
        if (more) rows.pop();
        for (const row of rows) {
          const result = read(row), known = result.kind === "inferred";
          put.run(row.occurrence, row.at, revision, result.kind, known ? result.account : null,
            known ? null : result.reason, known ? result.support[0] : null, known ? result.support[1] : null);
          count++;
        }
        const last = rows.at(-1);
        // Consume the same prefix from *all* overlapping invalidations. Their
        // unprocessed tails form a single interval with the same resume key.
        const through = more ? last!.at : range.hi;
        const { hi } = overlap.get(through) as { hi: number };
        remove.run(through);
        if (more || hi > through) resume.run(through, hi, last?.at === through ? last.occurrence : "");
      }
      if (!guard()) throw lost;
      return count;
    }).immediate();
  } catch (error) { if (error === lost) return 0; throw error; }
}
