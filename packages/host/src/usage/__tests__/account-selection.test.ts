import assert from "node:assert/strict";
import { it } from "vitest";
import { attribute } from "../account-history.js";
import { selectAccountUsage as select } from "../account-selection.js";
import { call, fixture, key, observed, report, start } from "./account-fixture.js";

it("restores children hidden by a remote report when native detail arrives", () => {
  const a = fixture("a", report("root")), b = fixture("b", call("native", { run: key("root") }));
  const c = fixture("c", call("child", { run: key("leaf") }));
  a.add("coverage", { reportRun: key("root"), includedRun: key("middle"), evidence: "transcript" });
  c.add("coverage", { reportRun: key("middle"), includedRun: key("leaf"), evidence: "runs-db" });
  const fallback = select([a, c]);
  assert.deepEqual(fallback.charges.map(r => r.call.callId), [key("root")]);
  assert.equal(fallback.excluded[0]?.reason, "covered");
  const result = select([a, b, c]);
  assert.deepEqual(result.charges.map(r => r.call.callId).sort(), [key("native"), key("child")].sort());
  assert.equal(result.excluded[0]?.reason, "native-detail");
  assert.deepEqual(select([c, b, a].map(s => ({ source: s.source, changes: [...s.changes].reverse() }))), result);
  assert.deepEqual(select([c, a]), fallback);
  assert.deepEqual(select([a, fixture("copy", call("copy", { run: key("root"), copied: true })), c]).charges, fallback.charges);
});

it("selects one root in a proven cycle but only warns on ancestry and unknown edges", () => {
  const a = fixture("a", report("x"), report("y"), call("leaf", { run: key("leaf") }));
  for (const [from, to] of [["x", "y"], ["y", "x"]] as const)
    a.add("coverage", { reportRun: key(from), includedRun: key(to), evidence: "transcript" });
  a.add("ancestry", { parent: key("y"), child: key("middle") });
  a.add("coverage", { reportRun: key("middle"), includedRun: key("leaf"), evidence: "unknown" });
  const result = select([a]);
  const root = [key("x"), key("y")].sort()[0]!;
  assert.deepEqual(result.charges.map(r => r.call.callId).sort(), [root, key("leaf")].sort());
  assert.deepEqual(result.overlaps, [{ reportRun: root, includedRun: key("leaf") }]);
});

it("merges proof before choosing a representative and retains original display links", () => {
  const x = call("x"), y = call("y", { response: x.response });
  const a = fixture("a", x), b = observed("b", y, "seat-b");
  const copy = fixture("c", call("copy", { copied: true, response: x.response }));
  const result = select([a, b, copy]);
  assert.equal(result.charges.length, 1);
  const row = result.charges[0]!;
  assert.equal(row.account, "seat-b");
  assert.equal(row.provenance, "inferred");
  assert.deepEqual(row.links.map(l => l.callId).sort(), [x.callId, y.callId, key("copy")].sort());
  assert.equal(row.links.find(l => l.source === a.source)?.session, x.session);
  assert.equal(row.call.copied, false);
  assert.deepEqual(result.excluded.map(e => e.reason), ["duplicate", "duplicate"]);
  assert.equal(select([a, b]).charges[0]?.account, "seat-b");
  assert.equal(select([a, copy]).charges[0]?.account, null);
  assert.equal(select([b]).charges[0]?.id, row.id);
  const other = observed("a", x, "seat-a");
  const conflict = select([other, b]);
  assert.equal(conflict.charges.length, 1);
  assert.equal(conflict.charges[0]?.account, null);
  assert.equal(conflict.charges[0]?.reason, "conflict");
  other.right.attempt.login = other.right.reading.login = other.left.attempt.login = other.left.reading.login = "seat-b";
  assert.equal(select([other, b]).charges[0]?.account, "seat-b");
  y.cacheWrite1h = 4;
  const disputed = select([a, b]);
  assert.equal(disputed.charges.length, 0);
  assert.deepEqual(disputed.excluded.map(e => e.reason), ["amount-conflict", "amount-conflict"]);
});

