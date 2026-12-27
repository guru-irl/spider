import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import * as fs from "node:fs";
import { existsSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { sweepOldMoveCopies } from "../relocate/move-copies";
import { stageArtifact } from "../artifacts";
import { acquireTransferLease, conversationStagingRoot, openOutgoingStaging, openStaging, readPrivate, sourceChunk, StagingFullError } from "../staging";
import { sessionArtifactForMove } from "../relocate/journal";
import { startV0Hub, startV0Supervisor } from "../relocate/runtime";
import type { RelocateId } from "../relocate/types";
import type { RoamConfig } from "../contracts";

const move = (n: number) => `v0-00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as RelocateId;
const names = (id: RelocateId) => [sessionArtifactForMove(id), `tail-${sessionArtifactForMove(id)}`, id];
const staging = (root: string) => join(root, "roam", "staging");
const outgoing = (root: string, id: string) => join(staging(root), "outgoing", id);
async function sweep(root: string, config: RoamConfig, now = Date.now()): Promise<void> {
  await sweepOldMoveCopies(root, config, now);
}
async function stage(root: string, file: string, config: RoamConfig, artifact: string) {
  return stageArtifact(file, "session", config.limits, { root: staging(root), artifactId: artifact });
}
const boxConfig = (config: RoamConfig) => ({ ...config, role: "box", machineId: destination, peers: [] } as const);

it("clears only hub files belonging to saved running results", async () => {
  const f = await contextRelocateFixture(), root = staging(f.hub.root);
  f.hooks(async (input, run) => input.kind === "install"
    ? { ok: false, refusal: { code: "install-failed", message: "Fixture refusal.", nextStep: "Retry." } } : run());
  const failed = await f.relocate();
  if (failed.ok || !failed.moveId) throw new Error(`Expected incomplete move: ${JSON.stringify(failed)}`);
  f.hooks(undefined);
  expect(await f.relocate(mac)).toMatchObject({ ok: true, value: { disposition: "undone" } });
  const done = await f.relocate();
  if (!done.ok || !done.value.moveId) throw new Error(`Expected finished move: ${JSON.stringify(done)}`);
  f.hooks(async (input, run) => { if (input.kind !== "capture") return run(); await run(); throw new Error("Lost capture reply"); });
  const pending = await f.relocate(mac);
  if (pending.ok || !pending.moveId) throw new Error(`Expected pending move: ${JSON.stringify(pending)}`);
  const unknown = move(990), refused = move(991);
  f.runtime.options.journal.begin({ id: refused, machineId: mac, expectedEpoch: null, kind: "relocate-v0", args: {} });
  f.runtime.options.journal.record(refused, "done", { refusal: { code: "fixture-refusal", message: "No.", nextStep: "Retry." } });
  for (const artifact of [...names(done.value.moveId), ...names(failed.moveId), ...names(pending.moveId), ...names(unknown), ...names(refused), "unrelated"]) {
    await stage(f.hub.root, f.file, f.config, artifact);
  }
  const quota = openDb(join(root, "outgoing", "quota.db"));
  try { quota.prepare("DELETE FROM outgoing_artifacts WHERE id=?").run(`tail-${sessionArtifactForMove(done.value.moveId)}`); }
  finally { quota.close(); }
  const incoming = openStaging(root, mac, f.config.limits), staged = openOutgoingStaging(root, f.config.limits, false);
  try {
    const item = staged.inspect(sessionArtifactForMove(done.value.moveId)).current!;
    incoming.declare(item, "fixture-incoming");
    for (const chunk of item.chunks) incoming.receive(item, chunk.index, readPrivate(sourceChunk(root, item.id, chunk.index, chunk.sha256), chunk.rawLength));
    incoming.assemble(item);
  } finally { incoming.close(); staged.close(); }
  const feed = conversationStagingRoot(root);
  await stageArtifact(f.file, "session", f.config.limits, { root: feed, artifactId: sessionArtifactForMove(done.value.moveId) });
  await sweep(f.hub.root, f.config);
  for (const artifact of names(done.value.moveId)) expect(existsSync(outgoing(f.hub.root, artifact))).toBe(false);
  expect(existsSync(join(root, "incoming", mac, "artifacts", sessionArtifactForMove(done.value.moveId)))).toBe(false);
  for (const artifact of [...names(failed.moveId), ...names(pending.moveId), ...names(unknown), ...names(refused), "unrelated"])
    expect(existsSync(outgoing(f.hub.root, artifact))).toBe(true);
  expect(existsSync(join(feed, "outgoing", sessionArtifactForMove(done.value.moveId)))).toBe(true);
});

it("keeps a stopped result until a later finished move of the same session", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  const first = await f.relocate();
  if (!first.ok || !first.value.moveId) throw new Error(`Expected stopped move: ${JSON.stringify(first)}`);
  expect(first.value.home.state).toBe("stopped");
  const firstId = first.value.moveId;
  await stage(f.hub.root, f.file, f.config, sessionArtifactForMove(firstId));
  await sweep(f.hub.root, f.config);
  expect(existsSync(outgoing(f.hub.root, sessionArtifactForMove(firstId)))).toBe(true);
  const second = await f.relocate(mac);
  if (!second.ok || !second.value.moveId) throw new Error(`Expected later move: ${JSON.stringify(second)}`);
  expect(second.value.home.state).toBe("stopped");
  await stage(f.hub.root, f.file, f.config, sessionArtifactForMove(second.value.moveId));
  await sweep(f.hub.root, f.config);
  expect(existsSync(outgoing(f.hub.root, sessionArtifactForMove(firstId)))).toBe(false);
  expect(existsSync(outgoing(f.hub.root, sessionArtifactForMove(second.value.moveId)))).toBe(true);
});

it("clears old box copies, including pending moves, only when files and quota are old", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), old = move(101), pending = move(102);
  const recentQuota = move(103), recentFile = move(104), boundary = move(105);
  f.target.options.journal.begin({ id: pending, machineId: mac, expectedEpoch: 1, kind: "relocate-v0", args: {} });
  for (const artifact of [...names(old), sessionArtifactForMove(pending), sessionArtifactForMove(recentQuota),
    sessionArtifactForMove(recentFile), sessionArtifactForMove(boundary), "unknown-session", "start-example", "export-example", `session-${"g".repeat(64)}`])
    await stage(root, f.file, config, artifact);
  const batchId = sessionArtifactForMove(move(106));
  await stageArtifact(f.file, "batch", config.limits, { root: staging(root), artifactId: batchId });
  const incoming = openStaging(staging(root), mac, config.limits), staged = openOutgoingStaging(staging(root), config.limits, false);
  let recentChunk = "";
  try {
    const item = staged.inspect(sessionArtifactForMove(old)).current!;
    incoming.declare(item, "fixture-incoming");
    for (const chunk of item.chunks) incoming.receive(item, chunk.index, readPrivate(sourceChunk(staging(root), item.id, chunk.index, chunk.sha256), chunk.rawLength));
    incoming.assemble(item);
    const newer = staged.inspect(sessionArtifactForMove(recentFile)).current!;
    recentChunk = sourceChunk(staging(root), newer.id, 0, newer.chunks[0].sha256);
  } finally { incoming.close(); staged.close(); }
  const now = Date.now() + config.limits.retentionMs + 10_000, cutoff = now - config.limits.retentionMs;
  utimesSync(recentChunk, new Date(cutoff + 5_000), new Date(cutoff + 5_000));
  const quota = openDb(join(staging(root), "outgoing", "quota.db"));
  try {
    quota.prepare("UPDATE outgoing_artifacts SET updated=? WHERE id=?").run(now, sessionArtifactForMove(recentQuota));
    quota.prepare("UPDATE outgoing_artifacts SET updated=? WHERE id=?").run(cutoff, sessionArtifactForMove(boundary));
  } finally { quota.close(); }
  const feed = conversationStagingRoot(staging(root));
  await stageArtifact(f.file, "session", config.limits, { root: feed, artifactId: sessionArtifactForMove(old) });
  const journal = join(root, "roam", "journal.db"), held = `${journal}.fixture-held`;
  renameSync(journal, held);
  try { await sweep(root, config, now); } finally { renameSync(held, journal); }
  for (const artifact of [...names(old), sessionArtifactForMove(pending)]) expect(existsSync(outgoing(root, artifact))).toBe(false);
  expect(existsSync(join(staging(root), "incoming", mac, "artifacts", sessionArtifactForMove(old)))).toBe(false);
  for (const artifact of [sessionArtifactForMove(recentQuota), sessionArtifactForMove(recentFile), sessionArtifactForMove(boundary),
    "unknown-session", "start-example", "export-example", `session-${"g".repeat(64)}`, batchId]) expect(existsSync(outgoing(root, artifact))).toBe(true);
  expect(existsSync(join(feed, "outgoing", sessionArtifactForMove(old)))).toBe(true);
});

it("retains every hub file and logs once when the journal cannot be read", async () => {
  const f = await contextRelocateFixture(), result = await f.relocate();
  if (!result.ok || !result.value.moveId) throw new Error("Expected a finished move");
  const artifact = sessionArtifactForMove(result.value.moveId);
  await stage(f.hub.root, f.file, f.config, artifact);
  const journal = join(f.hub.root, "roam", "journal.db"), held = `${journal}.fixture-held`;
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  renameSync(journal, held);
  try { await sweep(f.hub.root, f.config); } finally { renameSync(held, journal); }
  expect(existsSync(outgoing(f.hub.root, artifact))).toBe(true);
  expect(log).toHaveBeenCalledTimes(1);
  await sweep(f.hub.root, f.config);
  expect(existsSync(outgoing(f.hub.root, artifact))).toBe(false);
});

it("retains the affected hub file and logs once for an uninterpretable journal row", async () => {
  const f = await contextRelocateFixture(), result = await f.relocate();
  if (!result.ok || !result.value.moveId) throw new Error("Expected a finished move");
  const artifact = sessionArtifactForMove(result.value.moveId);
  await stage(f.hub.root, f.file, f.config, artifact);
  const db = openDb(join(f.hub.root, "roam", "journal.db"));
  const row = db.prepare("SELECT result_json FROM roam_operations WHERE operation_id=?").get(result.value.moveId) as { result_json: string };
  db.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run("not-json", result.value.moveId);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try { await sweep(f.hub.root, f.config); expect(existsSync(outgoing(f.hub.root, artifact))).toBe(true); expect(log).toHaveBeenCalledTimes(1); }
  finally { db.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run(row.result_json, result.value.moveId); db.close(); }
  await sweep(f.hub.root, f.config);
  expect(existsSync(outgoing(f.hub.root, artifact))).toBe(false);
});

it("skips a busy pool and clears it on a later run", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), artifact = sessionArtifactForMove(move(110));
  await stage(root, f.file, config, artifact);
  const release = acquireTransferLease(staging(root), mac, config.limits.peerConcurrency);
  if (!release) throw new Error("Expected to hold a transfer lease");
  const now = Date.now() + config.limits.retentionMs + 10_000;
  try { await sweep(root, config, now); expect(existsSync(outgoing(root, artifact))).toBe(true); } finally { release(); }
  await sweep(root, config, now);
  expect(existsSync(outgoing(root, artifact))).toBe(false);
  await sweep(root, config, now);
  expect(existsSync(outgoing(root, artifact))).toBe(false);
});

it("skips a busy quota pool without holding up control work", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), artifact = sessionArtifactForMove(move(112));
  await stage(root, f.file, config, artifact);
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
    const Database = require('better-sqlite3'); const db = new Database(workerData); db.exec('BEGIN IMMEDIATE');
    parentPort.postMessage('locked'); setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 1800);`,
    { eval: true, workerData: join(staging(root), "outgoing", "quota.db") });
  const done = new Promise<void>((resolve, reject) => { worker.once("exit", code => code === 0 ? resolve() : reject(new Error(`Worker exited ${code}`))); worker.once("error", reject); });
  await new Promise<void>((resolve, reject) => { worker.once("message", () => resolve()); worker.once("error", reject); });
  const now = Date.now() + config.limits.retentionMs + 10_000, start = performance.now();
  try {
    await sweep(root, config, now);
    expect(performance.now() - start).toBeLessThan(800);
    expect(existsSync(outgoing(root, artifact))).toBe(true);
  } finally { await done; }
  await sweep(root, config, now);
  expect(existsSync(outgoing(root, artifact))).toBe(false);
});

