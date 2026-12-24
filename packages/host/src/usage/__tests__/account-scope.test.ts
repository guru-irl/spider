import { join } from "node:path";
import { openDb } from "@spider/db-core";
import { afterEach, expect, it, vi } from "vitest";
import { DASHBOARD_ROUTES } from "../api-routes.js";
import { sourcesFor } from "../account-scope.js";
import type { DashboardQueryContext, DashboardReader, ReaderOptions } from "../dashboard-contract.js";
import type { AccountOption, OverviewDataV4 } from "../dashboard-v4-contract.js";
import { renderPace, disposePace } from "../web/pace.js";
import { PlainDocument } from "./fixtures/plain-dom.js";
import { openDashboardReader } from "../dashboard-reader.js";
import { USAGE_MIGRATIONS, upgradeUsage } from "../migrate.js";
import { USAGE_LEASE_SCHEMA } from "../schema.js";
import { terminalHistory } from "../terminal-binding.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_NOW } from "./fixtures/dashboard-ledger.js";

const close: (() => void)[] = [];
afterEach(() => { for (const done of close.splice(0).reverse()) done(); });
const aliases = new Map([["seat-a", "Office"], ["seat-b", "Home"], ["seat-c", "Other"]]);
function open(file: string, accountAliases: ReaderOptions["accountAliases"] = aliases) {
  const reader = openDashboardReader(file, { instanceId: "fixture", serverBuild: "fixture", now: () => DASHBOARD_NOW,
    calibrationMode: () => "auto", monthlyBudget: () => 250, accountAliases })!;
  close.push(() => reader.close());
  return reader;
}
function accounts(reader: DashboardReader, account?: string) {
  return reader.snapshot(ctx => DASHBOARD_ROUTES.find(r => r.path === "/api/accounts")!.handle(ctx, new URLSearchParams()) as AccountOption[], account);
}
function seed() {
  const f = createDashboardFixture(false); close.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("one", { sessionId: "shared", runId: "worker" }),
    dashboardCall("two", { sessionId: "shared" }),
    dashboardCall("three", { sessionId: "only-b" }),
    dashboardCall("four", { sessionId: "unknown" }),
    dashboardCall("copy", { sessionId: "copy", copied: true, responseId: "same" }),
    dashboardCall("original", { sessionId: "only-b", responseId: "same" }),
  ]));
  f.db.exec(`INSERT INTO sessions(id,owner_session_id,name,name_source,name_order) VALUES
    ('shared','owner','Shared','name',1),('owner',NULL,'Owner','name',1),('only-b',NULL,'Private','name',1);
    INSERT INTO runs_meta(id,db_path,session_id,role,status) VALUES
    ('worker','fixture','shared','worker','running'),('other','fixture','only-b','worker','done');
    INSERT INTO runs_meta(id,db_path,session_id,name) VALUES('ancestor','fixture','owner','Not a selected run');
    UPDATE runs_meta SET parent_run_id='ancestor' WHERE id='worker';
    INSERT INTO counter_snapshots VALUES(10,' Seat-A ',2,100,98,'2026-11-01','{}'),(20,'seat-b',8,100,92,'2026-11-01','{}');
    INSERT INTO poll_attempts(attempt_id,state,source_sequence,finished_at,sampled_at,login,reset_date) VALUES
    ('left','ok',1,10,10,'seat-a','2026-11-01'),('right','ok',2,11,11,'seat-a','2026-11-01T00:00:00Z'),
    ('other','ok',3,20,20,'seat-b','2026-11-01');
    DELETE FROM history_dirty;
    INSERT INTO account_assignments(occurrence,at,revision,kind,account,left_id,right_id)
      SELECT occurrence,at,1,'inferred',CASE WHEN call_id IN ('one','copy') THEN 'seat-a' ELSE 'seat-b' END,'left','right'
      FROM call_occurrences WHERE call_id!='four'`);
  const reader = open(f.file), options = accounts(reader);
  const id = (label: string) => options.find(row => row.label === label)!.id;
  return { f, reader, a: id("Office"), b: id("Home"), empty: id("Other") };
}
function ids(ctx: DashboardQueryContext) {
  return ctx.db.prepare(`SELECT id FROM ${sourcesFor(ctx).calls} ORDER BY id`).pluck().all();
}

