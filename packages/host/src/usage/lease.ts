import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { assertUsageCurrent } from "./migrate.js";
import { clockDomainSql, monotonicMs } from "./account-evidence.js";
import type { CounterSnapshot, UsageLedger } from "./ledger.js";

// Runtime callers pass a clock, sampled after BEGIN IMMEDIATE. Numeric times
// remain supported for deterministic fixtures and historical fence probes.
export type LeaseClock = number | (() => number);
const sample = (clock: LeaseClock): number => typeof clock === "function" ? clock() : clock;
const JUMP_SLACK_MS = 30000;
const LEASE_BUSY_MS = 25;
// Storage/lease diagnostics are not outcomes from the endpoint.
const pollFailure = /^(?:missing-auth|timeout|network|http-(?:[1-5][0-9]{2}|error)|malformed-json|missing-counter|payload-limit|internal)$/;
const transient = (code: string | null) => code === "lease-busy" || code === "lease-lost";

// Transient only. Neither headers nor the provider timestamp enter snapshots.
export type PollClock = { date: number; sent: number; sentMono: number; sampledMono: number };
function clockBound(start: { started_at: number; start_mono: number }, poll: PollClock,
  sample: number, finish: number, finishMono: number): number | null {
  const { started_at: at, start_mono: mono } = start;
  const { date, sent, sentMono, sampledMono } = poll;
  if (![at, mono, date, sent, sentMono, sample, sampledMono, finish, finishMono].every(n => Number.isSafeInteger(n) && n >= 0)
    || at > sent || sent > sample || sample > finish || mono > sentMono || sentMono > sampledMono || sampledMono > finishMono
    || date < sent - 1000 || date > sample + 1000) return null;
  const offsets = [at - mono, sent - sentMono, sample - sampledMono, finish - finishMono];
  const drift = Math.max(...offsets) - Math.min(...offsets);
  // Date is second-resolution and could have been generated anywhere in
  // the request. Readers separately widen by the claim-to-commit span.
  return drift > 1000 ? null : Math.max(Math.abs(date - sent), Math.abs(sample - date)) + 1000 + drift + 1;
}

export type Lease = {
  owner: string;
  readonly expiresAt: number;
  isCurrent(at?: LeaseClock): boolean;
  renew(at: LeaseClock): boolean;
  /** False means a successor owns the row; storage failures throw a fixed code. */
  release(): boolean;
  nextPollAt(): number | null;
  claimPoll(at: LeaseClock, intervalMs: number): boolean;
  recordError(at: LeaseClock, code: string): boolean;
  /** Fence and snapshot insert commit together, synchronously. No async adapter. */
  saveIfCurrent(at: LeaseClock, snapshot: CounterSnapshot, poll?: PollClock, signInChanged?: boolean): boolean;
};
export type UsageNotice = { code: string; at: number };
export type UsageLeaseInspection = {
  owner: string | null;
  expiresAt: number | null;
  role: "free" | "owner" | "follower" | "expired";
  nextDueAt: number | null;
  lastErrorCode: string | null;
  notice: UsageNotice | null;
};
export type UsageLeaseStore = {
  acquire(name: string, owner: string, at: LeaseClock, ttlMs: number): Lease | undefined;
  inspect(name: string, at: number, owner?: string): UsageLeaseInspection;
  /** Persist/clear snapshot skew only when the shared condition changes. */
  reconcileNotice(name: string, clock: LeaseClock): void;
};
type Row = {
  owner: string | null; token: string | null; acquired_at: number | null;
  expires_at: number | null; next_due_at: number | null; last_error_code: string | null;
  notice_code: string | null; notice_at: number | null; owner_pid: number | null; owner_host: string | null;
};
const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export class UsageLeaseError extends Error {
  constructor(readonly code: "lease-busy" | "lease-storage") { super(code); }
}

/** Writes hold one short IMMEDIATE transaction with a 25 ms busy timeout.
 * Read-only paths are plain SELECTs and never contend with WAL writers. */
