// Install fixture filesystem doubles before runtime imports capture them.
import { arrivalNotes, contextRelocateFixture, mac as origin, destination as receiver, id as movingSession, source as otherPeer } from "./fixtures/stopped-relocate";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, renameSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import * as processLocks from "@spider/herdr/sessions/registry";
import Database from "better-sqlite3";
import { prepareRelocateAdmission, RelocateLaunchRefused } from "../../../host/src/roam/relocate-admission";
import { ensureNativeStoreLinks, ensurePrivateStoreLink, mapRepository } from "@spider/db-core/roam/repo-map";
import { openDbAt, paths, resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import type { BatchHeader, MachineId, StoreKey } from "@spider/db-core/roam/types";
import { execFileSync } from "node:child_process";
import { afterEach } from "vitest";
import * as spawn from "@spider/intercom/broker/spawn";
import * as broker from "@spider/intercom/broker/roam-link-client";
import { main } from "../cli";
import * as runtime from "../runtime";
import * as hostConfig from "../host-config";
import { createReplica } from "@spider/db-core/testutil";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { createHomeStore } from "../relocate/home";
import * as codec from "@spider/db-core/roam/codec";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { verifyStoreLink } from "@spider/db-core/roam/store-links";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import { createLocalRuntime, createLocalSessionMachinePorts, inspectLocalSource, seedLocalPlacement } from "../relocate/local";
import type { RelocateAdapterOptions } from "../relocate/types";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { openJournal } from "../journal";
import * as staging from "../staging";
import * as sessionFile from "../session-file";
import { createRelocateJournal } from "../relocate/journal";
import { contextMovingHome } from "../relocate/context-placement";
import { relocate } from "../relocate/relocate";
import { createV0SyncTransport, handleRelocateAgent } from "../relocate/remote";
import { createRelocateAdapters } from "../relocate/adapters";
import { assignInitialHome, casHome } from "../homes";
import type { Operation, Peer, Transport } from "../contracts";
import type { CapturedSession, LegacyRelocatePlan, RelocateCheckpoint, RelocateHome, RelocateId, RelocatePorts, SessionId } from "../relocate/types";
import { assertSafeHistories, deferred, destination as fakeDestination, ports as fakePorts, request as fakeRequest, state as fakeState } from "./relocate-fakes";
it.each(["release", "expire", "supersede"] as const)(
  "returns immediately after arrival while Stop waits for the state lock: %s", async action => {
    const f = await contextRelocateFixture({ nativeEffects: true });
    const original = await f.runtime.homes.initialize(movingSession, origin);
    expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: receiver, epoch: original.epoch + 2 } } });
    unlinkSync(join(f.box.root, "roam", "move-policy.json"));
    const root = join(f.box.root, "herdr"), key = `v0-state:${movingSession}`;
    const entered = deferred(), release = deferred(), queued = deferred();
    // The lock still takes its real tickets. A single clock advances both its
    // acquisition deadline and the move deadline without waiting five seconds.
    vi.spyOn(Date, "now").mockImplementation(f.now);
    const lock = processLocks.withProcessLock;
    const holding = lock(root, key, async () => { entered.resolve(); await release.promise; });
    let returning: ReturnType<typeof f.relocate> | undefined;
    try {
      await Promise.race([entered.promise, holding.then(() => { throw new Error("The competing lock was not held"); })]);
      let stopRpc = false;
      f.hooks(async (input, run) => {
        if (input.kind !== "stop") return run();
        stopRpc = true;
        try { return await run(); } finally { stopRpc = false; }
      });
      vi.spyOn(processLocks, "withProcessLock").mockImplementation((r, k, run, opts) => {
        if (stopRpc && r === join(f.box.root, "roam") && k === "v0-home-lifecycle") f.advance(1_000);
        const waiting = lock(r, k, run, opts);
        if (r === root && k === key) queued.resolve();
        return waiting;
      });
      returning = f.relocate(origin);
      expect(await Promise.race([queued.promise.then(() => "queued"), returning])).toBe("queued");
      const moving = await f.target.homes.read(movingSession);
      expect(moving).toMatchObject({ machineId: receiver, epoch: original.epoch + 3, state: "moving" });
      expect(f.stops).toEqual([]);
      expect(f.launches).toEqual([receiver]);
      expect(f.membership(true)).toEqual({ epoch: original.epoch + 2, state: "active" });
      const { readyMs, controlMs } = f.config.limits;
      f.advance(action === "expire" ? readyMs : 5_001);
      if (action === "supersede" && moving) f.writeBoxHome({ ...moving, state: "running", destination: null, epoch: moving.epoch + 1 });
      release.resolve();
      const result = await returning;
      if (action === "release") {
        expect(result).toMatchObject({ ok: true, value: { home: { machineId: origin, epoch: original.epoch + 4, state: "running" } } });
        expect(f.stops).toEqual([{ machine: receiver, timeoutMs: readyMs - 6_001 }]);
        expect(f.launches).toEqual([receiver, origin]);
      } else {
        expect(result).toMatchObject({ ok: false, step: "stop-source", home: moving,
          refusal: action === "expire" ? { code: "stop-timeout", message: expect.stringContaining("Last step: session-lock.") } : { code: "home-conflict" } });
        expect(f.stops).toEqual([]);
        expect(f.launches).toEqual([receiver]);
        expect(f.membership(true)).toEqual({ epoch: original.epoch + 2, state: "active" });
      }
      expect(f.calls.filter(call => call.input.kind === "stop").map(call => call.timeoutMs)).toEqual([readyMs + controlMs]);
    } finally { release.resolve(); await holding; await returning; }
  });

it("does not admit a native reopen while the exact committed note is pending", async () => {
  const f = await contextRelocateFixture();
  f.faultAtCommit("after");
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, home: { state: "running", machineId: receiver, epoch: 3 } });
  if (result.ok || result.home?.state !== "running") throw new Error("Expected a committed running home");
  const home = result.home;
  expect(await f.runtime.adapters.ports.publishHome(home, receiver)).toMatchObject({ ok: true });
  const membership = f.membership(true);
  expect(membership).not.toMatchObject({ state: "active" });
  await f.onBox(async () => {
    const ports = createLocalSessionMachinePorts(f.target.options);
    await expect(prepareRelocateAdmission(home, f.boxTranscript, ports, f.arrival)).rejects.toBeInstanceOf(RelocateLaunchRefused);
  });
  expect(arrivalNotes(f.boxTranscript)).toEqual([]);
  expect(f.membership(true)).toEqual(membership);
  expect(f.launches).toEqual([]);
});

it("gives a remote linked start the readiness wait on top of the control deadline", async () => {
  const f = await contextRelocateFixture();
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true, value: { home: { machineId: receiver, state: "running" } } });
  // The box can wait up to readyMs for the linked session row before it launches pi.
  const { controlMs, readyMs } = f.config.limits;
  const transcriptMs = Math.max(controlMs, Math.min(f.config.limits.importMs, f.config.limits.directMs));
  expect(f.calls.filter(call => call.input.kind === "start").map(call => call.timeoutMs)).toEqual([Math.max(controlMs + readyMs, transcriptMs)]);
});

it("allows long transcript capture, staging, and install without weakening Stop's deadline", async () => {
  const f = await contextRelocateFixture();
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(await f.relocate(origin)).toMatchObject({ ok: true });
  const { controlMs, readyMs, importMs, directMs } = f.config.limits;
  const transcriptMs = Math.max(controlMs, Math.min(importMs, directMs));
  for (const kind of ["stage-transcript", "install", "finalize-arrival"] as const)
    expect(f.calls.filter(call => call.input.kind === kind).map(call => call.timeoutMs)).toEqual([transcriptMs]);
  expect(f.calls.filter(call => call.input.kind === "capture").map(call => call.timeoutMs))
    .toEqual([Math.max(readyMs + controlMs, transcriptMs)]);
  expect(f.calls.filter(call => call.input.kind === "stop").map(call => call.timeoutMs)).toEqual([readyMs + controlMs]);
});

it("allows a post-commit locate to scan the entire transcript", async () => {
  const f = await contextRelocateFixture();
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(await f.runtime.adapters.ports.locate(receiver, movingSession)).toMatchObject({ ok: true });
  const { controlMs, importMs, directMs } = f.config.limits;
  expect(f.calls.filter(call => call.input.kind === "locate").at(-1)?.timeoutMs)
    .toBe(Math.max(controlMs, Math.min(importMs, directMs)));
});

it("allows config acknowledgment to verify a stopped arrival transcript", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "stopped") throw new Error("Expected a stopped arrival");
  await f.runtime.adapters.start.reviewConfig!(moved.value.home, "fixture-generation");
  const { controlMs, importMs, directMs } = f.config.limits;
  expect(f.calls.filter(call => call.input.kind === "review-config").at(-1)?.timeoutMs)
    .toBe(Math.max(controlMs, Math.min(importMs, directMs)));
});

it.each(["finalizeArrivalNote", "inspectSession"] as const)("answers before its caller gives up when %s takes too long", async step => {
  const f = await contextRelocateFixture({ nativeEffects: true });
  const { readyMs, importMs, directMs } = f.config.limits;
  // The call may last this long in total, including the waiting before and after the scan.
  const slow = Math.min(importMs, directMs) - readyMs;
  let reached = false;
  const delay = () => { if (!reached) { reached = true; f.advance(slow); } };
  if (step === "finalizeArrivalNote") {
    const finish = sessionFile.finalizeArrivalNote;
    vi.spyOn(sessionFile, step).mockImplementation(async (...args) => { delay(); return finish(...args); });
    expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "start-pending" } });
  } else {
    const moved = await f.relocate();
    if (!moved.ok || !("placement" in moved.value) || moved.value.home.state !== "running") throw new Error("Expected a running arrival");
    const { home, placement } = moved.value;
    f.exitOwner(receiver);
    const inspect = sessionFile.inspectSession;
    vi.spyOn(sessionFile, step).mockImplementation(async (...args) => { if (args[0] === f.boxTranscript) delay(); return inspect(...args); });
    expect(await f.onBox(() => f.target.adapters.ports.start(home, placement))).toMatchObject({ ok: false, refusal: { code: "start-pending" } });
    expect(f.launches).toEqual([receiver]);
  }
  expect(reached).toBe(true);
});

it("finishes a slow arrival note without consuming the readiness wait", async () => {
  const f = await contextRelocateFixture();
  const finish = sessionFile.finalizeArrivalNote;
  let slow = false;
  vi.spyOn(sessionFile, "finalizeArrivalNote").mockImplementation(async (input, ports) => {
    slow = true;
    f.advance(f.config.limits.readyMs + 1);
    return finish(input, ports);
  });
  const result = await f.relocate();
  expect(slow).toBe(true);
  expect(result).toMatchObject({ ok: true });
  expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
});