it("selects canonical calls before payer, not whole sessions or copies", () => {
  const { reader, a, b, empty } = seed();
  expect(reader.snapshot(ids, a)).toEqual(["one"]);
  expect(reader.snapshot(ids, b)).toEqual(["original", "three", "two"]);
  expect(reader.snapshot(ids, "unknown")).toEqual(["four"]);
  expect(reader.snapshot(ids, empty)).toEqual([]);
  expect(reader.snapshot(ids)).toEqual(["four", "one", "original", "three", "two"]);
  const observed = reader.snapshot(ctx => {
    const source = sourcesFor(ctx);
    const selected = source.countedUsageSql("c.ts>=? AND c.ts<?", "c.id,c.run_id,c.is_report,c.source_file", "calls_period_read");
    return {
      transaction: ctx.db.raw.inTransaction, sameScope: source.scope === ctx.scope,
      frozen: Object.isFrozen(ctx.scope) && Object.isFrozen(source),
      ids: ctx.db.prepare(`SELECT id FROM (${selected})`).all(0, DASHBOARD_NOW),
      sessions: ctx.db.prepare(`SELECT id FROM ${source.sessions} ORDER BY id`).pluck().all(),
      runs: ctx.db.prepare(`SELECT id,role,status FROM ${source.runs}`).all(),
      links: ctx.db.prepare(`SELECT id,parent_run_id FROM ${source.ownerRuns} ORDER BY id`).all(),
      readings: ctx.db.prepare(`SELECT rowid,ts FROM ${source.counters}`).all(),
      sequence: ctx.db.prepare(`SELECT source_sequence FROM ${source.attempts} ORDER BY source_sequence`).pluck().all(),
      keys: [...source.chargeKeys(["one", "two", "copy", "four"])],
      counterKey: source.counterKey(" Seat-A ", "2026-11-01"), other: source.counterKey("seat-b", "2026-11-01"),
      invalid: source.counterKey("seat-a", "2026-02-30"), sql: selected + source.counters + source.attempts,
    };
  }, a);
  expect(observed).toMatchObject({
    transaction: true, sameScope: true, frozen: true, ids: [{ id: "one" }], sessions: ["owner", "shared"],
    runs: [{ id: "worker", role: "worker", status: "running" }],
    links: [{ id: "ancestor", parent_run_id: null }, { id: "worker", parent_run_id: "ancestor" }],
    readings: [{ rowid: 1, ts: 10 }], sequence: [1, 2],
    keys: [["one", { accountId: a, resetKey: "2026-11-01" }]],
    counterKey: { accountId: a, resetKey: "2026-11-01" }, other: undefined, invalid: undefined,
  });
  expect(observed.sql).not.toContain("seat-a");
  expect(() => reader.snapshot(ctx => sourcesFor(ctx).callPredicate("not an alias"), a)).toThrow("internal");
});

it("builds the assigned call list once per scoped overview", () => {
  const { reader, a } = seed();
  for (const account of [a, "unknown"]) {
    const statements = reader.snapshot(ctx => {
      const prepare = ctx.db.prepare.bind(ctx.db), statements: string[] = [];
      const spy = vi.spyOn(ctx.db, "prepare").mockImplementation(sql => {
        statements.push(sql);
        return prepare(sql);
      });
      try {
        DASHBOARD_ROUTES.find(route => route.path === "/api/overview")!.handle(ctx, new URLSearchParams("range=7d"));
      } finally { spy.mockRestore(); }
      return statements;
    }, account);
    expect(statements.filter(sql => /GROUP BY\s+(?:call_id|c\.rowid)\b/i.test(sql) && /account_history|account_assignments/i.test(sql))).toHaveLength(1);
  }
});