export function createUsageLeaseStore(db: Db, insertCounter: (snapshot: CounterSnapshot) => void): UsageLeaseStore {
  // A follower may see the previous layout before the next writable migration.
  // Unknown identities remain conservative until TTL, never a false PID steal.
  const columns = new Set((db.prepare("PRAGMA table_info(leases)").all() as { name: string }[]).map(c => c.name));
  const identities = columns.has("owner_pid") && columns.has("owner_host");
  const get = db.prepare(`SELECT owner, token, acquired_at, expires_at, next_due_at, last_error_code, notice_code, notice_at,
    ${identities ? "owner_pid, owner_host" : "NULL AS owner_pid, NULL AS owner_host"} FROM leases WHERE name=?`);
  const put = db.prepare(`INSERT INTO leases(name, owner, token, acquired_at, expires_at, next_due_at, last_error_code, notice_code, notice_at${identities ? ", owner_pid, owner_host" : ""})
    VALUES (@name, @owner, @token, @acquired_at, @expires_at, @next_due_at, @last_error_code, @notice_code, @notice_at${identities ? ", @owner_pid, @owner_host" : ""})
    ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, token=excluded.token,
    acquired_at=excluded.acquired_at, expires_at=excluded.expires_at,
    next_due_at=excluded.next_due_at, last_error_code=excluded.last_error_code,
    notice_code=excluded.notice_code, notice_at=excluded.notice_at${identities ? ", owner_pid=excluded.owner_pid, owner_host=excluded.owner_host" : ""}`);
  const read = (name: string) => get.get(name) as Row | undefined;
  const write = (name: string, row: Row) => { put.run({ name, ...row }); };
  const transaction = <T>(action: () => T, write = true): T => {
    const previousTimeout = write ? db.pragma("busy_timeout") as number : null;
    try {
      if (write) db.pragma(`busy_timeout = ${LEASE_BUSY_MS}`);
      return write ? db.raw.transaction(action).immediate() : action();
    }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === "string" && code.startsWith("SQLITE_BUSY")) throw new UsageLeaseError("lease-busy");
      if (typeof code === "string" && code.startsWith("SQLITE_")) throw new UsageLeaseError("lease-storage");
      throw error;
    } finally { if (previousTimeout !== null) db.pragma(`busy_timeout = ${previousTimeout}`); }
  };
  const empty = (): Row => ({ owner: null, token: null, acquired_at: null, expires_at: null, next_due_at: null, last_error_code: null, notice_code: null, notice_at: null, owner_pid: null, owner_host: null });
  const notice = (row: Row, code: string, at: number) => { row.notice_code = code; row.notice_at = at; };
  const clearNotice = (row: Row) => { row.notice_code = null; row.notice_at = null; };
  const latestTime = db.prepare("SELECT ts FROM counter_snapshots ORDER BY rowid DESC LIMIT 1");
  const skew = (at: number) => {
    const latest = latestTime.get() as { ts: number } | undefined;
    return latest !== undefined && latest.ts > at;
  };
  const host = hostname();
  const definitelyGone = (row: Row | undefined): boolean => {
    if (row?.owner_host !== host || !Number.isSafeInteger(row.owner_pid) || row.owner_pid! <= 0) return false;
    try { process.kill(row.owner_pid!, 0); return false; }
    catch (error) { return (error as { code?: string }).code === "ESRCH"; }
  };
  return {
    reconcileNotice(name, clock) {
      const needsUpdate = (row: Row | undefined, at: number) => row !== undefined &&
        (skew(at) ? row.notice_code !== "clock-skew" : row.notice_code === "clock-skew");
      // Reads stay lock-free. Only a condition transition needs a write.
      if (!needsUpdate(read(name), sample(clock))) return;
      transaction(() => {
        const at = sample(clock), row = read(name);
        if (!needsUpdate(row, at)) return;
        if (skew(at)) notice(row!, "clock-skew", at); else clearNotice(row!);
        write(name, row!);
      });
    },
    inspect(name, at, owner) {
      return transaction(() => {
        const row = read(name);
        return {
          owner: text(row?.owner) ? row.owner : null,
          expiresAt: time(row?.expires_at) ? row.expires_at : null,
          role: !row?.owner ? "free" : !time(row.expires_at) || row.expires_at <= at || definitelyGone(row) ? "expired" : row.owner === owner ? "owner" : "follower",
          nextDueAt: time(row?.next_due_at) ? row.next_due_at : null,
          lastErrorCode: row?.last_error_code ?? null,
          notice: text(row?.notice_code) && time(row?.notice_at) ? { code: row.notice_code, at: row.notice_at } : null,
        };
      }, false);
    },
    acquire(name, owner, clock, ttlMs) {
      if (!text(name) || !text(owner) || !time(ttlMs) || ttlMs === 0) return undefined;
      return transaction(() => {
        const at = sample(clock);
        if (!time(at) || !time(at + ttlMs)) return undefined;
        const previous = read(name) ?? empty();
        if (time(previous.expires_at) && previous.expires_at > at + ttlMs + JUMP_SLACK_MS) {
          // A backward clock jump cannot strand ephemeral ownership indefinitely.
          previous.owner = null; previous.token = null;
          previous.acquired_at = null; previous.expires_at = null;
          notice(previous, "clock-jump", at);
        }
        const free = previous.owner === null && previous.token === null && previous.expires_at === null && previous.acquired_at === null;
        const valid = text(previous.owner) && text(previous.token) && time(previous.acquired_at) && time(previous.expires_at);
        if (!free && !valid) {
          // Unknown expiry is reset once to one TTL, never an immediate steal.
          // Preserve a valid live expiry even if other identity fields are corrupt.
          previous.owner = text(previous.owner) ? previous.owner : "corrupt-owner";
          previous.token = randomUUID();
          previous.acquired_at = at;
          previous.expires_at = time(previous.expires_at) ? previous.expires_at : at + ttlMs;
          notice(previous, "lease-row-corrupt", at);
          write(name, previous);
        }
        if (previous.expires_at !== null && previous.expires_at > at && !definitelyGone(previous)) return undefined;
        const token = randomUUID();
        const record: Row = { ...previous, owner, token, acquired_at: at, expires_at: at + ttlMs, owner_pid: process.pid, owner_host: host,
          last_error_code: transient(previous.last_error_code) ? null : previous.last_error_code };
        if (record.notice_code === "lease-row-corrupt") clearNotice(record);
        write(name, record);
        let released = false;
        // Private to this lease token. The poller serializes fetches and drains
        // any deferred save/error before claiming its next interval.
        let attemptId: string | undefined;
        let committed: CounterSnapshot | undefined;
        const matches = (row: Row | undefined, now: number) => !released && time(now) && row?.token === token && row.owner === owner && time(row.expires_at) && now < row.expires_at;
        return {
          owner,
          get expiresAt() { return record.expires_at!; },
          isCurrent: (clock = Date.now) => transaction(() => matches(read(name), sample(clock)), false),
          renew: clock => transaction(() => {
            const now = sample(clock);
            const row = read(name);
            if (!matches(row, now) || !time(now + ttlMs)) return false;
            row!.expires_at = now + ttlMs; write(name, row!); record.expires_at = row!.expires_at;
            return true;
          }),
          release: () => transaction(() => {
            if (released) return true;
            const row = read(name);
            if (row?.token !== token || row.owner !== owner) { released = true; return false; }
            write(name, { ...row, owner: null, token: null, acquired_at: null, expires_at: null, owner_pid: null, owner_host: null });
            released = true; return true;
          }),
          nextPollAt: () => transaction(() => {
            const due = read(name)?.next_due_at;
            return time(due) ? due : null;
          }, false),
          claimPoll(clock, intervalMs) {
            const id = name === "counter" ? randomUUID() : undefined;
            const claimed = transaction(() => {
              const now = sample(clock);
              const row = read(name);
              if (!matches(row, now) || !time(intervalMs) || intervalMs === 0 || !time(now + 2 * intervalMs)) return false;
              let due = row!.next_due_at;
              if (due !== null && !time(due)) {
                due = now + intervalMs; notice(row!, "schedule-corrupt", now);
              } else if (due !== null && due > now + 2 * intervalMs) {
                due = now + 2 * intervalMs; notice(row!, "clock-jump", now);
              }
              row!.next_due_at = due;
              if (due !== null && due > now) { write(name, row!); return false; }
              row!.next_due_at = now + intervalMs;
              if (["clock-jump", "schedule-corrupt"].includes(row!.notice_code ?? "")) clearNotice(row!);
              if (id) db.prepare(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,started_at,interval_ms,clock_epoch,start_mono)
                SELECT ?,COALESCE(MAX(source_sequence),0)+1,'pending',?,?,${clockDomainSql},? FROM poll_attempts`).run(id, now, intervalMs, monotonicMs());
              write(name, row!); return true;
            });
            if (claimed) attemptId = id;
            return claimed;
          },
          recordError(clock, code) {
            const failed = transient(code) || code === "lease-storage" || code === "save-failed" ? undefined : attemptId;
            const failure = pollFailure.test(code) ? code : "internal";
            const current = transaction(() => {
              const now = sample(clock);
              const row = read(name);
              if (!matches(row, now)) return false;
              if (failed && !db.prepare(`UPDATE poll_attempts SET state='failed',finished_at=?,failure_code=?
                WHERE attempt_id=? AND state='pending'`).run(now, failure, failed).changes) return false;
              if (row!.last_error_code !== "save-failed") row!.last_error_code = /^[a-z0-9-]{1,64}$/.test(code) ? code : "internal";
              write(name, row!); return true;
            });
            // A separate unclaimed ledger save may still append a raw snapshot,
            // but must not convert a failed poll into a successful observation.
            if (current && failed) attemptId = undefined;
            return current;
          },
          saveIfCurrent(clock, snapshot, poll, signInChanged = false) {
            const saved = transaction(() => {
              const now = sample(clock);
              if (!matches(read(name), now)) return false;
              if (!attemptId && committed && snapshot.ts === committed.ts && snapshot.accountLogin === committed.accountLogin
                && snapshot.creditsUsed === committed.creditsUsed && snapshot.resetDate === committed.resetDate
                && snapshot.entitlement === committed.entitlement && snapshot.remaining === committed.remaining) return false;
              if (attemptId) {
                const login = snapshot.accountLogin, finishMono = monotonicMs();
                const start = poll && db.prepare("SELECT started_at,start_mono FROM poll_attempts WHERE attempt_id=?")
                  .get(attemptId) as { started_at: number; start_mono: number } | undefined;
                const bound = start && poll ? clockBound(start, poll, snapshot.ts, now, finishMono) : null;
                const updated = db.prepare(`UPDATE poll_attempts SET source_sequence=source_sequence+?,state='ok',finished_at=?,finish_mono=?,uncertainty_ms=?,sampled_at=?,login=?,
                  credits_used=?,entitlement=?,remaining=?,reset_date=? WHERE attempt_id=? AND state='pending'`)
                  .run(signInChanged ? 1 : 0, now, finishMono, bound, snapshot.ts, login?.trim() && login !== "[redacted]" ? login : null,
                    snapshot.creditsUsed, snapshot.entitlement ?? null, snapshot.remaining ?? null, snapshot.resetDate ?? null, attemptId);
                if (!updated.changes) return false;
              }
              const result: unknown = insertCounter(snapshot);
              if (result && typeof (result as { then?: unknown }).then === "function") {
                // A mistaken async adapter must not extend the lock or shutdown.
                void Promise.resolve(result).catch(() => {});
                throw new Error("async-save");
              }
              const row = read(name)!;
              row.last_error_code = null;
              if (snapshot.ts > now) notice(row, "clock-skew", now);
              else if (row.notice_code === "clock-skew") clearNotice(row);
              write(name, row);
              return true;
            });
            // A rollback keeps the pending ID for the retry. A committed poll
            // cannot be targeted by an error from a later tick.
            if (saved && attemptId) { attemptId = undefined; committed = { ...snapshot, raw: {} }; }
            return saved;
          },
        };
      });
    },
  };
}

export function acquireUsageLease(ledger: UsageLedger, name: string, owner: string, at: LeaseClock, ttlMs: number): Lease | undefined {
  return ledger.leases.acquire(name, owner, at, ttlMs);
}
/** /doctor can inspect ownership, expiry, cadence and recovery errors, not tokens. */
export function inspectUsageLease(ledger: UsageLedger, name: string, at: number = Date.now(), owner?: string): UsageLeaseInspection {
  return ledger.leases.inspect(name, at, owner);
}

/** Dashboard parent after termination only. Preserve schedule and diagnostics.
 * Never clears another worker or process identity. Pi uses TTL/PID recovery. */
export function releaseUsageProcessLeases(file: string, owner: string): void {
  let db: Db | undefined;
  try {
    const snapshot = openDbReadOnly(file, { busyTimeoutMs: LEASE_BUSY_MS });
    if (!snapshot) return;
    try { assertUsageCurrent(snapshot); } finally { snapshot.close(); }
    db = openDb(file, { fileMustExist: true, busyTimeoutMs: LEASE_BUSY_MS, checkpointOnClose: false });
    db.prepare(`UPDATE leases SET owner=NULL, token=NULL, acquired_at=NULL, expires_at=NULL,
      owner_pid=NULL, owner_host=NULL WHERE name IN ('ingest', 'counter')
      AND owner=? AND owner_pid=? AND owner_host=?`).run(owner, process.pid, hostname());
  } catch { /* Best effort under a stuck writer; expiry still fences recovery. */ }
  finally { try { db?.close(); } catch { /* no handle retained */ } }
}