it("keeps one projected parent attribution only for a corroborated fork copy", () => {
  const parent = call("parent"), f = observed("a", parent, "seat-a");
  const copy = f.add("call", { ...parent, callId: key("copy"), file: key("fork"), actor: "subagent", copied: true });
  assert.equal(select([f]).charges[0]?.reason, "conflict");
  f.add("occurrence", { ...f.occurrence, occurrence: key("fork"), callId: copy.callId, copied: true,
    entryKey: null, requestStartedAt: null, payloadHash: key("copy-payload") });
  const result = select([f]);
  assert.deepEqual(result.charges.map(r => [r.call.callId, r.account]), [[parent.callId, "seat-a"]]);
  assert.deepEqual(result.excluded.map(r => r.reason), ["duplicate"]);
  copy.rawModel = null;
  assert.equal(select([f]).charges[0]?.reason, "conflict");
  copy.rawModel = parent.rawModel;
  copy.input++;
  assert.deepEqual(select([f]).excluded.map(r => r.reason), ["amount-conflict", "amount-conflict"]);
  copy.input--;
  f.add("conflict", { occurrence: key("disputed"), retainedId: copy.callId, retainedGeneration: copy.sourceGeneration });
  assert.equal(select([f]).charges[0]?.reason, "conflict");
  const competing = observed("a", parent, "seat-a");
  competing.add("call", { ...parent, callId: key("second"), file: key("second-file") });
  assert.equal(select([competing]).charges[0]?.reason, "conflict");
});

