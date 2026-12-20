// Run with SPIDER_BENCH_SCRATCH set to a private, existing scratch directory:
// node --expose-gc --trace-gc-nvp packages/db-core/src/__tests__/fixtures/slim-event-benchmark.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".")) return next(`${specifier}.ts`, context);
    throw error;
  }
} });
const base = process.cwd();
const load = path => import(pathToFileURL(join(base, path)).href);
const [{ openDb }, { WORKTREE_SCHEMA }, { addRoamSchema }, { GENERATED_TRIGGERS }, { inspectLegacyFile }, { assertInventoryTransaction }] = await Promise.all([
  load("packages/db-core/src/db.ts"), load("packages/db-core/src/schema.ts"), load("packages/db-core/src/roam/schema.ts"),
  load("packages/db-core/src/roam/generated.ts"), load("packages/db-core/src/roam/upgrade-input.ts"), load("packages/db-core/src/roam/upgrade-state.ts"),
]);
const scratch = process.env.SPIDER_BENCH_SCRATCH;
if (!scratch || !scratch.startsWith("/")) throw new Error("Set SPIDER_BENCH_SCRATCH to an absolute private scratch directory");
const root = mkdtempSync(join(scratch, "slim-event-bench-")), file = join(root, "project.db");
const machine = "11111111-1111-4111-8111-111111111111";
try {
  const db = openDb(file);
  try {
    db.raw.pragma("journal_mode = DELETE");
    db.raw.pragma("synchronous = OFF"); // Synthetic fixture, not a durability test.
    db.exec(WORKTREE_SCHEMA);
    addRoamSchema(db, "worktree", machine);
    for (const trigger of GENERATED_TRIGGERS.worktree) db.exec(trigger.sql);
    db.exec(`PRAGMA user_version=14;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200000)
      INSERT INTO run_events(id,uuid,run_id,session_id,ts,type,payload)
      SELECT i, printf('%032x',i), CASE WHEN i%4000=0 THEN printf('run-%d',i) ELSE NULL END,
        'owner', i, CASE WHEN i%4000=0 THEN 'child_transcript' ELSE 'message' END,
        CASE WHEN i%4000=0 THEN '{"version":1,"directory":"/private/child"}' ELSE printf('%0480d',i) END FROM n`);
  } finally { db.close(); }
  global.gc?.();
  console.log("EVENT_SCAN_BEGIN");
  const start = performance.now();
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch, format: 2 });
  const scanMs = performance.now() - start;
  const heapAtEnd = process.memoryUsage().heapUsed;
  console.log("EVENT_SCAN_END");
  assert.equal(observed.kind, "present");
  const table = observed.inventory.tables.run_events;
  assert.equal(table.projection.total, 200000);
  assert.equal(table.rows.length, 50);
  assert.equal(table.projection.owners, null);
  const tableBytes = Buffer.byteLength(JSON.stringify(table));
  assert.ok(tableBytes < 2 * 1024 * 1024);
  const writable = openDb(file, { fileMustExist: true });
  try {
    const recheck = () => writable.raw.transaction(() => assertInventoryTransaction(writable, observed.inventory, machine)).immediate();
    recheck();
    writable.prepare("UPDATE run_events SET payload='same-count mutation' WHERE id=1").run();
    assert.throws(recheck, /confirmed rows changed/i);
    assert.equal(writable.prepare("SELECT count(*) FROM run_events").pluck().get(), 200000);
  } finally { writable.close(); }
  console.log(JSON.stringify({ rows: 200000, locators: table.rows.length, tableBytes, scanMs,
    heapAtEnd, maxRssBytes: process.resourceUsage().maxRSS * 1024, mutationRefused: true }));
} finally { rmSync(root, { recursive: true, force: true }); }
