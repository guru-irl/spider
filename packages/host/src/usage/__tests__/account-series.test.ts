import { expect, it } from "vitest";
import { combinedCounter, createAccountCalibration, createAccountCorrection, readSeries, seriesKey, sumAccountCosts,
  type AccountPoll, type CountedCall, type SeriesEvidence } from "../account-series.js";

const day = 86_400_000, start = Date.UTC(2025, 0, 1), end = start + day;
const a = { account: "a", resetEnd: Date.UTC(2025, 1, 1) }, b = { ...a, account: "b" };
const period = { start, end };
function poll(at: number, credits: number, sequence: number, source = "one", key = a): AccountPoll {
  return { source, sequence, id: `${source}-${sequence}`, state: "ok", at, intervalMs: day, uncertaintyMs: 0,
    credits, login: key.account, resetEnd: key.resetEnd };
}
function call(aic: number, at = start + 1, key = a): CountedCall & { kind: "direct" } {
  return { key, kind: "direct", at, aic, uncertaintyMs: 0, overlap: false };
}
function sample(key = a, price = 500, delta = 600): SeriesEvidence {
  return { polls: [poll(start, 100, 1, key.account, key), poll(end, 100 + delta, 2, key.account, key)],
    calls: [call(price, start + 1, key)], complete: [{ start, end: key.resetEnd }] };
}
const revision = { evidence: "1", membership: "1", coverage: "1", price: "1", selection: "1" };
function service(rows: SeriesEvidence, key = a, now = end) {
  return createAccountCalibration(key, { now: () => now, revision: () => revision, read: () => rows });
}

it("merges staggered readings before differencing, independently of source order and account", () => {
  const rows = { ...sample(), polls: [poll(end, 130, 3), poll(start, 100, 70, "two"), poll(start, 100, 1),
    poll(start + 10, 110, 2), poll(end, 130, 72, "two"), poll(start + 20, 120, 71, "two"), ...sample(b, 5, 9).polls] };
  const spans = readSeries(rows, a, period);
  expect(spans.reduce((sum, span) => sum + span.counterDelta, 0)).toBe(30);
  expect(spans.map(s => s.counterDelta)).toEqual([10, 10, 10]);
  expect(readSeries(rows, b, period).map(s => s.counterDelta)).toEqual([9]);
  expect(readSeries(rows, a, { start: start + 11, end: end - 1 })).toEqual([]);
});

it("does not turn a first-seen zero late in the month into usage", () => {
  const late = start + 3 * day, window = { start: late, end: late + 20 };
  const rows: SeriesEvidence = { polls: [poll(late, 0, 1), poll(late + 10, 100, 2), poll(late + 20, 105, 3)],
    calls: [], complete: [{ start, end: a.resetEnd }] };
  expect(readSeries(rows, a, window).map(span => span.counterDelta)).toEqual([5]);
  const near: SeriesEvidence = { ...rows, polls: [poll(start, 0, 1), poll(start + 10, 5, 2)] };
  expect(readSeries(near, a, { start, end: start + 10 }).map(span => span.counterDelta)).toEqual([5]);
});

it("requires a real UTC reset and a known account without a calendar fallback", () => {
  expect(seriesKey(" A ", "2025-02-01T12:00:00Z")).toEqual(a);
  for (const login of [null, " ", "[redacted]"]) expect(seriesKey(login, "2025-02-01")).toBeNull();
  for (const reset of [null, "2025-02-29", "invalid"]) expect(seriesKey("a", reset)).toBeNull();
  expect(service(sample()).at(a.resetEnd, "auto").factor).toBeNull();
});

