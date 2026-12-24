import { randomUUID } from "node:crypto";
import { openDbReadOnly, type Db } from "@spider/db-core";
import { assertUsageCurrent, UsageUpgradeRequiredError } from "./migrate.js";
import { counterSnapshotIsFresh } from "./counter-freshness.js";
import { calibrationFallback, createCalibrationService, type InternalCalibrationService } from "./calibration.js";
import { resolveAccount, type DashboardSources } from "./account-scope.js";
import { usageProjectionState } from "./usage-projection.js";
import { createTerminalObserver, terminalBinding } from "./terminal-binding.js";
import { safeTimestamp } from "./dashboard-selection.js";
import { COPILOT_RATE_VERSIONS } from "./rates.js";
import { DashboardQueryError, type DashboardReader, type ReaderOptions, type DashboardQueryContext, type DashboardCounter, type DashboardStatus, type DashboardIngestState } from "./dashboard-contract.js";

// Never consult the global fitter for a scoped request, including its caches.
const publishedOnly = Object.freeze<InternalCalibrationService>({
  current: calibrationFallback,
  at: (_end, mode) => calibrationFallback(mode),
  earliest: calibrationFallback,
  atMany: (ends, mode) => ends.map(() => calibrationFallback(mode)),
  history: () => ({ rows: [], nextCursor: null }),
  windows: () => [],
});

export function readDashboardCounter(db: Db, now: number, sources?: DashboardSources): DashboardCounter {
  const nextPoll = sources && (sources.scope.kind !== "all" || sources.projected) ? "NULL" : "(SELECT next_due_at FROM leases WHERE name='counter')";
  const row = sources?.multipleAccounts ? undefined : db.prepare(`SELECT ts, credits_used AS creditsUsed, entitlement, remaining, reset_date AS resetDate,
    ${nextPoll} AS nextPollAt
    FROM ${sources?.counters ?? "counter_snapshots"} ORDER BY ts DESC, rowid DESC LIMIT 1`).get() as
    { ts: number; creditsUsed: number; entitlement: number | null; remaining: number | null; resetDate: string | null; nextPollAt: number | null } | undefined;
  const nonnegative = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0 ? value : null;
  if (!row || !safeTimestamp(row.ts) || nonnegative(row.creditsUsed) === null) {
    return { ts: null, creditsUsed: null, entitlement: null, remaining: null, resetDate: null, ageMs: null, availability: "unavailable", nextPollAt: null };
  }
  return { ts: row.ts, creditsUsed: row.creditsUsed, entitlement: nonnegative(row.entitlement), remaining: nonnegative(row.remaining),
    resetDate: row.resetDate?.slice(0, 160) ?? null, ageMs: Math.max(0, now - row.ts), nextPollAt: row.nextPollAt,
    availability: counterSnapshotIsFresh({ ts: row.ts, creditsUsed: row.creditsUsed, raw: {} }, now, row.nextPollAt) ? "available" : "stale" };
}

function sqliteQueryError(error: unknown, schemaVersion?: number): DashboardQueryError | undefined {
  if (error instanceof DashboardQueryError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return undefined;
  if (code === "SQLITE_ERROR" && schemaVersion !== undefined && schemaVersion < 4 &&
    error instanceof Error && /^no such table: (?:sessions|session_metadata_import)\b/.test(error.message)) return new DashboardQueryError("ledger-unavailable");
  if (/^SQLITE_(NOTADB|CORRUPT)(_|$)/.test(code)) return new DashboardQueryError("unsupported-schema");
  if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) return new DashboardQueryError("busy");
  if (/^SQLITE_(CANTOPEN|IOERR)(_|$)/.test(code)) return new DashboardQueryError("ledger-unavailable");
  return undefined;
}