it("starts after a slow transcript verification without losing the readiness wait", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true });
  const moved = await f.relocate();
  if (!moved.ok || !("placement" in moved.value) || moved.value.home.state !== "running") throw new Error("Expected a running arrival");
  const { home, placement } = moved.value;
  f.exitOwner(receiver);
  const inspect = sessionFile.inspectSession;
  let slow = false;
  vi.spyOn(sessionFile, "inspectSession").mockImplementation(async (...args) => {
    if (args[0] === f.boxTranscript && !slow) {
      slow = true;
      f.advance(f.config.limits.readyMs + 1);
    }
    return inspect(...args);
  });
  const result = await f.onBox(() => f.target.adapters.ports.start(home, placement));
  expect(slow).toBe(true);
  expect(result).toMatchObject({ ok: true });
  expect(f.launches).toEqual([receiver, receiver]);
});

it("admits a finalized arrival through the current verified repo link", async () => {
  const f = await contextRelocateFixture();
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true, value: { home: { machineId: receiver, state: "running" } } });
  if (!moved.ok || moved.value.home.state !== "running") throw new Error("Expected a running box home");
  const { home } = moved.value;
  const notes = arrivalNotes(f.boxTranscript);
  expect(notes).toHaveLength(1);
  const key = resolveProjectReadOnlyIn(f.box.db, f.arrival, movingSession).storeKeys!.repo;
  f.boxStore(key, db => replaceStoreLink(f.box.db, key, db));
  await f.onBox(async () => {
    const ports = createLocalSessionMachinePorts(f.target.options);
    await expect(prepareRelocateAdmission(home, f.boxTranscript, ports, f.arrival)).resolves.toBeUndefined();
    const placement = await ports.locate(home.machineId, movingSession);
    if (!placement.ok) throw new Error("Expected the saved arrival placement");
    await expect(createLocalRuntime(f.target.options).finalizeArrival(home, placement.value)).resolves.toMatchObject({ ok: true });
  });
  expect(arrivalNotes(f.boxTranscript)).toEqual(notes);
});

it.each(["new path", "original path"] as const)("maps a verified native repo again after its old locator disappears: %s", async path => {
  const f = await contextRelocateFixture();
  const project = resolveProjectReadOnlyIn(f.hub.db, f.cwd, movingSession);
  const { repo: key } = ensureNativeStoreLinks(f.hub.db, project, origin);
  const previous = verifyStoreLink(f.hub.db, key);
  const file = join(f.hub.root, "recloned-repo.db");
  const replacement = openDbAt(file, "repo");
  try { replacement.prepare("UPDATE roam_meta SET machine_id=?,store_key=? WHERE id=1").run(origin, key); }
  finally { replacement.close(); }
  const input = { repoKey: key.slice(5), dbFile: file, role: "hub" as const };
  await expect(mapRepository(f.hub.db, input)).rejects.toThrow(/different locator/);
  expect(verifyStoreLink(f.hub.db, key)).toEqual(previous);
  f.repo.close();
  renameSync(previous.file, `${previous.file}.retired`);
  if (path === "original path") renameSync(file, previous.file);
  expect(() => verifyStoreLink(f.hub.db, key)).toThrow();
  const dbFile = path === "original path" ? previous.file : file;
  await mapRepository(f.hub.db, { ...input, dbFile });
  const repaired = verifyStoreLink(f.hub.db, key);
  expect(repaired.file).toBe(dbFile);
  expect(repaired.ino).not.toBe(previous.ino);
  expect(repaired.streamId).not.toBe(previous.streamId);
  expect(resolveProjectReadOnlyIn(f.hub.db, f.cwd, movingSession).repoDbPath).toBe(dbFile);
});

it("refuses to publish the arrival or spawn when an installed cursor is lost before the note", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true });
  let dropped = 0;
  f.hooks(async (input, run) => {
    if (input.kind === "finalize-arrival") f.withPiStores(true, project => {
      dropped = project.prepare("DELETE FROM roam_cursors WHERE peer_machine=?").run(origin).changes;
    }, true);
    return run();
  });
  const result = await f.relocate();
  expect(dropped).toBeGreaterThan(0);
  expect(f.launches).toEqual([]);
  expect(arrivalNotes(f.boxTranscript)).toEqual([]);
  expect(result).toMatchObject({ ok: false, home: { state: "running", machineId: receiver, epoch: 3 },
    refusal: { code: "home-conflict" } });
});

it.each(["recover", "supersede"] as const)("rechecks exact home and store proof after a busy Start read: %s", async action => {
  const f = await contextRelocateFixture({ nativeEffects: true });
  const waiting = deferred();
  let busy = false, faulted = false, inStart = false;
  const prepare = Database.prototype.prepare;
  vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql) {
    if (busy && this.name.startsWith(join(f.box.root, "roam", "stores") + "/") && sql.startsWith("SELECT origin_machine FROM sessions")) {
      faulted = true;
      throw new Database.SqliteError("Busy receiving store", "SQLITE_BUSY");
    }
    return prepare.call(this, sql);
  });
  const clock = f.target.options.clock, later = clock.later;
  vi.spyOn(clock, "later").mockImplementation((ms, fn) => {
    const cancel = later(ms, fn);
    if (inStart && faulted && ms > 0) waiting.resolve();
    return cancel;
  });
  f.hooks(async (input, run) => {
    if (input.kind === "confirm" && !f.launches.length) {
      // Do not wait for an owner if a regression returns before retrying the read.
      return { ok: false, refusal: { code: "home-conflict", message: "No fixture launch to confirm.", nextStep: "Retry Start." } };
    }
    if (input.kind !== "start") return run();
    inStart = busy = true;
    try { return await run(); } finally { inStart = false; }
  });
  const move = f.relocate();
  try {
    expect(await Promise.race([waiting.promise.then(() => "busy"), move])).toBe("busy");
    expect(f.launches).toEqual([]);
    if (action === "supersede") {
      const home = await f.target.homes.read(movingSession);
      if (home?.state !== "running") throw new Error("Expected a running box home");
      f.writeBoxHome({ ...home, state: "stopped", epoch: home.epoch + 1 });
    }
    busy = false;
    f.advance(1_000);
    const result = await move;
    if (action === "recover") {
      expect(result).toMatchObject({ ok: true, value: { home: { epoch: 3, machineId: receiver } } });
      expect(f.launches).toEqual([receiver]);
    } else {
      expect(result).toMatchObject({ ok: false, home: { epoch: 3, machineId: receiver }, refusal: { code: "home-conflict" } });
      expect(f.launches).toEqual([]);
    }
    expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
  } finally { busy = false; f.advance(f.config.limits.readyMs); await move; }
});

it("refuses an overlapping in-process box call before changing the environment", async () => {
  const f = await contextRelocateFixture();
  const entered = deferred(), release = deferred();
  const hubHome = process.env.HOME;
  f.target.homes.read = async () => {
    entered.resolve();
    await release.promise;
    return null;
  };
  const pending = f.boxCall({ version: 1, kind: "home", sessionId: movingSession });
  try {
    expect(await Promise.race([entered.promise.then(() => "held"), pending])).toBe("held");
    await expect(f.boxCall({ version: 1, kind: "hello" })).rejects.toThrow("box calls overlap; process.env is shared");
  } finally { release.resolve(); await pending; }
  expect(process.env.HOME).toBe(hubHome);
});

type MoveFixture = Awaited<ReturnType<typeof contextRelocateFixture>>;
const slotBusyReason = "Artifact transfer is waiting for a peer slot";
const hubStaging = (f: MoveFixture) => join(f.hub.root, "roam", "staging");

function holdHubTranscriptLease(f: MoveFixture, direction: "pull" | "push", maxBegins = Infinity) {
  const { journal } = f.runtime.options;
  const begin = journal.begin.bind(journal);
  const root = hubStaging(f), acquire = staging.acquireTransferLease;
  let release: (() => void) | null = null;
  let transcript: Operation | undefined;
  let begins = 0;
  let busy = false;
  const unlock = () => { release?.(); release = null; busy = false; };
  f.onClose(unlock);
  vi.spyOn(staging, "acquireTransferLease").mockImplementation((directory, peer, maximum, priority) => {
    const lease = acquire(directory, peer, maximum, priority);
    if (transcript && directory === root && peer === receiver) busy = !lease;
    return lease;
  });
  // Hold the real lock after the move's preceding store work, but before its
  // transcript operation tries to acquire the slot.
  vi.spyOn(journal, "begin").mockImplementation(operation => {
    if (operation.id.endsWith(`-${direction}-session`) && ++begins > maxBegins && release) throw new Error("Too many transcript attempts");
    const entry = begin(operation);
    if (!transcript && operation.id.endsWith(`-${direction}-session`)) {
      transcript = operation;
      release = acquire(root, receiver, f.config.limits.peerConcurrency);
      if (!release) throw new Error("Could not hold the fixture's sync lease");
    }
    return entry;
  });
  return { unlock, busy: () => busy, operation: () => transcript, begins: () => begins };
}

function driveTranscriptSlotWaits(f: MoveFixture, waiting: () => boolean, onWait: (attempt: number) => void = () => {}) {
  const waits: number[] = [];
  f.config.limits.retryDelaysMs = [2_000, 5_000];
  vi.spyOn(performance, "now").mockImplementation(f.now);
  const { clock } = f.runtime.options;
  const later = clock.later;
  let advancing = false;
  vi.spyOn(clock, "later").mockImplementation((ms, fn) => {
    if (ms <= 0 || advancing || !waiting()) return later(ms, fn);
    waits.push(ms);
    onWait(waits.length);
    const cancel = later(ms, fn);
    queueMicrotask(() => {
      advancing = true;
      try { f.advance(ms); } finally { advancing = false; }
    });
    return cancel;
  });
  return waits;
}

it.each(["pull", "push"] as const)("finishes a move after sync releases the %s transcript peer lease", async direction => {
  const f = await contextRelocateFixture();
  if (direction === "pull") expect(await f.relocate()).toMatchObject({ ok: true });
  f.config.limits.peerConcurrency = 1;
  const lease = holdHubTranscriptLease(f, direction);
  let releaseRegularSlot: (() => void) | null = null;
  f.onClose(() => { releaseRegularSlot?.(); });
  const waits = driveTranscriptSlotWaits(f, lease.busy, attempt => {
    if (attempt !== 1) throw new Error("The move could not take its reserved slot");
    lease.unlock();
    // Leave the only regular slot in use. The move needs its reserved slot.
    releaseRegularSlot = staging.acquireTransferLease(hubStaging(f), otherPeer, 1);
    if (!releaseRegularSlot) throw new Error("Could not hold the fixture's regular slot");
  });
  const target = direction === "pull" ? origin : receiver;
  expect(await f.relocate(target)).toMatchObject({ ok: true, value: { home: { machineId: target, state: "running" } } });
  expect(waits).toEqual([2_000]);
  expect(arrivalNotes(direction === "pull" ? f.file : f.boxTranscript).at(-1)?.details?.sessionId).toBe(movingSession);
});

