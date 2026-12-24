import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "@spider/db-core";
import { acquireUsageLease } from "../lease.js";
import { ingestOnce } from "../ingest.js";
import { createLiveEntryRecorder } from "../account-evidence.js";
import { createDashboardFixture, dashboardBatch, dashboardCall } from "./fixtures/dashboard-ledger.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attribute, reconcileHistory, type Observation } from "../account-history.js";
import type { CallEvidence } from "../account-evidence.js";

const start = Date.UTC(2026, 0, 10), cadence = 600_000, resetEnd = Date.UTC(2026, 1, 1);
const mid: CallEvidence = { occurrence: "one", machine: "first.invalid", proof: "segment", copied: false, aggregate: false,
  at: start + cadence, uncertaintyMs: 5, directAccount: null };
const left: Observation = { source: "first.invalid", id: "a", sequence: 1, state: "ok", login: " Seat-A ", resetEnd,
  at: start, intervalMs: cadence, uncertaintyMs: 0, clockEpoch: "fixture" };
const right: Observation = { ...left, sequence: 2, id: "b", login: "seat-a", at: start + 2 * cadence };

it("accepts the full two-cadence interval but not one extra millisecond of time or uncertainty", () => {
  expect(attribute(mid, [right, left])).toEqual({ kind: "inferred", account: "seat-a", support: ["a", "b"] });
  for (const change of [{ at: right.at + 1 }, { uncertaintyMs: 1 }, { uncertaintyMs: null }, { at: mid.at + 5 },
    { intervalMs: null }, { intervalMs: 30 }, { sequence: 3 }, { sequence: 0 }, { source: "second.invalid" },
    { login: "seat-b" }, { login: null }, { resetEnd: resetEnd + 86400000 }, { resetEnd: null }]) {
    expect(attribute(mid, [left, { ...right, ...change }]).kind).toBe("unknown");
  }
  for (const end of [right.at, Date.UTC(2026, 3, 1)])
    expect(attribute(mid, [{ ...left, resetEnd: end }, { ...right, resetEnd: end }]).kind).toBe("unknown");
});

it("rejects intervening barriers, ties, regressions and ambiguous or copied calls", () => {
  for (const state of ["pending", "failed", "legacy", "ok"] as const) {
    const barrier = { ...left, id: "extra", sequence: 3, state, login: "other" };
    for (const at of [start, mid.at, right.at, mid.at - 10])
      expect(attribute(mid, [left, right, { ...barrier, at }]).kind).toBe("unknown");
  }
  for (const call of [{ ...mid, copied: true }, { ...mid, aggregate: true }, { ...mid, uncertaintyMs: null },
    { ...mid, machine: null, proof: "unknown" as const }]) expect(attribute(call, [left, right]).kind).toBe("unknown");
});

it("rejects an outside observation whose uncertainty overlaps either supporting reading", () => {
  const near = { ...right, at: start + cadence + 1000 };
  expect(attribute(mid, [left, near, { ...near, id: "c", sequence: 3, at: near.at + 100, uncertaintyMs: 100 }]).kind).toBe("unknown");
  expect(attribute(mid, [{ ...left, id: "c", sequence: 0, at: start - 100, uncertaintyMs: 101 }, left, near]).kind).toBe("unknown");
});

it.each([
  ["changed login", { login: "seat-b" }, "login"],
  ["failed poll", { state: "failed" }, "barrier"],
  ["missing sequence", { sequence: 5 }, "barrier"],
  ["changed cadence", { intervalMs: cadence / 2 }, "cadence"],
  ["changed billing month", { resetEnd: Date.UTC(2026, 2, 1) }, "period"],
] as const)("rejects a wide chain with a %s inside it", (_name, change, reason) => {
  const readings = [left, { ...right, at: mid.at }, { ...right, id: "c", sequence: 3 }];
  expect(attribute(mid, readings)).toEqual({ kind: "inferred", account: "seat-a", support: ["a", "c"] });
  readings[1] = { ...readings[1]!, ...change };
  expect(attribute(mid, readings)).toEqual({ kind: "unknown", reason });
});