it("fits whole intervals once and keeps direct, inferred and signed costs separate", () => {
  const rows = { ...sample(), calls: [call(300, start), { ...call(200), kind: "inferred" as const }, call(500, end), call(30, start, b)] };
  const svc = service(rows);
  expect(svc.intervals(period)).toMatchObject([{ ...period, publishedEstimate: 500, direct: 300, inferred: 200,
    counterDelta: 600, ratio: 1.2, difference: 100, withheld: null, coveredHours: 24 }]);
  const fit = svc.current("auto");
  expect(fit.factor).toBeCloseTo(1.2);
  expect(fit).toMatchObject({ status: "calibrated", computedAic: 500, counterDelta: 600, coveredHours: 24 });
  expect(svc.atMany([end, end - 1, end], "auto").map(f => f.factor)).toEqual([1.2, null, 1.2]);
  expect(svc.windows(period, "auto").at(-1)?.calibration).toEqual(fit);
  expect(svc.earliest("auto")).toEqual(fit);
  expect(service(sample(a, 500, 400)).intervals(period)[0]?.difference).toBe(-100);
});

it("distinguishes measured zero from missing, unpriced, ambiguous and unresolved evidence", () => {
  expect(service({ ...sample(), calls: [] }).intervals(period)[0]).toMatchObject({ publishedEstimate: 0, ratio: null, difference: 600 });
  const unknown = { ...call(2), kind: "unknown" as const, key: null };
  const cases: Partial<SeriesEvidence>[] = [ { complete: [] }, { complete: [{ start: start + 1, end }] },
    ...[unknown, { ...call(1), aic: null }, { ...call(1), uncertaintyMs: null }, { ...call(1), uncertaintyMs: 2 },
      { ...call(1), overlap: true }].map(row => ({ calls: [call(500), row] })) ];
  for (const patch of cases) {
    const svc = service({ ...sample(), ...patch });
    expect(svc.intervals(period)[0]).toMatchObject({ publishedEstimate: null, difference: null, coveredHours: 0 });
    expect(svc.current("auto").factor).toBeNull();
  }
  expect(service({ ...sample(), calls: [call(500), { ...unknown, candidates: ["b"] }] }).current("auto").factor).toBe(1.2);
});

it("does not bridge failed attempts, reversals, switches, contradictory duplicates or uncertain clocks", () => {
  const middle = poll(start + 10, 110, 2);
  for (const barrier of [{ state: "failed" as const }, { login: "b" }, { resetEnd: end }, { uncertaintyMs: null },
    { credits: 80 }, { intervalMs: 1 }, { sequence: 4 }, { at: start }, { uncertaintyMs: 11 }]) {
    const rows = { ...sample(), polls: [poll(start, 100, 1), { ...middle, ...barrier }, poll(end, 700, 3)] };
    expect(service(rows).current("auto").factor, JSON.stringify(barrier)).toBeNull();
  }
  for (const extra of [poll(end, 699, 1, "two"), { ...poll(start + 5, 110, 1, "two"), uncertaintyMs: 6 }]) {
    expect(service({ ...sample(), polls: [...sample().polls, extra] }).current("auto").factor).toBeNull();
  }
});

it("withholds implausible fits without clamping and checks rounded thresholds", () => {
  for (const [price, delta, expected] of [[499, 600, null], [500, 24, null], [500, 25, 0.05], [500, 1000, 2], [500, 1001, null]]) {
    expect(service(sample(a, price!, delta!)).current("auto").factor).toBe(expected);
  }
  expect(service(sample(a, 500 - 1e-11)).current("auto").factor).toBeCloseTo(1.2);
  expect(service(sample(a, 500, 1001)).current("auto").status).toBe("implausible");
  expect(service({ ...sample(), polls: [poll(start, 100, 1), poll(end - 1, 700, 2)] }).current("auto").factor).toBeNull();
});

it("drops old intervals from the trailing week without carrying a fit through an outage", () => {
  const last = start + 8 * day;
  const polls = Array.from({ length: 9 }, (_, i) => poll(start + i * day, i ? 600 + (i - 1) * 500 : 0, i));
  const calls = polls.slice(0, -1).map(p => call(500, p.at + 1));
  const rows = { polls, calls, complete: [{ start, end: last + day }] };
  const svc = service(rows, a, last);
  expect(svc.at(end, "auto").factor).toBe(1.2);
  expect(svc.current("auto")).toMatchObject({ factor: 1, coveredHours: 168, computedAic: 3500 });
  expect(svc.at(last + 3 * day, "auto").factor).toBeNull();
  const broken = service({ ...rows, polls: [...polls, { ...poll(last + 1, 0, 9), state: "pending" }] }, a, last + 1);
  expect(broken.current("auto").factor).toBeNull();
  expect(createAccountCorrection([broken], "auto")(calls.at(-1)!, last + 1).basis).toBe("published");
});