it("finishes a move when the receiver's transcript slot is busy on each artifact step", async () => {
  const f = await contextRelocateFixture();
  const actions = ["begin", "page", "manifest", "missing", "chunk", "assemble"];
  const denyOnce = new Set(actions);
  const refused: { action: string; reply: unknown; operationId: string }[] = [];
  let busyReply = false;
  f.hooks(async (input, run) => {
    if (input.kind !== "artifact" || !input.move || input.move.storeKey) return run();
    busyReply = false;
    const { action, operation } = input.input as { action: string; operation: Operation };
    if (!denyOnce.delete(action)) return run();
    const release = staging.acquireTransferLease(join(f.box.root, "roam", "staging"), origin, f.config.limits.peerConcurrency);
    if (!release) throw new Error("Could not hold the fixture receiver's sync lease");
    try {
      const reply = await run();
      refused.push({ action, reply, operationId: operation.id });
      busyReply = true;
      return reply;
    } finally { release(); }
  });
  const senderLeaseWasFree: boolean[] = [];
  const waits = driveTranscriptSlotWaits(f, () => busyReply, attempt => {
    if (attempt > actions.length) throw new Error("The move waited again without a new busy reply");
    const release = staging.acquireTransferLease(hubStaging(f), receiver, f.config.limits.peerConcurrency);
    senderLeaseWasFree.push(!!release);
    release?.();
  });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: receiver, state: "running" } } });
  expect(refused.map(row => row.action)).toEqual(actions);
  for (const { reply } of refused) {
    expect(reply).toEqual({ ok: true, value: { version: 1, wire: { code: 3, reason: slotBusyReason } } });
  }
  expect(new Set(refused.map(row => row.operationId)).size).toBe(1);
  expect(waits).toHaveLength(actions.length);
  expect(senderLeaseWasFree).toEqual(actions.map(() => true));
});

it("finishes a push with two busy periods separated by transfer progress", async () => {
  const f = await contextRelocateFixture();
  const extra = JSON.stringify({ type: "message", id: "long-entry", parentId: "entry", timestamp: "2020-01-01T00:00:00Z",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(f.config.limits.chunkBytes) }] } }) + "\n";
  writeFileSync(f.file, readFileSync(f.file, "utf8") + extra);
  let busyReply = false, denials = 0, acceptedChunks = 0;
  f.hooks(async (input, run) => {
    if (input.kind !== "artifact" || !input.move || input.move.storeKey) return run();
    busyReply = false;
    const { action } = input.input as { action: string };
    if (action !== "chunk") return run();
    if (denials === 1 && acceptedChunks === 0 || denials === 2) {
      const reply = await run();
      acceptedChunks++;
      return reply;
    }
    const release = staging.acquireTransferLease(join(f.box.root, "roam", "staging"), origin, f.config.limits.peerConcurrency);
    if (!release) throw new Error("Could not hold the fixture receiver's sync lease");
    try {
      const reply = await run();
      expect(reply).toEqual({ ok: true, value: { version: 1, wire: { code: 3, reason: slotBusyReason } } });
      denials++;
      if (denials === 2) f.advance(f.config.limits.fileMs + 1);
      busyReply = true;
      return reply;
    } finally { release(); }
  });
  const waits = driveTranscriptSlotWaits(f, () => busyReply);
  const result = await f.relocate();
  expect(denials, JSON.stringify(result)).toBe(2);
  expect(result).toMatchObject({ ok: true, value: { home: { machineId: receiver, state: "running" } } });
  expect(waits).toEqual([2_000, 5_000]);
});

it.each(["pull", "push"] as const)("keeps the move retryable when its %s transcript lease stays busy", async direction => {
  const f = await contextRelocateFixture();
  if (direction === "pull") expect(await f.relocate()).toMatchObject({ ok: true });
  const lease = holdHubTranscriptLease(f, direction, 8);
  // A shorter transfer budget must not shorten the bounded peer-slot wait.
  if (direction === "push") f.config.limits.transferMs = 12_000;
  const waits = driveTranscriptSlotWaits(f, lease.busy, attempt => {
    if (attempt > 7) throw new Error("The move waited past its fixture budget");
  });
  const target = direction === "pull" ? origin : receiver;
  const out: string[] = [];
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue(f.config);
  const exit = await main(["roam", "relocate", movingSession, target, "--json"],
    { out: chunk => out.push(chunk), err() {} }, { v0: { catalog: [{ id: movingSession, name: null }], services: f.runtime.services } });
  expect(lease.begins()).toBe(8);
  expect(exit).toBe(1);
  const receipt = JSON.parse(out.join(""));
  expect(receipt).toMatchObject({ ok: false, step: direction === "pull" ? "pull-source" : "push-destination",
    home: { state: "moving" }, refusal: { code: "transfer-failed", nextStep: "Retry with the same session and target. To undo the move instead, relocate the session back to its source machine." } });
  const operation = lease.operation();
  if (!operation) throw new Error("The fixture never reached the transcript transfer");
  expect(f.runtime.options.journal.lookupOperation?.(operation.id)).toMatchObject({ state: "pending" });
  const incoming = direction === "pull" ? join(f.hub.root, "roam", "staging", "incoming", receiver)
    : join(f.box.root, "roam", "staging", "incoming", origin);
  expect(existsSync(join(incoming, "artifacts", String(operation.args.artifactId)))).toBe(false);
  const quota = join(incoming, "quota.db");
  if (existsSync(quota)) {
    const db = new Database(quota, { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare("SELECT 1 FROM staging_claims WHERE operation_id = ?").get(operation.id)).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM staging_versions WHERE artifact = ?").get(operation.args.artifactId)).toBeUndefined();
    } finally { db.close(); }
  }
  expect(receipt.refusal.message).toContain(slotBusyReason);
  expect(waits).toEqual([2_000, 5_000, 5_000, 5_000, 5_000, 5_000, 3_000]);
  lease.unlock();
  expect(await f.relocate(target)).toMatchObject({ ok: true, value: { home: { machineId: target, state: "running", moveId: receipt.moveId } } });
  expect(f.runtime.options.journal.lookupOperation?.(operation.id)).toMatchObject({ state: "done" });
});

it.each([
  { name: "a non-slot pending reply", reason: "Artifact transfer is pending reconciliation " + "x".repeat(512),
    detail: "Artifact transfer is pending reconciliation" },
  { name: "an unsafe reply", reason: "Staging failed at /fixture/private\n", detail: "[private error message omitted]" },
  { name: "an operation slot reply", reason: "Artifact operation is waiting for a peer slot", detail: "Artifact operation is waiting for a peer slot" },
  { name: "a slot reply with quota detail", reason: slotBusyReason + " (quota)", detail: slotBusyReason + " (quota)" },
])("returns a bounded transcript refusal without waiting on $name", async ({ reason, detail }) => {
  const f = await contextRelocateFixture();
  let begins = 0;
  f.hooks(async (input, run) => {
    if (input.kind !== "artifact" || !input.move || input.move.storeKey) return run();
    begins++;
    return { ok: true, value: { version: 1, wire: { code: 3, reason } } };
  });
  const waits = driveTranscriptSlotWaits(f, () => begins > 0);
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, step: "push-destination", refusal: { code: "transfer-failed",
    message: expect.stringContaining(detail) } });
  if (result.ok) throw new Error("Expected a transcript refusal");
  expect(result.refusal.message).not.toContain("/fixture/private");
  expect(result.refusal.message.length).toBeLessThanOrEqual("The exact destination transcript could not be staged. ".length + 512);
  expect(begins).toBe(1);
  expect(waits).toEqual([]);
});

it("leaves a background batch pending when a move holds its peer lease", async () => {
  const f = await contextRelocateFixture();
  f.box.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('busy-memory','fixture','box memory',1)").run();
  const root = hubStaging(f);
  const acquire = staging.acquireTransferLease;
  let release = acquire(root, receiver, f.config.limits.peerConcurrency, true);
  if (!release) throw new Error("Could not hold the fixture's move lease");
  const unlock = () => { release?.(); release = null; };
  f.onClose(unlock);
  vi.spyOn(staging, "acquireTransferLease").mockImplementation((directory, peer, maximum, priority) => {
    const lease = acquire(directory, peer, maximum, priority);
    if (!lease && directory === root && peer === receiver) queueMicrotask(unlock);
    return lease;
  });
  expect(await f.runtime.options.sync.sync(receiver)).toContainEqual(expect.objectContaining({ code: 3, reason: "Artifact pull is pending" }));
  expect(f.hub.db.prepare("SELECT 1 FROM global_memory WHERE uuid='busy-memory'").get()).toBeUndefined();
  expect(release).toBeNull();
});

it("records a sanitized cause when destination store synchronization fails", async () => {
  const f = await contextRelocateFixture();
  f.hooks(async (input, run) => {
    if (input.kind === "data" && input.move && input.operation.kind === "cursor")
      throw Object.assign(new Error("Could not open /fixture/private"), { code: "invalid-cli-deadline" });
    return run();
  });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, step: "push-destination", home: { state: "moving" }, refusal: { code: "transfer-failed" } });
  if (result.ok || !result.moveId) throw new Error("Expected a persisted move refusal");
  expect(f.runtime.options.journal.read(result.moveId)).toContainEqual({ action: "relocate-push-error", result: {
    name: "Error", code: 3, message: "Peer operation is pending reconciliation", operationKind: "cursor",
    cause: { name: "Error", code: "invalid-cli-deadline", message: "[private error message omitted]" },
  } });
});

it("journals the agent cause code when a scoped store refuses import", async () => {
  const f = await contextRelocateFixture();
  f.hooks(async (input, run) => {
    if (input.kind !== "data" || !input.move || input.operation.kind !== "import") return run();
    return { ok: true, value: { version: 1, outcome: { code: 1, operationId: input.operation.id,
      reason: "Agent operation failed", causeCode: "SQLITE_READONLY" } } };
  });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, step: "push-destination", home: { state: "moving" }, refusal: { code: "transfer-failed" } });
  if (result.ok || !result.moveId) throw new Error("Expected a persisted move refusal");
  expect(f.runtime.options.journal.read(result.moveId)).toContainEqual({ action: "relocate-push-error", result: {
    name: "Error", code: 1, message: "agent-operation-failed", operationKind: "import", causeCode: "SQLITE_READONLY",
  } });
  expect(f.launches).toEqual([]);
});