export function openDashboardReader(file: string, options: ReaderOptions): DashboardReader | undefined {
  if (typeof options.calibrationMode !== "function") throw new TypeError("calibrationMode must be a function");
  let opened: Db | undefined;
  try {
    const db = opened = openDbReadOnly(file, { busyTimeoutMs: 250 });
    if (!db) return undefined;
    if (db.pragma("user_version") === 0) throw new DashboardQueryError("unsupported-schema");
    try { assertUsageCurrent(db); } catch (error) {
      throw error instanceof UsageUpgradeRequiredError ? new DashboardQueryError("upgrade-required")
        : sqliteQueryError(error) ?? new DashboardQueryError("unsupported-schema");
    }
    db.pragma("query_only=ON");
    const schemaVersion = db.pragma("user_version") as number;
    let replacement: DashboardReader | undefined;
    const upgradedReader = (): DashboardReader | undefined => {
      if (replacement) return replacement;
      // Check outside a snapshot transaction. A v1-v3 reader must not retain
      // schema-dependent statements or selection caches after a writer upgrades.
      if (db.pragma("user_version") === schemaVersion) return undefined;
      const next = openDashboardReader(file, options);
      if (!next) throw new DashboardQueryError("ledger-unavailable");
      db.close();
      return replacement = next;
    };
    // Keep the launcher's owner prefix; a fresh reader generation invalidates old cursors.
    const instanceId = `${options.instanceId}:${randomUUID()}`;
    const revisionStatement = db.prepare("SELECT value FROM ledger_metadata WHERE key='call-selection-revision'");
    const revision = () => {
      const row = revisionStatement.get() as { value: string } | undefined;
      if (!row || !/^\d+$/.test(row.value)) throw new DashboardQueryError("ledger-unavailable");
      return `${instanceId}:${row.value}`;
    };
    const calibration = createCalibrationService(db, { revision });
    const budgetOwner = createTerminalObserver();
    const rates = options.rates ?? COPILOT_RATE_VERSIONS;
    let nextList = 0;
    const snapshotList = () => {
      const table = `usage_account_calls_${++nextList}`;
      let active = true, created = false, built = false;
      // query_only also protects TEMP. The main database is opened read-only;
      // enable TEMP writes only for these synchronous internal statements.
      const writeTemp = (write: () => void) => {
        db.pragma("query_only=OFF");
        try { write(); } finally { db.pragma("query_only=ON"); }
      };
      return {
        materialize(condition: string): string | undefined {
          if (!active) return;
          if (!built) writeTemp(() => {
            db.raw.exec(`CREATE TEMP TABLE ${table}(id INTEGER PRIMARY KEY)`);
            created = true;
            // account_history's validity rules, grouped by the already joined
            // call rowid to avoid looking up each call a second time.
            db.prepare(`INSERT INTO temp.${table} SELECT c.rowid FROM account_assignments a
              CROSS JOIN call_occurrences o ON o.occurrence=a.occurrence AND o.retained=1
              CROSS JOIN calls c ON c.id=o.call_id AND c.source_generation=o.source_generation
              WHERE NOT EXISTS (SELECT 1 FROM history_dirty d WHERE d.lo<=a.at AND d.hi>=a.at
                AND (d.lo<a.at OR d.after_id<a.occurrence))
              GROUP BY c.rowid HAVING count(*)=1 AND a.kind='inferred' AND ${condition}`).run();
            built = true;
          });
          return `SELECT id FROM temp.${table}`;
        },
        close() {
          active = false;
          if (created) writeTemp(() => db.raw.exec(`DROP TABLE temp.${table}`));
        },
      };
    };
    const readStatus = (now: number, sources: DashboardSources): DashboardStatus => {
      const metadata = db.prepare("SELECT key,value FROM ledger_metadata WHERE key IN ('worker-snapshot','backfill-state')").all() as { key: string; value: string }[];
      let published: { health?: { lastIngestAt?: number }; backfill?: DashboardIngestState["backfill"]; ingestRole?: DashboardIngestState["role"] } = {};
      try { published = JSON.parse(metadata.find(row => row.key === "worker-snapshot")?.value ?? "{}"); } catch { /* unavailable publication */ }
      if (!published || typeof published !== "object") published = {};
      const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
      const supplied = options.ingestStatus?.();
      const last = supplied ? supplied.lastIngestAt : published.health?.lastIngestAt ?? null;
      const lastIngestAt = last !== null && safeTimestamp(last) ? last : null;
      const backfill = supplied?.backfill ?? metadata.find(row => row.key === "backfill-state")?.value ?? published.backfill;
      const role = supplied?.role ?? published.ingestRole ?? "inactive";
      const codes = ["usage-ingest-failed", "usage-ingest-lease-lost", "usage-ingest-lease-busy", "usage-ledger-unavailable"];
      const ingest: DashboardIngestState = {
        role: ["owner", "follower", "standby", "inactive"].includes(role) ? role : "inactive",
        lastIngestAt, backfill: backfill === "running" || backfill === "complete" || backfill === "failed" ? backfill : "pending",
        errorCode: supplied?.errorCode ? codes.includes(supplied.errorCode) ? supplied.errorCode : "usage-ingest-failed" : null,
        ...(supplied?.progress ? { progress: { sourcesCompleted: count(supplied.progress.sourcesCompleted), sourcesTotal: count(supplied.progress.sourcesTotal) } } : {}),
      };
      return { serverBuild: options.serverBuild, schemaVersion: db.pragma("user_version") as number, rateVersions: rates.map(rate => rate.id),
        ingest: { ...ingest, ageMs: lastIngestAt === null ? null : Math.max(0, now - lastIngestAt),
          stale: lastIngestAt === null || now < lastIngestAt || now - lastIngestAt > 120000 },
        counter: readDashboardCounter(db, now, sources) };
    };
    const mapped = <T>(read: () => T): T => {
      try { return read(); } catch (error) { throw sqliteQueryError(error, schemaVersion) ?? new DashboardQueryError("internal"); }
    };
    const reader: DashboardReader = {
      revision: () => mapped(() => upgradedReader()?.revision() ?? revision()),
      snapshot<T>(read: (ctx: DashboardQueryContext) => T, account?: string): T {
        return mapped(() => {
          const upgraded = upgradedReader();
          if (upgraded) return upgraded.snapshot(read, account);
          const now = options.now();
          const calibrationMode = options.calibrationMode();
          if (calibrationMode !== "auto" && calibrationMode !== "off") throw new TypeError("calibrationMode must return auto or off");
          return db.raw.transaction(() => {
            const localRevision = revision();
            const policy = options.accountPolicy?.();
            const peers = policy?.agents ?? [];
            const image = peers.length && schemaVersion >= 10 ? usageProjectionState(db, peers, now - 120000, now) : undefined;
            const currentRevision = image ? `${localRevision}:${image.revision}` : localRevision;
            const binding = terminalBinding(db, now);
            const list = snapshotList();
            try {
              const resolved = resolveAccount(db, schemaVersion, currentRevision, account, policy?.aliases ?? options.accountAliases, image?.ready,
                () => binding.latest?.accountLogin, list.materialize);
              // Preserve balance and budget selection independently of price eligibility.
              const single = peers.length === 0 && resolved.scope.kind === "all" && binding.price.single;
              const eligible = peers.length === 0 && binding.price.eligible && schemaVersion >= 8;
              const soleAccount = eligible && resolved.scope.kind === "account" &&
                !!resolved.sources.accountKey(binding.price.login ?? null);
              const until = peers.length ? image?.coveredUntil ?? null : undefined;
              const ctx: DashboardQueryContext = { db, instanceId, ...resolved, now: () => now, rates, collectionThrough: until,
                accountBalancesComplete: () => resolved.accountBalancesComplete() && (!peers.length || !!image?.ready && image.complete),
                singleLocal: single, calibration: single && binding.price.eligible || soleAccount ? calibration : publishedOnly, calibrationMode,
                monthlyBudget: single ? options.monthlyBudget : resolved.scope.kind === "account" && options.monthlyBudget ? () => {
                  if (!budgetOwner.observe(binding).budgetBound || !binding.latest) return;
                  const { accountLogin, resetDate } = binding.latest;
                  if (!resolved.sources.counterKey(accountLogin ?? null, resetDate ?? null)) return;
                  const counter = readDashboardCounter(db, now, resolved.sources);
                  if (counter.availability === "available" && counter.resetDate?.slice(0, 10) === resetDate) return options.monthlyBudget?.();
                } : undefined,
                participantActive: options.participantActive,
                status: () => {
                  const status = readStatus(now, resolved.sources);
                  if (until !== undefined) {
                    status.ingest.lastIngestAt = until;
                    status.ingest.ageMs = until === null ? null : now - until;
                    status.ingest.stale = !image?.complete;
                  }
                  return status;
                } };
              if (single) return read({ ...ctx, legacyTerminal: eligible });
              // Per-account fitting is deferred; counter history still supplies pace.
              return read(Object.freeze({ ...ctx, legacyTerminal: soleAccount,
                ...(soleAccount ? {} : { accountIntervals: () => [] }), counterOnlyPace: true }));
            } finally { list.close(); }
          }).deferred();
        });
      },
      close() { if (replacement) replacement.close(); else db.close(); },
    };
    return reader;
  } catch (error) { opened?.close(); throw sqliteQueryError(error) ?? error; }
}
