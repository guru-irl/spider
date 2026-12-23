import { createHash } from "node:crypto";
import type { Db } from "@spider/db-core";
import { readPaceHistoryFromDb } from "./pace-history.js";
import { seriesKey, seriesPeriod } from "./account-intervals.js";
import { counterSnapshotIsFresh } from "./counter-freshness.js";
import type { CounterSnapshot } from "./ledger.js";
import { COUNTER_COLUMNS, counterSnapshot, type StoredCounter } from "./latest-valid-counter.js";

/** Worker-private. Neither the cache key nor the publication witness is a UI field. */
export type TerminalBinding = { key: string; revision: string; price: { single: boolean; eligible: boolean; login?: string } } & (
  | { kind: "unavailable" | "local"; latest?: undefined; budgetBound: false }
  | { kind: "active" | "unattributed"; latest: CounterSnapshot; budgetBound: boolean; hasAttempts: boolean }
);

/** Read in the caller's SQLite snapshot. Only the local poll stream can select
 * the current login. Do not fall back to a previous valid row after a switch. */
export function terminalBinding(db: Db, now: number): TerminalBinding {
  const version = Number(db.pragma("user_version"));
  const peer = version >= 10 && !!db.prepare("SELECT 1 FROM main.usage_import_peer WHERE active IS NOT NULL LIMIT 1").get();
  const logins = db.prepare(`SELECT DISTINCT lower(trim(account_login)) AS login FROM main.counter_snapshots
    WHERE nullif(trim(account_login),'') IS NOT NULL LIMIT 2`).all() as { login: string }[];
  const price = { single: logins.length <= 1, eligible: !peer && logins.length <= 1, login: logins[0]?.login };
  const row = db.prepare(`SELECT rowid AS id,${COUNTER_COLUMNS} FROM main.counter_snapshots ORDER BY rowid DESC LIMIT 1`)
    .get() as (StoredCounter & { id: number }) | undefined;
  const attempt = version >= 8 ? db.prepare(`SELECT state,sampled_at AS ts,login,reset_date AS resetDate,
    credits_used AS credits FROM main.poll_attempts WHERE source_sequence IS NOT NULL AND state='ok' ORDER BY source_sequence DESC LIMIT 1`)
    .get() as { state: string; ts: number; login: string | null; resetDate: string | null; credits: number } | undefined : undefined;
  const unavailable = (localOnly: boolean): TerminalBinding => {
    const kind = localOnly ? "local" : "unavailable";
    const key = JSON.stringify([kind, price]);
    const revision = createHash("sha256").update(JSON.stringify([key, row])).digest("hex");
    return { kind, key, revision, budgetBound: false, price };
  };
  if (!row) return unavailable(!attempt && !peer);
  const series = seriesKey(row.accountLogin, row.resetDate);
  const period = series && seriesPeriod(series);
  if (!Number.isSafeInteger(row.ts) || row.ts < 0 ||
      [row.creditsUsed, row.entitlement, row.remaining].some(value => value !== null && (!Number.isFinite(value) || value < 0)) ||
      db.prepare("SELECT 1 FROM main.counter_snapshots WHERE ts>? LIMIT 1").get(row.ts)) return unavailable(false);
  if (attempt && (attempt.state !== "ok" || attempt.ts !== row.ts || attempt.login !== row.accountLogin ||
      attempt.resetDate !== row.resetDate || attempt.credits !== row.creditsUsed)) return unavailable(false);
  const latest = counterSnapshot(row);
  const lease = db.prepare("SELECT next_due_at AS due FROM main.leases WHERE name='counter'").get() as { due: number | null } | undefined;
  if (!counterSnapshotIsFresh(latest, now, lease?.due ?? null)) return unavailable(false);
  if (!series || !period) {
    // A missing login was a valid counter before account attribution. Display it
    // without assigning a payer, borrowing a budget, or bridging a series.
    if (row.accountLogin?.trim()) return unavailable(false);
    latest.accountLogin = undefined;
    const key = JSON.stringify(["unattributed", row.resetDate, price]);
    const revision = createHash("sha256").update(JSON.stringify([key, row])).digest("hex");
    return { kind: "unattributed", latest, key, revision, budgetBound: false, hasAttempts: !!attempt, price };
  }
  if (row.ts < period.start || now >= period.end) return unavailable(false);
  latest.accountLogin = series.account;
  latest.resetDate = new Date(series.resetEnd).toISOString().slice(0, 10);
  // The configuration has no payer field. A second login (even one with an
  // identical timestamp and balance) makes the configured budget ambiguous.
  const budgetBound = price.single && price.login === series.account;
  const key = JSON.stringify([series.account, series.resetEnd, budgetBound, price]);
  const revision = createHash("sha256").update(JSON.stringify([key, row])).digest("hex");
  return { kind: "active", latest, key, revision, budgetBound, hasAttempts: !!attempt, price };
}

/** Keep a worker-local generation for pending reads. Do not move a configured
 * budget to another login even if a correction replaces every prior row. */
export function createTerminalObserver(): { readonly epoch: number; observe(binding: TerminalBinding): { terminalEpoch: number; budgetBound: boolean } } {
  let key: string | undefined, budgetLogin: string | undefined, epoch = 0;
  return {
    get epoch() { return epoch; },
    observe(binding: TerminalBinding) {
      if (key !== binding.key) { key = binding.key; epoch++; }
      const login = binding.latest?.accountLogin;
      if (binding.budgetBound) budgetLogin ??= login;
      return { terminalEpoch: epoch, budgetBound: binding.budgetBound && budgetLogin === login };
    },
  };
}

/** Supply computePace only the uninterrupted local tail for this login and
 * reset. A peer, failed poll or earlier login cannot fill in its allowance. */
export function terminalHistory(db: Db, binding: TerminalBinding, now: number, start: number): { snapshots: readonly CounterSnapshot[]; fallback: boolean } {
  if (!binding.latest) return { snapshots: [], fallback: binding.kind === "local" };
  // Global pace history is safe only when the current period has no mixed
  // reset dates. This restriction does not decide price eligibility.
  if (binding.kind === "active" && binding.budgetBound && binding.price.eligible && !db.prepare(`SELECT 1 FROM main.counter_snapshots
    WHERE ts>=? AND substr(reset_date,1,10) IS NOT ? LIMIT 1`).get(start, binding.latest.resetDate)) {
    return { snapshots: readPaceHistoryFromDb(db, now), fallback: true };
  }
  if (binding.kind === "unattributed" || !binding.hasAttempts) return { snapshots: [binding.latest], fallback: false };
  const rows = db.prepare(`SELECT state,sampled_at AS ts,login AS accountLogin,reset_date AS resetDate,
    credits_used AS creditsUsed,entitlement,remaining FROM main.poll_attempts
    WHERE source_sequence IS NOT NULL ORDER BY source_sequence DESC`).iterate() as Iterable<StoredCounter & { state: string }>;
  const history: CounterSnapshot[] = [];
  for (const row of rows) {
    // A poll in flight or an error after the last success does not erase the
    // displayed reading. Earlier failures still break the rate sequence.
    if (row.state !== "ok") { if (!history.length) continue; break; }
    if (row.ts < start || row.ts > (history.at(-1)?.ts ?? now) ||
        row.accountLogin?.trim().toLowerCase() !== binding.latest.accountLogin ||
        row.resetDate?.slice(0, 10) !== binding.latest.resetDate) break;
    history.push({ ...counterSnapshot(row), accountLogin: binding.latest.accountLogin });
  }
  return { snapshots: history.reverse(), fallback: false };
}