it.each(["push-destination", "pull-source", "stage-batch"] as const)("keeps a box store refusal at %s", async phase => {
  const f = await contextRelocateFixture();
  const pulling = phase === "pull-source";
  if (pulling) expect(await f.relocate()).toMatchObject({ ok: true });
  const boxFailure = { code: "store-link-conflict", message: "The move store link no longer matches.", nextStep: "Retry relocate." };
  f.hooks(async (input, run) => {
    const denied = phase === "stage-batch" ? input.kind === "artifact" && !!input.move?.storeKey
      : input.kind === "data" && !!input.move && input.operation.kind === (pulling ? "inventory" : "cursor");
    return denied ? { ok: false, refusal: boxFailure } : run();
  });
  const result = await f.relocate(pulling ? origin : receiver);
  expect(result).toMatchObject({ ok: false, step: pulling ? "pull-source" : "push-destination", home: { state: "moving" },
    refusal: { code: boxFailure.code, message: boxFailure.message, nextStep: expect.stringMatching(/^Resolve the refusal/) } });
  if (result.ok || !result.moveId) throw new Error("Expected a persisted move refusal");
  expect(f.runtime.options.journal.read(result.moveId)).toContainEqual({
    action: pulling ? "relocate-pull-error" : "relocate-push-error",
    result: { name: "Error", code: boxFailure.code, message: boxFailure.message },
  });
  expect(f.launches).toEqual(pulling ? [receiver] : []);
});

it("does not commit or start while the linked store lacks the session row", async () => {
  const f = await contextRelocateFixture();
  const required = deferred(), release = deferred();
  f.hooks(async (input, run) => {
    if (input.kind === "data" && input.operation.kind === "import" && String(input.operation.args.storeKey).startsWith("worktree:")) {
      required.resolve();
      await release.promise;
    }
    return run();
  });
  const call = f.relocate();
  try {
    expect(await Promise.race([required.promise.then(() => "held"), call]), "the public move never reached its required batch").toBe("held");
    const home = await f.runtime.homes.read(movingSession);
    expect(home).toMatchObject({ state: "moving", machineId: origin, epoch: 2 });
    expect(f.launches).toHaveLength(0);
    expect(f.artifactKinds()).toEqual(["session"]);
    expect(readFileSync(f.boxTranscript, "utf8").split("\n").slice(1).join("\n")).toBe(f.body);
    f.withPiStores(true, (project, repo) => {
      expect(project.prepare("SELECT origin_machine FROM sessions WHERE id=?").get(movingSession)).toBeUndefined();
      expect(repo.prepare("SELECT content FROM memory WHERE uuid='hub-memory'").pluck().get()).toBe("hub memory");
    });
  } finally { release.resolve(); await call; }
  expect(await call).toMatchObject({ ok: true, value: { home: { state: "running", machineId: receiver, epoch: 3 } } });
  expect(f.launches).toEqual([receiver]);
  f.withPiStores(true, (project, repo) => {
    expect(project.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(movingSession)).toBe(origin);
    expect(repo.prepare("SELECT content FROM memory WHERE uuid='hub-memory'").pluck().get()).toBe("hub memory");
  });
});

it.each(["decoy", "wrong origin"] as const)("keeps the home moving with a covering cursor and a %s row", async fault => {
  const f = await contextRelocateFixture();
  if (fault === "decoy") {
    const decoy = openDbAt(join(f.box.root, "decoy.db"), "worktree");
    try { decoy.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(movingSession, origin); }
    finally { decoy.close(); }
    f.box.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
      .run(f.arrival, f.arrival, join(f.box.root, "decoy.db"));
  }
  let edited = false, editFailure: unknown;
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind === "data" && input.operation.kind === "import") {
      const args = input.operation.args;
      if (String(args.storeKey).startsWith("worktree:")) {
        try { f.boxStore(args.storeKey as StoreKey, db => {
          const { senderStream, through } = args.header as { senderStream: string; through: number };
          expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(origin, senderStream)).toBe(through);
          db.raw.transaction(() => {
            db.prepare("UPDATE roam_meta SET importing=1 WHERE id=1").run();
            // Identity is immutable under UPDATE. Model a corrupt replica while leaving the cursor committed.
            expect(db.prepare("DELETE FROM sessions WHERE id=?").run(movingSession).changes).toBe(1);
            if (fault === "wrong origin") db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(movingSession, otherPeer);
            db.prepare("UPDATE roam_meta SET importing=0 WHERE id=1").run();
          }).immediate();
          edited = true;
        }); } catch (error) { editFailure = error; throw error; }
      }
    }
    return reply;
  });
  const result = await f.relocate();
  if (editFailure) throw editFailure;
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, home: { state: "moving", epoch: 2 }, refusal: { code: "install-failed" } });
  expect(edited).toBe(true);
  expect(f.launches).toEqual([]);
});

it("rejects an unrelated repo key, wrong moving epoch, and wrong hub for a keyed batch", async () => {
  const f = await contextRelocateFixture();
  const rogue = "repo:unrelated";
  ensurePrivateStoreLink(f.box.db, rogue, receiver);
  const refusals: unknown[] = [];
  f.hooks(async (input, run) => {
    if (input.kind === "data" && input.operation.kind === "cursor" && input.move && !refusals.length) {
      const { move } = input;
      for (const [args, context] of [
        [{ ...input.operation.args, storeKey: rogue }, { ...move, storeKey: rogue }],
        [input.operation.args, { ...move, movingEpoch: move.movingEpoch + 1 }],
        [input.operation.args, { ...move, hubMachineId: otherPeer }],
      ] as const) {
        refusals.push(await f.boxCall({ ...input, move: context, operation: { ...input.operation, args } }));
      }
    }
    return run();
  });
  const moved = await f.relocate();
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
  expect(refusals).toHaveLength(3);
  for (const reply of refusals) expect(reply).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
});

// Change both rows so the new locator is itself valid. Reopening the link is
// not enough: apply must compare it with the one pinned for this move.
function replaceStoreLink(catalog: Db, key: StoreKey, store: Db) {
  const stream = "44444444-4444-4444-8444-444444444444";
  // Model a valid replacement, not a corrupt store that fails on open.
  const proof = readUpgrade(store);
  expect(proof.kind).toBe("fresh");
  store.raw.transaction(() => {
    store.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run(stream);
    store.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
      .run(canonicalScopedJson({ ...proof, stream }), '["store"]');
  }).immediate();
  expect(catalog.prepare("UPDATE roam_store_links SET stream_id=? WHERE store_key=?").run(stream, key).changes).toBe(1);
  expect(verifyStoreLink(catalog, key).streamId).toBe(stream);
}

function holdValidatedBatch(sender: string, scope: "repo:" | "worktree:") {
  const release = deferred();
  let enter!: (header: BatchHeader) => void;
  const entered = new Promise<BatchHeader>(resolve => { enter = resolve; });
  const validate = codec.validateBatch;
  vi.spyOn(codec, "validateBatch").mockImplementation(async (...args) => {
    const result = await validate(...args);
    const { header } = result;
    if (header.senderMachine === sender && header.storeKey.startsWith(scope)) {
      enter(header);
      await release.promise;
    }
    return result;
  });
  return { entered, release: release.resolve };
}

function expectNoCursor(db: Db, header: BatchHeader) {
  expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?")
    .get(header.senderMachine, header.senderStream)).toBeUndefined();
}

it("refuses a scoped import if the receiving box link changes after admission", async () => {
  const f = await contextRelocateFixture();
  const gate = holdValidatedBatch(origin, "worktree:");
  const move = f.relocate();
  try {
    const header = await Promise.race([gate.entered, move.then(reply => { throw new Error(JSON.stringify(reply)); })]);
    const moving = await f.runtime.homes.read(movingSession);
    expect(moving).toMatchObject({ machineId: origin, state: "moving", epoch: 2 });
    f.boxStore(header.storeKey, db => replaceStoreLink(f.box.db, header.storeKey, db));
    gate.release();
    expect(await move).toMatchObject({ ok: false, step: "push-destination", home: moving,
      refusal: { code: "transfer-failed" } });
    f.boxStore(header.storeKey, db => {
      expect(db.prepare("SELECT id FROM sessions WHERE id=?").get(movingSession)).toBeUndefined();
      expectNoCursor(db, header);
    });
    expect(await f.runtime.homes.read(movingSession)).toEqual(moving);
    expect(f.launches).toEqual([]);
  } finally { gate.release(); await move; }
});

it("refuses a scoped pull if the hub link changes after admission", async () => {
  const f = await contextRelocateFixture();
  expect(await f.relocate()).toMatchObject({ ok: true });
  f.writeBoxMemory();
  const gate = holdValidatedBatch(receiver, "repo:");
  const move = f.relocate(origin);
  try {
    const header = await Promise.race([gate.entered, move.then(reply => { throw new Error(JSON.stringify(reply)); })]);
    const moving = await f.runtime.homes.read(movingSession);
    expect(moving).toMatchObject({ machineId: receiver, state: "moving", epoch: 4 });
    replaceStoreLink(f.hub.db, header.storeKey, f.repo);
    gate.release();
    expect(await move).toMatchObject({ ok: false, step: "pull-source", home: moving,
      refusal: { code: "store-link-conflict" } });
    expect(f.repo.prepare("SELECT uuid FROM memory WHERE uuid='box-memory'").get()).toBeUndefined();
    expectNoCursor(f.repo, header);
    expect(await f.runtime.homes.read(movingSession)).toEqual(moving);
    expect(f.launches).toEqual([receiver]);
  } finally { gate.release(); await move; }
});

it.each(["cursor", "foreign locator", "revoked policy"] as const)("keeps arrival uncommitted after %s", async fault => {
  const f = await contextRelocateFixture();
  let installed: unknown;
  f.hooks(async (input, run) => {
    if (input.kind !== "install") return run();
    if (fault === "cursor") {
      const [cut] = input.cuts;
      expect(cut.through).toBeGreaterThan(0);
      f.boxStore(cut.key, db => {
        expect(db.prepare("DELETE FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").run(cut.sender, cut.streamId).changes).toBe(1);
      });
    }
    if (fault === "revoked policy") f.approve({ freeBytesFloor: 1 });
    installed = await run();
    if (fault === "foreign locator") {
      const reply = installed as { ok: true; value: { installed: { proof: { stores: [{ ino: string }] } } } };
      expect(reply.ok).toBe(true);
      const [store] = reply.value.installed.proof.stores;
      store.ino = (BigInt(store.ino) + 1n).toString();
    }
    return installed;
  });
  const result = await f.relocate();
  const code = fault === "revoked policy" ? "destination-policy-missing" : "install-failed";
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "install-destination", home: { state: "moving", epoch: 2 }, refusal: { code } });
  expect(installed).toMatchObject(fault === "foreign locator" ? { ok: true } : { ok: false, refusal: { code } });
  expect(f.launches).toEqual([]);
});