it("looks up each assigned call only once when building the scoped list", () => {
  const { reader, a } = seed();
  const plan = reader.snapshot(ctx => {
    const prepare = ctx.db.prepare.bind(ctx.db), statements: string[] = [];
    const spy = vi.spyOn(ctx.db, "prepare").mockImplementation(sql => { statements.push(sql); return prepare(sql); });
    try { ids(ctx); } finally { spy.mockRestore(); }
    const build = statements.find(sql => /INSERT INTO temp\.usage_account_calls_/i.test(sql));
    if (!build) throw new Error("missing list build");
    return ctx.db.prepare(`EXPLAIN QUERY PLAN ${build}`).all() as { detail: string }[];
  }, a);
  expect(plan.filter(row => /SEARCH (?:c|calls) USING (?:COVERING )?INDEX sqlite_autoindex_calls_1 \(id=\?\)/i.test(row.detail))).toHaveLength(1);
});

it("isolates repeated, nested and changed account snapshots, including ambiguous history", () => {
  const { f, reader, a, b } = seed();
  const expected = new Map<string | undefined, string[]>([
    [a, ["one"]], [b, ["original", "three", "two"]], ["unknown", ["four"]],
    [undefined, ["four", "one", "original", "three", "two"]],
  ]);
  const order = [a, b, "unknown", undefined];
  for (const account of [...order, ...order.slice().reverse()]) expect(reader.snapshot(ids, account)).toEqual(expected.get(account));
  reader.snapshot(ctx => {
    expect(ids(ctx)).toEqual(["one"]);
    expect(reader.snapshot(ids, b)).toEqual(["original", "three", "two"]);
    expect(ids(ctx)).toEqual(["one"]);
  }, a);
  const columns = (f.db.prepare("PRAGMA table_info(call_occurrences)").all() as { name: string }[]).map(row => row.name);
  f.db.exec(`INSERT INTO call_occurrences (${columns.join(",")}) SELECT ${columns.map(name => name === "occurrence" ? "'duplicate'" : name).join(",")}
    FROM call_occurrences WHERE call_id='one' LIMIT 1;
    DELETE FROM history_dirty;
    INSERT INTO account_assignments(occurrence,at,revision,kind,account,left_id,right_id)
      SELECT occurrence,at,1,'inferred','seat-a','left','right' FROM call_occurrences WHERE occurrence='duplicate';
    INSERT INTO account_assignments(occurrence,at,revision,kind,account,left_id,right_id)
      SELECT occurrence,at,1,'inferred','seat-b','other','other' FROM call_occurrences WHERE call_id='four';`);
  expect(reader.snapshot(ids, a)).toEqual([]);
  expect(reader.snapshot(ids, b)).toEqual(["four", "original", "three", "two"]);
  expect(reader.snapshot(ids, "unknown")).toEqual(["one"]);
  expect(reader.snapshot(ids)).toEqual(expected.get(undefined));
});

