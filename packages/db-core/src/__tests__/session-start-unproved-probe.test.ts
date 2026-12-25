import { chmodSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db";
import { migrate } from "../migrate";
import { seedSession } from "../roam/seed";
import { writeSessionStart } from "../roam/session-start";
import { isUnprovedSeed, readUpgrade } from "../roam/upgrade-state";
import { HUB, nativeInput } from "./fixtures/upgrade-plan";

const KEY = "worktree:fixture-repo:fixture-workspace";

function converted() {
  const fixture = nativeInput(true), source = fixture.sources[0];
  vi.stubEnv("PI_CODING_AGENT_DIR", fixture.root);
  chmodSync(join(source.globalRoot, "roam"), 0o700);
  const global = openDb(join(source.globalRoot, "spider.db"));
  const db = openDb(fixture.workFiles[0]);
  onTestFinished(() => { db.close(); global.close(); vi.unstubAllEnvs(); });
  migrate(global, "global", { machineId: HUB, globalRoot: source.globalRoot });
  migrate(db, "worktree", { machineId: HUB, globalRoot: source.globalRoot });
  expect(seedSession(db, "parent", 1, KEY, 65536).complete).toBe(true);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  return { db, global };
}

it("enrolls a converted native Ledger with the existing first-move proof", async () => {
  const fixture = nativeInput(true), source = fixture.sources[0];
  vi.stubEnv("PI_CODING_AGENT_DIR", fixture.root);
  chmodSync(join(source.globalRoot, "roam"), 0o700);
  const global = openDb(join(source.globalRoot, "spider.db")), db = openDb(fixture.workFiles[0]);
  onTestFinished(() => { db.close(); global.close(); vi.unstubAllEnvs(); });
  migrate(global, "global", { machineId: HUB, globalRoot: source.globalRoot });
  migrate(db, "worktree", { machineId: HUB, globalRoot: source.globalRoot });
  expect(readUpgrade(db).kind).toBe("native");
  const start = await writeSessionStart(db, { key: KEY, root: "parent", epoch: 1,
    machine: "22222222-2222-4222-8222-222222222222", globalDb: global, reusable: () => true });
  expect(start.ledger).toBeGreaterThanOrEqual(start.rows);
  expect(db.prepare("SELECT count(*) FROM ledger_work WHERE project=? AND session_id='parent'").pluck().get(KEY)).toBeGreaterThan(0);
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE writer_session='parent' AND entity='ledger_work'").pluck().get()).toBeGreaterThan(0);
});

it("uses the independent global proof to start an unversioned sibling", async () => {
  const { db, global } = converted();
  expect(readUpgrade(db).kind).not.toBe("fresh");
  expect(isUnprovedSeed(db, KEY, "new")).toBe(true);
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE writer_session='new'").pluck().get()).toBe(0);
  let withoutGlobal: unknown;
  try { withoutGlobal = seedSession(db, "new", 1, KEY, 65536); }
  catch (error) { withoutGlobal = error instanceof Error ? error.message : String(error); }
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE writer_session='new'").pluck().get()).toBe(0);
  expect(withoutGlobal).toContain("independent global store");
  const before = db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get();
  const start = await writeSessionStart(db, { key: KEY, root: "new", epoch: 1, machine: "22222222-2222-4222-8222-222222222222",
    globalDb: global, reusable: () => true });
  expect(start).toEqual({ rows: before, ledger: before });
  expect(db.prepare("SELECT entity FROM roam_changes WHERE writer_session='new'").pluck().all()).toEqual(["sessions"]);
});

it("retries the existing unproved seed after each page without duplicating events", async () => {
  const { db, global } = converted();
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old','new','worker','done',?)").run(HUB);
  const insert = db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES (?,'old','new',1,'log')");
  db.raw.transaction(() => { for (let i=0; i<1500; i++) insert.run(`legacy-${i}`); }).immediate();
  const input = { key: KEY, root: "new", epoch: 1, machine: "22222222-2222-4222-8222-222222222222", globalDb: global,
    reusable: () => true, pause: async () => { throw new Error("kill"); } } as const;
  let result: Awaited<ReturnType<typeof writeSessionStart>> | undefined, crashes = 0;
  for (let i=0; i<10 && !result; i++) {
    try { result = await writeSessionStart(db, input); }
    catch (error) { expect((error as Error).message).toBe("kill"); crashes++; }
  }
  expect(result).toBeDefined();
  expect(crashes).toBeGreaterThanOrEqual(2);
  const rows = db.prepare("SELECT row_key FROM roam_changes WHERE writer_session='new' AND entity='run_events'").pluck().all() as string[];
  expect(rows).toHaveLength(1500);
  expect(new Set(rows).size).toBe(1500);
});