it("keeps a boxed session moving while its private background writer is unresolved", async () => {
  const f = await contextRelocateFixture();
  expect(await f.relocate()).toMatchObject({ ok: true });
  const project = resolveProjectReadOnlyIn(f.box.db, f.arrival, movingSession);
  const jobId = "20261201T000000Z-deadbeef";
  const job = join(paths.scratch("project", project), "bg", jobId);
  mkdirSync(job, { mode: 0o700, recursive: true });
  writeFileSync(join(job, "job.json"), JSON.stringify({ schema: 1, id: jobId, ownerSessionId: movingSession,
    argv: ["fixture-job"] }), { mode: 0o600 });
  const reply = await f.relocate(origin);
  expect(reply, JSON.stringify(reply)).toMatchObject({ ok: false, step: "stop-source", home: { state: "moving", machineId: receiver },
    refusal: { code: "session-busy", message: expect.stringContaining(jobId) } });
  expect(f.membership(true)).toEqual({ epoch: 3, state: "active" });
  expect(f.launches).toEqual([receiver]);
  expect(readdirSync(f.arrival)).toEqual([]);
});

const hub = "11111111-1111-4111-8111-111111111111" as MachineId;
const box = "22222222-2222-4222-8222-222222222222" as MachineId;
const id = "33333333-3333-4333-8333-333333333333" as SessionId;
function checkpoint(): RelocateCheckpoint & { plan: LegacyRelocatePlan } {
  const source = {sessionId:id,machineId:hub,epoch:1,moveId:null,updatedAt:1,state:"running" as const,destination:null};
  const placement = {sessionId:id,machineId:hub,repoKey:"repo",workspaceId:"workspace",repository:"/source",cwd:"/source/sub",file:"/sessions/source.jsonl",stores:["global" as const],historyMachine:hub};
  return {plan:{moveId:"v0-journal" as RelocateId,source,sourcePlacement:placement,destinationPlacement:{...placement,machineId:box,repository:"/destination",cwd:"/destination/sub",file:"/sessions/destination.jsonl"},destinationPrerequisites:[],startedAt:1},completed:["check"],captured:null,installed:null,terminal:null,result:null};
}
const fixtures: {close():void}[] = [];
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();for(const f of fixtures.splice(0).reverse())f.close();});
function adapterFixture() {
 const global=createReplica("global",hub),repo=createReplica("repo",hub),worktree=createReplica("worktree",hub);fixtures.push(global,repo,worktree);
 const root=join(global.root,"checkout");mkdirSync(root);
 const run:RelocateAdapterOptions["git"]["run"]=async(cwd,argv,opts)=>execFileSync(argv[0],[...argv.slice(1)],{cwd,input:opts?.stdin,env:{...process.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_AUTHOR_NAME:"Fixture",GIT_AUTHOR_EMAIL:"fixture@example.invalid",GIT_COMMITTER_NAME:"Fixture",GIT_COMMITTER_EMAIL:"fixture@example.invalid",...opts?.env}});
 execFileSync("git",["init","-b","main",root]);writeFileSync(join(root,"file.txt"),"base\n");execFileSync("git",["-C",root,"add","."]);execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","base"]);
 mkdirSync(join(root,"sub"));const file=join(global.root,"session.jsonl");writeFileSync(file,JSON.stringify({type:"session",version:3,id,cwd:join(root,"sub"),timestamp:"2020-01-01T00:00:00Z"})+"\n"+JSON.stringify({type:"message",id:"entry-1",parentId:null,timestamp:"2020-01-01T00:00:00Z",message:{role:"user",content:[{type:"text",text:"synthetic"}]}})+"\n");
 global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(root);
 global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(root);
 writeLocal(global.db,"mapping-redirect",repo.storeKey,repo.db.raw.name);writeLocal(global.db,"mapping-redirect",worktree.storeKey,worktree.db.raw.name);
 worktree.db.prepare("INSERT INTO sessions(id,name,started_at) VALUES (?, 'synthetic',1)").run(id);worktree.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(id);
 recordLocation(global.db,{sessionId:id,stores:["global",repo.storeKey,worktree.storeKey],home:{sessionId:id,machineId:hub,epoch:1,moveId:null,updatedAt:1},file,cwd:join(root,"sub")});
 const config={enabled:true,role:"hub" as const,machineId:hub,hubMachineId:hub,peers:[],discoveryRoots:[],coreUnit:"core",syncMs:10000,limits:DEFAULT_LIMITS,intercom:disabledIntercom()};
 const journal=openJournal(join(global.root,"journal.db")),git={run,journal,limits:DEFAULT_LIMITS,scratch:join(global.root,"git"),worktreeCommand:null};
 const options:RelocateAdapterOptions={root:global.root,config,globalDb:global.db,homes:{read:async()=>null,list:async()=>[],initialize:async()=>({...checkpoint().plan.source,state:"running" as const}),compareAndSwap:async()=>({kind:"conflict",home:null})},journal,sync:{start(){},stop(){},sync:async()=>[],barriers:async()=>true},transport:{resolve:async p=>p,bootstrapProbe:async()=>{throw new Error("unused");},exec:async()=>{throw new Error("unexpected remote");},run:async()=>({terminal:"t"}),read:async()=>Buffer.alloc(0),write:async()=>{}},clock:{now:()=>1,later:()=>()=>{}},git,workspaceImport:{...git,resolveCommonRepository:async()=>root,lastExportedSnapshot:async()=>null,verifiedArtifactPath:async()=>null},limits:DEFAULT_LIMITS};
 return {options,global,repo,worktree,root,file};
}
const fenceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const fenceInput = { kind: "fenceResident", sourceMachineId: box, hubMachineId: hub, sessionId: id, fenceId } as const;
const fenceAck = { ...fenceInput, ok: true };
function fenceAgent(root: string) {
  const dir = join(realpathSync(root), "agent");
  mkdirSync(dir, { mode: 0o700 });
  vi.spyOn(hostConfig, "loadHerdrConfig").mockReturnValue({ agentDirectory: dir, core: { binary: "/fixture/hc" } } as ReturnType<typeof hostConfig.loadHerdrConfig>);
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  return dir;
}

