import type { Db } from "@spider/db-core";
import { COMPETING_SIBLING } from "./history-schema.js";
import type { RunBounds } from "./ledger.js";
import { runKey, type CallEvidence } from "./account-evidence.js";

export type Observation = {
  id: string; source: string; sequence: number | null; state: "legacy" | "pending" | "failed" | "ok";
  at: number; uncertaintyMs: number | null; intervalMs: number | null; resetEnd: number | null; login: string | null;
  clockEpoch: string | null;
};
type Reason = "origin" | "clock" | "barrier" | "cadence" | "period" | "login" | "conflict" | "unsupported";
export type Attribution = { kind: "inferred"; account: string; support: [string, string] }
  | { kind: "unknown"; reason: Reason };
const unknown = (reason: Reason): Attribution => ({ kind: "unknown", reason });
const maxSpan = 86_400_000;
const valid = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
function periodStart(end: number): number {
  const date = new Date(end), year = date.getUTCFullYear(), month = date.getUTCMonth();
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Date.UTC(year, month - 1, Math.min(date.getUTCDate(), last));
}

/** Eligible Copilot detail only. Supply the entire interval and the two
 * nearest attempts on each side, including barriers. */
export function attribute(call: CallEvidence, attempts: readonly Observation[]): Attribution {
  if (!call.machine?.trim() || call.copied || call.aggregate) return unknown("origin");
  if (!valid(call.at) || !valid(call.uncertaintyMs)) return unknown("clock");
  const rows = attempts.filter(p => p.source === call.machine).sort((a, b) => a.at - b.at);
  const lo = call.at - call.uncertaintyMs, hi = call.at + call.uncertaintyMs;
  const i = rows.findIndex(p => p.at >= lo) - 1, j = rows.findIndex(p => p.at > hi);
  if (i < 0 || j < 0) {
    const middle = rows.findIndex(p => p.at >= call.at);
    return unknown(middle > 0 ? "clock" : "barrier");
  }
  const chain = rows.slice(i, j + 1);
  const a = rows[i]!, b = rows[j]!, prev = rows[i - 1], next = rows[j + 1];
  if (!valid(a.sequence) || chain.some((p, k) => p.state !== "ok" || p.sequence !== a.sequence! + k || p.at === chain[k - 1]?.at)
    || new Set(chain.map(p => p.id)).size !== chain.length || prev?.at === a.at || next?.at === b.at
    || (prev?.sequence != null && prev.sequence >= a.sequence)
    || (next?.sequence != null && next.sequence <= b.sequence!)) return unknown("barrier");
  const before = (p: Observation) => p.at - p.uncertaintyMs!;
  const after = (p: Observation) => p.at + p.uncertaintyMs!;
  if (chain.some((p, k) => !valid(p.at) || !valid(p.uncertaintyMs) || (k > 0 && after(chain[k - 1]!) >= before(p)))
    || (prev && valid(prev.uncertaintyMs) && after(prev) >= before(a))
    || (next && valid(next.uncertaintyMs) && before(next) <= after(b))
    || after(a) >= lo || before(b) <= hi) return unknown("clock");
  const interval = a.intervalMs;
  if (!valid(interval) || !interval || chain.some((p, k) => p.intervalMs !== interval
    || (k > 0 && after(p) - before(chain[k - 1]!) > 2 * interval))) return unknown("cadence");
  if (!valid(a.resetEnd) || a.resetEnd > 8.64e15 || chain.some(p => p.resetEnd !== a.resetEnd)
    || before(a) < periodStart(a.resetEnd) || after(b) >= a.resetEnd) return unknown("period");
  const account = a.login?.trim().toLowerCase();
  if (!account || account === "[redacted]" || chain.some(p => account !== p.login?.trim().toLowerCase())) return unknown("login");
  if (!a.clockEpoch || chain.some(p => p.clockEpoch !== a.clockEpoch)) return unknown("clock");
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
  credits_used: number | null; entitlement: number | null; remaining: number | null; snapshot_login: string | null;
};
type Snapshot = Pick<Poll, "login" | "credits_used" | "reset_date" | "entitlement" | "remaining"> & { ts: number };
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
    at: start ?? sample ?? NaN, uncertaintyMs, intervalMs: p.interval_ms, resetEnd: reset(p.reset_date), clockEpoch: p.clock_epoch };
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
  const time = `coalesce(started_at,sampled_at)`;
  const pollsAt = `SELECT *,lower(trim(login)) AS snapshot_login FROM poll_attempts WHERE ${time}`;
  const before = db.prepare(`${pollsAt}<? ORDER BY ${time} DESC LIMIT 2`);
  const inside = db.prepare(`${pollsAt} BETWEEN ? AND ? ORDER BY ${time}`);
  const after = db.prepare(`${pollsAt}>? ORDER BY ${time} LIMIT 2`);
  // An unclaimed writer may append without an attempt. Require exactly the
  // chain's snapshots, including any ties at either end of the interval.
  const readings = db.prepare(`SELECT lower(trim(account_login)) AS login,ts,credits_used,reset_date,entitlement,remaining
    FROM counter_snapshots WHERE ts BETWEEN ? AND ? ORDER BY ts LIMIT ?`);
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
    // An assignable interval is no wider than the invalidation search radius.
    if (!valid(call.uncertaintyMs) || 2 * call.uncertaintyMs > maxSpan) return unknown("clock");
    const lo = at - call.uncertaintyMs, hi = at + call.uncertaintyMs;
    const polls = [...before.all(lo).reverse(), ...inside.all(lo, hi), ...after.all(hi)] as Poll[];
    const result = attribute(call, polls.map(p => observation(p, row, source.collector, domain)));
    if (result.kind === "unknown") return result;
    const [left, right] = result.support;
    const chain = polls.slice(polls.findIndex(p => p.attempt_id === left), polls.findIndex(p => p.attempt_id === right) + 1);
    const snapshots = readings.all(chain[0]!.started_at, chain.at(-1)!.finished_at, chain.length + 1) as Snapshot[];
    if (snapshots.length !== chain.length || snapshots.some((s, i) => {
      const p = chain[i]!;
      return s.ts !== p.sampled_at || s.credits_used !== p.credits_used || s.login !== p.snapshot_login || s.reset_date !== p.reset_date
        || s.entitlement !== p.entitlement || s.remaining !== p.remaining;
    })) return unknown("barrier");
    return result;
  };
}

