import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MessagePort } from "node:worker_threads";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { discoverUsageSources, type SourceInfo } from "../discovery.js";
import { ingestOnce } from "../ingest.js";
import { openUsageLedger, type UsageLedger } from "../ledger.js";
import { acquireUsageLease } from "../lease.js";
import { bootUsageWorker } from "../worker-entry.js";
import { dashboardBatch, dashboardCall } from "./fixtures/dashboard-ledger.js";

let root: string, ledger: UsageLedger, db: Db;
const stamp = "2026-01-01T00:00:00Z", at = Date.parse(stamp);
const machine = "fixture-machine";
beforeEach(() => {
  root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-evidence-"));
  ledger = openUsageLedger(join(root, "usage.db"));
  db = openDbReadOnly(join(root, "usage.db"))!;
});
afterEach(() => { db.close(); ledger.close(); rmSync(root, { recursive: true, force: true }); });
function evidence() {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='call_evidence'").get()) return [];
  return db.prepare("SELECT * FROM call_evidence ORDER BY call_id").all() as Record<string, unknown>[];
}
function source(name: string, input: number, extra: Partial<SourceInfo> = {}, entry = "entry"): SourceInfo {
  const path = join(root, name);
  writeFileSync(path, [
    { type: "session", version: 3, id: "session", cwd: "fixture", timestamp: stamp },
    { type: "message", id: entry, timestamp: stamp, message: { role: "assistant", provider: "fixture", model: "fixture", usage: { input, output: 1, cacheRead: 0, cacheWrite: 0 } } },
  ].map(value => JSON.stringify(value)).join("\n") + "\n");
  return { path, project: null, repo: null, run: null, ...extra };
}
const scan = (sources: SourceInfo[]) => ingestOnce(ledger, { sources, runs: sources.flatMap(s => s.run ? [s.run] : []), errors: [] }, at, new AbortController().signal);

it("records competing managed facts without charging the second file", async () => {
  const roaming = { localMachine: machine, originMachine: machine };
  await scan([source("first", 1, { roaming }), source("second", 2, { roaming })]);
  expect(db.prepare("SELECT input FROM calls").all()).toEqual([{ input: 1 }]);
  expect(evidence()).toMatchObject([1, 2].map(() => ({ proof: "segment", machine, at, direct_account: null, uncertainty_ms: null })));
  expect(db.prepare("SELECT COUNT(*) AS n FROM call_conflicts").get()).toEqual({ n: 1 });
});

it("retains disagreements on insert collisions but not identical retries", () => {
  const call = dashboardCall("a");
  ledger.apply(dashboardBatch([call, call, { ...call, usage: { ...call.usage, input: 99 } }]));
  expect(db.prepare("SELECT input FROM calls").all()).toEqual([{ input: 10 }]);
  expect(evidence()).toHaveLength(2);
  expect(db.prepare("SELECT COUNT(*) AS n FROM call_conflicts").get()).toEqual({ n: 1 });
});

it("requires explicit local run origin, never discovery fallback, a copy or a summary", async () => {
  const run = { id: "run", dbPath: "fixture.db", project: null, repo: null, sessionId: "session", parentRunId: null,
    agent: null, role: null, name: null, model: null, thinking: null, phase: null, startedAt: at, endedAt: at };
  await scan([source("child", 1, { run, localRunOrigin: machine })]);
  expect(evidence()).toMatchObject([{ machine, proof: "run-origin" }]);
  await scan([source("fallback", 2, { run, roaming: { localMachine: machine, originMachine: machine } })]);
  ledger.apply(dashboardBatch([dashboardCall("copy", { copied: true, executionMachine: machine }),
    dashboardCall("summary", { actor: "compaction", executionMachine: machine, aggregate: true })]));
  expect(evidence().filter(e => e.proof === "unknown" && e.machine === null)).toHaveLength(3);
});

it.each([false, true])("keeps the original witness across writer contention unless the generation changes: %s", async replaced => {
  const owner = acquireUsageLease(ledger, "ingest", "owner", at, 120000)!;
  const roots = { ledgerFile: join(root, "usage.db"), registryDb: join(root, "unused.db"), sessionsDir: root, authPath: join(root, "unused"), leaseDir: root };
  const port = Object.assign(new EventEmitter(), { postMessage() {}, close() { port.emit("closed"); } });
  const closed = new Promise<void>(resolve => port.once("closed", resolve));
  const writer = openDb(roots.ledgerFile);
  let now = at;
  try {
    await bootUsageWorker(port as unknown as MessagePort, { type: "start", owner: "other", child: false, poll: false, sessionId: "session", roots }, { now: () => now });
    writer.raw.transaction(() => {
      port.emit("message", { type: "live-entry", entryId: "observed" });
      expect(db.prepare("SELECT COUNT(*) FROM live_witnesses").pluck().get()).toBe(0);
      if (replaced) writer.exec("UPDATE usage_source SET generation=lower(hex(randomblob(16)))");
    }).immediate();
    now += 20000;
    port.emit("message", { type: "refresh" });
    expect(db.prepare("SELECT observed_at FROM live_witnesses").pluck().all()).toEqual(replaced ? [] : [at]);
    expect(owner.isCurrent(now)).toBe(true);
  } finally {
    writer.close();
    if (port.emit("message", { type: "stop" })) await closed;
  }
});