it.each(["exact", "wrong-token", "revoked"])("requires a pinned box fence acknowledgement (%s)", async reply => {
  const f = adapterFixture();
  const peer: Peer = { machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/remote" };
  f.options.config = { ...f.options.config, peers: [peer] };
  const handle = { ...peer };
  f.options.transport.resolve = async () => handle;
  const exec = vi.spyOn(f.options.transport, "exec").mockImplementation(async () => {
    if (reply === "revoked") f.options.config = { ...f.options.config, peers: [] };
    return Buffer.from(JSON.stringify(reply === "wrong-token" ? { ...fenceAck, fenceId: "another" } : fenceAck));
  });
  expect(await createRelocateAdapters(f.options).ports.fenceResident(box, id, fenceId)).toMatchObject({ ok: reply === "exact" });
  expect(exec).toHaveBeenCalledOnce();
  expect(exec.mock.calls[0][0]).toBe(handle);
  expect(exec.mock.calls[0][1]).toEqual(["roam", "agent", "--v0", "resident-fence"]);
  expect(JSON.parse(exec.mock.calls[0][2]!.stdin!.toString())).toEqual(fenceInput);
});

it("tells the operator which release is needed when the source cannot fence", async () => {
  const f = adapterFixture();
  f.options.config = { ...f.options.config, peers: [{ machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/remote" }] };
  f.options.transport.exec = async () => { throw new Error("unsupported private command"); };
  expect(await createRelocateAdapters(f.options).ports.fenceResident(box, id, fenceId)).toMatchObject({
    ok: false, refusal: { code: "source-unreachable", nextStep: expect.stringContaining("current roaming release") },
  });
});

it("surfaces a correlated startup failure from the box", async () => {
  const f = adapterFixture();
  f.options.config = { ...f.options.config, peers: [{ machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/remote" }] };
  f.options.transport.exec = async () => Buffer.from(JSON.stringify({ ...fenceInput, ok: false, reason: "broker-start-failed" }));
  expect(await createRelocateAdapters(f.options).ports.fenceResident(box, id, fenceId)).toMatchObject({
    ok: false, refusal: { message: expect.stringMatching(/could not start/), nextStep: expect.stringContaining("doctor") },
  });
});

it.each(["exact", "unfence", "not-box", "wrong-hub", "wrong-destination", "agent-dir-mismatch", "non-private", "unsafe-directory", "start-failed", "not-acknowledged"])("validates private resident fence ingress (%s)", async test => {
  const f = adapterFixture();
  const { root, config } = f.options;
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue({ ...config, machineId: box, role: test === "not-box" ? "hub" : "box" });
  const agentDirectory = fenceAgent(f.options.root);
  if (test === "unsafe-directory") chmodSync(agentDirectory, 0o777);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockImplementation(async () => {
    if (test === "start-failed") throw new Error("failed to start");
  });
  vi.stubEnv("PI_CODING_AGENT_DIR", test === "agent-dir-mismatch" ? "/other/agent" : agentDirectory);
  const brokerCall = vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => request.kind === "ready"
    ? { kind: "ready", brokerInstanceId: "broker-instance" }
    : { kind: "residentFence", sessionId: id, fenceId, ok: test !== "not-acknowledged" });
  const out = vi.fn(), err = vi.fn();
  const input = { ...fenceInput, kind: test === "unfence" ? "unfenceResident" : fenceInput.kind,
    hubMachineId: test === "wrong-hub" ? box : hub, sourceMachineId: test === "wrong-destination" ? hub : box };
  const code = await main([...(test === "non-private" ? [] : ["--global-root", root]), "roam", "agent", "--v0", "resident-fence"],
    { out, err }, { stdin: Buffer.from(JSON.stringify(input)) });
  const allowed = test === "exact" || test === "unfence";
  const startupFailure = test === "start-failed" || test === "unsafe-directory";
  expect(code).toBe(allowed || startupFailure ? 0 : 2);
  if (allowed) {
    expect(JSON.parse(out.mock.calls[0][0])).toEqual({ ...input, ok: true });
    expect(brokerCall.mock.calls[1]).toEqual([agentDirectory, {
      kind: input.kind, sessionId: id, fenceId, expectedBrokerInstanceId: "broker-instance",
    }, expect.any(AbortSignal)]);
  } else if (startupFailure) {
    expect(JSON.parse(out.mock.calls[0][0])).toEqual({ ...input, ok: false, reason: "broker-start-failed" });
    expect(brokerCall).not.toHaveBeenCalled();
    if (test === "unsafe-directory") expect(spawn.spawnBrokerIfNeeded).not.toHaveBeenCalled();
  } else {
    expect(out).not.toHaveBeenCalled();
    if (test !== "not-acknowledged") expect(brokerCall).not.toHaveBeenCalled();
  }
});

it("uses the hub's local broker and never a remote helper for a local fence", async () => {
  const f = adapterFixture();
  const agentDirectory = fenceAgent(f.options.root);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockResolvedValue();
  const call = vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => request.kind === "ready"
    ? { kind: "ready", brokerInstanceId: "broker-instance" }
    : { kind: "residentFence", sessionId: id, fenceId, ok: true });
  const exec = vi.spyOn(f.options.transport, "exec");
  expect(await createRelocateAdapters(f.options).ports.fenceResident(hub, id, fenceId)).toEqual({ ok: true, value: undefined });
  expect(call.mock.calls[1]).toEqual([agentDirectory, { kind: "fenceResident", sessionId: id, fenceId,
    expectedBrokerInstanceId: "broker-instance" }, expect.any(AbortSignal)]);
  expect(exec).not.toHaveBeenCalled();
  call.mockClear();
  f.options.config = { ...f.options.config, role: "box" };
  expect(await createRelocateAdapters(f.options).ports.fenceResident(hub, id, fenceId)).toMatchObject({ ok: false });
  expect(call).not.toHaveBeenCalled();
});

it("starts an idle source broker and records the resident fence before initializing a home", async () => {
  const f = adapterFixture(), dir = fenceAgent(f.options.root);
  const marker = join(dir, "resident-fence");
  let ready = false;
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockImplementation(async (_command, _args, options) => {
    ready = options?.agentDir === dir;
  });
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => {
    if (!ready) return { kind: "refused", code: "unreachable" };
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId: "instance" };
    if (request.kind !== "fenceResident") throw new Error("unexpected request");
    writeFileSync(marker, request.fenceId);
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok: true };
  });
  const homes = createHomeStore({ db: f.global.db, hubMachineId: hub, localMachineId: hub });
  f.options.homes = { ...homes, async initialize(...args) {
    expect(readFileSync(marker, "utf8")).toMatch(/^[a-f0-9-]{36}$/);
    return homes.initialize(...args);
  } };
  const { ports } = createRelocateAdapters(f.options);
  expect(await relocate({ sessionId: id, destinationMachine: hub }, { ...ports, unlabelledLocalRunner: async () => 12345 }))
    .toMatchObject({ ok: true, value: { disposition: "already-home" } });
  expect(await homes.read(id)).toMatchObject({ machineId: hub, epoch: 1 });
});

it("moves a first-home session from an idle box through the private fence helper", async () => {
  const f = adapterFixture(), root = f.options.root, dir = fenceAgent(root);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", undefined);
  const peer: Peer = { machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: root };
  f.options.config = { ...f.options.config, peers: [peer] };
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue({ ...f.options.config, machineId: box, role: "box", peers: [] });
  f.options.transport.exec = async (target, argv, options) => {
    const out: string[] = [];
    const exit = await main(["--global-root", target.globalRoot, ...argv], { out: chunk => out.push(chunk), err() {} }, { stdin: options.stdin });
    if (exit !== 0) throw new Error("fence helper refused");
    return Buffer.from(out.join(""));
  };
  const marker = join(dir, "resident-fence");
  let ready = false;
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockImplementation(async (_command, _args, options) => {
    ready = options?.agentDir === dir && options?.env?.SPIDER_GLOBAL_ROOT === root;
  });
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => {
    if (!ready) return { kind: "refused", code: "unreachable" };
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId: "instance" };
    if (request.kind !== "fenceResident") throw new Error("unexpected request");
    writeFileSync(marker, request.fenceId);
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok: true };
  });
  const { fenceResident } = createRelocateAdapters(f.options).ports;
  const state = fakeState(); state.home = null; state.processes.clear();
  const ports = fakePorts(state), initialize = ports.homes.initialize;
  ports.fenceResident = (_source, sessionId, token) => fenceResident(box, sessionId, token);
  ports.homes.initialize = async (...args) => {
    expect(readFileSync(marker, "utf8")).toMatch(/^[a-f0-9-]{36}$/);
    return initialize(...args);
  };
  try {
    expect(await relocate(fakeRequest, ports)).toMatchObject({ ok: true, value: {
      disposition: "relocated", home: { machineId: fakeDestination, state: "running" },
    } });
    expect(existsSync(marker)).toBe(true);
  } finally { assertSafeHistories(); }
});

it("reports a failed local broker start without calling it an upgrade", async () => {
  const f = adapterFixture();
  fenceAgent(f.options.root);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockRejectedValue(new Error("failed to start"));
  vi.spyOn(broker, "requestLinkBroker").mockResolvedValue({ kind: "refused", code: "unreachable" });
  expect(await createRelocateAdapters(f.options).ports.fenceResident(hub, id, fenceId)).toMatchObject({
    ok: false, refusal: { message: expect.stringMatching(/could not start/), nextStep: expect.stringContaining("doctor") },
  });
});

it("a same-machine relocate retry recovers an interrupted first home for the next registration", async () => {
  const f = adapterFixture(), root = f.options.root;
  const homes = createHomeStore({ db: f.global.db, hubMachineId: hub, localMachineId: hub });
  f.options.homes = { ...homes, async initialize(...args) {
    await homes.initialize(...args);
    throw new Error("the first home was committed but its acknowledgement was lost");
  } };
  fenceAgent(f.options.root);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockResolvedValue();
  const brokerCall = vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => {
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId: "broker-instance" };
    if (request.kind !== "fenceResident") throw new Error("the committed home must keep the fence");
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok: true };
  });
  const request = { sessionId: id, destinationMachine: hub };
  const first = createRelocateAdapters(f.options);
  expect(await relocate(request, first.ports)).toMatchObject({ ok: false });
  const home = await homes.read(id);
  expect(home).toMatchObject({ machineId: hub, epoch: 1, state: "running", moveId: null });
  expect(readLocal(f.global.db, "relocate-managed", id)).toBeUndefined();
  expect(brokerCall.mock.calls.map(([, request]) => request.kind)).toEqual(["ready", "fenceResident"]);
  const retry = createRelocateAdapters({ ...f.options, root, homes });
  expect(await relocate(request, { ...retry.ports, unlabelledLocalRunner: async () => 12345 })).toMatchObject({
    ok: true, value: { home, disposition: "already-home", localPid: 12345 },
  });
  expect(readLocal(f.global.db, "relocate-managed", id)).toMatchObject({ sessionId: id, machineId: hub, file: f.file });
  expect(brokerCall).toHaveBeenCalledTimes(2);
});

