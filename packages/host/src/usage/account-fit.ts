import { databaseRows, localCoverage, MAX_POLLS, type DashboardFitInput, type FitCharge } from "./account-fit-db.js";
import { seriesPeriod } from "./account-intervals.js";
import { sourcesFor, type ChargeKey } from "./account-scope.js";
import { createAccountCalibration, seriesKey, type AccountCalibration, type AccountCorrection, type AccountInterval,
  type AccountPoll, type SeriesKey } from "./account-series.js";
import { calibrationFallback, type InternalCalibrationService } from "./calibration.js";
import type { DashboardQueryContext, Period } from "./dashboard-contract.js";
import { DAY_MS, decodeCursor, encodeCursor, invalidQuery, safeTimestamp, validatePage } from "./dashboard-selection.js";

export type { DashboardFitInput, FitCharge, FitRows } from "./account-fit-db.js";
export type DashboardFit = {
  readonly calibration: InternalCalibrationService;
  /** Whole spans in chronological order. Do not serialize the private evidence fields. */
  intervals(period: Period): readonly AccountInterval[];
  chargeFactor(key: ChargeKey, id: string, ts: number, aic: number, endpoint: number): number | null;
};
type Mode = DashboardQueryContext["calibrationMode"];
const token = (key: SeriesKey) => JSON.stringify([key.account, key.resetEnd]);
function validate(range: Period) {
  if (!safeTimestamp(range.start) || !safeTimestamp(range.end) || range.end < range.start || range.end - range.start > 366 * DAY_MS) invalidQuery();
}

function exclude(complete: readonly Period[], external: readonly Period[]): readonly Period[] {
  let result = complete;
  for (const { start, end } of external) {
    if (!safeTimestamp(start) || !safeTimestamp(end) || start >= end) return [];
    result = result.flatMap(r => r.end <= start || r.start >= end ? [r] : [
      ...(r.start < start ? [{ start: r.start, end: start }] : []), ...(r.end > end ? [{ start: end, end: r.end }] : []),
    ]);
  }
  return result;
}

// Pages bound both SQL selection and memory. Never accept the prefix of a
// truncated page. Keep negative lookups too: an unresolved charge must not
// trigger another read every time a consumer visits the same day.
// Sixteen blocks cover a 366-day query plus the bounding reset periods.
const block = 32 * DAY_MS;
type Bounds = { key: SeriesKey; first: number; last: number };
type Page = { polls: AccountPoll[]; charges: Map<string, FitCharge>; bounds: Map<string, Bounds> };
function pages(ctx: DashboardQueryContext, input: DashboardFitInput, now: number) {
  let read = input.read;
  const cache = new Map<number, Page | null>();
  function load(start: number): Page | null {
    const end = Math.min(start + block, now + 1);
    read ??= databaseRows(ctx, input);
    const bounds = new Map<string, Bounds>();
    const rows = read({ start, end }), polls: AccountPoll[] = [], charges = new Map<string, FitCharge>();
    for (const p of rows.polls) {
      if (safeTimestamp(p.at) && (p.at < start || p.at >= end)) continue;
      if (polls.length >= MAX_POLLS) return null;
      polls.push(p);
      if (!p.login || !p.resetEnd || !safeTimestamp(p.at)) continue;
      const key = { account: p.login, resetEnd: p.resetEnd }, id = token(key);
      const found = bounds.get(id);
      if (found) { found.first = Math.min(found.first, p.at); found.last = Math.max(found.last, p.at); }
      else {
        const billing = seriesPeriod(key);
        if (billing && p.at >= billing.start && p.at < billing.end) bounds.set(id, { key, first: p.at, last: p.at });
        // At most three monthly periods per picker account can touch one page.
        if (bounds.size > 3 * 64) return null;
      }
    }
    let count = 0;
    for (const c of rows.calls) {
      if (safeTimestamp(c.at) && (c.at < start || c.at >= end)) continue;
      if (!c.id || ++count > 65536) return null;
      const prior = charges.get(c.id);
      if (!prior) charges.set(c.id, c);
      else {
        // Multiple witnesses are not multiple charges. Keep the uncertainty
        // within this charge's billing period, never choose one of the payers.
        if (prior.at !== c.at || prior.aic !== c.aic) return null;
        charges.set(c.id, { id: c.id, at: c.at, aic: c.aic, kind: "unknown", key: null, uncertaintyMs: null, overlap: true });
      }
    }
    return { polls, charges, bounds };
  }
  return (range: Period): Page[] => {
    const result = [];
    for (let start = Math.floor(range.start / block) * block; start < range.end && start <= now; start += block) {
      if (!cache.has(start)) {
        if (cache.size >= 16) return [];
        cache.set(start, load(start));
      }
      const page = cache.get(start);
      if (!page) return [];
      result.push(page);
    }
    return result;
  };
}

