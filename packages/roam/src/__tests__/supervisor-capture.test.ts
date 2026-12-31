import { expect, it, onTestFinished, vi } from "vitest";
import { copyFileSync, renameSync } from "node:fs";
import { createReplica } from "@spider/db-core/testutil";
import { appendRunEvent, openDb } from "@spider/db-core";
import { canonicalScopedJson, scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import * as seed from "@spider/db-core/roam/seed";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import { createLocalRuntime, type LocalIO } from "../relocate/local";
import { createHomeSupervisor } from "../relocate/supervisor";
import type { RelocateAdapterOptions, RunningHome, SessionId, SessionPlacement } from "../relocate/types";

const machineId = "11111111-1111-4111-8111-111111111111";
const id = "capture-supervisor" as SessionId;

function fixture() {
  const global = createReplica("global", machineId);
  const work = createReplica("worktree", machineId, { file: ".spider/project.db" });
  onTestFinished(() => { vi.restoreAllMocks(); work.close(); global.close(); });
  global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(work.root);
  work.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, machineId);
  let home: RunningHome = { sessionId: id, machineId, epoch: 1, state: "running", destination: null, moveId: null, updatedAt: 1 };
  let placement: SessionPlacement = { sessionId: id, machineId, repoKey: "fixture-repo", workspaceId: "fixture-workspace",
    repository: work.root, cwd: work.root, file: `${work.root}/session.jsonl`, stores: [work.storeKey, "global"], historyMachine: machineId };
  let now = 1;
  const clock = { now: () => now, later: () => () => {} };
  const config = { enabled: false, role: "hub" as const, machineId, hubMachineId: machineId, peers: [], discoveryRoots: [],
    coreUnit: "core", syncMs: 10_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  const options = { root: global.root, globalDb: global.db, homes: { read: async () => home }, clock, config, limits: DEFAULT_LIMITS } as unknown as RelocateAdapterOptions;
  const runtime = createLocalRuntime(options, {} as LocalIO);
  const reports: unknown[] = [], launches: string[] = [];
  let owner: "live" | "free" = "live";
  const makeLoop = (local: typeof runtime) => createHomeSupervisor({ machineId, clock, entries: async () => [{ sessionId: id, home, placement }],
    owner: async () => owner === "live" ? { kind: "live", pid: 123, terminal: "fixture" } : { kind: "free" }, activate: local.activate,
    start: async () => { launches.push(id); return { ok: true, value: { terminal: "fixture" } }; },
    stop: async () => { throw new Error("must not stop a local owner"); },
    stopStopped: async () => { throw new Error("not stopped"); }, report: (_id, refusal) => reports.push(refusal),
  }, () => {});
  const loop = makeLoop(runtime);
  return { global, work, runtime, options, loop, makeLoop, reports, launches, setOwner(value: typeof owner) { owner = value; }, get home() { return home; }, set home(value: RunningHome) { home = value; },
    get placement() { return placement; }, set placement(value: SessionPlacement) { placement = value; },
    advance(ms: number) { now += ms; } };
}

it("does not repeat a complete capture for an unchanged live owner", async () => {
  const f = fixture();
  const fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick();
  expect(f.reports).toEqual([]);
  expect(fullSeed).toHaveBeenCalledTimes(1);
  await f.loop.tick();
  expect(f.reports).toEqual([]);
  expect(fullSeed).toHaveBeenCalledTimes(1);
  expect(f.work.db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id)).toEqual({ epoch: 1, state: "active" });
  expect(f.launches).toEqual([]);
  appendRunEvent(f.work.db, { sessionId: id, ts: 2, type: "progress" });
  expect(f.work.db.prepare("SELECT 1 FROM run_events e JOIN roam_versions v ON v.entity='run_events' AND v.row_key=e.uuid WHERE e.session_id=?").get(id)).toBeDefined();
});

it.each(["home epoch", "home timestamp", "home move ID", "placement", "missing membership", "frozen membership", "old membership"])(
  "reseeds after a change to %s", async condition => {
    const f = fixture();
    if (condition === "old membership") f.home = { ...f.home, epoch: 2 };
    const fullSeed = vi.spyOn(seed, "seedSession");
    await f.loop.tick(); await f.loop.tick();
    expect(f.reports).toEqual([]);
    expect(fullSeed).toHaveBeenCalledTimes(1);
    if (condition === "home epoch") {
      f.home = { ...f.home, epoch: 2 };
      f.work.db.prepare("UPDATE roam_sessions SET epoch=2 WHERE session_id=?").run(id);
    }
    if (condition === "home timestamp") f.home = { ...f.home, updatedAt: 2 };
    if (condition === "home move ID") f.home = { ...f.home, moveId: "v0-11111111-1111-4111-8111-111111111111" as RunningHome["moveId"] };
    if (condition === "placement") f.placement = { ...f.placement, cwd: `${f.work.root}/sub` };
    if (condition === "missing membership") f.work.db.prepare("DELETE FROM roam_sessions WHERE session_id=?").run(id);
    if (condition === "frozen membership") f.work.db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(id);
    if (condition === "old membership") f.work.db.prepare("UPDATE roam_sessions SET epoch=1 WHERE session_id=?").run(id);
    await f.loop.tick();
    expect(f.reports).toEqual([]);
    expect(fullSeed).toHaveBeenCalledTimes(2);
    expect(f.work.db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id)).toEqual({ epoch: f.home.epoch, state: "active" });
  });

it("does not cache a failed seed or a refusal", async () => {
  const f = fixture();
  const real = seed.seedSession;
  const fullSeed = vi.spyOn(seed, "seedSession").mockImplementationOnce(() => { throw new Error("fixture seed failure"); });
  await f.loop.tick();
  expect(f.reports).toHaveLength(1);
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(2);
  fullSeed.mockImplementation(real);
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(2);
  f.home = { ...f.home, machineId: "22222222-2222-4222-8222-222222222222" };
  expect((await f.runtime.activate(f.home, f.placement)).ok).toBe(false);
  f.home = { ...f.home, machineId };
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(3);
});