it("reuses a bounded read across consumers and invalidates in-place corrections and cursor history", () => {
  let rev = { ...revision }, rows = sample(), reads = 0;
  const svc = createAccountCalibration(a, { now: () => end, revision: () => rev, read(key, range) {
    expect(key).toEqual(a); expect(range).toEqual({ start, end: a.resetEnd }); reads++; return rows;
  } });
  expect(svc.current("off").status).toBe("off");
  expect(svc.earliest("off").factor).toBeNull();
  expect(reads).toBe(0);
  const range = { start, end: end + day };
  const page = svc.history(range, { limit: 1 }, "auto");
  const follower = createAccountCorrection([svc], "auto");
  expect(follower(call(500), end).primaryAic).toBe(600);
  expect(svc.history(range, { limit: 1, cursor: page.nextCursor! }, "auto").rows[0]?.calibration.factor).toBe(1.2);
  svc.current("auto").factor = 88;
  expect(svc.earliest("auto").factor).toBe(1.2);
  expect(svc.at(end, "auto").factor).toBe(1.2);
  expect(reads).toBe(1);
  for (const field of Object.keys(revision) as (keyof typeof revision)[]) {
    rows = sample(a, 500, 500 + reads);
    rev = { ...rev, [field]: "2" };
    const expected = (500 + reads) / 500;
    expect(svc.current("auto").factor).toBe(expected);
    expect(svc.earliest("auto").factor).toBe(expected);
  }
  expect(() => svc.history(range, { limit: 1, cursor: page.nextCursor! }, "auto")).toThrow();
});

it("corrects rows before summing a same-day switch and leaves uncovered charges at published cost", () => {
  const prior = { ...a, resetEnd: start };
  const rows = [call(100), call(200, start + 2, b), call(20, start + 3, prior), { ...call(5), kind: "unknown" as const, key: null }];
  const left = service(sample());
  for (const delta of [400, 300]) {
    const right = service(sample(b, 500, delta), b);
    const correct = createAccountCorrection([left, right], "auto");
    const total = sumAccountCosts(rows, correct, () => end);
    expect(total.publishedAic).toBe(325);
    expect(total.primaryAic).toBeCloseTo(120 + 200 * delta / 500 + 25);
    expect(correct(rows.at(-1)!, end).factor).toBeNull();
    expect(correct(rows[0]!, start + 2)).toMatchObject({ basis: "back-applied", primaryAic: 120 });
    expect(correct(call(10, end), end).basis).toBe("published");
    expect(createAccountCorrection([left], "off")(rows[0]!, end).primaryAic).toBe(100);
  }
});

it("combines only complete matching counter windows, counting time once and never fitting All", () => {
  const left = service(sample()), right = service(sample(b, 500, 400), b);
  expect(combinedCounter([left, right], period)).toEqual({ counterDelta: 1000, coveredHours: 24 });
  expect(combinedCounter([left, left], period)).toBeNull();
  expect(combinedCounter([left, right], { start: start + 1, end })).toBeNull();
  expect(combinedCounter([left, service({ ...sample(b), complete: [] }, b)], period)).toBeNull();
  expect(combinedCounter([], period)).toBeNull();
});