it("matches the history view for retained, current and replayed assignments", () => {
  const f = createDashboardFixture(false); close.push(f.close);
  const base = DASHBOARD_NOW - 10_000;
  const names = ["nonret", "oldgen", "replay", "unknown-kind", "empty", "null", "other"];
  f.ledger.apply(dashboardBatch(names.map((name, i) => dashboardCall(name, { ts: base + i * 100 }))));
  const columns = (f.db.prepare("PRAGMA table_info(call_occurrences)").all() as { name: string }[]).map(row => row.name);
  const clone = (call: string, occurrence: string, overrides: Record<string, string>) => {
    f.db.exec(`INSERT INTO call_occurrences (${columns.join(",")}) SELECT ${columns.map(name =>
      name === "occurrence" ? `'${occurrence}'` : overrides[name] ?? name).join(",")}
      FROM call_occurrences WHERE call_id='${call}' LIMIT 1`);
  };
  f.db.exec("UPDATE call_occurrences SET occurrence='replay-a' WHERE call_id='replay'");
  clone("nonret", "nonret-copy", { retained: "0" });
  clone("oldgen", "oldgen-copy", { source_generation: "source_generation+1" });
  clone("replay", "replay-z", {});
  f.db.exec(`DELETE FROM history_dirty;
    INSERT INTO account_assignments(occurrence,at,revision,kind,account)
      SELECT occurrence,at,1,CASE WHEN call_id='unknown-kind' THEN 'unknown' ELSE 'inferred' END,
        CASE call_id WHEN 'empty' THEN '' WHEN 'null' THEN NULL WHEN 'other' THEN 'seat-b' ELSE 'seat-a' END
      FROM call_occurrences;
    INSERT INTO history_dirty(lo,hi,after_id) VALUES (${base + 200},${base + 200},'replay-m')`);
  const reader = open(f.file), options = accounts(reader);
  const a = options.find(row => row.label === "Office")!.id, b = options.find(row => row.label === "Home")!.id;
  const history = reader.snapshot(ctx => ctx.db.prepare(`SELECT c.id,
    CASE WHEN count(h.occurrence)=1 AND h.kind='inferred' THEN nullif(h.account,'') END AS payer
    FROM calls c LEFT JOIN account_history h ON h.call_id=c.id GROUP BY c.id ORDER BY c.id`).all()) as { id: string; payer: string | null }[];
  expect(history).toEqual([
    { id: "empty", payer: null }, { id: "nonret", payer: "seat-a" }, { id: "null", payer: null },
    { id: "oldgen", payer: "seat-a" }, { id: "other", payer: "seat-b" }, { id: "replay", payer: "seat-a" },
    { id: "unknown-kind", payer: null },
  ]);
  for (const [account, payer] of [[a, "seat-a"], [b, "seat-b"], ["unknown", null]] as const) {
    expect(reader.snapshot(ids, account)).toEqual(history.filter(row => row.payer === payer).map(row => row.id));
  }
});

it("cleans up scoped lists after errors and rejects detached sources", () => {
  const { reader, a, b } = seed();
  const detached = reader.snapshot(ctx => {
    expect(ids(ctx)).toEqual(["one"]);
    expect(ctx.db.pragma("query_only")).toBe(1);
    expect(() => ctx.db.prepare("DELETE FROM calls").run()).toThrow();
    return ctx;
  }, a);
  expect(reader.snapshot(ids, b)).toEqual(["original", "three", "two"]);
  expect(() => ids(detached)).toThrow("internal");
  expect(() => reader.snapshot(ctx => { ids(ctx); throw new Error("fixture failure"); }, a)).toThrow();
  const state = reader.snapshot(ctx => ({
    readonly: ctx.db.pragma("query_only"),
    tables: ctx.db.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'usage_account_calls_%'").all(),
    ids: ids(ctx),
  }), b);
  expect(state).toEqual({ readonly: 1, tables: [], ids: ["original", "three", "two"] });
});

it("can retry a failed list fill within the same snapshot", () => {
  const { reader, a } = seed();
  reader.snapshot(ctx => {
    const prepare = ctx.db.prepare.bind(ctx.db), failure = new Error("fixture fill failure");
    let failed = false;
    const spy = vi.spyOn(ctx.db, "prepare").mockImplementation(sql => {
      if (!failed && /INSERT INTO temp\.usage_account_calls_/i.test(sql)) { failed = true; throw failure; }
      return prepare(sql);
    });
    try {
      expect(() => ids(ctx)).toThrow(failure);
      expect(ctx.db.pragma("query_only")).toBe(1);
      expect(ids(ctx)).toEqual(["one"]);
    } finally { spy.mockRestore(); }
  }, a);
});

it("never picks one account's balance or monthly budget to represent two accounts", () => {
  const { reader, a, b } = seed();
  const current = (account?: string) => reader.snapshot(ctx => ({
    used: ctx.status().counter.creditsUsed, remaining: ctx.status().counter.remaining, budget: ctx.monthlyBudget?.(),
  }), account);
  expect(current()).toEqual({ used: null, remaining: null, budget: undefined });
  expect(current(a)).toEqual({ used: 2, remaining: 98, budget: undefined });
  expect(current(b)).toEqual({ used: 8, remaining: 92, budget: undefined });
  expect(current("unknown")).toEqual({ used: null, remaining: null, budget: undefined });
});