it("discards a prior success if a later full seed fails", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick(); await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  f.home = { ...f.home, updatedAt: 2 };
  fullSeed.mockImplementationOnce(() => { throw new Error("fixture reseed failure"); });
  await f.loop.tick();
  expect(f.reports).toHaveLength(1);
  f.home = { ...f.home, updatedAt: 1 };
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(3);
});

it("rescans an unversioned row after ten minutes", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick();
  appendRunEvent(f.work.db, { sessionId: id, ts: 2, type: "progress" });
  const uuid = f.work.db.prepare("SELECT uuid FROM run_events WHERE session_id=?").pluck().get(id);
  f.work.db.prepare("DELETE FROM roam_versions WHERE entity='run_events' AND row_key=?").run(uuid);
  f.advance(599_999);
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  expect(f.work.db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key=?").get(uuid)).toBeUndefined();
  f.advance(1);
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(2);
  expect(f.work.db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key=?").get(uuid)).toBeDefined();
});

it("seeds again in a new runtime and for a non-supervisor activation", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick(); await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  expect(await f.runtime.activate(f.home, f.placement)).toEqual({ ok: true, value: undefined });
  expect(fullSeed).toHaveBeenCalledTimes(2);
  const replacement = createLocalRuntime(f.options, {} as LocalIO);
  await f.makeLoop(replacement).tick();
  expect(f.reports).toEqual([]);
  expect(fullSeed).toHaveBeenCalledTimes(3);
  f.setOwner("free");
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(4);
  expect(f.launches).toEqual([id]);
});

it("still captures global memory on a skipped worktree sweep", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick();
  f.global.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('memory-row','fixture','test',1)").run();
  f.global.db.prepare("DELETE FROM roam_versions WHERE entity='global_memory' AND row_key='memory-row'").run();
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  expect(f.global.db.prepare("SELECT 1 FROM roam_versions WHERE entity='global_memory' AND row_key='memory-row'").get()).toBeDefined();
});

it("does not reuse a capture proof for a replaced store file", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick(); await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  const file = f.work.db.raw.name;
  f.work.db.pragma("wal_checkpoint(TRUNCATE)");
  f.work.db.close();
  copyFileSync(file, `${file}.replacement`);
  renameSync(`${file}.replacement`, file);
  const replaced = openDb(file, { fileMustExist: true });
  try {
    const proof = JSON.parse(replaced.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get('["store"]') as string);
    replaced.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(
      canonicalScopedJson({ ...proof, instance: scopedFileIdentity(file).instance }), '["store"]');
  } finally { replaced.close(); }
  await f.loop.tick();
  expect(f.reports).toEqual([]);
  expect(fullSeed).toHaveBeenCalledTimes(2);
});

it("performs a full seed on Start after a standalone Stop froze membership", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick(); await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  appendRunEvent(f.work.db, { sessionId: id, ts: 2, type: "progress" });
  const uuid = f.work.db.prepare("SELECT uuid FROM run_events WHERE session_id=?").pluck().get(id);
  f.work.db.prepare("DELETE FROM roam_versions WHERE entity='run_events' AND row_key=?").run(uuid);
  // Model the membership left by standalone Stop and its successor running home.
  f.work.db.prepare("UPDATE roam_sessions SET epoch=2,state='frozen' WHERE session_id=?").run(id);
  f.home = { ...f.home, epoch: 3, updatedAt: 3 };
  expect(await f.runtime.activate(f.home, f.placement)).toEqual({ ok: true, value: undefined });
  expect(fullSeed).toHaveBeenCalledTimes(2);
  expect(f.work.db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key=?").get(uuid)).toBeDefined();
});

it("reseeds when worktree capture had been disabled", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick(); await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  f.work.db.exec("UPDATE roam_meta SET capture_enabled=0");
  f.work.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type) VALUES ('disabled-event',?,1,'progress')").run(id);
  await f.loop.tick();
  expect(f.reports).toEqual([]);
  expect(fullSeed).toHaveBeenCalledTimes(2);
  expect(f.work.db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key='disabled-event'").get()).toBeDefined();
});

it("refuses an unsafe missing trigger instead of skipping capture", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick(); await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  const sql = f.work.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='roam_run_events_capture_ai'").pluck().get() as string;
  f.work.db.exec("DROP TRIGGER roam_run_events_capture_ai");
  await f.loop.tick();
  expect(f.reports).toHaveLength(1);
  expect(f.work.db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(0);
  f.work.db.exec(sql);
  f.work.db.exec("UPDATE roam_meta SET problem=NULL WHERE id=1");
  await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(2);
  expect(f.work.db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(1);
});

it("reseeds when a capture trigger was dropped and restored between sweeps", async () => {
  const f = fixture(), fullSeed = vi.spyOn(seed, "seedSession");
  await f.loop.tick(); await f.loop.tick();
  expect(fullSeed).toHaveBeenCalledTimes(1);
  const sql = f.work.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='roam_run_events_capture_ai'").pluck().get() as string;
  f.work.db.exec("DROP TRIGGER roam_run_events_capture_ai");
  f.work.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type) VALUES ('missing-version',?,1,'progress')").run(id);
  f.work.db.exec(sql);
  expect(f.work.db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key='missing-version'").get()).toBeUndefined();
  await f.loop.tick();
  expect(f.reports).toEqual([]);
  expect(fullSeed).toHaveBeenCalledTimes(2);
  expect(f.work.db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key='missing-version'").get()).toBeDefined();
});
