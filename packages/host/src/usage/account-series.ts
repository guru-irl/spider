import { createHash } from "node:crypto";
import { anchor, seriesPeriod, timeline, type AccountInterval, type CountedCall, type SeriesEvidence, type SeriesKey,
  type SeriesPoint } from "./account-intervals.js";
import { calibrationFallback, type InternalCalibrationService } from "./calibration.js";
import type { AicDisplay, CalibrationResult, Period } from "./dashboard-contract.js";
import { DAY_MS, decodeCursor, encodeCursor, invalidQuery, safeTimestamp, validatePage } from "./dashboard-selection.js";

export { seriesKey, type AccountPoll, type AccountInterval, type CountedCall, type SeriesEvidence, type SeriesKey } from "./account-intervals.js";

type Mode = "auto" | "off";
export type SeriesSource = {
  now(): number;
  /** All versions and reads must come from one snapshot. Include in-place changes. */
  revision(key: SeriesKey): Readonly<Record<"evidence" | "membership" | "coverage" | "price" | "selection", string>>;
  read(key: SeriesKey, period: Period): SeriesEvidence;
};
export type AccountCorrection = (call: CountedCall, endpoint: number) => AicDisplay & { factor: number | null };
export interface AccountCalibration extends InternalCalibrationService {
  readonly key: SeriesKey;
  intervals(period: Period): readonly AccountInterval[];
  /** Pin one revision for a projection. Do not retain across dashboard reads. */
  correction(mode: Mode): AccountCorrection;
}

function validate({ start, end }: Period): void {
  if (!safeTimestamp(start) || !safeTimestamp(end) || end < start || end - start > 366 * DAY_MS) invalidQuery();
}
function intervals(rows: readonly SeriesPoint[], period: Period): AccountInterval[] {
  validate(period);
  const result: AccountInterval[] = [];
  for (let i = anchor(rows, period.start) + 1; i < rows.length && rows[i]!.at <= period.end; i++) {
    const span = rows[i]!.span;
    if (span && span.start >= period.start) result.push(span);
  }
  return result;
}
/** Whole chronological spans only. No interpolation at query boundaries. */
export function readSeries(input: SeriesEvidence, key: SeriesKey, period: Period): readonly AccountInterval[] {
  const billing = seriesPeriod(key);
  return billing ? intervals(timeline(input, key, billing), period) : [];
}

const stable = (value: number) => Number(value.toPrecision(12));
type FitPoint = SeriesPoint & { fit: CalibrationResult };
/** Each interval enters and leaves the trailing window once. Gaps start a
 * new chain, so neither the fit nor back-application can cross them. */
function fitSeries(points: readonly SeriesPoint[]): FitPoint[] {
  let first = 0, cost = 0, delta = 0;
  return points.map((point, i) => {
    const span = point.span;
    if (!span || span.publishedEstimate === null) {
      first = i + 1; cost = delta = 0;
      return { ...point, fit: { ...calibrationFallback(), unpricedCalls: span?.unpricedCalls ?? 0 } };
    }
    const cutoff = point.at - 7 * DAY_MS;
    while (first < i && points[first]!.span!.start < cutoff) {
      const expired = points[first++]!.span!;
      cost -= expired.publishedEstimate!; delta -= expired.counterDelta;
    }
    if (first === i) cost = delta = 0;
    cost += span.publishedEstimate; delta += span.counterDelta;
    const start = points[first]!.span!.start, coveredHours = (point.at - start) / 3600000;
    const fit = calibrationFallback();
    if (Number.isFinite(cost) && Number.isFinite(delta) && cost >= 0 && delta >= 0) {
      Object.assign(fit, { windowStart: start, windowEnd: point.at, coveredHours, computedAic: cost, counterDelta: delta });
      if (coveredHours >= 24 && stable(cost) >= 500) {
        const ratio = delta / cost;
        if (stable(ratio) < 0.05 || stable(ratio) > 2) fit.status = "implausible";
        else { fit.status = "calibrated"; fit.factor = ratio; }
      }
    }
    return { ...point, fit };
  });
}
function lookup(rows: readonly FitPoint[], end: number): CalibrationResult {
  const point = rows[anchor(rows, end)];
  return point && end <= point.until ? point.fit : calibrationFallback();
}
const published: AccountCorrection = call => ({ publishedAic: call.aic, primaryAic: call.aic, factor: null, basis: "published" });

/** The cache belongs to exactly one account and billing period. A new
 * revision replaces it wholesale, including negative and earliest results. */