it("shows an anonymous reading without assigning it to an account", () => {
  const f = createDashboardFixture(false); close.push(f.close);
  f.ledger.insertCounter({ ts: DASHBOARD_NOW - 1000, creditsUsed: 7, entitlement: 120, raw: {} });
  const reader = open(f.file);
  const seat = accounts(reader).find(option => option.label === "Office")!.id;
  const reading = (id?: string) => reader.snapshot(ctx => ({
    counter: ctx.status().counter.creditsUsed,
    pace: DASHBOARD_ROUTES.find(route => route.path === "/api/overview")!.handle(ctx, new URLSearchParams()),
  }), id);
  expect(reading()).toMatchObject({ counter: 7, pace: { pace: { used: null, allowance: 120, budget: 250 } } });
  expect(reading("unknown")).toMatchObject({ counter: 7, pace: { pace: { used: null, allowance: 120, budget: null } } });
  f.db.exec("UPDATE counter_snapshots SET reset_date='2026-11-01'");
  expect(reading()).toMatchObject({ counter: 7, pace: { pace: { used: 7, allowance: 120, budget: 250 } } });
  expect(reading("unknown")).toMatchObject({ counter: 7, pace: { pace: { used: 7, allowance: 120, budget: null } } });
  expect(reading(seat)).toMatchObject({ counter: null, pace: { pace: { used: null, budget: null } } });
  const binding = f.ledger.terminalBinding(DASHBOARD_NOW);
  expect(binding).toMatchObject({ kind: "unattributed", budgetBound: false, latest: { creditsUsed: 7 } });
  expect(binding.latest?.accountLogin).toBeUndefined();
  f.ledger.insertCounter({ ts: DASHBOARD_NOW - 500, creditsUsed: 8, accountLogin: "seat-a", resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: DASHBOARD_NOW, creditsUsed: 9, raw: {} });
  const switched = f.ledger.terminalBinding(DASHBOARD_NOW);
  expect(switched).toMatchObject({ kind: "unattributed", budgetBound: false, latest: { creditsUsed: 9 } });
  expect(switched.latest?.accountLogin).toBeUndefined();
  expect(terminalHistory(f.db, switched, DASHBOARD_NOW, 0).snapshots.map(row => row.creditsUsed)).toEqual([9]);
  expect(reading()).toMatchObject({ counter: 9, pace: { pace: { budget: 250 } } });
  expect(reading(seat).counter).toBe(8);
  expect(reading("unknown").counter).toBe(9);
  f.ledger.insertCounter({ ts: DASHBOARD_NOW, creditsUsed: 2, accountLogin: "seat-b", resetDate: "2026-11-01", raw: {} });
  expect(reading()).toMatchObject({ pace: { pace: { budget: null } } });
});

it("shows the configured budget for All with one local login and its bound account", () => {
  const f = createDashboardFixture(false); close.push(f.close);
  f.ledger.insertCounter({ ts: DASHBOARD_NOW - 1000, creditsUsed: 7, entitlement: 120, accountLogin: "seat-a", resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "policy", serverBuild: "fixture", now: () => DASHBOARD_NOW,
    calibrationMode: () => "off", monthlyBudget: () => 250, accountPolicy: () => ({ aliases, agents: [] }) })!;
  close.push(() => reader.close());
  const options = accounts(reader), a = options.find(o => o.label === "Office")!.id, b = options.find(o => o.label === "Home")!.id;
  const page = (id?: string) => reader.snapshot(ctx => DASHBOARD_ROUTES.find(r => r.path === "/api/overview")!.handle(ctx, new URLSearchParams()), id);
  expect(page(a)).toMatchObject({ pace: { budget: 250, scale: 250, used: 7 } });
  expect(page()).toMatchObject({ pace: { budget: 250, allowance: 120 } });
  expect(page(b)).toMatchObject({ pace: { budget: null, allowance: null } });
  expect(page("unknown")).toMatchObject({ pace: { budget: null } });
  f.db.exec("UPDATE counter_snapshots SET account_login='seat-b'");
  expect(page(b)).toMatchObject({ pace: { budget: null, scale: 120 } });
});

