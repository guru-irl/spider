import { contextRelocateFixture, destination, mac } from "./fixtures/stopped-relocate";
import * as fs from "node:fs";
import { existsSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import * as staging from "../staging";
import { stageArtifact } from "../artifacts";
import { parseCheckpoint, sessionArtifactForMove } from "../relocate/journal";
import { scheduleOldMoveCopies, sweepOldMoveCopies } from "../relocate/move-copies";
import type { RelocateId } from "../relocate/types";
import type { RoamConfig } from "../contracts";

const move = (n: number) => `v0-00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as RelocateId;
const rootOf = (root: string) => join(root, "roam", "staging");
const out = (root: string, id: string) => join(rootOf(root), "outgoing", id);
const boxConfig = (config: RoamConfig) => ({ ...config, role: "box", machineId: destination, peers: [] } as const);
const oldNow = (config: RoamConfig) => Date.now() + config.limits.retentionMs + 10_000;

it("does not acquire leases or quota writers for 40,000 retained rows in two pools", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), stageRoot = rootOf(root);
  const artifact = sessionArtifactForMove(move(2001));
  const manifest = await stageArtifact(f.file, "session", config.limits, { root: stageRoot, artifactId: artifact });
  const incoming = staging.openStaging(stageRoot, mac, config.limits);
  try {
    incoming.declare(manifest, "fixture-incoming");
    for (const chunk of manifest.chunks) incoming.receive(manifest, chunk.index,
      staging.readPrivate(staging.sourceChunk(stageRoot, artifact, chunk.index, chunk.sha256), chunk.rawLength));
    incoming.assemble(manifest);
  } finally { incoming.close(); }
  const now = oldNow(config);
  for (const [file, table] of [[join(stageRoot, "outgoing", "quota.db"), "outgoing_artifacts"],
    [join(stageRoot, "incoming", mac, "quota.db"), "staging_artifacts"]]) {
    const db = openDb(file);
    try {
      const insert = db.prepare(`INSERT INTO ${table}(id,kind,current,updated) VALUES (?, ?, '', ?)`);
      db.raw.transaction(() => {
        for (let i = 0; i < 20_000; i++) insert.run(i % 3 === 0 ? move(i + 10_000) : `stay-${i}`,
          i % 3 === 1 ? "batch" : "session", i % 3 === 0 ? now : 0);
      })();
    } finally { db.close(); }
  }
  const acquireSweep = staging.acquireSweepLease, acquireTransfer = staging.acquireTransferLease;
  let outCalls = 0, inCalls = 0;
  const sweepLease = vi.spyOn(staging, "acquireSweepLease").mockImplementation((...args) => {
    if (++outCalls > 2) throw new Error("Unexpected extra outgoing lease");
    return acquireSweep(...args);
  });
  const transferLease = vi.spyOn(staging, "acquireTransferLease").mockImplementation((...args) => {
    if (++inCalls > 2) throw new Error("Unexpected extra incoming lease");
    return acquireTransfer(...args);
  });
  const writerOut = vi.spyOn(staging, "openOutgoingStaging"), writerIn = vi.spyOn(staging, "openStaging");
  await sweepOldMoveCopies(root, config, now);
  expect(existsSync(out(root, artifact))).toBe(false);
  expect(existsSync(join(stageRoot, "incoming", mac, "artifacts", artifact))).toBe(false);
  expect(sweepLease).toHaveBeenCalledTimes(1); expect(transferLease).toHaveBeenCalledTimes(1);
  expect(writerOut).toHaveBeenCalledTimes(1); expect(writerIn).toHaveBeenCalledTimes(1);
  for (const [file, table] of [[join(stageRoot, "outgoing", "quota.db"), "outgoing_artifacts"],
    [join(stageRoot, "incoming", mac, "quota.db"), "staging_artifacts"]]) {
    const db = openDb(file); try { expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 20_000 }); } finally { db.close(); }
  }
});

it("keeps a recently changed file even when its mtime and quota row are old, without a lease", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), artifact = sessionArtifactForMove(move(2002));
  const manifest = await stageArtifact(f.file, "session", config.limits, { root: rootOf(root), artifactId: artifact });
  expect(manifest.chunks.length).toBeGreaterThan(0);
  const cutoff = Date.now() - 10_000;
  const ageFiles = (path: string) => {
    for (const entry of fs.readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) ageFiles(child);
      else utimesSync(child, new Date(cutoff - 10_000), new Date(cutoff - 10_000));
    }
  };
  ageFiles(out(root, artifact));
  const db = openDb(join(rootOf(root), "outgoing", "quota.db"));
  try { db.prepare("UPDATE outgoing_artifacts SET updated=? WHERE id=?").run(cutoff - 10_000, artifact); } finally { db.close(); }
  const lease = vi.spyOn(staging, "acquireSweepLease"), writer = vi.spyOn(staging, "openOutgoingStaging");
  await sweepOldMoveCopies(root, config, cutoff + config.limits.retentionMs);
  expect(existsSync(out(root, artifact))).toBe(true);
  expect(lease).not.toHaveBeenCalled(); expect(writer).not.toHaveBeenCalled();
});

it.each(["kind", "updated"] as const)("rechecks the %s before deleting after inventory", async change => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), artifact = sessionArtifactForMove(move(2020));
  await stageArtifact(f.file, "session", config.limits, { root: rootOf(root), artifactId: artifact });
  const acquire = staging.acquireSweepLease, now = oldNow(config);
  vi.spyOn(staging, "acquireSweepLease").mockImplementation((...args) => {
    const db = openDb(join(rootOf(root), "outgoing", "quota.db"));
    try {
      if (change === "kind") db.prepare("UPDATE outgoing_artifacts SET kind='batch' WHERE id=?").run(artifact);
      else db.prepare("UPDATE outgoing_artifacts SET updated=? WHERE id=?").run(now, artifact);
    } finally { db.close(); }
    return acquire(...args);
  });
  const writer = vi.spyOn(staging, "openOutgoingStaging");
  await sweepOldMoveCopies(root, config, now);
  expect(existsSync(out(root, artifact))).toBe(true);
  expect(writer).not.toHaveBeenCalled();
});

it("does not take a lease for a non-session row sharing a finished hub move name", async () => {
  const f = await contextRelocateFixture(), result = await f.relocate();
  if (!result.ok || !result.value.moveId) throw new Error("Expected a finished move");
  await sweepOldMoveCopies(f.hub.root, f.config, Date.now());
  const artifact = sessionArtifactForMove(result.value.moveId);
  await stageArtifact(f.file, "batch", f.config.limits, { root: rootOf(f.hub.root), artifactId: artifact });
  const lease = vi.spyOn(staging, "acquireSweepLease"), writer = vi.spyOn(staging, "openOutgoingStaging");
  await sweepOldMoveCopies(f.hub.root, f.config, Date.now());
  expect(existsSync(out(f.hub.root, artifact))).toBe(true);
  expect(lease).not.toHaveBeenCalled(); expect(writer).not.toHaveBeenCalled();
});

it("logs each unsafe artifact by name and still clears the other artifacts and pools", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), stageRoot = rootOf(root);
  const artifacts = [2003, 2004, 2005].map(n => sessionArtifactForMove(move(n))).sort();
  for (const artifact of artifacts) await stageArtifact(f.file, "session", config.limits, { root: stageRoot, artifactId: artifact });
  symlinkSync(f.file, join(out(root, artifacts[0]), "unsafe"));
  const manifestStore = staging.openOutgoingStaging(stageRoot, config.limits, false);
  const manifest = manifestStore.inspect(artifacts[1]).current!; manifestStore.close();
  const incoming = staging.openStaging(stageRoot, mac, config.limits);
  try { incoming.declare(manifest, "fixture-incoming"); } finally { incoming.close(); }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await sweepOldMoveCopies(root, config, oldNow(config));
  expect(existsSync(out(root, artifacts[0]))).toBe(true);
  expect(existsSync(out(root, artifacts[1]))).toBe(false);
  expect(existsSync(out(root, artifacts[2]))).toBe(false);
  expect(existsSync(join(stageRoot, "incoming", mac, "artifacts", artifacts[1]))).toBe(false);
  expect(log.mock.calls.filter(call => String(call[0]).includes(artifacts[0]))).toHaveLength(1);
});

it("skips a malformed completed move by ID and still clears a different completed move", async () => {
  const f = await contextRelocateFixture(), first = await f.relocate(), second = await f.relocate(mac);
  if (!first.ok || !first.value.moveId || !second.ok || !second.value.moveId) throw new Error("Expected two finished moves");
  const bad = sessionArtifactForMove(first.value.moveId), good = sessionArtifactForMove(second.value.moveId);
  for (const artifact of [bad, good]) await stageArtifact(f.file, "session", f.config.limits, { root: rootOf(f.hub.root), artifactId: artifact });
  const db = openDb(join(f.hub.root, "roam", "journal.db"));
  try { db.prepare("UPDATE roam_operations SET result_json='not-json' WHERE operation_id=?").run(first.value.moveId); } finally { db.close(); }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await sweepOldMoveCopies(f.hub.root, f.config, Date.now());
  expect(existsSync(out(f.hub.root, bad))).toBe(true); expect(existsSync(out(f.hub.root, good))).toBe(false);
  expect(log.mock.calls.filter(call => String(call[0]).includes(first.value.moveId!))).toHaveLength(1);
});

it("keeps a move when the completed journal result differs from its checkpoint", async () => {
  const f = await contextRelocateFixture(), result = await f.relocate();
  if (!result.ok || !result.value.moveId) throw new Error("Expected a finished move");
  const artifact = sessionArtifactForMove(result.value.moveId);
  await stageArtifact(f.file, "session", f.config.limits, { root: rootOf(f.hub.root), artifactId: artifact });
  const db = openDb(join(f.hub.root, "roam", "journal.db"));
  try {
    const row = db.prepare("SELECT result_json FROM roam_operations WHERE operation_id=?").get(result.value.moveId) as { result_json: string };
    const saved = JSON.parse(row.result_json); saved.result.home.epoch += 2;
    db.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run(JSON.stringify(saved), result.value.moveId);
  } finally { db.close(); }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await sweepOldMoveCopies(f.hub.root, f.config, Date.now());
  expect(existsSync(out(f.hub.root, artifact))).toBe(true);
  expect(log.mock.calls.some(call => String(call[0]).includes(result.value.moveId!))).toBe(true);
});

it("retains copies for a valid legacy move even when its result is finished", async () => {
  const f = await contextRelocateFixture(), finished = await f.relocate();
  if (!finished.ok || !finished.value.moveId) throw new Error("Expected a finished move");
  const legacy = move(2006), j = f.runtime.options.journal;
  const op = j.lookupOperation!(finished.value.moveId);
  if (!op || op.state !== "done") throw new Error("Expected completed operation");
  const original = j.read(finished.value.moveId).findLast(row => row.action === "relocate-checkpoint")!.result.checkpoint as any;
  const placement = { sessionId: original.plan.source.sessionId, machineId: mac, historyMachine: mac,
    repoKey: "fixture", workspaceId: "fixture", repository: f.cwd, cwd: f.cwd, file: f.file, stores: ["global"] };
  const result = { ...original.result, moveId: legacy, home: { ...original.result.home, moveId: legacy }, placement: { ...placement, machineId: destination } };
  const checkpoint = { plan: { moveId: legacy, source: original.plan.source, sourcePlacement: placement,
    destinationPlacement: { ...placement, machineId: destination }, destinationPrerequisites: [], startedAt: original.plan.startedAt },
    completed: [], captured: null, installed: null, terminal: null, result };
  expect(parseCheckpoint(checkpoint).plan.version).toBeUndefined();
  j.begin({ id: legacy, machineId: mac, expectedEpoch: null, kind: "relocate-v0", args: {} });
  j.record(legacy, "relocate-checkpoint", { checkpoint }); j.record(legacy, "done", { result });
  const artifact = sessionArtifactForMove(legacy);
  await stageArtifact(f.file, "session", f.config.limits, { root: rootOf(f.hub.root), artifactId: artifact });
  await sweepOldMoveCopies(f.hub.root, f.config, Date.now());
  expect(existsSync(out(f.hub.root, artifact))).toBe(true);
});

it("reads completed moves beyond the first 128 journal rows", async () => {
  const f = await contextRelocateFixture(), result = await f.relocate();
  if (!result.ok || !result.value.moveId) throw new Error("Expected a finished move");
  const artifact = sessionArtifactForMove(result.value.moveId);
  await stageArtifact(f.file, "session", f.config.limits, { root: rootOf(f.hub.root), artifactId: artifact });
  const db = openDb(join(f.hub.root, "roam", "journal.db"));
  try {
    const insert = db.prepare("INSERT INTO roam_operations(operation_id,machine_id,kind,digest) VALUES(?,?,'relocate-v0','fixture')");
    db.raw.transaction(() => { for (let n = 0; n < 130; n++) insert.run(move(n), mac); })();
    expect((db.prepare("SELECT count(*) AS n FROM roam_operations WHERE operation_id >= 'v0-' AND operation_id < ?").get(result.value.moveId) as { n: number }).n).toBeGreaterThanOrEqual(128);
  } finally { db.close(); }
  await sweepOldMoveCopies(f.hub.root, f.config, Date.now());
  expect(existsSync(out(f.hub.root, artifact))).toBe(false);
});

it("still cleans move files and schedules the next day when journal pins are unreadable", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), artifact = sessionArtifactForMove(move(2030));
  await stageArtifact(f.file, "session", config.limits, { root: rootOf(root), artifactId: artifact });
  writeLocal(f.box.db, "sync-peer", mac, { pending: null });
  let fire!: () => void, finished!: () => void, nextDelay = 0;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => oldNow(config), later(ms: number, fn: () => void) {
    if (ms === 0) fire = fn; else { nextDelay = ms; finished(); } return () => {};
  } };
  const stop = scheduleOldMoveCopies(root, config, clock, f.box.db);
  fire(); await done; await stop();
  expect(existsSync(out(root, artifact))).toBe(false);
  expect(nextDelay).toBe(24 * 60 * 60_000);
});

it("stops immediately while journal cleanup waits for a busy writer", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config);
  const writer = openDb(join(root, "roam", "journal.db"), { busyTimeoutMs: 0, checkpointOnClose: false });
  writer.exec("BEGIN IMMEDIATE");
  let fire!: () => void;
  const clock = { now: () => oldNow(config), later(_ms: number, fn: () => void) { fire = fn; return () => {}; } };
  vi.useFakeTimers();
  try {
    const stop = scheduleOldMoveCopies(root, config, clock, f.box.db);
    fire();
    await Promise.resolve(); await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    await stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally { writer.exec("ROLLBACK"); writer.close(); vi.useRealTimers(); }
});

it("stop waits for the current cleanup and prevents the next artifact", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config);
  const artifacts = [2010, 2011, 2012].map(n => sessionArtifactForMove(move(n)));
  for (const artifact of artifacts) await stageArtifact(f.file, "session", config.limits, { root: rootOf(root), artifactId: artifact });
  let fire!: () => void;
  const clock = { now: () => oldNow(config), later(_ms: number, fn: () => void) { fire = fn; return () => {}; } };
  const stop = scheduleOldMoveCopies(root, config, clock, f.box.db), events: string[] = [];
  let stopping: Promise<void> | undefined;
  const rm = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (typeof path === "string" && artifacts.some(artifact => path === out(root, artifact))) {
      events.push("remove");
      if (!stopping) stopping = stop().then(() => { events.push("stopped"); });
    }
    return rm(path, options);
  });
  vi.spyOn(console, "error").mockImplementation(message => { if (String(message).includes("cleanup removed")) events.push("finished"); });
  fire();
  for (let n = 0; n < 20 && !stopping; n++) await new Promise<void>(resolve => setImmediate(resolve));
  if (!stopping) throw new Error("Cleanup did not reach an artifact");
  await stopping;
  expect(events).toEqual(["remove", "finished", "stopped"]);
  expect(artifacts.filter(artifact => existsSync(out(root, artifact)))).toHaveLength(2);
});