it("rejects overlapping clock bounds inside a wide chain", () => {
  const readings = [left, { ...right, at: start + cadence },
    { ...right, id: "c", sequence: 3, at: start + 2 * cadence },
    { ...right, id: "d", sequence: 4, at: start + 3 * cadence }];
  const call = { ...mid, at: start + 1.5 * cadence, uncertaintyMs: 1.4 * cadence };
  expect(attribute(call, readings)).toMatchObject({ kind: "inferred" });
  readings[1] = { ...readings[1]!, uncertaintyMs: cadence / 2 };
  readings[2] = { ...readings[2]!, uncertaintyMs: cadence / 2 };
  expect(attribute(call, readings)).toEqual({ kind: "unknown", reason: "clock" });
});

it("splits moved calls by execution source, never by session", () => {
  const polls = [left, right, ...[left, right].map(p => ({ ...p, source: "second.invalid", login: "seat-b" }))];
  expect(attribute(mid, polls)).toMatchObject({ account: "seat-a" });
  expect(attribute({ ...mid, occurrence: "two", machine: "second.invalid" }, polls)).toMatchObject({ account: "seat-b" });
});

describe("local history", () => {
  let f: ReturnType<typeof createDashboardFixture>, collector: string;
  beforeEach(() => {
    vi.useFakeTimers({ now: start, toFake: ["Date", "performance", "hrtime"] });
    f = createDashboardFixture(false);
    collector = (f.db.prepare("SELECT collector FROM usage_source").get() as { collector: string }).collector;
  });
  afterEach(() => { vi.useRealTimers(); f.close(); });
  const results = () => f.db.prepare(`SELECT call_id,occurrence,kind,account,reason,left_id,right_id
    FROM account_history ORDER BY call_id`).all() as { kind: string; account: string | null }[];
  function poll(interval = cadence) {
    const lease = acquireUsageLease(f.ledger, "counter", "owner", Date.now, 120000)!;
    expect(lease.claimPoll(Date.now, interval)).toBe(true);
    vi.advanceTimersByTime(10);
    expect(lease.saveIfCurrent(Date.now, { ts: Date.now(), accountLogin: "Seat-A", resetDate: "2026-02-01", creditsUsed: 4, raw: {} })).toBe(true);
    lease.release();
  }
  function observe(id: string, ts = Date.now() - 20) {
    createLiveEntryRecorder(f.file).record("parent-session", id, Date.now());
    return dashboardCall(id, { ts, requestStartedAt: ts - 10, assistantEntry: true, provider: "github-copilot" });
  }
  function drain() {
    for (let n = 0; n < 20; n++) if (reconcileHistory(f.db, collector, 10) === 0) return;
    throw new Error("history never converged");
  }
  it("infers live and explicitly local child execution from real scans between fenced polls", async () => {
    poll(); vi.advanceTimersByTime(200000);
    const stamp = new Date(Date.now() - 20).toISOString();
    const run = { id: "run", dbPath: "fixture", project: null, repo: null, sessionId: "parent", parentRunId: null,
      role: null, agent: null, name: null, model: null, thinking: null, phase: null, startedAt: start + 100, endedAt: Date.now() - 10 };
    const sources = ["parent", "child"].map(id => {
      const path = join(f.root, id);
      writeFileSync(path, [{ type: "session", version: 3, id, cwd: "fixture", timestamp: stamp },
        { type: "message", id, timestamp: stamp, message: { role: "assistant", timestamp: Date.now() - 50, provider: "github-copilot", model: "fixture",
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } }].map(x => JSON.stringify(x)).join("\n") + "\n");
      return { path, project: null, repo: null, ...(id === "parent" ? { run: null } : { run, localRunOrigin: "local" }) };
    });
    createLiveEntryRecorder(f.file).record("parent", "parent", Date.now());
    await ingestOnce(f.ledger, { sources, runs: [run], errors: [] }, Date.now(), new AbortController().signal);
    expect(f.db.prepare("SELECT raw_provider FROM calls").all()).toEqual(Array(2).fill({ raw_provider: "github-copilot" }));
    drain(); expect(results()).toMatchObject([{ kind: "unknown" }, { kind: "unknown" }]);
    vi.advanceTimersByTime(400000); poll(); drain();
    const ids = f.db.prepare("SELECT attempt_id FROM poll_attempts ORDER BY source_sequence").all() as { attempt_id: string }[];
    expect(results()).toMatchObject(Array(2).fill({ kind: "inferred", account: "seat-a", left_id: ids[0]!.attempt_id, right_id: ids[1]!.attempt_id }));
    f.db.exec("UPDATE runs_meta SET started_at=NULL"); drain();
    expect(results().filter(r => r.kind === "inferred")).toHaveLength(1);
  });
  it.each([1, 3, 40])("replays an early child charge after the closing poll, across %i readings", async interior => {
    poll();
    const ts = start + 100;
    const path = join(f.root, "child");
    const stamp = new Date(ts).toISOString();
    writeFileSync(path, [
      { type: "session", version: 3, id: "child", cwd: "fixture", timestamp: stamp },
      { type: "message", id: "one", timestamp: stamp, message: { role: "assistant", timestamp: ts,
        provider: "github-copilot", model: "fixture", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } },
    ].map(x => JSON.stringify(x)).join("\n") + "\n");
    for (let i = 0; i < interior; i++) { vi.advanceTimersByTime(cadence - 10); poll(); }
    vi.advanceTimersByTime(100);
    const run = { id: "run", dbPath: "fixture", project: null, repo: null, sessionId: "parent", parentRunId: null,
      role: null, agent: null, name: null, model: null, thinking: null, phase: null, startedAt: start + 50, endedAt: Date.now() - 10 };
    await ingestOnce(f.ledger, { sources: [{ path, project: null, repo: null, run, localRunOrigin: "local" }], runs: [run], errors: [] },
      Date.now(), new AbortController().signal);
    drain(); expect(results()).toMatchObject([{ kind: "unknown" }]);
    vi.advanceTimersByTime(cadence - 110); poll();
    const ids = f.db.prepare("SELECT attempt_id FROM poll_attempts ORDER BY source_sequence").pluck().all();
    const inferred = { kind: "inferred", left_id: ids[0], right_id: ids.at(-1) };
    drain(); expect(results()).toMatchObject([inferred]);

    // The affected charge is outside the SQL trigger's two-poll neighborhood.
    const sequence = interior + 1;
    const original = f.db.prepare("SELECT clock_epoch FROM poll_attempts WHERE source_sequence=?").pluck().get(sequence);
    const epoch = f.db.prepare("UPDATE poll_attempts SET clock_epoch=? WHERE source_sequence=?");
    epoch.run(`${original}-restart`, sequence);
    drain(); expect(results()).toMatchObject([{ kind: "unknown", reason: "clock" }]);
    epoch.run(original, sequence);
    drain(); expect(results()).toMatchObject([inferred]);
    f.ledger.insertCounter({ ts: start + interior * cadence + 50, creditsUsed: 4, accountLogin: "foreign", raw: {} });
    drain(); expect(results()).toMatchObject([{ kind: "unknown", reason: "barrier" }]);
    f.db.exec("DELETE FROM counter_snapshots WHERE account_login='foreign'");
    drain(); expect(results()).toMatchObject([inferred]);
  });
  async function ingestChild(times: number[], startedAt: number) {
    const path = join(f.root, "child");
    const stamp = new Date(times[0]!).toISOString();
    writeFileSync(path, [{ type: "session", version: 3, id: "child", cwd: "fixture", timestamp: stamp },
      ...times.map((ts, i) => ({ type: "message", id: `entry-${i}`, timestamp: new Date(ts).toISOString(),
        message: { role: "assistant", timestamp: ts, provider: "github-copilot", model: "fixture",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }))].map(x => JSON.stringify(x)).join("\n") + "\n");
    const run = { id: "run", dbPath: "fixture", project: null, repo: null, sessionId: "parent", parentRunId: null,
      role: null, agent: null, name: null, model: null, thinking: null, phase: null, startedAt, endedAt: Date.now() - 10 };
    await ingestOnce(f.ledger, { sources: [{ path, project: null, repo: null, run, localRunOrigin: "local" }], runs: [run], errors: [] },
      Date.now(), new AbortController().signal);
  }
  async function seedWideRun() {
    poll();
    for (let i = 0; i < 5; i++) { vi.advanceTimersByTime(cadence - 10); poll(); }
    vi.advanceTimersByTime(100);
    await ingestChild([...Array.from({ length: 8 }, (_, i) => start + 100 + i), start + 5 * cadence + 50], start + 50);
    vi.advanceTimersByTime(cadence - 110); poll(); drain();
    expect(results()).toMatchObject(Array(9).fill({ kind: "inferred" }));
  }
  it("finishes a changed wide run in bounded pages", async () => {
    await seedWideRun();
    f.db.exec("UPDATE poll_attempts SET login='other' WHERE source_sequence=4");
    let passes = 0;
    while (passes < 20 && f.db.prepare("SELECT 1 FROM history_dirty LIMIT 1").get()) {
      reconcileHistory(f.db, collector, 3);
      passes++;
    }
    expect(passes).toBeLessThan(20);
    expect(f.db.prepare("SELECT 1 FROM history_dirty LIMIT 1").get()).toBeUndefined();
    expect(results()).toMatchObject(Array(9).fill({ kind: "unknown", reason: "login" }));
  });
  it("retracts a late call when the first reading of its run changes", async () => {
    await seedWideRun();
    f.db.exec("UPDATE poll_attempts SET login='other' WHERE source_sequence=1");
    drain();
    expect(results()).toMatchObject(Array(9).fill({ kind: "unknown", reason: "login" }));
  });
  it.each([[-200, "inferred"], [200, "unknown"]] as const)("bounds a child run at one day (%i ms)", async (offset, kind) => {
    const day = 86_400_000, interval = day / 4;
    poll(interval);
    for (let i = 1; i <= 3; i++) { vi.advanceTimersByTime(interval - 10); poll(interval); }
    if (offset > 0) { vi.advanceTimersByTime(interval - 10); poll(interval); }
    const observed = start + 100 + day + offset;
    vi.advanceTimersByTime(observed - Date.now());
    await ingestChild([start + 110], start + 100);
    const closing = start + (offset < 0 ? day : day + interval);
    vi.advanceTimersByTime(closing - Date.now()); poll(interval); drain();
    expect(results()).toMatchObject([{ kind, ...(kind === "unknown" ? { reason: "clock" } : {}) }]);
    if (kind === "inferred") {
      f.db.exec("UPDATE poll_attempts SET login='other' WHERE source_sequence=5");
      drain(); expect(results()).toMatchObject([{ kind: "unknown", reason: "login" }]);
      f.db.exec("UPDATE poll_attempts SET login='seat-a' WHERE source_sequence=5");
      drain(); expect(results()).toMatchObject([{ kind: "inferred" }]);
    }
  });
  it("uses a bounded index search to expand dirty poll ranges", () => {
    const plans: string[] = [];
    const exec = f.db.exec.bind(f.db);
    vi.spyOn(f.db, "exec").mockImplementation(sql => {
      if (sql.includes("WITH fresh"))
        plans.push(...(f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail));
      return exec(sql);
    });
    f.db.exec("INSERT INTO history_dirty(lo,hi) VALUES(1,2)");
    reconcileHistory(f.db, collector, 10);
    expect(plans).toContainEqual(expect.stringMatching(/^SEARCH o USING INDEX history_order \(at>\? AND at<\?\)/));
    expect(plans.some(detail => /^SCAN o\b/.test(detail))).toBe(false);
  });
  it("rejects a missing snapshot at the end of a wide chain", () => {
    poll(); vi.advanceTimersByTime(cadence - 10); poll();
    vi.advanceTimersByTime(100); f.ledger.apply(dashboardBatch([observe("one", start + 200000)]));
    vi.advanceTimersByTime(cadence - 110); poll(); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.db.exec("DELETE FROM counter_snapshots WHERE ts=(SELECT max(ts) FROM counter_snapshots)");
    drain(); expect(results()).toMatchObject([{ kind: "unknown", reason: "barrier" }]);
  });
  it("assigns a witnessed parent call that crosses a reading", () => {
    poll(); vi.advanceTimersByTime(cadence - 10); poll();
    const call = observe("parent", start + cadence - 20);
    f.ledger.apply(dashboardBatch([call]));
    vi.advanceTimersByTime(cadence - 10); poll(); drain();
    expect(results()).toMatchObject([{ call_id: "parent", kind: "inferred", account: "seat-a" }]);
  });
  it("keeps the witnessed parent charge only while the fork copy agrees", async () => {
    poll(); vi.advanceTimersByTime(200000);
    const parent = join(f.root, "parent.jsonl"), child = join(f.root, "child.jsonl");
    const entry = { type: "message", id: "one", timestamp: new Date(Date.now() - 20).toISOString(),
      message: { role: "assistant", timestamp: Date.now() - 50, provider: "github-copilot", model: "fixture",
        responseId: "response", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } };
    function transcript(path: string, id: string, at: number, parentSession?: string) {
      const header = { type: "session", version: 3, id, cwd: "fixture", timestamp: new Date(at).toISOString(), parentSession };
      writeFileSync(path, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`, { flag: "wx" });
    }
    transcript(parent, "parent", start);
    createLiveEntryRecorder(f.file).record("parent", "one", Date.now());
    await ingestOnce(f.ledger, { sources: [{ path: parent, project: null, repo: null, run: null }], runs: [], errors: [] },
      Date.now(), new AbortController().signal);
    vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "inferred", account: "seat-a" }]);

    const run = { id: "fork", dbPath: "fixture", project: null, repo: null, sessionId: "parent", parentRunId: null,
      role: null, agent: null, name: null, model: null, thinking: null, phase: null, startedAt: Date.now(), endedAt: null };
    transcript(child, "child", Date.now(), parent);
    await ingestOnce(f.ledger, { sources: [{ path: child, project: null, repo: null, run, localRunOrigin: "local" }],
      runs: [run], errors: [] }, Date.now(), new AbortController().signal);
    expect(f.db.prepare("SELECT copied FROM calls WHERE session_id='parent' AND entry_id='one' ORDER BY copied").all())
      .toEqual([{ copied: 0 }, { copied: 1 }]);
    function assignments() {
      drain();
      return f.db.prepare(`SELECT e.proof,h.kind,h.account,h.reason FROM call_evidence e
        JOIN account_history h USING(occurrence) ORDER BY e.copied`).all();
    }
    const inferred = { proof: "live", kind: "inferred", account: "seat-a", reason: null };
    const conflict = { proof: "unknown", kind: "unknown", account: null, reason: "conflict" };
    const copy = { ...conflict, reason: "unsupported" };
    expect(assignments()).toEqual([inferred, copy]);
    // A response fingerprint survives a different amount. Invalidate the cached parent too.
    f.db.exec("UPDATE calls SET input=9 WHERE copied=1");
    expect(assignments()).toEqual([conflict, copy]);
    f.db.exec("UPDATE calls SET input=1 WHERE copied=1");
    expect(assignments()).toEqual([inferred, copy]);
    f.db.exec(`INSERT INTO call_conflicts SELECT 'disputed',id,source_generation FROM calls WHERE copied=1`);
    expect(assignments()).toEqual([conflict, copy]);
    f.db.exec("DELETE FROM call_conflicts WHERE occurrence='disputed'");
    expect(assignments()).toEqual([inferred, copy]);
    f.db.exec("UPDATE call_occurrences SET retained=0 WHERE copied=1");
    expect(assignments()).toEqual([conflict]);
  });
  it("retracts estimates for a late unpaired reading, including equal timestamps", () => {
    poll(); vi.advanceTimersByTime(200000); f.ledger.apply(dashboardBatch([observe("one")]));
    vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.ledger.insertCounter({ ts: start + 100000, creditsUsed: 4, accountLogin: "other", raw: {} });
    expect(results()).toEqual([]); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
    f.db.prepare("UPDATE counter_snapshots SET ts=?,account_login=NULL WHERE account_login='other'").run(start + 10);
    drain(); expect(results()).toMatchObject([{ kind: "unknown" }]);
    f.db.exec("DELETE FROM counter_snapshots WHERE account_login IS NULL"); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.db.exec("UPDATE counter_snapshots SET account_login='other'"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("permits only identical retired generations of the same entry", () => {
    poll(); vi.advanceTimersByTime(200000); const call = observe("one");
    f.ledger.apply(dashboardBatch([call]));
    vi.advanceTimersByTime(400000); poll(); drain();
    function replace(generation: number, input: number) {
      const path = call.sourceFile;
      f.ledger.apply(dashboardBatch([{ ...call, sourceGeneration: generation, usage: { ...call.usage, input } }], {
        resetSources: [{ path, generation }], states: [{ path, generation, inode: "fixture", size: 1, offset: 1,
          mtimeMs: start, parseErrors: 0, prefixHash: "fixture" }],
      }));
      drain();
    }
    replace(1, call.usage.input);
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    expect(f.db.prepare("SELECT proof FROM call_evidence WHERE source_generation=1").get()).toEqual({ proof: "live" });
    replace(2, 999);
    expect(results()).toMatchObject([{ kind: "unknown", reason: "conflict" }]);
  });
  it("skips idle write locks and limits the empty ranges consumed per pass", () => {
    const other = openDb(f.file);
    try {
      other.exec("BEGIN IMMEDIATE");
      f.db.pragma("busy_timeout = 0");
      expect(reconcileHistory(f.db, collector, 2)).toBe(0);
    } finally { other.close(); }
    f.db.exec("INSERT INTO history_dirty(lo,hi) VALUES(1,1),(2,2),(3,3),(4,4),(5,5)");
    reconcileHistory(f.db, collector, 2);
    expect(f.db.prepare("SELECT count(*) n FROM history_dirty").get()).toEqual({ n: 3 });
  });
  it.each(["local", "fallback", "late-metadata", "restart"])("bounds an active child only with a same-worker local completion (%s)", async mode => {
    poll(); vi.advanceTimersByTime(200000);
    const path = join(f.root, "child");
    const run = { id: "run", dbPath: "fixture", project: null, repo: null, sessionId: "parent", parentRunId: null,
      role: null, agent: null, name: null, model: null, thinking: null, phase: null, startedAt: start + 100, endedAt: null };
    const stamp = new Date(Date.now() - 20).toISOString();
    writeFileSync(path, [{ type: "session", version: 3, id: "child", cwd: "fixture", timestamp: stamp },
      { type: "message", id: "one", timestamp: stamp, message: { role: "assistant", timestamp: Date.now() - 40,
        provider: "github-copilot", model: "fixture", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }]
      .map(x => JSON.stringify(x)).join("\n") + "\n");
    const scan = (endedAt: number | null) => {
      const current = { ...run, endedAt };
      const origin = endedAt !== null && (mode === "fallback" || mode === "late-metadata") ? {} : { localRunOrigin: "local" };
      return ingestOnce(f.ledger, { sources: [{ path, project: null, repo: null, run: current, ...origin }],
        runs: [current], errors: [] }, Date.now(), new AbortController().signal);
    };
    await scan(null); drain(); expect(results()).toMatchObject([{ kind: "unknown" }]);
    if (mode === "restart") f.db.exec("UPDATE call_occurrences SET clock_epoch='prior-worker'");
    vi.advanceTimersByTime(100000); await scan(Date.now() - (mode === "late-metadata" ? 100010 : 10));
    vi.advanceTimersByTime(300000); poll(); drain();
    expect(results()).toMatchObject([{ kind: mode === "local" ? "inferred" : "unknown" }]);
    f.db.exec("UPDATE runs_meta SET ended_at=ended_at+100000"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("rejects stale, reversed, unsupported, copied, ambiguous and missing witnesses", () => {
    poll(); vi.advanceTimersByTime(200000);
    f.ledger.apply(dashboardBatch([observe("good"), observe("old", start), observe("future", Date.now() + 1),
      { ...observe("other"), provider: "other" }, { ...observe("copy"), copied: true },
      dashboardCall("plain", { ts: Date.now(), assistantEntry: true, provider: "github-copilot" })]));
    vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toHaveLength(6);
    expect(results().filter(r => r.account)).toMatchObject([{ call_id: "good" }]);
    f.ledger.apply(dashboardBatch([dashboardCall("conflicting", { entryId: "good", sourceFile: "second", assistantEntry: true })]));
    drain(); expect(results().some(r => r.account)).toBe(false);
  });
  it("keeps a fork without a timestamp boundary unknown even with a live entry id", async () => {
    poll(); vi.advanceTimersByTime(200000);
    const path = join(f.root, "fork");
    writeFileSync(path, [{ type: "session", id: "fork", version: 3, cwd: "fixture", parentSession: "previous" },
      { type: "message", id: "one", timestamp: new Date(Date.now() - 10).toISOString(), message: { role: "assistant",
        provider: "github-copilot", model: "fixture", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }]
      .map(x => JSON.stringify(x)).join("\n") + "\n");
    createLiveEntryRecorder(f.file).record("fork", "one", Date.now());
    await ingestOnce(f.ledger, { sources: [{ path, project: null, repo: null, run: null }], runs: [], errors: [] },
      Date.now(), new AbortController().signal);
    vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("does not lose a raw charge for a fractional message timestamp", () => {
    poll(); vi.advanceTimersByTime(200000);
    f.ledger.apply(dashboardBatch([observe("fraction", Date.now() - 0.5)]));
    vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("does not reuse a different collector's clock or an incomplete observation", () => {
    poll(); vi.advanceTimersByTime(200000); f.ledger.apply(dashboardBatch([observe("one")]));
    vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.db.exec("UPDATE usage_source SET collector='different'");
    expect(reconcileHistory(f.db, "different", 3)).toBe(1);
    expect(results()).toMatchObject([{ kind: "unknown" }]);
    f.db.prepare("UPDATE usage_source SET collector=?").run(collector); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.db.exec("UPDATE poll_attempts SET start_mono=-1 WHERE source_sequence=1"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
    f.db.exec("UPDATE poll_attempts SET start_mono=NULL WHERE source_sequence=1"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("uses matching local polls from a different worker but not across poller restarts", () => {
    poll(); vi.advanceTimersByTime(200000);
    f.ledger.apply(dashboardBatch([observe("follower")]));
    vi.advanceTimersByTime(400000); poll();
    const poller = f.db.prepare(`UPDATE poll_attempts SET clock_epoch=(
      SELECT collector || ':' || generation || ':' || ? FROM usage_source) WHERE source_sequence=?`);
    poller.run("counter-owner", 1); poller.run("counter-owner", 2); drain();
    expect(results()).toMatchObject([{ kind: "inferred", account: "seat-a" }]);
    poller.run("restarted", 2); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
    f.db.exec("UPDATE poll_attempts SET clock_epoch='other:stream:counter-owner'"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
    poller.run("counter-owner", 1); poller.run("counter-owner", 2);
    f.db.exec("UPDATE live_witnesses SET observed_mono=observed_mono+5000"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("does not bridge a wall clock jump", () => {
    poll(); vi.advanceTimersByTime(200000); f.ledger.apply(dashboardBatch([observe("one")]));
    vi.advanceTimersByTime(400000); vi.setSystemTime(Date.now() + 60000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("advances one occurrence per page through overlapping poll invalidations", () => {
    poll();
    for (const id of ["first", "second", "third"]) {
      vi.advanceTimersByTime(200000); f.ledger.apply(dashboardBatch([observe(id)]));
      vi.advanceTimersByTime(400000); poll();
    }
    for (const count of [1, 2, 3]) {
      expect(reconcileHistory(f.db, collector, 1)).toBe(1);
      expect(results()).toHaveLength(count);
    }
    expect(reconcileHistory(f.db, collector, 1)).toBe(0);
  });
  it("recomputes both neighborhoods of a moved barrier without rewriting unrelated calls", () => {
    poll();
    for (let i = 0; i < 7; i++) {
      vi.advanceTimersByTime(200000); f.ledger.apply(dashboardBatch([observe(String(i))]));
      vi.advanceTimersByTime(400000); poll();
    }
    drain();
    const unaffected = () => f.db.prepare("SELECT revision FROM account_history WHERE call_id='3'").get();
    const stable = unaffected();
    expect(results()).toMatchObject(Array(7).fill({ kind: "inferred" }));
    f.db.prepare("INSERT INTO poll_attempts(attempt_id,state,sampled_at) VALUES ('barrier','legacy',?)").run(start + 100000);
    drain(); expect(results().filter(r => !r.account)).toMatchObject([{ call_id: "0" }]);
    f.db.prepare("UPDATE poll_attempts SET sampled_at=? WHERE attempt_id='barrier'").run(start + 6 * cadence + 100000);
    drain(); expect(results().filter(r => !r.account)).toMatchObject([{ call_id: "6" }]);
    f.db.exec("DELETE FROM poll_attempts WHERE attempt_id='barrier'"); drain();
    expect(results()).toMatchObject(Array(7).fill({ kind: "inferred" }));
    expect(unaffected()).toEqual(stable);
  });
  it("retracts a local segment after an identity conflict or a competing charge", () => {
    poll(); vi.advanceTimersByTime(200000);
    const call = { ...observe("segment"), executionMachine: "local.invalid", executionProof: { machine: "local.invalid", proof: "segment" as const } };
    f.ledger.apply(dashboardBatch([call])); vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.db.exec("UPDATE usage_source SET machine='other'"); drain();
    expect(results()).toMatchObject([{ kind: "unknown", reason: "conflict" }]);
    f.db.exec("UPDATE usage_source SET machine=NULL"); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.ledger.apply(dashboardBatch([{ ...call, usage: { ...call.usage, input: 12 } }])); drain();
    expect(results()).toMatchObject([{ kind: "unknown", reason: "conflict" }]);
  });
  it("does not treat a new clock domain or an invalid uncertainty bound as precision", () => {
    poll(); vi.advanceTimersByTime(200000); f.ledger.apply(dashboardBatch([observe("one")]));
    vi.advanceTimersByTime(400000); poll(); drain();
    expect(results()).toMatchObject([{ kind: "inferred" }]);
    f.db.exec("UPDATE call_occurrences SET uncertainty_ms=600000"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
    f.db.exec("UPDATE call_occurrences SET uncertainty_ms=NULL; UPDATE poll_attempts SET uncertainty_ms=-1 WHERE source_sequence=2"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
    f.db.exec("UPDATE poll_attempts SET uncertainty_ms=NULL,clock_epoch='different' WHERE source_sequence=2"); drain();
    expect(results()).toMatchObject([{ kind: "unknown" }]);
  });
  it("resumes through ties, rolls back a lost fence, and replays edits before the checkpoint", () => {
    poll(); vi.advanceTimersByTime(200000); f.ledger.apply(dashboardBatch([observe("one"), observe("two"), observe("three")]));
    vi.advanceTimersByTime(400000); poll();
    const raw = f.db.prepare("SELECT * FROM calls ORDER BY id").all();
    expect(reconcileHistory(f.db, "different", 1)).toBe(0);
    let checks = 0;
    expect(f.ledger.reconcileHistory(() => ++checks === 1, 1)).toBe(0);
    expect(results()).toHaveLength(0);
    expect(reconcileHistory(f.db, collector, 1)).toBe(1);
    const reopened = openDb(f.file);
    try { expect(reconcileHistory(reopened, collector, 1)).toBe(1); } finally { reopened.close(); }
    expect(results()).toHaveLength(2);
    f.db.exec("UPDATE poll_attempts SET login='other' WHERE source_sequence=1");
    expect(results()).toHaveLength(0);
    drain(); const revised = results();
    expect(revised).toMatchObject(Array(3).fill({ kind: "unknown", reason: "login", account: null }));
    f.db.exec("DELETE FROM account_assignments; UPDATE call_occurrences SET at=at"); drain();
    expect(results()).toEqual(revised);
    f.db.exec("UPDATE poll_attempts SET login='seat-a'"); drain();
    expect(results()).toMatchObject(Array(3).fill({ kind: "inferred", account: "seat-a" }));
    f.db.exec("DELETE FROM poll_attempts WHERE source_sequence=1"); drain();
    expect(results()).toMatchObject(Array(3).fill({ kind: "unknown" }));
    expect(f.db.prepare("SELECT * FROM calls ORDER BY id").all()).toEqual(raw);
    expect(reconcileHistory(f.db, collector, 1)).toBe(0);
  });
});