it("keeps account paging revisions through lease renewals but invalidates them before evidence replay", () => {
  const { f, reader, a } = seed();
  const lease = f.ledger.leases.acquire("ingest", "fixture", DASHBOARD_NOW, 120000)!;
  const revisions = () => [a, "unknown"].map(id => reader.snapshot(ctx => ctx.revision, id));
  const before = revisions();
  expect(lease.renew(DASHBOARD_NOW + 40000)).toBe(true);
  expect(revisions()).toEqual(before);
  f.db.exec("INSERT INTO history_dirty(lo,hi) VALUES(0,8640000000000000)");
  expect(revisions()).not.toEqual(before);
  const invalidated = revisions();
  expect(lease.renew(DASHBOARD_NOW + 80000)).toBe(true);
  expect(revisions()).toEqual(invalidated);
  lease.release();
});

it("shows the combined estimate and the active account's separate balance", () => {
  const f = createDashboardFixture(false); close.push(f.close);
  f.ledger.apply(dashboardBatch([dashboardCall("estimate", { ts: DASHBOARD_NOW - 3000 })]));
  const previous = { ts: Date.UTC(2026, 8, 30), creditsUsed: 900, accountLogin: "seat-b", resetDate: "2026-10-01", raw: {} };
  f.ledger.insertCounter(previous);
  f.ledger.insertCounter({ ...previous, accountLogin: undefined, ts: DASHBOARD_NOW - 2000, resetDate: "2026-11-01" });
  f.ledger.insertCounter({ ts: DASHBOARD_NOW - 1000, creditsUsed: 7, entitlement: 120, accountLogin: "seat-a", resetDate: "2026-11-01", raw: {} });
  const reader = open(f.file);
  const overview = (account?: string) => reader.snapshot(ctx => DASHBOARD_ROUTES.find(r => r.path === "/api/overview")!.handle(ctx, new URLSearchParams()) as OverviewDataV4, account);
  const all = overview();
  expect(all.pace).toMatchObject({ used: 1, usedSource: "pi", budget: null });
  expect(all.balances?.rows).toContainEqual({ label: "Office", used: 7, allowance: 120, readAt: DASHBOARD_NOW - 1000, availability: "available" });
  const doc = new PlainDocument(), bar = renderPace(doc.asDocument(), all.pace, DASHBOARD_NOW, false, false, !!all.balances);
  expect(bar.textContent).toContain("Several accounts. Pi's estimate is shown above.");
  disposePace(bar);
  const active = accounts(reader).find(option => option.label === "Office")!.id;
  expect(overview(active).pace).toMatchObject({ used: 7, usedSource: "counter", allowance: 120 });
  expect(reader.snapshot(ctx => ctx.status().counter.creditsUsed)).toBe(7);
  f.ledger.insertCounter({ ...previous, ts: DASHBOARD_NOW, resetDate: "2026-11-01" });
  expect(reader.snapshot(ctx => ctx.status().counter.creditsUsed)).toBeNull();
});

it("keeps scope, revision and readings together across a concurrent history change", () => {
  const { f, reader, a, b, empty } = seed();
  const revisions = [a, b, "unknown", undefined].map(account => reader.snapshot(ctx => ctx.revision, account));
  expect(new Set(revisions).size).toBe(4);
  expect(revisions.join()).not.toContain(a);
  expect([a, b, "unknown", empty, undefined].map(account => reader.snapshot(ctx => ctx.status().counter.ts, account))).toEqual([10, 20, null, null, null]);
  expect(reader.snapshot(ctx => {
    f.db.exec("INSERT INTO history_dirty(lo,hi) VALUES(0,8640000000000000)");
    return { ids: ids(ctx), changed: Reflect.set(ctx, "scope", { kind: "all" }),
      factor: ctx.calibration.current("auto").factor, budget: ctx.monthlyBudget?.() };
  }, a)).toEqual({ ids: ["one"], changed: false, factor: null, budget: undefined });
  expect(reader.snapshot(ids, a)).toEqual([]);
  expect(reader.snapshot(ctx => ctx.revision, a)).not.toBe(revisions[0]);
  expect(reader.snapshot(ids, "unknown")).toEqual(reader.snapshot(ids));
});

