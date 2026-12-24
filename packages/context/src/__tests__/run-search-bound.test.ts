import { afterEach, expect, it } from "vitest";
import { migrate } from "@spider/db-core";
import { runSearch, runSessionSearch } from "../actions/search";
import { makeContentDb } from "./helpers/tmpdb";

let fixture: ReturnType<typeof makeContentDb> | undefined;
afterEach(() => { fixture?.cleanup(); fixture = undefined; });

it("searches only the newest event window and reports older events for direct and mixed searches", async () => {
  fixture = makeContentDb();
  const { db, repoDb } = fixture;
  const insert = db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('r',?,?,'log',?)");
  db.raw.transaction(() => {
    // Insert timestamps in reverse order to distinguish recency from row id.
    for (let ts = 1001; ts >= 1; ts--) insert.run("caller", ts, ts === 1 ? "needle old" : ts === 1001 ? "needle recent" : `event ${ts}`);
    insert.run("other", 2000, "needle private");
  })();
  let evaluated = 0;
  db.raw.function("lower", (value: string) => {
    if (value.includes("event ") || value.includes("needle old") || value.includes("needle recent")) evaluated++;
    return value.toLowerCase();
  });
  const args = { session: "caller", kinds: ["run"], query: "needle" };
  const direct = runSessionSearch(args, undefined, db);
  expect(direct.details.map(row => row.snippet)).toEqual(["needle recent"]);
  expect(direct.incomplete).toBe(true);
  expect(direct.text).toMatch(/older.*events.*(not|omitted|left out)/i);
  expect(evaluated).toBeLessThanOrEqual(1000);
  const omittedOnly = runSessionSearch({ ...args, query: "old" }, undefined, db);
  expect(omittedOnly.details).toEqual([]);
  expect(omittedOnly.text).toMatch(/older.*events.*(not|omitted|left out)/i);
  const mixed = await runSearch({ query: "needle", kinds: ["run", "memory"] }, { db, repoDb, cwd: ".", callerRuns: direct });
  expect(mixed.incomplete).toBe(true);
  expect(mixed.text).toMatch(/older.*events.*(not|omitted|left out)/i);
  const ledgerSearch = () => () => ({ content: [{ type: "text" as const, text: "ledger" }] as [{ type: "text"; text: string }], details: { rows: [] } });
  const scoped = await runSearch({ query: "needle", kinds: ["run", "memory", "ledger"] }, { db, repoDb, cwd: ".", callerRuns: direct, ledgerSearch });
  expect(scoped.incomplete).toBe(true);
  expect(scoped.text).toMatch(/older.*events.*(not|omitted|left out)/i);
});

it("breaks timestamp ties by event id when selecting the recent window", () => {
  fixture = makeContentDb();
  const insert = fixture.db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('r','caller',1,'log',?)");
  fixture.db.raw.transaction(() => {
    for (let id = 1; id <= 1001; id++) insert.run(id === 1 ? "needle old" : id === 1001 ? "needle recent" : "other");
  })();
  const result = runSessionSearch({ session: "caller", kinds: ["run"], query: "needle" }, undefined, fixture.db);
  expect(result.details.map(row => row.snippet)).toEqual(["needle recent"]);
  expect(result.incomplete).toBe(true);
});

it("reports event search unavailable when a large store has no time index", () => {
  fixture = makeContentDb();
  const insert = fixture.db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('r','caller',?,'log','needle')");
  fixture.db.raw.transaction(() => { for (let ts = 1; ts <= 1001; ts++) insert.run(ts); })();
  fixture.db.exec("DROP INDEX IF EXISTS idx_run_events_session_time");
  const result = runSessionSearch({ session: "caller", kinds: ["run"], query: "needle" }, undefined, fixture.db);
  expect(result.details).toEqual([]);
  expect(result.incomplete).toBe(true);
  expect(result.text).toMatch(/run events.*index/i);
  const absent = runSessionSearch({ session: "absent", kinds: ["run"], query: "needle" }, undefined, fixture.db);
  expect(absent.incomplete).toBe(true);
  expect(absent.text).toMatch(/run events.*index/i);
});

it("repairs a missing search index on a current writable store", () => {
  fixture = makeContentDb();
  const insert = fixture.db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('r','caller',?,'log',?)");
  fixture.db.raw.transaction(() => { for (let ts = 1; ts <= 1001; ts++) insert.run(ts, ts === 1001 ? "needle newest" : "other"); })();
  fixture.db.exec("DROP INDEX IF EXISTS idx_run_events_session_time");
  migrate(fixture.db, "worktree");
  const result = runSessionSearch({ session: "caller", kinds: ["run"], query: "needle" }, undefined, fixture.db);
  expect(result.details.map(row => row.snippet)).toEqual(["needle newest"]);
  expect(result.text).toMatch(/older.*events.*(not|omitted|left out)/i);
});

it("does not report omitted events when the entire history fits", () => {
  fixture = makeContentDb();
  const insert = fixture.db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('r','caller',?,'log',?)");
  fixture.db.raw.transaction(() => { for (let ts = 1; ts <= 1000; ts++) insert.run(ts, ts === 1 ? "needle oldest" : "other"); })();
  const result = runSessionSearch({ session: "caller", kinds: ["run"], query: "needle" }, undefined, fixture.db);
  expect(result.details.map(row => row.snippet)).toEqual(["needle oldest"]);
  expect(result.incomplete).not.toBe(true);
});