export function createAccountCalibration(input: SeriesKey, source: SeriesSource): AccountCalibration {
  const key = Object.freeze({ ...input }), period = seriesPeriod(key) ?? invalidQuery();
  let cached: { version: string; rows: FitPoint[]; earliest: CalibrationResult } | undefined;
  function snapshot() {
    const r = source.revision(key);
    const version = JSON.stringify([r.evidence, r.membership, r.coverage, r.price, r.selection]);
    if (cached?.version !== version) {
      const rows = fitSeries(timeline(source.read(key, { ...period }), key, period));
      const earliest = rows.find(p => p.fit.status === "calibrated")?.fit ?? calibrationFallback();
      cached = { version, rows, earliest };
    }
    return cached;
  }
  function atMany(ends: readonly number[], mode: Mode): CalibrationResult[] {
    if (ends.length > 200 || ends.some(end => !safeTimestamp(end)) || Math.max(...ends) - Math.min(...ends) > 366 * DAY_MS) invalidQuery();
    if (!ends.length || mode === "off") return ends.map(() => calibrationFallback(mode));
    const { rows } = snapshot();
    return ends.map(end => ({ ...lookup(rows, end) }));
  }
  return {
    key, atMany,
    current: mode => atMany([source.now()], mode)[0]!,
    at: (end, mode) => atMany([end], mode)[0]!,
    earliest: mode => mode === "off" ? calibrationFallback(mode) : { ...snapshot().earliest },
    intervals: range => intervals(snapshot().rows, range),
    windows(range, mode) {
      validate(range);
      if (mode === "off") return [{ from: range.start, calibration: calibrationFallback(mode) }];
      const { rows } = snapshot();
      const changes = [{ from: range.start, calibration: { ...lookup(rows, range.start) } }];
      for (let i = Math.max(0, anchor(rows, range.start)); i < rows.length && rows[i]!.at <= range.end; i++) {
        const p = rows[i]!, expiry = p.until + 1;
        if (p.at > range.start) changes.push({ from: p.at, calibration: { ...p.fit } });
        if (expiry > range.start && expiry <= range.end && expiry < (rows[i + 1]?.at ?? Infinity)) {
          changes.push({ from: expiry, calibration: calibrationFallback() });
        }
      }
      return changes;
    },
    history(range, page, mode) {
      validate(range); validatePage(page, 31);
      if (mode === "off") return { rows: [], nextCursor: null };
      const state = snapshot(), query = { key, range, limit: page.limit };
      const revision = `account-series:${createHash("sha256").update(state.version).digest("hex")}`;
      let day = Math.floor(range.start / DAY_MS) * DAY_MS;
      if (page.cursor) {
        const [next] = decodeCursor(page.cursor, "account-history", revision, query);
        if (typeof next !== "number" || !safeTimestamp(next) || next % DAY_MS || next < day || next >= range.end) invalidQuery();
        day = next;
      }
      const rows = [];
      for (; day < range.end && rows.length < page.limit; day += DAY_MS) {
        rows.push({ day, calibration: { ...lookup(state.rows, Math.min(day + DAY_MS, range.end) - 1) } });
      }
      return { rows, nextCursor: day < range.end ? encodeCursor("account-history", revision, query, [day]) : null };
    },
    correction(mode) {
      if (mode === "off") return published;
      const { rows, earliest } = snapshot();
      return (call, end) => {
        if (!call.key || call.key.account !== key.account || call.key.resetEnd !== key.resetEnd || call.overlap
          || call.aic === null || call.uncertaintyMs === null || !safeTimestamp(call.uncertaintyMs)
          || !safeTimestamp(end) || !safeTimestamp(call.at) || call.at > end) return published(call, end);
        const at = lookup(rows, end);
        const back = earliest.windowEnd !== null && end < earliest.windowEnd && at.status === "uncalibrated";
        const fit = back ? earliest : at;
        if (fit.factor === null || fit.windowStart === null || fit.windowEnd === null
          || call.at - call.uncertaintyMs < fit.windowStart || call.at + call.uncertaintyMs >= fit.windowEnd
          || !Number.isFinite(call.aic * fit.factor)) return published(call, end);
        return { publishedAic: call.aic, primaryAic: call.aic * fit.factor, factor: fit.factor,
          basis: back ? "back-applied" : "calibrated" };
      };
    },
  };
}

/** Project selected charges before grouping by day, session or component. */
export function createAccountCorrection(services: readonly AccountCalibration[], mode: Mode): AccountCorrection {
  const accounts = new Map<string, Map<number, AccountCorrection>>();
  for (const service of services) {
    const { account, resetEnd } = service.key;
    const periods = accounts.get(account) ?? new Map<number, AccountCorrection>();
    if (periods.has(resetEnd)) invalidQuery();
    periods.set(resetEnd, service.correction(mode));
    accounts.set(account, periods);
  }
  return (call, end) => {
    const correct = call.key && accounts.get(call.key.account)?.get(call.key.resetEnd);
    return (correct ?? published)(call, end);
  };
}

/** Footer and All totals have no single correction basis. Preserve null when
 * nothing was priced and the known subtotal when only some rows were priced. */
export function sumAccountCosts(calls: Iterable<CountedCall>, correct: AccountCorrection, endpoint: (call: CountedCall) => number):
  Pick<AicDisplay, "publishedAic" | "primaryAic"> {
  let publishedAic: number | null = null, primaryAic: number | null = null;
  for (const call of calls) {
    if (call.aic === null) continue;
    const row = correct(call, endpoint(call));
    publishedAic = (publishedAic ?? 0) + call.aic;
    primaryAic = (primaryAic ?? 0) + row.primaryAic!;
  }
  return { publishedAic: Number.isFinite(publishedAic) ? publishedAic : null,
    primaryAic: Number.isFinite(primaryAic) ? primaryAic : null };
}

/** AIC only. Every selected account must cover the exact same window.
 * No combined factor, inferred balance or repeated elapsed time. */
export function combinedCounter(services: readonly AccountCalibration[], range: Period): {
  counterDelta: number; coveredHours: number;
} | null {
  if (!services.length || range.end <= range.start) return null;
  const seen = new Set<string>();
  let counterDelta = 0;
  for (const service of services) {
    if (seen.has(service.key.account) || service.key.resetEnd !== services[0]!.key.resetEnd) return null;
    seen.add(service.key.account);
    let cursor = range.start;
    for (const span of service.intervals(range)) {
      if (span.start !== cursor || span.withheld !== null) return null;
      cursor = span.end; counterDelta += span.counterDelta;
    }
    if (cursor !== range.end) return null;
  }
  return Number.isFinite(counterDelta) ? { counterDelta, coveredHours: (range.end - range.start) / 3600000 } : null;
}