it("does not expose counter logins and keeps configured options stable across order and reader changes", () => {
  const { f, reader, a } = seed();
  f.db.prepare("INSERT INTO counter_snapshots VALUES(30,?,3,100,97,NULL,'{}')").run("https://private.invalid/path");
  const options = accounts(reader);
  expect(accounts(reader, a)).toEqual(options);
  expect(accounts(open(f.file, new Map([...aliases].reverse())))).toEqual(options);
  expect(JSON.stringify(options)).not.toMatch(/seat-|private|https/);
  for (const option of options) expect(Object.keys(option).sort()).toEqual(["id", "label"]);
  for (const bad of ["", "all", "seat-a", "https://private.invalid/path", "0".repeat(64)]) {
    expect(() => reader.snapshot(() => true, bad)).toThrow("invalid-query");
  }
  f.db.exec("UPDATE usage_source SET generation='new'");
  expect(accounts(reader).map(option => option.id)).not.toContain(a);
  expect(() => reader.snapshot(() => true, a)).toThrow("invalid-query");
});

it("keeps the picker bounded and stable even when the alias map is larger than the cap", () => {
  const f = createDashboardFixture(false); close.push(f.close);
  const many = Array.from({ length: 70 }, (_, i) => [`seat-${i}`, '"'.repeat(96)] as const);
  const options = accounts(open(f.file, new Map(many)));
  expect(options).toHaveLength(64);
  expect(Buffer.byteLength(JSON.stringify(options))).toBeLessThan(16 * 1024 - 512);
  expect(accounts(open(f.file, new Map(many.reverse())))).toEqual(options);
});

it("can still select inferred charges without counters and refuses conflicting reset evidence", () => {
  const { f, reader, a } = seed();
  f.db.exec(`DELETE FROM counter_snapshots;
    UPDATE poll_attempts SET reset_date='2026-12-01' WHERE attempt_id='right';
    DELETE FROM history_dirty`);
  const withoutAliases = open(f.file, new Map());
  expect(accounts(withoutAliases).map(row => row.id)).toContain(a);
  expect(withoutAliases.snapshot(ids, a)).toEqual(["one"]);
  expect(reader.snapshot(ctx => ctx.status().counter.ts, a)).toBeNull();
  expect(reader.snapshot(ctx => sourcesFor(ctx).chargeKeys(["one"]).size, a)).toBe(0);
});

it("treats upgraded legacy calls as unattributed without claiming a counter", () => {
  const f = createDashboardFixture(false); close.push(f.close);
  const file = join(f.root, "legacy.db"); let db = openDb(file); close.push(() => db.close());
  for (const migration of USAGE_MIGRATIONS.filter(m => m.version <= 7)) { db.exec(migration.sql); migration.apply?.(db.raw); }
  db.exec(USAGE_LEASE_SCHEMA);
  db.pragma("user_version=7");
  f.ledger.apply(dashboardBatch([dashboardCall("old")]));
  const row = f.db.prepare("SELECT * FROM calls").get() as Record<string, unknown>;
  const columns = (db.prepare("PRAGMA table_info(calls)").all() as { name: string }[]).map(column => column.name);
  db.prepare(`INSERT INTO calls VALUES (${columns.map(() => "?").join(",")})`).run(...columns.map(name => row[name]));
  db.exec("INSERT INTO counter_snapshots VALUES (1,'seat-a',1,100,99,NULL,'{}')");
  db.close();
  expect(upgradeUsage(file)).toMatchObject({ status: "upgraded", from: 7, to: 10 });
  db = openDb(file);
  const reader = open(file);
  expect(reader.snapshot(ids, "unknown")).toEqual(["old"]);
  expect(reader.snapshot(ctx => ctx.status().counter.ts, "unknown")).toBeNull();
  expect(reader.snapshot(ctx => ctx.status().counter.ts)).toBe(1);
  expect(accounts(reader).map(account => account.label).sort()).toEqual(["Home", "Office", "Other"]);
  expect(db.pragma("user_version")).toBe(10);
});