it("agrees with a per-account calculation on cold and warm reads, even after a prior period changes", () => {
  const prior = { ...a, resetEnd: start };
  for (const old of [400, 700]) {
    const polls = [poll(start - day * 2, 100, 1, "prior", prior), poll(start - day, 100 + old, 2, "prior", prior)];
    const calls = [call(500, start - day - 1, prior)];
    for (const key of [a, b]) {
      let credits = 0;
      for (let i = 0; i <= 12; i++) {
        polls.push(poll(start + i * day, credits, i, key.account, key));
        calls.push(call(500, start + i * day + 1, key));
        credits += key === a ? 500 + 10 * i : 400;
      }
    }
    const rows = { polls, calls, complete: [{ start: start - 2 * day, end: a.resetEnd }] };
    const acct = service(rows), other = service(rows, b), before = service(rows, prior, start - day);
    for (let pass = 0; pass < 2; pass++) {
      expect(before.current("auto").factor).toBeCloseTo(old / 500);
      for (let i = 1; i <= 12; i++) {
        const at = start + i * day;
        const averageIndex = (Math.max(0, i - 7) + i - 1) / 2;
        expect(acct.at(at, "auto").factor).toBeCloseTo(1 + averageIndex / 50);
        expect(other.at(at, "auto").factor).toBeCloseTo(0.8);
      }
    }
    expect(combinedCounter([before, acct], period)).toBeNull();
  }
});

it("another source cannot fill an order gap, and an unresolved tail ends the current fit", () => {
  const rows = sample();
  const gap = { ...rows, polls: [...rows.polls, poll(start, 100, 1, "other"), poll(end + 10, 700, 3, "other")] };
  expect(service(gap).current("auto").factor).toBeNull();
  const tail = service({ ...rows, calls: [call(500), { ...call(1, end + 2), aic: null }] }, a, end + 3);
  expect(tail.at(end, "auto").factor).toBe(1.2);
  expect(tail.current("auto").factor).toBeNull();
  expect(tail.windows({ start: end, end: end + 3 }, "auto").at(-1)?.calibration.factor).toBeNull();
});

it("does not charge a recovery from a regressing sample as another increase", () => {
  const polls = [poll(start, 100, 1), poll(start + 10, 130, 2), poll(start + 20, 100, 1, "two"), poll(end, 130, 2, "two")];
  const spans = readSeries({ ...sample(), polls }, a, period);
  expect(spans.map(row => row.counterDelta)).toEqual([30]);
  expect(service({ ...sample(), polls }).current("auto").factor).toBeNull();
});

it("projects each selected row once and never invents a price or a combined factor", () => {
  let traversals = 0;
  const rows = [call(200), { ...call(300), kind: "inferred" as const }, call(500, start + 2, b),
    { ...call(40), kind: "unknown" as const, candidates: ["c"], key: null }, { ...call(0, start + 1, b), aic: null }];
  const selected = { *[Symbol.iterator]() { traversals++; yield* rows; } };
  const left = service({ ...sample(), calls: selected });
  const right = service({ ...sample(b), calls: selected }, b);
  const correct = createAccountCorrection([left, right], "auto");
  expect(sumAccountCosts(selected, correct, () => end)).toEqual({ publishedAic: 1040, primaryAic: 1140 });
  expect(traversals).toBe(3);
  expect(sumAccountCosts([{ ...call(0), aic: null }], correct, () => end)).toEqual({ publishedAic: null, primaryAic: null });
  expect(sumAccountCosts([call(0)], correct, () => end)).toEqual({ publishedAic: 0, primaryAic: 0 });
});

it("rejects conflicting balances and requires coverage of both poll clock bounds", () => {
  const first = { ...poll(start, 100, 1), remaining: 900 };
  const last = { ...poll(end, 700, 2), remaining: 300 };
  const contradiction = { ...poll(end, 700, 1, "second"), remaining: 200 };
  expect(service({ ...sample(), polls: [first, last, contradiction] }).current("auto").factor).toBeNull();
  const polls = [first, { ...last, uncertaintyMs: 1 }];
  expect(service({ ...sample(), polls, complete: [period] }).current("auto").factor).toBeNull();
  expect(service({ ...sample(), polls }).current("auto").factor).toBe(1.2);
});

it("ignores a known unrelated source but fails closed on an undated local attempt", () => {
  const data = sample();
  const bad = poll(NaN, 10, 1, "other", b);
  expect(service({ ...data, polls: [...data.polls, bad] }).current("auto").factor).toBe(1.2);
  expect(service({ ...data, polls: [...data.polls, { ...bad, source: "a", login: null }] }).current("auto").factor).toBeNull();
});