/** A provider sum is meaningful only when all required accounts observed the
 * same whole span in the same billing period. It is never a correction ratio. */
function combined(services: readonly AccountCalibration[], range: Period, members: ReadonlySet<string>): AccountInterval[] {
  if (!members.size) return [];
  const sums = new Map<string, { accounts: Set<string>; span: AccountInterval }>();
  for (const service of services) {
    if (!members.has(service.key.account)) return [];
    for (const row of service.intervals(range)) {
      if (row.withheld !== null || row.publishedEstimate === null) continue;
      const id = `${service.key.resetEnd}:${row.start}:${row.end}`;
      const prior = sums.get(id);
      if (!prior) sums.set(id, { accounts: new Set([service.key.account]), span: { ...row, ratio: null } });
      else {
        const s = prior.span;
        prior.accounts.add(service.key.account);
        const counterDelta = s.counterDelta + row.counterDelta, publishedEstimate = s.publishedEstimate! + row.publishedEstimate;
        prior.span = { ...s, counterDelta, publishedEstimate, difference: counterDelta - publishedEstimate,
          direct: s.direct + row.direct, inferred: s.inferred + row.inferred };
      }
    }
  }
  return [...sums.values()].filter(({ accounts, span }) => accounts.size === members.size
    && Number.isFinite(span.counterDelta) && Number.isFinite(span.publishedEstimate)).map(v => v.span).sort((a, b) => a.start - b.start);
}

/** Per-account fitting is deferred. Scoped reads use published prices only. */
export function createDashboardFit(_ctx: DashboardQueryContext, _input: DashboardFitInput = {}): Omit<DashboardFit, "chargeFactor"> & { chargeFactor: undefined } {
  const calibration: InternalCalibrationService = {
    current: calibrationFallback,
    at: (_end, mode) => calibrationFallback(mode),
    earliest: calibrationFallback,
    atMany: (ends, mode) => ends.map(() => calibrationFallback(mode)),
    history: () => ({ rows: [], nextCursor: null }),
    windows: () => [],
  };
  return { calibration, intervals: () => [], chargeFactor: undefined };
}