it("returns quota so a new large move can be staged", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, file = join(f.box.root, "large-fixture");
  const limits = { ...f.config.limits, stagingBytes: 1024 * 1024 }, config = { ...boxConfig(f.config), limits };
  const old = sessionArtifactForMove(move(120)), next = sessionArtifactForMove(move(121));
  writeFileSync(file, Buffer.alloc(700 * 1024, 97));
  await stage(root, file, config, old);
  await expect(stage(root, file, config, next)).rejects.toBeInstanceOf(StagingFullError);
  await sweep(root, config, Date.now() + limits.retentionMs + 10_000);
  await expect(stage(root, file, config, next)).resolves.toMatchObject({ byteLength: 700 * 1024 });
});

it("does not remove a new hub move while cleaning an older one", async () => {
  const f = await contextRelocateFixture();
  const first = await f.relocate();
  if (!first.ok || !first.value.moveId) throw new Error("Expected a finished departure");
  expect(await f.relocate(mac)).toMatchObject({ ok: true });
  const old = sessionArtifactForMove(first.value.moveId);
  await stage(f.hub.root, f.file, f.config, old);
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  f.hooks(async (input, run) => { if (input.kind !== "authorize") return run(); entered(); await held; return run(); });
  const moving = f.relocate();
  try {
    await reached;
    const home = await f.runtime.homes.read(id);
    if (!home?.moveId) throw new Error("Expected a move in progress");
    const active = sessionArtifactForMove(home.moveId);
    expect(existsSync(outgoing(f.hub.root, active))).toBe(true);
    await sweep(f.hub.root, f.config);
    expect(existsSync(outgoing(f.hub.root, old))).toBe(false);
    expect(existsSync(outgoing(f.hub.root, active))).toBe(true);
  } finally { release(); }
  expect(await moving).toMatchObject({ ok: true });
});