it("joins only a unique parent entry to a follower completion, in either arrival order", async () => {
  const owner = acquireUsageLease(ledger, "ingest", "owner", at, 120000)!;
  const port = Object.assign(new EventEmitter(), { postMessage() {}, close() { port.emit("closed"); } });
  const closed = new Promise<void>(resolve => port.once("closed", resolve));
  const roots = { ledgerFile: join(root, "usage.db"), registryDb: join(root, "unused.db"), sessionsDir: root, authPath: join(root, "unused"), leaseDir: root };
  try {
    await bootUsageWorker(port as unknown as MessagePort, { type: "start", owner: "other", child: false, poll: false, sessionId: "session", roots }, { now: () => at });
    const witness = (entryId: string) => port.emit("message", { type: "live-entry", entryId });
    witness("entry"); witness(" ");
    await scan([source("ordinary", 1)]);
    expect(evidence()).toMatchObject([{ proof: "live" }]);
    const collector = db.prepare("SELECT collector FROM usage_source").get() as { collector: string } | undefined;
    expect(evidence()).toMatchObject([{ proof: "live", machine: collector?.collector, direct_account: null }]);
    await scan([source("later", 1, {}, "later"), source("replay", 1, {}, "replay")]);
    const later = db.prepare("SELECT id FROM calls WHERE entry_id='later'").get() as { id: string };
    witness("later"); witness("later");
    witness("not-assistant");
    const path = join(root, "other");
    writeFileSync(path, [
      { type: "session", version: 3, id: "session", cwd: "fixture", timestamp: stamp },
      { type: "usage", id: "not-assistant", timestamp: stamp, kind: "fixture", provider: "fixture", model: "fixture",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    await scan([{ path, project: null, repo: null, run: null }]);
    expect(evidence()).toHaveLength(4);
    expect(evidence().filter(e => e.proof === "live")).toHaveLength(2);
    await scan([source("duplicate", 2)]);
    expect(evidence().filter(e => e.proof === "live").map(e => e.call_id)).toEqual([later.id]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM live_witnesses").get()).toEqual({ n: 3 });
    expect(owner.isCurrent(at)).toBe(true);
    // A pre-migration sibling lacks an occurrence record but still makes the join ambiguous.
    const old = openDb(roots.ledgerFile);
    try {
      old.exec(`INSERT INTO calls(id,ts,source_file,entry_id,source_generation,session_id,actor,source_kind,
        input,output,cache_read,cache_write,price_status,unpriced_reason,aggregate,counted,copied,fingerprint)
        VALUES ('legacy',1,'legacy.jsonl','later',0,'session','parent','transcript',1,2,3,4,'unpriced','synthetic',0,1,0,'legacy')`);
    } finally { old.close(); }
    expect(evidence().filter(e => e.proof === "live")).toEqual([]);
  } finally { if (port.emit("message", { type: "stop" })) await closed; }
});

it("carries explicit run origins separately from local fallback through discovery", async () => {
  const registryDb = join(root, "catalog.db"), file = join(root, "runs.db"), sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir);
  const registry = openDb(registryDb);
  try {
    registry.exec("CREATE TABLE projects(project_key TEXT,db_path TEXT,scratch_root TEXT)");
    registry.prepare("INSERT INTO projects VALUES (?,?,?)").run(root, file, root);
  } finally { registry.close(); }
  const runs = openDb(file);
  try {
    runs.exec(`CREATE TABLE runs(id TEXT,session_id TEXT,origin_machine TEXT);
      CREATE TABLE roam_meta(id INTEGER,machine_id TEXT); INSERT INTO roam_meta VALUES(1,'fixture-machine');
      INSERT INTO runs VALUES('explicit','session','fixture-machine'),('legacy','session','')`);
  } finally { runs.close(); }
  for (const id of ["explicit", "legacy"]) {
    const directory = join("subagent-sessions", id);
    mkdirSync(join(root, directory), { recursive: true });
    source(join(directory, `${id}.jsonl`), 1);
  }
  const result = await discoverUsageSources({ sessionsDir, registryDb, ledgerFile: join(root, "usage.db"), authPath: join(root, "unused"), leaseDir: root });
  expect(result.sources.map(s => s.run?.id)).toEqual(["explicit", "legacy"]);
  expect(result.sources.map(s => s.localRunOrigin ?? null)).toEqual([machine, null]);
});

it("records contradicting run witnesses even with identical token counts", () => {
  const child = dashboardCall("child", { actor: "subagent", runId: "run" });
  ledger.apply(dashboardBatch(["origin-one", "origin-two"].map(machine => ({
    ...child, executionProof: { machine, proof: "run-origin" as const },
  }))));
  expect(evidence().map(e => e.machine).sort()).toEqual(["origin-one", "origin-two"]);
  expect(db.prepare("SELECT retained_id FROM call_conflicts").all()).toEqual([{ retained_id: "child" }]);
});
