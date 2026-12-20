// Slow regression: run separately with
// npx vitest run --config packages/db-core/manual-tests/vitest.config.ts --maxWorkers=1
// The full native first-open path scans these large v14 files multiple times.
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db";
import { migrate } from "../src/migrate";
import { readUpgrade } from "../src/roam/upgrade-state";
import { HUB, nativeInput } from "../src/__tests__/fixtures/upgrade-plan";

it.each([[200001, 1], [40000, 700]])(
  "upgrades native stores on first open with %i events of %i bytes",
  (rows, width) => {
    const fixture = nativeInput(false), source = fixture.sources[0];
    vi.stubEnv("PI_CODING_AGENT_DIR", fixture.root);
    onTestFinished(() => vi.unstubAllEnvs());
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    const work = fixture.workFiles[0], seed = openDb(work);
    try {
      seed.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
        INSERT INTO run_events(run_id,session_id,ts,type,summary)
        SELECT 'run-1','parent',i,'tool',substr(hex(zeroblob(?)),1,?) FROM n`).run(rows, width, width);
    } finally { seed.close(); }
    const catalog = openDb(join(source.globalRoot, "spider.db")), db = openDb(work);
    try {
      const options = { machineId: HUB, globalRoot: source.globalRoot };
      migrate(catalog, "global", options);
      migrate(db, "project", { ...options, projectKey: source.projects[0].project });
      expect(catalog.pragma("user_version")).toBe(15);
      expect(db.pragma("user_version")).toBe(15);
      expect(readUpgrade(catalog).kind).toBe("native");
      expect(readUpgrade(db).kind).toBe("native");
      expect(db.prepare("SELECT count(*) FROM run_events").pluck().get()).toBe(rows);
      expect(db.prepare("SELECT length(summary) FROM run_events WHERE ts=?").pluck().get(rows)).toBe(width);
    } finally { db.close(); catalog.close(); }
  },
);