it("yields between artifacts so a control request can run", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config);
  for (const candidate of [move(201), move(202)]) await stage(root, f.file, config, sessionArtifactForMove(candidate));
  const remove = fs.rmSync;
  let calls = 0, responseDone = false, responseBeforeSecond = false;
  const fault = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (typeof path === "string" && path.startsWith(join(staging(root), "outgoing", "session-"))) {
      if (++calls === 1) setImmediate(() => { void f.runtime.services.sessionStatus({ sessionId: id }).then(() => { responseDone = true; }); });
      if (calls === 2) responseBeforeSecond = responseDone;
    }
    return remove(path, options);
  });
  try { await sweep(root, config, Date.now() + config.limits.retentionMs + 10_000); } finally { fault.mockRestore(); }
  expect(calls).toBe(2);
  expect(responseBeforeSecond).toBe(true);
});

it("finishes cleanup after a crash between artifacts", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config);
  const artifacts = [move(211), move(212)].map(sessionArtifactForMove);
  for (const artifact of artifacts) await stage(root, f.file, config, artifact);
  const remove = fs.rmSync, log = vi.spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  const fault = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (typeof path === "string" && path.startsWith(join(staging(root), "outgoing", "session-")) && ++calls === 2) throw new Error("Fixture crash");
    return remove(path, options);
  });
  const now = Date.now() + config.limits.retentionMs + 10_000;
  try { await sweep(root, config, now); } finally { fault.mockRestore(); }
  const remaining = artifacts.filter(artifact => existsSync(outgoing(root, artifact)));
  expect(remaining).toHaveLength(1);
  expect(log.mock.calls.filter(call => String(call[0]).includes(remaining[0]))).toHaveLength(1);
  await sweep(root, config, now);
  expect(artifacts.filter(artifact => existsSync(outgoing(root, artifact)))).toHaveLength(0);
});