// Frozen triggers hide nearby stale results immediately; expansion hides
// distant overlapping calls on the next pass.
// A fresh range has an empty cursor. '!' sorts before every occurrence hash
// and marks an expanded range without skipping any call at its lower bound.
const rangeStart = "!";
function expandPollDirty(db: Db) {
  if (!db.prepare("SELECT 1 FROM history_dirty WHERE lo<hi AND after_id='' LIMIT 1").get()) return;
  db.exec(`WITH fresh AS MATERIALIZED (SELECT lo,hi FROM history_dirty WHERE lo<hi AND after_id=''),
    spans AS (
      SELECT d.lo,d.hi,o.at,coalesce(o.uncertainty_ms,0)+2 AS padding,
        CASE WHEN o.proof='run-origin' THEN m.started_at ELSE o.request_started_at END AS earliest,
        CASE WHEN o.proof='run-origin' THEN o.observed_at ELSE w.observed_at END AS observed
      FROM fresh d CROSS JOIN call_occurrences o INDEXED BY history_order
      LEFT JOIN live_witnesses w ON o.proof<>'run-origin' AND w.entry_key=o.entry_key
      LEFT JOIN calls c ON o.proof='run-origin' AND c.id=o.call_id AND c.source_generation=o.source_generation
      LEFT JOIN runs_meta m ON m.id=c.run_id
      WHERE o.retained=1 AND NOT (o.copied OR o.aggregate)
        AND o.at>=d.lo-${maxSpan} AND o.at<=d.hi+${maxSpan}
    )
    INSERT INTO history_dirty(lo,hi)
    SELECT DISTINCT s.at,s.at FROM spans s
    WHERE ((s.at<s.lo AND s.observed+s.padding>=s.lo) OR (s.at>s.hi AND s.earliest-s.padding<=s.hi))
      AND s.earliest IS NOT NULL AND s.observed IS NOT NULL
    ON CONFLICT(lo) DO UPDATE SET after_id='';`);
  db.prepare("UPDATE history_dirty SET after_id=? WHERE lo<hi AND after_id=''").run(rangeStart);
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
      expandPollDirty(db);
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
        if (more || hi > through) resume.run(through, hi, last?.at === through ? last.occurrence : rangeStart);
      }
      if (!guard()) throw lost;
      return count;
    }).immediate();
  } catch (error) { if (error === lost) return 0; throw error; }
}