/** Deferred implementation; not connected to production reads. */
export function createDeferredDashboardFit(ctx: DashboardQueryContext, input: DashboardFitInput = {}): DashboardFit {
  const { scope } = sourcesFor(ctx), now = ctx.now();
  const read = pages(ctx, input, now);
  const services = new Map<string, AccountCalibration>();
  const corrections = new Map<string, AccountCorrection>();
  const revision = { evidence: ctx.revision, membership: ctx.revision, coverage: ctx.revision, selection: ctx.revision, price: ctx.revision };
  let cut: number | null | undefined;
  function coverage(key: SeriesKey, period: Period) {
    const chargeKey = { accountId: key.account, resetKey: new Date(key.resetEnd).toISOString().slice(0, 10) };
    if (cut === undefined && !input.complete) cut = input.read || input.projected ? null : localCoverage(ctx);
    const ranges = input.complete?.(chargeKey, period) ?? (cut == null ? [] : [{ start: period.start, end: Math.min(period.end, cut) }]);
    return exclude(ranges, input.external?.(chargeKey, period) ?? []);
  }
  function service(key: SeriesKey): AccountCalibration {
    const id = token(key);
    let current = services.get(id);
    if (!current) {
      current = createAccountCalibration(key, {
        now: () => now, revision: () => revision,
        read(k, period) {
          const selected = read(period);
          function* calls() {
            for (const page of selected) for (const c of page.charges.values()) {
              const radius = c.uncertaintyMs ?? 0;
              if (safeTimestamp(c.at) && (c.at + radius < period.start || c.at - radius >= period.end)) continue;
              yield c;
            }
          }
          // A different source can report a contradictory reset without
          // participating in this key's sequence. Never fit their overlap.
          const conflicts: Period[] = [];
          for (const page of selected) for (const { key: other } of page.bounds.values()) {
            if (other.account === k.account && other.resetEnd !== k.resetEnd) conflicts.push(seriesPeriod(other)!);
          }
          // A withheld price still exposes the observed delta. Reject the
          // readings themselves so a contradictory delta cannot be counted twice.
          const polls = selected.flatMap(page => page.polls);
          const usable = conflicts.length ? polls.map(p => p.login === k.account && conflicts.some(r => p.at >= r.start && p.at < r.end)
            ? { ...p, credits: null } : p) : polls;
          return { polls: usable, calls: calls(), complete: exclude(coverage(k, period), conflicts) };
        },
      });
      services.set(id, current);
    }
    return current;
  }
  function matching(range: Period): AccountCalibration[] {
    if (scope.kind === "unknown" || range.start > now) return [];
    const keys = new Map<string, SeriesKey>();
    // Include the leading freshness window for a query between observations.
    const first = Math.max(0, range.start - 7 * DAY_MS);
    for (const page of read({ start: first, end: range.end + 1 })) for (const [id, bounds] of page.bounds) {
      const { key } = bounds;
      if (bounds.last < first || bounds.first > range.end || key.resetEnd <= range.start
        || (scope.kind === "account" && key.account !== scope.id)) continue;
      keys.set(id, key);
    }
    return [...keys.values()].map(service);
  }
  function single(at: number) {
    if (!safeTimestamp(at)) invalidQuery();
    if (scope.kind !== "account") return;
    const found = matching({ start: at, end: at });
    return found.length === 1 ? found[0] : undefined;
  }
  const at = (end: number, mode: Mode) => mode === "off" ? calibrationFallback(mode) : single(end)?.at(end, mode) ?? calibrationFallback(mode);
  const calibration: InternalCalibrationService = {
    at, current: mode => at(now, mode),
    earliest: mode => mode === "off" ? calibrationFallback(mode) : single(now)?.earliest(mode) ?? calibrationFallback(mode),
    atMany(ends, mode) {
      if (ends.length > 200 || Math.max(...ends) - Math.min(...ends) > 366 * DAY_MS || ends.some(ts => !safeTimestamp(ts))) invalidQuery();
      return ends.map(end => at(end, mode));
    },
    windows(range, mode) {
      validate(range);
      const changes = new Set([range.start]);
      if (scope.kind === "account" && mode !== "off" && range.start <= now && range.end > now) changes.add(now + 1);
      if (scope.kind === "account" && mode !== "off") for (const s of matching(range)) {
        for (const w of s.windows(range, mode)) changes.add(w.from);
      }
      return [...changes].sort((a, b) => a - b).map(from => ({ from, calibration: at(from, mode) }));
    },
    history(range, page, mode) {
      validate(range); validatePage(page, 31);
      if (mode === "off" || scope.kind !== "account") return { rows: [], nextCursor: null };
      const query = { range, limit: page.limit, scope };
      let day = Math.floor(range.start / DAY_MS) * DAY_MS;
      if (page.cursor) {
        const [next] = decodeCursor(page.cursor, "fit-history", ctx.revision, query);
        if (typeof next !== "number" || !safeTimestamp(next) || next % DAY_MS || next < day || next >= range.end) invalidQuery();
        day = next;
      }
      const rows = [];
      for (; day < range.end && rows.length < page.limit; day += DAY_MS) {
        rows.push({ day, calibration: at(Math.min(day + DAY_MS, range.end) - 1, mode) });
      }
      return { rows, nextCursor: day < range.end ? encodeCursor("fit-history", ctx.revision, query, [day]) : null };
    },
  };
  return {
    calibration,
    intervals(range) {
      validate(range);
      const selected = matching(range);
      if (scope.kind === "all") return combined(selected, range, new Set(input.members ?? ctx.accountOptions?.().map(a => a.id)));
      return selected.flatMap(s => s.intervals(range)).sort((a, b) => a.start - b.start);
    },
    chargeFactor(key, id, ts, aic, endpoint) {
      if (ctx.calibrationMode === "off" || scope.kind === "unknown" || (scope.kind === "account" && key.accountId !== scope.id)
        || !safeTimestamp(ts) || !safeTimestamp(endpoint) || endpoint > now || ts > endpoint || !Number.isFinite(aic) || aic < 0) return null;
      const call = read({ start: ts, end: ts + 1 })[0]?.charges.get(id);
      if (!call?.key || call.at !== ts || call.aic !== aic || call.key.account !== key.accountId || endpoint >= call.key.resetEnd) return null;
      const index = JSON.stringify([key.accountId, key.resetKey]);
      let correct = corrections.get(index);
      if (!correct) {
        const k = seriesKey(key.accountId, key.resetKey);
        if (!k || k.account !== key.accountId || key.resetKey.length !== 10 || k.resetEnd !== call.key.resetEnd || !seriesPeriod(k)) return null;
        correct = service(k).correction(ctx.calibrationMode);
        corrections.set(index, correct);
      }
      return correct(call, endpoint).factor;
    },
  };
}