it("starts the hub control service before cleanup and schedules no more than daily", async () => {
  const f = await contextRelocateFixture(), result = await f.relocate();
  if (!result.ok || !result.value.moveId) throw new Error("Expected a finished move");
  const artifact = sessionArtifactForMove(result.value.moveId);
  await stage(f.hub.root, f.file, f.config, artifact);
  const timers = new Map<() => void, number>();
  const clock = { now: Date.now, later(ms: number, fn: () => void) { timers.set(fn, ms); return () => { timers.delete(fn); }; } };
  const hub = await startV0Hub(f.hub.root, { clock, transport: f.runtime.options.transport,
    openCore: () => ({ root: f.hub.root, config: { ...f.config, enabled: false }, db: f.hub.db, close() {} }) });
  try {
    expect(existsSync(outgoing(f.hub.root, artifact))).toBe(true);
    for (const [fn, ms] of [...timers]) if (ms === 0) { timers.delete(fn); fn(); }
    for (let i = 0; i < 100 && ![...timers.values()].includes(24 * 60 * 60_000); i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(existsSync(outgoing(f.hub.root, artifact))).toBe(false);
    expect([...timers.values()]).toContain(24 * 60 * 60_000);
  } finally { await hub.stop(); }
});

it("starts the box supervisor before cleanup and schedules no more than daily", async () => {
  const f = await contextRelocateFixture(), root = f.box.root, config = boxConfig(f.config), artifact = sessionArtifactForMove(move(220));
  await stage(root, f.file, config, artifact);
  const timers = new Map<() => void, number>();
  const clock = { now: () => Date.now() + config.limits.retentionMs + 10_000,
    later(ms: number, fn: () => void) { timers.set(fn, ms); return () => { timers.delete(fn); }; } };
  const supervisor = await startV0Supervisor(root, { clock, transport: f.target.options.transport,
    openCore: () => ({ root, config, db: f.box.db, close() {} }) });
  try {
    expect(existsSync(outgoing(root, artifact))).toBe(true);
    for (const [fn, ms] of [...timers]) if (ms === 0) { timers.delete(fn); fn(); }
    for (let i = 0; i < 50 && ![...timers.values()].includes(24 * 60 * 60_000); i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(existsSync(outgoing(root, artifact))).toBe(false);
    expect([...timers.values()]).toContain(24 * 60 * 60_000);
  } finally { await supervisor.stop(); }
});