it("checks exact assignments even when swapping logins preserves every total", () => {
  const a = observed("a", call("first"), "one"), b = observed("b", call("second"), "two");
  const { charges } = select([a, b]);
  const assignments = Object.fromEntries(charges.map(r => [r.call.callId, r.account]));
  assert.deepEqual(assignments, { [key("first")]: "one", [key("second")]: "two" });
  assert.notDeepEqual(assignments, { [key("first")]: "two", [key("second")]: "one" });
  for (const login of ["one", "two"]) {
    const rows = charges.filter(r => r.account === login);
    const totals = (["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "totalTokens"] as const)
      .map(k => rows.reduce((sum, r) => sum + (r.call[k] ?? 0), 0));
    assert.deepEqual(totals, [11, 17, 23, 5, 3, 7, 56]);
  }
});

it("does not bridge strong identities through a copied fallback or combine unrelated natives", () => {
  const x = call("x"), same = { entry: x.entry, fallback: x.fallback };
  const y = call("y", same), copy = call("copy", { ...same, copied: true, response: null });
  const a = fixture("a", x), b = fixture("b", y), c = fixture("c", copy);
  assert.equal(select([a, c]).charges.length, 1);
  const result = select([a, b, c]);
  assert.deepEqual(result.charges.map(r => r.call.callId).sort(), [x.callId, y.callId].sort());
  assert.equal(result.excluded[0]?.reason, "ambiguous-copy");
  y.response = x.response;
  y.provider = y.rawProvider = "openai";
  assert.equal(select([a, b]).charges.length, 2);
  y.provider = y.rawProvider = x.provider;
  x.response = y.response = null;
  assert.equal(select([a, b]).charges.length, 2);
  x.managed = y.managed = key("segment");
  assert.equal(select([a, b]).charges.length, 1);
  x.response = key("strong");
  assert.equal(select([a, b]).charges.length, 1);
});

it("requires the local history bracket, matching readings and a unique live witness", () => {
  type Fixture = ReturnType<typeof observed>;
  const cases: [string, (f: Fixture) => void][] = [
    ["origin", f => { f.witness.clockEpoch = null; }],
    ["clock", f => { f.witness.observedMono = 9000; }],
    ["clock", f => { f.occurrence.requestStartedAt = start + 2; }],
    ["clock", f => { f.occurrence.uncertaintyMs = 5000; }],
    ["clock", f => { f.right.attempt.finishMono = 0; }],
    ["cadence", f => { f.right.attempt.intervalMs = 1; }],
    ["period", f => { f.right.attempt.resetDate = "2026-03-01"; }],
    ["login", f => { f.right.attempt.login = "other"; }],
    ["barrier", f => { f.right.reading.remaining = null; }],
    ["barrier", f => { f.right.attempt.creditsUsed = null; }],
    ["barrier", f => { f.add("reading", { ...f.left.reading, sampledAt: start + 4000 }); }],
    ["barrier", f => { f.add("attempt", { ...f.left.attempt, attemptId: key("lost"), sequence: 3,
      startedAt: start + 4000, state: "pending", sampledAt: null, finishedAt: null }); }],
    ["conflict", f => { f.add("conflict", { occurrence: key("collision"), retainedId: key("x"), retainedGeneration: 1 }); }],
    ["conflict", f => { f.add("occurrence", { ...f.occurrence, occurrence: key("collision"), retained: false }); }],
  ];
  for (const [reason, change] of cases) {
    const f = observed("a", call("x"), "seat");
    f.occurrence.directAccount = "unverified";
    assert.equal(select([f]).charges[0]?.account, "seat");
    change(f);
    const row = select([f]).charges[0]!;
    assert.equal(row.account, null, reason);
    assert.equal(row.reason, reason);
  }
});

it("bounds child attribution by the entire proven run and refuses copied and aggregate claims", () => {
  const c = call("x", { actor: "subagent", run: key("run") }), f = observed("a", c, "one");
  const run = f.add("run", { run: key("run"), runKey: key("run-key"), session: c.session, parentRun: null,
    startedAt: start + 1000, endedAt: c.ts });
  Object.assign(f.occurrence, f.witness, { proof: "run-origin", machine: key("a"), entryKey: null,
    runKey: run.runKey, runEndedAt: run.endedAt, directAccount: "bogus" });
  assert.equal(select([f]).charges[0]?.account, "one");
  run.startedAt = start;
  assert.equal(select([f]).charges[0]?.reason, "clock");
  run.endedAt = null;
  assert.equal(select([f]).charges[0]?.reason, "origin");
  for (const candidate of [call("copy", { copied: true }), report("summary"), call("other", { rawProvider: "openai" })]) {
    const input = observed("b", candidate, "seat");
    input.occurrence.directAccount = "claimed";
    assert.equal(select([input]).charges[0]?.reason, "unsupported");
  }
});

it("accepts a follower on the same monotonic clock but not a poller restart", () => {
  const f = observed("a", call("x"), "one");
  f.witness.clockEpoch = key("follower");
  assert.equal(select([f]).charges[0]?.account, "one");
  f.right.attempt.clockEpoch = key("replacement");
  assert.equal(select([f]).charges[0]?.reason, "clock");
  f.right.attempt.clockEpoch = f.left.attempt.clockEpoch = null;
  assert.equal(select([f]).charges[0]?.reason, "clock");
});

it("retains source links and incomplete coverage without borrowing another collector's witness", () => {
  const c = call("turn"), hub = observed("hub", c, "seat"), peer = fixture("peer");
  hub.occurrence.directAccount = "claim";
  hub.add("session", { session: c.session!, owner: key("owner") });
  const live = hub.changes.find(change => change.kind === "witness")!;
  const withoutWitness = { source: hub.source, changes: hub.changes.filter(change => change !== live) };
  const result = select([withoutWitness, { source: peer.source, changes: [live] }]);
  assert.equal(result.charges[0]?.reason, "origin");
  assert.equal(result.charges[0]?.account, null);
  assert.deepEqual(result.sessions, [{ source: hub.source, session: c.session, owner: key("owner") }]);
  assert.equal(result.coverage.find(s => s.source === peer.source)?.completeCoverage, false);
  assert.equal(result.coverage.find(s => s.source === hub.source)?.completeCoverage, true);
  assert.equal(result.charges[0]?.links[0]?.key, hub.changes.find(change => change.kind === "call")?.key);
  const local = attribute({ occurrence: hub.occurrence.occurrence, at: c.ts, uncertaintyMs: 101, copied: false,
    aggregate: false, proof: "live", machine: hub.source, directAccount: null }, [hub.left, hub.right].map(({ attempt: p }) => ({
    source: hub.source, id: p.attemptId, state: p.state, sequence: p.sequence, at: p.startedAt!, intervalMs: p.intervalMs,
    uncertaintyMs: 11, resetEnd: Date.UTC(2026, 1, 1), login: p.login, clockEpoch: p.clockEpoch,
  })));
  assert.equal(local.kind, "inferred");
  assert.deepEqual(select([hub]).charges[0]?.evidence[0]?.attribution, local);
});

it("keeps distinct report models even when the wire labels are unavailable", () => {
  const first = report("run"), second = { ...first, callId: key("second"), fingerprint: key("other-model") };
  first.model = first.rawModel = second.model = second.rawModel = null;
  const result = select([fixture("a", first, second), fixture("b", { ...first, copied: true })]);
  assert.deepEqual(result.charges.map(r => r.call.callId).sort(), [first.callId, second.callId].sort());
  assert.deepEqual(result.excluded.map(e => e.reason), ["duplicate"]);
});

it("does not assign a price to disputed model evidence or bridge a contested managed key", () => {
  const first = call("one", { managed: key("managed") });
  const second = call("two", { managed: first.managed, response: first.response, model: "gpt-5" });
  const a = fixture("a", first), b = fixture("b", second);
  const disputed = select([a, b]);
  assert.equal(disputed.charges.length, 0);
  assert.deepEqual(disputed.excluded.map(e => e.reason), ["model-conflict", "model-conflict"]);
  second.response = key("different");
  const third = fixture("c", call("third", { managed: first.managed, response: null }));
  const separate = select([third, b, a]);
  assert.deepEqual(separate.charges.map(r => r.call.callId).sort(), [first.callId, second.callId].sort());
  assert.equal(separate.excluded[0]?.reason, "ambiguous-managed");
});