describe("relocate adapters", () => {
  it.each([false,true])("requires an exact confirmation acknowledgment from the peer (ack=%s)", async acknowledged => {
    const f=adapterFixture(), placement=checkpoint().plan.destinationPlacement;
    const home={...checkpoint().plan.source,state:"running" as const,machineId:box,epoch:3,moveId:"v0-journal" as RelocateId};
    const peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:"/remote"};
    f.options.config={...f.options.config,peers:[peer]};
    let received:unknown;
    f.options.transport={...f.options.transport,exec:async(_peer,_argv,input)=>{
      received=JSON.parse(input.stdin!.toString());
      return Buffer.from(JSON.stringify({ok:true,value:{version:1,terminal:"core:t",...(acknowledged ? {exact:true} : {})}}));
    }};
    const adapters=createRelocateAdapters(f.options);
    const expected=acknowledged ? {ok:true,value:{terminal:"core:t"}} : {ok:false,refusal:{code:"start-pending"}};
    expect(await adapters.ports.confirm(home,placement,true)).toMatchObject(expected);
    expect(received).toMatchObject({version:1,kind:"confirm",exact:true,home,placement});
    expect(await adapters.ports.confirmPending(home,placement)).toMatchObject(expected);
  });
  it("selects a revisit on a stale replica but authorizes only the exact moving home", async () => {
    const f = await contextRelocateFixture();
    const first = await f.prepare("v0-00000000-0000-4000-8000-000000000001" as RelocateId);
    const priorMoving = contextMovingHome(first);
    // The folder was claimed, but only the hub has settled that attempt.
    // Seed these home generations directly: this case tests selection and authorization, not batch exchange.
    expect(await f.runtime.homes.compareAndSwap(first.source, priorMoving)).toMatchObject({ kind: "applied" });
    const settled = { ...first.source, epoch: 3, moveId: first.moveId, updatedAt: first.startedAt };
    expect(await f.runtime.homes.compareAndSwap(priorMoving, settled)).toMatchObject({ kind: "applied" });
    const priorHome = { ...priorMoving, machineId: receiver, destination: origin };
    f.writeBoxHome(priorHome);
    const chosen = await f.prepare("v0-00000000-0000-4000-8000-000000000002" as RelocateId);
    const selected = f.calls.findLast(({ input }) => input.kind === "destination")!.input;
    expect(selected).toMatchObject({ kind: "destination", target: { expectedEpoch: 3 } });
    expect(chosen.destinationPlacement.cwd).toBe(f.arrival);
    expect(await f.target.homes.read(movingSession)).toEqual(priorHome);
    const moving = contextMovingHome(chosen);
    const request = { version: 1, kind: "authorize", hubMachineId: origin, plan: { ...chosen,
      sourcePlacement: { ...chosen.sourcePlacement, nativeOrigin: null } } };
    expect(await f.boxCall(request)).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
    f.writeBoxHome(moving);
    expect(await f.boxCall({ ...request, hubMachineId: otherPeer })).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
    expect(await f.boxCall(request)).toMatchObject({ ok: true, value: { version: 1, links: [
      { key: chosen.destinationPlacement.stores[0], machineId: receiver }, { key: chosen.destinationPlacement.stores[1], machineId: receiver },
    ] } });
    expect(await f.target.homes.read(movingSession)).toEqual(moving);
    for (const epoch of [moving.epoch, moving.epoch + 2]) {
      f.writeBoxHome({ ...priorHome, epoch });
      expect(await f.boxCall(selected)).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
      expect(await f.boxCall(request)).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
    }
  });
  it("remote forced activation first delivers the authoritative home",async()=>{
    const f=adapterFixture(),global=createReplica("global",box),repo=createReplica("repo",box),worktree=createReplica("worktree",box);fixtures.push(global,repo,worktree);
    global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(f.root);
    global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(f.root);
    writeLocal(global.db,"mapping-redirect",repo.storeKey,repo.db.raw.name);writeLocal(global.db,"mapping-redirect",worktree.storeKey,worktree.db.raw.name);
    const source=await inspectLocalSource(id,f.options);if(!source.ok)throw new Error("source missing");
    const home={...checkpoint().plan.source,state:"running" as const,machineId:box,epoch:16,moveId:"v0-forced" as RelocateId};
    let targetHome:Awaited<ReturnType<RelocateAdapterOptions["homes"]["read"]>>={...home,epoch:14,state:"moving",destination:hub,moveId:"v0-old" as RelocateId};
    const destination:RelocateAdapterOptions={...f.options,root:global.root,globalDb:global.db,journal:openJournal(join(global.root,"journal.db")),config:{...f.options.config,machineId:box,role:"box"},homes:{...f.options.homes,read:async()=>targetHome}};
    const peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:global.root};f.options.config={...f.options.config,peers:[peer]};
    let activated=0;
    f.options.transport={...f.options.transport,exec:async(_peer,_argv,input)=>{activated++;return Buffer.from(JSON.stringify(await handleRelocateAgent(JSON.parse(input.stdin!.toString()),destination)));}};
    f.options.sync.sync=async machine=>{if(machine!==box)throw new Error("wrong destination");targetHome=home;return [];};
    const adapters=createRelocateAdapters(f.options),placement={...source.value.placement,machineId:box};
    // The destination receives the home first. Neither a missing project row
    // nor a child with the same ID can stand in for the actual parent.
    for (const fault of ["missing", "child"]) {
      if (fault === "child") worktree.db.prepare("INSERT INTO sessions(id,started_at,origin_machine,parent_session_id) VALUES (?,1,?,'other')").run(id, hub);
      expect(await adapters.setHome.activate(home,placement)).toMatchObject({ok:false,refusal:{code:"home-unavailable"}});
      expect(worktree.db.prepare("SELECT * FROM roam_sessions WHERE session_id=?").get(id)).toBeUndefined();
    }
    worktree.db.prepare("UPDATE sessions SET parent_session_id=NULL WHERE id=?").run(id);
    expect(await adapters.setHome.activate(home,placement)).toEqual({ok:true,value:undefined});
    expect(worktree.db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id)).toEqual({epoch:16,state:"active"});
    const previous=activated;f.options.sync.sync=async()=>{throw new Error("offline");};
    expect(await adapters.setHome.activate(home,placement)).toMatchObject({ok:false,refusal:{code:"sync-failed"}});
    expect(activated).toBe(previous);
  });
  it("refuses legacy source adoption after a recorded move without calling it unfinished",async()=>{
    const f=adapterFixture();
    const original=assignInitialHome(f.global.db,id,hub,hub);
    if(original==="conflict")throw new Error("fixture has no initial home");
    const completed=casHome(f.global.db,original,box,"fixture-completed-move",hub);
    expect(completed).toMatchObject({machineId:box,epoch:2});
    const { ports } = createRelocateAdapters(f.options);
    expect(await ports.readExactHome(id)).toEqual({ kind: "present", home: null });
    expect(await ports.initialSource(id)).toMatchObject({ok:false,refusal:{
      code:"home-conflict",message:expect.stringMatching(/recorded move or claim/i),nextStep:expect.stringContaining("spider roam doctor"),
    }});
    expect(f.global.db.prepare("SELECT machine_id,epoch,state FROM session_homes WHERE session_id=?").get(id))
      .toEqual({machine_id:box,epoch:2,state:null});
  });
  it("source readiness precedes home initialization",async()=>{
    const f=adapterFixture();
    expect(await inspectLocalSource(id,f.options)).toMatchObject({ok:true,value:{epoch:1,state:"active",placement:{cwd:join(f.root,"sub"),repository:f.root},root:f.root,relativeCwd:"sub"}});
    f.worktree.db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(id);
    expect(await inspectLocalSource(id,f.options)).toMatchObject({ok:false});
    f.worktree.db.prepare("DELETE FROM roam_sessions").run();expect((await inspectLocalSource(id,f.options)).ok).toBe(false);
    f.global.db.prepare("DELETE FROM roam_locations").run();expect(await inspectLocalSource(id,f.options)).toMatchObject({ok:false,refusal:{code:"session-not-found"}});
  });
  it.each(["local Stop", "private Stop"])("reports retryable capture contention through %s", async route => {
    const f = await contextRelocateFixture();
    const away = route === "private Stop";
    if (away) expect(await f.relocate()).toMatchObject({ ok: true });
    // The first seed has a fixed 16 MiB ceiling independent of the transfer target.
    // Make only the unseeded row oversized.
    const seedCeiling = 16 * 1024 * 1024;
    function oversizeUnseededSession(db: Db) {
      db.raw.transaction(() => {
        db.prepare("UPDATE roam_meta SET importing=1 WHERE id=1").run();
        db.prepare("DELETE FROM roam_seed_progress WHERE session_id=?").run(movingSession);
        db.prepare("DELETE FROM roam_versions WHERE entity='sessions' AND row_key=?").run(movingSession);
        db.prepare("UPDATE sessions SET name=? WHERE id=?").run("x".repeat(seedCeiling + 1), movingSession);
        db.prepare("UPDATE roam_meta SET importing=0 WHERE id=1").run();
      }).immediate();
    }
    if (away) f.withPiStores(true, oversizeUnseededSession, true);
    else oversizeUnseededSession(f.project);
    const expected = { ok: false, refusal: { code: "session-busy", nextStep: "Close running subagents, then rerun relocate." } };
    let privateStop: unknown;
    f.hooks(async (input, run) => {
      const result = await run();
      if (input.kind === "stop") privateStop = result;
      return result;
    });
    expect(await f.relocate(away ? origin : receiver)).toMatchObject({ ...expected, step: "stop-source", home: { state: "moving" } });
    if (away) expect(privateStop).toMatchObject(expected);
    f.withPiStores(away, db => expect(db.prepare("SELECT * FROM roam_seed_progress WHERE session_id=?").all(movingSession)).toEqual([]));
  });
  it("source is seeded while active and not during final pull",async()=>{
    const f=adapterFixture(),result=await inspectLocalSource(id,f.options);
    if(!result.ok)throw new Error("source missing");
    await seedLocalPlacement(result.value.placement,1,f.options);
    expect(f.global.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({capture_enabled:1});
    expect(f.repo.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({capture_enabled:1});
    expect(f.worktree.db.prepare("SELECT entity FROM roam_changes WHERE writer_session=?").all(id)).toEqual([{entity:"sessions"}]);
    f.worktree.db.prepare("UPDATE roam_sessions SET state='frozen'").run();
    await expect(seedLocalPlacement(result.value.placement,1,f.options)).rejects.toThrow();
  });
  it("imports the worktree row before install without creating a checkout", async () => {
    const f = await contextRelocateFixture();
    writeFileSync(join(f.cwd, "source-only.txt"), "not moved\n");
    let checked = false, checkFailure: unknown;
    f.hooks(async (input, run) => {
      if (input.kind === "install") try {
        expect(readdirSync(f.arrival)).toEqual([]);
        expect(f.launches).toEqual([]);
        expect(await f.runtime.homes.read(movingSession)).toMatchObject({ state: "moving", epoch: 2 });
        f.withPiStores(true, db => expect(db.prepare("SELECT id,origin_machine FROM sessions WHERE id=?").get(movingSession))
          .toEqual({ id: movingSession, origin_machine: origin }));
        const earlyActivation = { version: 1, kind: "activate", home: input.home, placement: input.plan.destinationPlacement };
        expect(await f.boxCall(earlyActivation)).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
        expect(f.membership(true)).toEqual({ epoch: input.plan.source.epoch, state: "retired" });
        const unrelated = { version: 1, kind: "data", operation: { id: "unrelated", machineId: receiver, expectedEpoch: null,
          kind: "inventory", args: { storeKey: "worktree:unrelated:other" } } };
        expect(await f.boxCall(unrelated)).toMatchObject({ ok: false, refusal: { code: "repo-unmapped" } });
        checked = true;
      } catch (error) { checkFailure = error; throw error; }
      return run();
    });
    const result = await f.relocate();
    if (checkFailure) throw checkFailure;
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(checked).toBe(true);
    expect(readdirSync(f.arrival)).toEqual([]);
    expect(readFileSync(join(f.cwd, "source-only.txt"), "utf8")).toBe("not moved\n");
    // Cloning later cannot choose a different DB for this session.
    const projectPath = f.withPiStores(true, db => db.raw.name);
    await f.git(f.arrival, "init", "-b", "main");
    f.withPiStores(true, db => {
      expect(db.raw.name).toBe(projectPath);
      expect(db.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(movingSession)).toBe(movingSession);
    });
    expect(readdirSync(f.arrival)).toEqual([".git"]);
  });
  it("does not advertise Git prerequisites, even if the source commit exists", async () => {
    const f = await contextRelocateFixture();
    await f.git(f.cwd, "init", "-b", "main");
    await f.git(f.cwd, "commit", "--allow-empty", "-m", "Fixture base");
    const head = (await f.git(f.cwd, "rev-parse", "HEAD")).toString().trim();
    for (const candidate of [head, "0".repeat(40)]) {
      expect(await handleRelocateAgent({ version: 1, kind: "prerequisite", sessionId: movingSession, candidate }, f.runtime.options))
        .toMatchObject({ ok: false, refusal: { code: "invalid-arguments" } });
    }
    expect(await f.relocate()).toMatchObject({ ok: true });
    expect(f.artifactKinds()).toEqual(["session"]);
  });
  it("refuses the old seed RPC and moves a stopped source without reactivation", async () => {
    const f = await contextRelocateFixture({ stopped: true });
    const out = await f.relocate();
    expect(out).toMatchObject({ ok: true, value: { home: { state: "stopped", epoch: 4 } } });
    if (!out.ok || out.value.home.state !== "stopped") throw new Error("Expected a stopped home");
    const placement = await f.target.adapters.ports.locate(receiver, movingSession);
    expect(placement).toMatchObject({ ok: true, value: { version: 1 } });
    if (!placement.ok) throw new Error("Expected linked placement");
    expect(await f.boxCall({ version: 1, kind: "seed", placement: placement.value, epoch: 4, allowStopped: true }))
      .toMatchObject({ ok: false, refusal: { code: "invalid-arguments" } });
    expect(f.membership(true)).toEqual({ epoch: 4, state: "frozen" });
    expect(f.launches).toEqual([]);
  });
  it("private data handler excludes legacy move and recovery",async()=>{
    const f=adapterFixture();
    const operation={id:"data-stores",machineId:hub,expectedEpoch:null,kind:"stores",args:{}};
    expect(await handleRelocateAgent({version:1,kind:"data",operation},f.options)).toMatchObject({ok:true,value:{version:1,outcome:{code:0,operationId:"data-stores",value:{protocol:1,schema:15}}}});
    for(const kind of ["move","retire","mirror-export","sync-handshake","session-freeze","session-retire"])
      expect(await handleRelocateAgent({version:1,kind:"data",operation:{...operation,kind}},f.options)).toMatchObject({ok:false,refusal:{code:"invalid-arguments"}});
  });
  it("publication requires the exact replicated home",async()=>{
    const f=adapterFixture(),peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:"/peer"};
    f.options.config={...f.options.config,peers:[peer]};
    const wanted={...checkpoint().plan.source,state:"moving" as const,epoch:2,moveId:"v0-publish" as RelocateId,destination:box};
    let observed:unknown=wanted;
    f.options.transport.exec=async(_peer,_argv,options)=>{const input=JSON.parse(options.stdin!.toString());expect(input.kind).toBe("home");return Buffer.from(JSON.stringify({ok:true,value:{version:1,home:observed}}));};
    f.options.homes.read=async()=>wanted;
    f.options.sync.syncGlobal = async () => {};
    const adapters=createRelocateAdapters(f.options);
    expect(await adapters.ports.publishHome(wanted,hub)).toEqual({ok:true,value:undefined});
    for(const delta of [{epoch:1},{updatedAt:2},{state:"running",destination:null},{destination:hub},{moveId:"v0-other"},{machineId:box},{sessionId:"other"}]){
      observed={...wanted,...delta};expect(await adapters.ports.publishHome(wanted,box)).toMatchObject({ok:false,refusal:{code:"sync-failed"}});
    }
    observed=wanted;expect(await adapters.ports.publishHome(wanted,box)).toEqual({ok:true,value:undefined});await adapters.dispose();
  });
  it("factory preflight refuses unreachable and unprovisioned destinations without effects", async () => {
    const f = await contextRelocateFixture();
    const options = f.runtime.options, resolve = options.transport.resolve;
    expect(await f.runtime.adapters.ports.initialSource(movingSession)).toEqual({ ok: true, value: origin });
    options.transport.resolve = async () => { throw new Error("unreachable"); };
    try { expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "destination-unreachable" } }); }
    finally { options.transport.resolve = resolve; }
    f.hooks(async (input, run) => input.kind === "hello" ? { ok: true, value: { version: 1, machineId: receiver, pi: false,
      spider: true, contextOnlyMove: 1 } } : run());
    expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "destination-not-provisioned" } });
    f.hooks(undefined);
    f.oldBox();
    expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required",
      nextStep: "Upgrade the destination box to a release that supports context-only moves, then retry." } });
    expect(f.calls.map(({ input }) => input.kind)).toEqual(["hello", "hello"]);
    expect(await f.runtime.homes.read(movingSession)).toBeNull();
    expect(f.arrivalExists()).toBe(false);
  });
  it("v0 sync uses data-only private dispatch", async () => {
    const calls: {argv:readonly string[];options:unknown}[] = [];
    const outcome = {code:0,reason:"complete",operationId:"batch-1",home:null,epoch:null,repairCommand:null,value:{through:2}};
    const peer: Peer = {machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:"/peer"};
    const base: Transport = {resolve:async p=>p,bootstrapProbe:async()=>{throw new Error("not used");},exec:async(_p,argv,options)=>{calls.push({argv,options});return Buffer.from(JSON.stringify({ok:true,value:{version:1,outcome}}));},run:async()=>({terminal:"t"}),read:async()=>Buffer.alloc(0),write:async()=>{}};
    const transport = createV0SyncTransport(base);
    const operation = {id:"batch-1",machineId:box,expectedEpoch:null,kind:"inventory",args:{key:"global"}};
    const options = {timeoutMs:400,maxBytes:5000};
    expect(JSON.parse((await transport.exec(peer,["roam","agent",JSON.stringify(operation)],options)).toString())).toEqual(outcome);
    expect(calls[0].argv).toEqual(["roam","agent","--v0"]);
    expect(calls[0].options).toMatchObject(options);
    expect(JSON.parse((calls[0].options as {stdin:Buffer}).stdin.toString())).toEqual({version:1,kind:"data",operation});
    await expect(transport.exec(peer,["roam","agent",JSON.stringify({...operation,kind:"move"})],options)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    await transport.exec(peer,["other","command"],options);
    expect(calls[1]).toEqual({argv:["other","command"],options});
  });
  it.each([false, true])("writes timed actions through the real journal (resume legacy=%s)", async resume => {
    const file = join(mkdtempSync(join(tmpdir(), "v0-step-timing-")), "journal.db");
    const journal = openJournal(file), adapter = createRelocateJournal(journal, hub), first = checkpoint(), plan = first.plan;
    if (resume) await adapter.save(first);
    let home: RelocateHome = resume
      ? { ...plan.source, state: "moving", epoch: 2, destination: box, moveId: plan.moveId, updatedAt: plan.startedAt }
      : plan.source;
    const artifact = (kind: "session" | "workspace", byteLength: number) => ({
      id: `${plan.moveId}-${kind}`, kind, byteLength, sha256: "a".repeat(64),
      chunks: [{ index: 0, rawLength: byteLength, sha256: "a".repeat(64) }],
    });
    const captured: CapturedSession = {
      session: { file: "/sessions/source.jsonl", sessionId: id, cwd: "/source/sub", leaf: "leaf", size: 12,
        sha256: "a".repeat(64), historySha256: "b".repeat(64), artifactId: `${plan.moveId}-session` },
      workspace: { root: "/source", repoKey: "repo", workspaceId: "workspace", moveId: plan.moveId,
        stage: "final", head: "1".repeat(40), branch: "refs/heads/main", objectFormat: "sha1",
        indexTree: "2".repeat(40), workingTree: "3".repeat(40), relativeCwd: "sub", sparsePatterns: null,
        worktreeConfig: null, droppedConfigKeys: [], normalization: { autocrlf: null, eol: null },
        sparse: { enabled: false, cone: null }, refs: [], prerequisites: [],
        bundle: { kind: "ready", artifactId: `${plan.moveId}-workspace`, byteLength: 7 } },
      transcriptArtifact: artifact("session", 12), bundleArtifact: artifact("workspace", 7),
    };
    let wall = 1_000, monotonic = 100;
    const work = <T>(value: T) => { wall += 10; monotonic += 1; return Promise.resolve({ ok: true as const, value }); };
    const unexpectedFirstHome = async () => { throw new Error("unexpected first-home operation"); };
    const p: RelocatePorts = {
      verifyLedger: async () => ({ ok: true, value: undefined }),
      readExactHome: unexpectedFirstHome, fenceResident: unexpectedFirstHome, unfenceResident: unexpectedFirstHome,
      homes: {
        read: async () => { wall += 10; monotonic++; return home; },
        initialize: async () => { throw new Error("unexpected initialization"); },
        compareAndSwap: async (_expected, next) => { home = next; wall += 10; monotonic++; return { kind: "applied", home: next }; },
        list: async () => [home],
      },
      journal: adapter, newMoveId: () => plan.moveId, withSession: async (_id, run) => run(),
      initialSource: async () => work(hub), check: async () => work(plan),
      locate: async () => work(plan.destinationPlacement), publishHome: async () => work(undefined),
      activate: async () => work(undefined), stopSource: async () => work(undefined), pullSource: async () => work(captured),
      pushDestination: async () => work(undefined), installDestination: async () => work({ placement: plan.destinationPlacement, session: captured.session }),
      start: async () => work({ terminal: "terminal" }), confirm: async () => work({ terminal: "terminal" }),
    };
    const clock = { now: () => wall, later: () => () => {} };
    expect(await relocate({ sessionId: id, destinationMachine: box }, p, { clock, timeoutMs: 1_000, monotonicNow: () => monotonic }))
      .toMatchObject({ ok: true, value: { home: { machineId: box } } });
    const actions = journal.read(plan.moveId).filter(row => row.action === "relocate-checkpoint");
    expect(actions.map(row => (row.result.timing as { step: string } | undefined)?.step)).toEqual(
      resume ? [undefined, "mark-moving", "stop-source", "pull-source", "push-destination", "install-destination", "commit-home", "start-destination", "confirm"]
        : ["check", "mark-moving", "stop-source", "pull-source", "push-destination", "install-destination", "commit-home", "start-destination", "confirm"]);
    if (resume) expect(actions[0].result).toEqual({ checkpoint: first });
    expect(actions.at(-1)?.result.timing).toEqual({ step: "confirm", startedAt: wall - 10, endedAt: wall, elapsedMs: 1 });
    expect(await adapter.load(plan.moveId)).toMatchObject({ result: { home: { machineId: box } } });
  });

  it("records timing beside a checkpoint and replays older checkpoints without it", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "v0-timing-")), "journal.db");
    const journal = openJournal(file), adapter = createRelocateJournal(journal, hub), first = checkpoint();
    await adapter.save(first);
    expect(await createRelocateJournal(openJournal(file), hub).load(first.plan.moveId)).toEqual(first);
    const second: RelocateCheckpoint = { ...first, completed: ["check", "mark-moving"] };
    const timing = { step: "mark-moving" as const, startedAt: 1234, endedAt: 1249, elapsedMs: 7.5 };
    await adapter.save(second, timing);
    expect(journal.read(first.plan.moveId).filter(row => row.action === "relocate-checkpoint").map(row => row.result)).toEqual([
      { checkpoint: first }, { checkpoint: second, timing },
    ]);
    expect(await createRelocateJournal(openJournal(file), hub).load(first.plan.moveId)).toEqual(second);
  });

  it("journal survives reopen and rejects another plan", async () => {
    const file = join(mkdtempSync(join(tmpdir(),"v0-journal-")),"journal.db");
    const journal = openJournal(file), adapter = createRelocateJournal(journal,hub), value = checkpoint();
    await adapter.save(value);
    await adapter.save(value);
    expect(journal.read(value.plan.moveId).filter(r=>r.action==="relocate-checkpoint")).toHaveLength(1);
    const reopened = createRelocateJournal(openJournal(file),hub);
    expect(await reopened.load(value.plan.moveId)).toEqual(value);
    await expect(reopened.save({...value,plan:{...value.plan,destinationPlacement:{...value.plan.destinationPlacement,machineId:hub}}})).rejects.toThrow();
    await expect(reopened.save({...value,plan:{...value.plan,source:{...value.plan.source,epoch:2}}})).rejects.toThrow();
    journal.record(value.plan.moveId,"relocate-checkpoint",{checkpoint:{plan:{moveId:value.plan.moveId}}});
    await expect(reopened.load(value.plan.moveId)).rejects.toThrow();
  });
});
