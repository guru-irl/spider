import { afterEach, expect, it } from "vitest";
import { runSearch, runSessionSearch } from "../actions/search";
import { makeContentDb } from "./helpers/tmpdb";

let fixture: ReturnType<typeof makeContentDb> | undefined;
afterEach(() => { fixture?.cleanup(); fixture = undefined; });

it("searches the newest run events of a very long session and says so", async () => {
  fixture = makeContentDb();
  const { db, repoDb } = fixture;
  const fill = (last: number) => db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO run_events(run_id,session_id,ts,type,summary)
    SELECT 'r','caller',i,'log',CASE i WHEN 1 THEN 'needle first' WHEN 2 THEN 'needle second' ELSE 'other' END FROM n`).run(last);
  const args = { session: "caller", kinds: ["run"], query: "needle" };
  fill(100_000);
  const complete = runSessionSearch(args, undefined, db);
  expect(complete.details.map(row => row.snippet)).toEqual(["needle second", "needle first"]);
  expect(complete.incomplete).toBeFalsy();

  db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('r','caller',100001,'log','needle last')").run();
  const limited = runSessionSearch(args, undefined, db);
  expect(limited.details.map(row => row.snippet)).toEqual(["needle last", "needle second"]);
  expect(limited.incomplete).toBe(true);
  expect(limited.text).toContain("Only the newest 100000 run events were searched.");
  const mixed = await runSearch({ query: "needle", kinds: ["run", "memory"] }, { db, repoDb, cwd: ".", callerRuns: limited });
  expect(mixed.text).toContain("Only the newest 100000 run events were searched.");
});
