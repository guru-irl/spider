import { arrivalNotes, contextRelocateFixture, destination as box, id, mac } from "./fixtures/stopped-relocate";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as sessionFile from "../session-file";
import type { RelocateCheckpoint, RelocateId, RelocateStep } from "../relocate/types";
import { relocate } from "../relocate/relocate";
import { MacSessionOccupied } from "../relocate/home-refusals";
import { assertSafeHistories, deferred, destination, ports, refusal, request, running, sessionId, source, state, third } from "./relocate-fakes";

const readyClock = { now: Date.now, later(ms: number, fn: () => void) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } };

const protocol = (effects: string[]) => effects.filter(e => !e.startsWith("save-"));

afterEach(assertSafeHistories);

describe("relocate", () => {
  it("completes the refused journal operation when the first home could not be assigned", async () => {
    const f = await contextRelocateFixture();
    f.runtime.homes.initialize = async () => { throw new Error("First home is fenced"); };
    const result = await f.relocate();
    expect(result).toMatchObject({ ok: false, home: null, moveId: expect.any(String) });
    if (result.ok || !result.moveId) throw new Error("Expected a refused move with a checkpoint");
    expect(f.runtime.options.journal.read(result.moveId)).toEqual([
      expect.objectContaining({ action: "relocate-checkpoint" }),
      { action: "done", result: { refusal: result.refusal } },
    ]);
  });

  it.each(["home present", "unfence refused"] as const)(
    "keeps the first move pending when cleanup is unproved: %s", async failure => {
      const f = await contextRelocateFixture();
      const s = state(); s.home = null;
      const p = ports(s), check = p.check;
      p.journal = f.moveJournal;
      p.initialSource = async () => ({ ok: true, value: mac });
      p.check = async (...args) => {
        const checked = await check(...args);
        if (!checked.ok) return checked;
        if (checked.value.version === 1) throw new Error("Expected a legacy fake plan");
        const plan = checked.value;
        return { ok: true, value: { ...plan,
          sourcePlacement: { ...plan.sourcePlacement, historyMachine: mac, stores: ["global"] },
          destinationPlacement: { ...plan.destinationPlacement, historyMachine: mac, stores: ["global"] } } };
      };
      let fenced = false, initialized = false, unfenced = false;
      p.fenceResident = async () => { fenced = true; return { ok: true, value: undefined }; };
      p.homes.initialize = async () => {
        initialized = true;
        if (failure === "home present") s.home = { ...running(), machineId: mac };
        throw new Error("Initialization reply lost");
      };
      p.unfenceResident = async () => { unfenced = true; return { ok: false, refusal: refusal("home-unavailable") }; };
      const result = await relocate({ sessionId, destinationMachine: box }, p);
      expect(result).toMatchObject({ ok: false, step: "check", home: null, moveId: expect.any(String) });
      expect({ fenced, initialized, unfenced }).toEqual({ fenced: true, initialized: true, unfenced: failure === "unfence refused" });
      if (result.ok || !result.moveId) throw new Error("Expected a refused move with a checkpoint");
      expect(f.runtime.options.journal.read(result.moveId)).toContainEqual(expect.objectContaining({ action: "relocate-checkpoint" }));
      expect(f.runtime.options.journal.lookupOperation?.(result.moveId)?.state).toBe("pending");
    });

  it("closes a first move refused after its home was assigned", async () => {
    const f = await contextRelocateFixture();
    const s = state(); s.home = null;
    const p = ports(s), check = p.check;
    p.journal = f.moveJournal;
    p.initialSource = async () => ({ ok: true, value: mac });
    p.check = async (...args) => {
      const checked = await check(...args);
      if (!checked.ok) return checked;
      if (checked.value.version === 1) throw new Error("Expected a legacy fake plan");
      const plan = checked.value;
      return { ok: true, value: { ...plan,
        sourcePlacement: { ...plan.sourcePlacement, historyMachine: mac, stores: ["global"] },
        destinationPlacement: { ...plan.destinationPlacement, historyMachine: mac, stores: ["global"] } } };
    };
    p.fenceResident = async () => ({ ok: true, value: undefined });
    // Another writer assigned a different first home, so the move refuses before marking it moving.
    p.homes.initialize = async () => ({ ...running(), machineId: mac, epoch: 9 });
    const result = await relocate({ sessionId, destinationMachine: box }, p);
    expect(result).toMatchObject({ ok: false, refusal: { code: "home-conflict" }, moveId: expect.any(String) });
    if (result.ok || !result.moveId) throw new Error("Expected a refused move with a checkpoint");
    expect(f.runtime.options.journal.lookupOperation?.(result.moveId)?.state).toBe("done");
  });

  it.each(["before transcript", "after transcript", "before CAS", "after CAS", "before note", "after note"] as const)(
    "retries a committed arrival without a second note or source restart: %s", async fault => {
      const f = await contextRelocateFixture();
      const alias = "arriving-box.invalid";
      const config = f.target.options.config;
      config.intercom = { ...config.intercom, machineAlias: alias };
      const sourceBytes = fs.readFileSync(f.file);
      const original = await f.runtime.homes.initialize(id, mac);
      let hit = false;
      if (fault.endsWith("CAS")) {
        f.faultAtCommit(fault.startsWith("before") ? "before" : "after");
      } else {
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
          const stage = String(from).endsWith(".session-part") ? "transcript" : String(from).endsWith(".spider-note.tmp") ? "note" : null;
          if (hit || to !== f.boxTranscript || !stage || !fault.endsWith(stage)) return rename(from, to);
          hit = true;
          if (fault.startsWith("after")) rename(from, to);
          if (stage === "note") f.advance(f.config.limits.readyMs);
          throw Object.assign(new Error("Interrupted fixture publication"), { code: "EIO" });
        });
      }
      const result = await f.relocate();
      const committed = fault === "after CAS" || fault.endsWith("note");
      expect(result).toMatchObject({ ok: false, home: committed
        ? { machineId: box, state: "running", epoch: original.epoch + 2 }
        : { machineId: mac, state: "moving", epoch: original.epoch + 1 } });
      if (result.ok || !result.moveId) throw new Error("Expected a refused move with a checkpoint");
      expect(f.runtime.options.journal.read(result.moveId)).not.toContainEqual(expect.objectContaining({ action: "done" }));
      if (!fault.endsWith("CAS")) expect(hit).toBe(true);
      expect(f.launches).toEqual([]);
      const published = fault === "after note" ? fs.readFileSync(f.boxTranscript) : undefined;
      if (published) expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
      else if (fs.existsSync(f.boxTranscript)) expect(arrivalNotes(f.boxTranscript)).toEqual([]);
      // Retry the same public move, without capturing or launching the source again.
      const retried = await f.relocate();
      expect(retried).toMatchObject({ ok: true, value: { moveId: !result.ok && result.moveId,
        home: { machineId: box, state: "running", epoch: original.epoch + 2 } } });
      const notes = arrivalNotes(f.boxTranscript);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ parentId: "entry", details: { moveId: !result.ok && result.moveId, sessionId: id, epoch: 3 },
        content: `Moved to ${alias} in ${f.arrival}. Only the session and Spider context moved. Workspace files stayed on the previous machine. The destination folder may be empty or contain different files. See the box agent instructions before setting up the workspace. Open questions do not move with you. Run ask list and post again any question you still need answered.` });
      const bytes = fs.readFileSync(f.boxTranscript);
      const body = bytes.subarray(bytes.indexOf(10) + 1);
      expect(body.subarray(0, Buffer.byteLength(f.body))).toEqual(Buffer.from(f.body));
      expect(body.toString("utf8").split("\n").map(line => line && JSON.parse(line).type)).toEqual(["message", "custom_message", ""]);
      if (published) expect(bytes).toEqual(published);
      expect(fs.readFileSync(f.file)).toEqual(sourceBytes);
      expect(f.launches).toEqual([box]);
    });

  it("retries owner, lock and I/O note failures before launching the arrival", async () => {
    const f = await contextRelocateFixture();
    const errors = ["owner-not-absent", "lock-unavailable", "io"] as const;
    const queued = errors.map(() => deferred());
    let attempt = 0, waits = 0;
    const finalize = sessionFile.finalizeArrivalNote, clock = f.target.options.clock, later = clock.later;
    vi.spyOn(sessionFile, "finalizeArrivalNote").mockImplementation(async (input, ports) => {
      const code = errors[attempt++];
      if (code) throw new sessionFile.SessionNoteError(code, "Injected retryable note fault");
      return finalize(input, ports);
    });
    vi.spyOn(clock, "later").mockImplementation((ms, fn) => {
      const cancel = later(ms, fn);
      if (ms > 0 && waits < attempt) queued[waits++]?.resolve();
      return cancel;
    });
    const move = f.relocate();
    try {
      for (const wait of queued) {
        expect(await Promise.race([wait.promise.then(() => "retry"), move])).toBe("retry");
        expect(f.launches).toEqual([]);
        expect(arrivalNotes(f.boxTranscript)).toEqual([]);
        f.advance(1_000);
      }
      expect(await move).toMatchObject({ ok: true, value: { home: { epoch: 3, machineId: box } } });
      expect(f.launches).toEqual([box]);
      expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
    } finally { f.advance(f.config.limits.readyMs); await move; }
  });

  it.each([source, destination])("honors the first-home fence when relocating a fresh session to %s", async target => {
    const s = state(); s.home = null;
    const p = ports(s);
    expect(await relocate({ ...request, destinationMachine: target }, {
      ...p, async initializeMoveHome() { throw new Error("First home is fenced"); },
    })).toMatchObject({ ok: false, home: null });
    expect(s.home).toBeNull();
  });

  it("records the elapsed work for each step of a first move", async () => {
    const s = state(); s.home = null;
    const p = ports(s);
    let wall = 1_000, monotonic = 100;
    const advance = (ms: number) => { wall += ms * 10; monotonic += ms; };
    const read = p.homes.read, initialize = p.homes.initialize, swap = p.homes.compareAndSwap;
    const initialSource = p.initialSource, check = p.check, publish = p.publishHome;
    const stop = p.stopSource, pull = p.pullSource, push = p.pushDestination;
    const install = p.installDestination, start = p.start, confirm = p.confirm, save = p.journal.save;
    p.homes.read = async (...args) => { const result = await read(...args); advance(2); return result; };
    p.initialSource = async (...args) => { const result = await initialSource(...args); advance(3); return result; };
    p.check = async (...args) => { const result = await check(...args); advance(5); return result; };
    p.homes.initialize = async (...args) => { const result = await initialize(...args); advance(7); return result; };
    p.homes.compareAndSwap = async (...args) => { const result = await swap(...args); advance(args[1].state === "moving" ? 11 : 31); return result; };
    p.publishHome = async (...args) => { const result = await publish(...args); advance(args[0].state === "moving" ? 13 : 37); return result; };
    p.stopSource = async (...args) => { const result = await stop(...args); advance(17); return result; };
    p.pullSource = async (...args) => { const result = await pull(...args); advance(19); return result; };
    p.pushDestination = async (...args) => { const result = await push(...args); advance(23); return result; };
    p.installDestination = async (...args) => { const result = await install(...args); advance(29); return result; };
    p.start = async (...args) => { const result = await start(...args); advance(41); return result; };
    p.confirm = async (...args) => { const result = await confirm(...args); advance(43); return result; };
    const records: { step: string | undefined; timing: unknown }[] = [];
    p.journal.save = async (checkpoint: RelocateCheckpoint, timing?: { step: RelocateStep; startedAt: number; endedAt: number; elapsedMs: number }) => {
      records.push({ step: checkpoint.completed.at(-1), timing });
      await save(checkpoint);
      advance(50);
    };
    const clock = { now: () => wall, later: readyClock.later };
    expect(await relocate(request, p, { clock, timeoutMs: 1_000, monotonicNow: () => monotonic })).toMatchObject({ ok: true });
    expect(records).toEqual([
      { step: "check", timing: { step: "check", startedAt: 1000, endedAt: 1100, elapsedMs: 10 } },
      { step: "mark-moving", timing: { step: "mark-moving", startedAt: 1600, endedAt: 1910, elapsedMs: 31 } },
      { step: "stop-source", timing: { step: "stop-source", startedAt: 2410, endedAt: 2580, elapsedMs: 17 } },
      { step: "pull-source", timing: { step: "pull-source", startedAt: 3080, endedAt: 3270, elapsedMs: 19 } },
      { step: "push-destination", timing: { step: "push-destination", startedAt: 3770, endedAt: 4000, elapsedMs: 23 } },
      { step: "install-destination", timing: { step: "install-destination", startedAt: 4500, endedAt: 4790, elapsedMs: 29 } },
      { step: "commit-home", timing: { step: "commit-home", startedAt: 5290, endedAt: 5970, elapsedMs: 68 } },
      { step: "start-destination", timing: { step: "start-destination", startedAt: 6470, endedAt: 6880, elapsedMs: 41 } },
      { step: "confirm", timing: { step: "confirm", startedAt: 7380, endedAt: 7810, elapsedMs: 43 } },
    ]);
  });

  it("resumes a checkpoint without timing and times only the remaining steps", async () => {
    const s = state(); s.failAfter = "save-mark-moving";
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false, step: "mark-moving" });
    const p = ports(s), save = p.journal.save;
    const records: { step: string | undefined; timing: unknown }[] = [];
    p.journal.save = async (checkpoint: RelocateCheckpoint, timing?: { step: RelocateStep; startedAt: number; endedAt: number; elapsedMs: number }) => {
      records.push({ step: checkpoint.completed.at(-1), timing });
      await save(checkpoint);
    };
    const clock = { now: () => 1_000, later: readyClock.later };
    expect(await relocate(request, p, { clock, timeoutMs: 1_000, monotonicNow: () => 100 })).toMatchObject({ ok: true });
    expect(records).toEqual(["stop-source", "pull-source", "push-destination", "install-destination", "commit-home", "start-destination", "confirm"]
      .map(step => ({ step, timing: { step, startedAt: 1_000, endedAt: 1_000, elapsedMs: 0 } })));
  });

  it("includes pending confirmation in start and does not time the skipped confirm", async () => {
    const s = state(), p = ports(s), start = p.start, confirmPending = p.confirmPending, save = p.journal.save;
    let wall = 1_000, monotonic = 100;
    p.start = async (...args) => {
      await start(...args); wall += 30; monotonic += 3;
      return { ok: false, refusal: refusal("start-pending") };
    };
    p.confirmPending = async (...args) => {
      const result = await confirmPending(...args); wall += 80; monotonic += 8; return result;
    };
    const records: { step: string | undefined; timing: unknown }[] = [];
    p.journal.save = async (checkpoint: RelocateCheckpoint, timing?: { step: RelocateStep; startedAt: number; endedAt: number; elapsedMs: number }) => {
      records.push({ step: checkpoint.completed.at(-1), timing });
      await save(checkpoint);
    };
    const clock = { now: () => wall, later: readyClock.later };
    expect(await relocate(request, p, { clock, timeoutMs: 1_000, monotonicNow: () => monotonic })).toMatchObject({ ok: true });
    expect(records.slice(-2)).toEqual([
      { step: "start-destination", timing: { step: "start-destination", startedAt: 1000, endedAt: 1110, elapsedMs: 11 } },
      { step: "confirm", timing: undefined },
    ]);
  });

  it.each(["retry", "undo"] as const)("records the confirmation on the existing %s result checkpoint", async mode => {
    const s = state(); s.failAfter = mode === "retry" ? "start-destination" : "save-install-destination";
    expect((await relocate(request, ports(s))).ok).toBe(false);
    const p = ports(s), confirm = p.confirm, save = p.journal.save;
    let wall = 1_000, monotonic = 100;
    p.confirm = async (...args) => { const result = await confirm(...args); wall += 110; monotonic += 11; return result; };
    const timings: unknown[] = [];
    p.journal.save = async (checkpoint: RelocateCheckpoint, timing?: { step: RelocateStep; startedAt: number; endedAt: number; elapsedMs: number }) => {
      timings.push(timing); await save(checkpoint);
    };
    const clock = { now: () => wall, later: readyClock.later };
    const destinationMachine = mode === "retry" ? destination : source;
    expect(await relocate({ sessionId, destinationMachine }, p, { clock, timeoutMs: 1_000, monotonicNow: () => monotonic })).toMatchObject({ ok: true });
    expect(timings).toEqual([{ step: "confirm", startedAt: 1_000, endedAt: 1_110, elapsedMs: 11 }]);
  });

  // Missing awaits, wrong CAS epochs, or start-before-commit violate these public port effects.
  it("relocates through all nine steps", async () => {
    const s = state();
    const result = await relocate(request, ports(s));
    expect(result).toMatchObject({ ok: true, value: {
      moveId: "v0-move-1", disposition: "relocated", terminal: "terminal-destination",
      placement: { file: "/destination/session.jsonl", cwd: "/destination/repo/sub" },
      home: { sessionId: "session-1", machineId: destination, epoch: 3, state: "running", destination: null, moveId: "v0-move-1" },
    } });
    expect(protocol(s.effects)).toEqual([
      "check", "cas-moving", "publish-source-moving", "lock-free", "stop-source",
      "pull-source", "push-destination", "install-destination", "cas-running",
      "publish-destination-running", "activate-destination", "start-destination", "confirm-destination",
    ]);
    expect(s.homesWritten[0]).toMatchObject({ machineId: source, epoch: 2, state: "moving", destination, moveId: "v0-move-1" });
    expect(s.homesWritten[1]).toMatchObject({ machineId: destination, epoch: 3, state: "running", moveId: "v0-move-1" });
    expect(s.effects.indexOf("save-check")).toBeLessThan(s.effects.indexOf("cas-moving"));
    expect(s.processes).toEqual(new Set([destination]));
  });

  it("same target reuses the pending move ID", async () => {
    const s = state(); s.failAfter = "push-destination";
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false, step: "push-destination" });
    expect(s.home).toMatchObject({ state: "moving", moveId: "v0-move-1" });
    expect((await relocate(request, ports(s))).ok).toBe(true);
    expect(s.ids).toBe(1);
    expect(s.effects.filter(e => e === "pull-source")).toHaveLength(1);
    expect(s.snapshots.size).toBe(1); expect(s.segments.size).toBe(1);
    expect(s.installed.size).toBe(1); expect(s.pushed.size).toBe(1);
    expect(s.processes).toEqual(new Set([destination]));
  });

  it.each(["mark-moving", "stop-source", "pull-source", "push-destination", "install-destination"] as const)(
    "context moves refuse a legacy checkpoint after %s for both retry and undo", async step => {
      for (const target of [source, destination]) {
        const s = state(); s.failAfter = `save-${step}`;
        expect((await relocate(request, ports(s))).ok).toBe(false);
        const home = structuredClone(s.home), before = s.effects.length;
        const result = await relocate({ sessionId, destinationMachine: target }, { ...ports(s), contextOnlyMove: true });
        expect(result).toMatchObject({ ok: false, refusal: { code: "legacy-record-unconverted" } });
        expect(s.home).toEqual(home);
        expect(s.effects.slice(before)).toEqual([]);
      }
    });

  it.each(["start-destination", "confirm-destination"] as const)(
    "context moves refuse a committed legacy checkpoint after %s", async step => {
      const s = state(); s.failAfter = step;
      expect((await relocate(request, ports(s))).ok).toBe(false);
      const home = structuredClone(s.home), before = s.effects.length;
      expect(await relocate(request, { ...ports(s), contextOnlyMove: true })).toMatchObject({
        ok: false, refusal: { code: "legacy-record-unconverted" },
      });
      expect(s.home).toEqual(home);
      expect(s.effects.slice(before)).toEqual([]);
    });

  it.each(["mark-moving", "stop-source", "pull-source", "push-destination", "install-destination"] as const)("source target undoes an incomplete move after %s", async step => {
    const s = state(); s.failAfter = `save-${step}`;
    expect((await relocate(request, ports(s))).ok).toBe(false);
    const before = s.effects.length;
    expect(await relocate({ sessionId, destinationMachine: source }, ports(s))).toMatchObject({
      ok: true, value: { disposition: "undone", moveId: "v0-move-1", terminal: "terminal-source",
        home: { machineId: source, state: "running", epoch: 3, moveId: "v0-move-1" } },
    });
    expect(protocol(s.effects.slice(before))).toEqual([
      "lock-free", "stop-source", "cas-running", "publish-source-running",
      "activate-source", "start-source", "confirm-source",
    ]);
    expect(s.processes).toEqual(new Set([source]));
    expect(s.backups.has(source)).toBe(true);
  });

  it("undo delivers a previously unpublished moving home before asking the source to stop", async () => {
    const s = state(), p = ports(s);
    s.failAfter = "cas-moving";
    expect(await relocate(request, p)).toMatchObject({ ok: false, step: "mark-moving", home: { state: "moving" } });
    expect(s.replicaHomes.get(source)).toEqual(running());
    const stop = p.stopSource;
    p.stopSource = async (plan, moving) => s.replicaHomes.get(source)?.state === "moving"
      ? stop(plan, moving) : { ok: false, refusal: refusal("home-conflict") };
    expect(await relocate({ sessionId, destinationMachine: source }, p)).toMatchObject({ ok: true, value: {
      disposition: "undone", home: { machineId: source, epoch: 3, state: "running" },
    } });
    expect(s.effects.indexOf("publish-source-moving")).toBeLessThan(s.effects.indexOf("stop-source"));
    expect(s.processes).toEqual(new Set([source]));
    expect(s.snapshots.size).toBe(0);
  });

  it("reports a busy session lock without changing the home", async () => {
    const s = state(), p = ports(s);
    p.withSession = async () => { throw Object.assign(new Error("The operation lock is busy"), { name: "HerdrError", code: "lock-occupied" }); };
    expect(await relocate(request, p)).toMatchObject({ ok: false, step: "check", refusal: {
      code: "session-busy", message: expect.stringMatching(/another operation/i), nextStep: expect.stringMatching(/wait.*retry/i),
    } });
    expect(s.home).toEqual(running());
    expect(s.effects).toEqual([]);
  });

  it("third destination refuses during moving", async () => {
    const s = state(); s.failAfter = "save-stop-source";
    expect((await relocate(request, ports(s))).ok).toBe(false);
    const home = structuredClone(s.home); const journal = structuredClone(s.journal);
    const effects = [...s.effects];
    expect(await relocate({ sessionId, destinationMachine: third }, ports(s))).toMatchObject({
      ok: false, refusal: { code: "move-in-progress", nextStep: expect.stringMatching(/source|destination/) },
    });
    expect(s.home).toEqual(home); expect(s.journal).toEqual(journal);
    expect(s.effects).toEqual(effects); expect(s.ids).toBe(1);
  });

  it.each(["start-destination", "confirm-destination"])("committed retry never recaptures the source after %s", async boundary => {
    const s = state(); s.failAfter = boundary;
    expect((await relocate(request, ports(s))).ok).toBe(false);
    const committed = structuredClone(s.home); const before = s.effects.length;
    const installed = structuredClone(s.installed);
    expect(await relocate(request, ports(s))).toMatchObject({ ok: true, value: { disposition: "relocated", moveId: "v0-move-1" } });
    expect(protocol(s.effects.slice(before))).toEqual([
      "publish-destination-running", "activate-destination", "start-destination", "confirm-destination",
    ]);
    expect(s.home).toEqual(committed); expect(s.ids).toBe(1);
    expect(s.installed).toEqual(installed); expect(s.snapshots.size).toBe(1);
    expect(s.segments.size).toBe(1); expect(s.processes).toEqual(new Set([destination]));
  });

  it.each(["retry", "already-home", "undo"] as const)("confirms a pending start on %s without another start", async mode => {
    const s = state(), p = ports(s);
    if (mode === "retry") {
      s.failAfter = "start-destination";
      expect(await relocate(request,p)).toMatchObject({ok:false,step:"start-destination"});
    }
    if (mode === "undo") {
      s.failAfter = "save-install-destination";
      expect(await relocate(request,p)).toMatchObject({ok:false,step:"install-destination"});
    }
    const before = s.effects.length, start = p.start;
    p.start = async (...args) => {
      const started = await start(...args);
      return started.ok ? {ok:false,refusal:refusal("start-pending")} : started;
    };
    const target = mode === "retry" ? destination : source;
    const disposition = mode === "retry" ? "relocated" : mode === "undo" ? "undone" : "already-home";
    expect(await relocate({sessionId,destinationMachine:target},p)).toMatchObject({ok:true,value:{disposition,home:{machineId:target}}});
    expect(s.effects.slice(before).filter(effect=>effect===`start-${target}`)).toHaveLength(1);
    expect(s.processes).toEqual(new Set([target]));
  });

  it("confirms a pending start when relocating back", async () => {
    const s = state(), p = ports(s);
    expect(await relocate(request,p)).toMatchObject({ok:true,value:{home:{machineId:destination,epoch:3}}});
    const before = s.effects.length, start = p.start;
    p.start = async (...args) => {
      const started = await start(...args);
      return started.ok ? {ok:false,refusal:refusal("start-pending")} : started;
    };
    expect(await relocate({sessionId,destinationMachine:source},p)).toMatchObject({ok:true,value:{disposition:"relocated",home:{machineId:source,epoch:5}}});
    expect(s.effects.slice(before).filter(effect=>effect==="start-source")).toHaveLength(1);
    expect(s.processes).toEqual(new Set([source]));
    expect(s.snapshots.size).toBe(2); expect(s.segments.size).toBe(2);
  });

  it("queues the committed return home for the former source without waiting for it", async () => {
    const s = state(), p = ports(s);
    expect(await relocate(request, p)).toMatchObject({ ok: true, value: { home: { machineId: destination, epoch: 3 } } });
    const requested: unknown[] = [];
    const returning = { ...p, queueSourceSync(machineId: string) { requested.push({ machineId, home: s.home }); } };
    expect(await relocate({ sessionId, destinationMachine: source }, returning)).toMatchObject({ ok: true, value: {
      home: { machineId: source, epoch: 5, state: "running" }, disposition: "relocated",
    } });
    expect(requested).toEqual([{ machineId: destination, home: s.home }]);
    expect(s.processes).toEqual(new Set([source]));
  });

  it("retries a pending start only when exact confirmation is available", async () => {
    const s = state(), p = ports(s), start = p.start;
    p.start = async (...args) => {
      const started = await start(...args);
      return started.ok ? {ok:false,refusal:refusal("start-pending")} : started;
    };
    const {confirmPending: _confirmPending, ...withoutExact} = p;
    expect(await relocate(request,withoutExact,{clock:readyClock,timeoutMs:1_000})).toMatchObject({ok:false,step:"start-destination",refusal:{code:"start-pending"}});
    expect(s.effects).not.toContain("confirm-destination");
    expect(await relocate(request,p,{clock:readyClock,timeoutMs:1_000})).toMatchObject({ok:true,value:{disposition:"relocated"}});
    expect(s.processes).toEqual(new Set([destination]));
    expect(s.snapshots.size).toBe(1);
  });

  it("already running here creates no move", async () => {
    const s = state(); const home = structuredClone(s.home);
    expect(await relocate({ sessionId, destinationMachine: source }, ports(s))).toMatchObject({
      ok: true, value: { disposition: "already-home", moveId: null, terminal: "terminal-source" },
    });
    expect(s.home).toEqual(home); expect(s.ids).toBe(0);
    expect(s.effects).toEqual(["locate-source", "publish-source-running", "activate-source", "start-source", "confirm-source"]);
    expect(s.snapshots.size).toBe(0); expect(s.pushed.size).toBe(0);
  });

  it("keeps a user-started local pi without trying to launch it again", async () => {
    const s = state(), p = ports(s);
    p.unlabelledLocalRunner = async () => 1234;
    s.refuse = { effect: "start-source", code: "start-pending" };
    expect(await relocate({ sessionId, destinationMachine: source }, p)).toMatchObject({
      ok: true, value: { disposition: "already-home", terminal: "pid:1234", localPid: 1234 },
    });
    expect(s.attempts).not.toContain("start-source");
    expect(s.processes).toEqual(new Set([source]));
    expect(s.homesWritten).toEqual([]);
  });

  it("completed same-home call never writes its finished journal", async () => {
    const s = state(); expect((await relocate(request, ports(s))).ok).toBe(true);
    const home = structuredClone(s.home); const journal = structuredClone(s.journal);
    const before = s.effects.length; s.failBefore = "save";
    expect(await relocate(request, ports(s))).toMatchObject({ ok: true, value: { disposition: "already-home" } });
    expect(s.home).toEqual(home); expect(s.journal).toEqual(journal); expect(s.ids).toBe(1);
    expect(s.effects.slice(before)).toEqual(["locate-destination", "publish-destination-running", "activate-destination", "start-destination", "confirm-destination"]);
  });

  it("refuses a stopped move without stopped placement ports but reports cached Stop at home", async () => {
    const remote = state(); remote.home = { ...running(), state: "stopped" }; remote.processes.clear();
    expect(await relocate(request, ports(remote))).toMatchObject({ ok: false, step: "check", moveId: null,
      home: { machineId: source, epoch: 1, state: "stopped" }, refusal: { code: "home-unavailable" },
    });
    expect(remote.snapshots.size).toBe(0); expect(remote.segments.size).toBe(0);
    const local = state(), home = { ...running(), state: "stopped" } as const;
    local.home = home; local.processes.clear();
    const stop = { sessionId, machineId: source, homeEpoch: 1, homeState: "stopped", status: "stopped", reason: null, observedAt: 123 } as const;
    expect(await relocate({ sessionId, destinationMachine: source }, { ...ports(local), stoppedStatus: () => stop })).toEqual({ ok: true, value: {
      disposition: "already-home", moveId: null, home, stop,
    } });
    expect(local.effects).toEqual([]);
    expect(local.homesWritten).toEqual([]);
    expect(local.ids).toBe(0); expect(local.snapshots.size).toBe(0); expect(local.segments.size).toBe(0);
    expect(local.processes).toEqual(new Set());
  });

  it("reports a stopped home even without a verified local copy", async () => {
    const s = state(); s.home = { ...running(), state: "stopped" }; s.processes.clear();
    const home = structuredClone(s.home); s.refuse = { effect: "locate-source", code: "destination-copy-missing" };
    expect(await relocate({ sessionId, destinationMachine: source }, ports(s))).toEqual({ ok: true, value: {
      disposition: "already-home", moveId: null, home, stop: { sessionId, machineId: source, homeEpoch: 1, homeState: "stopped",
        status: "stop-pending", reason: "Exit has not been confirmed.", observedAt: null },
    } });
    expect(s.home).toEqual(home); expect(s.attempts).toEqual(["read"]); expect(s.effects).toEqual([]); expect(s.ids).toBe(0);
  });

  it.each(["missing", "unreadable", "malformed", "wrong-source", "wrong-destination", "wrong-id", "wrong-epoch", "missing-capture", "missing-install"])("missing journal never guesses a source: %s", async mode => {
    const s = state(); s.failAfter = "save-stop-source";
    expect((await relocate(request, ports(s))).ok).toBe(false);
    const id = s.home!.moveId!; const cp = s.journal.get(id)!;
    if (mode === "missing") s.journal.delete(id);
    if (mode === "unreadable") s.failBefore = "load";
    if (mode === "malformed") s.journal.set(id, {} as RelocateCheckpoint);
    if (mode === "wrong-source") cp.plan.sourcePlacement.machineId = third;
    if (mode === "wrong-destination") cp.plan.destinationPlacement.machineId = third;
    if (mode === "wrong-id") cp.plan.moveId = "v0-other" as typeof id;
    if (mode === "wrong-epoch") cp.plan.source.epoch = 99;
    if (mode === "missing-capture") cp.completed = [...cp.completed, "pull-source"];
    if (mode === "missing-install") cp.completed = [...cp.completed, "install-destination"];
    const home = structuredClone(s.home); const journal = structuredClone(s.journal); const before = s.effects.length;
    expect(await relocate(request, ports(s))).toMatchObject({
      ok: false, refusal: { code: "journal-unavailable", nextStep: expect.stringMatching(/set-home session-1 source --force.*lost/i) },
    });
    expect(s.home).toEqual(home); expect(s.journal).toEqual(journal);
    expect(s.effects.slice(before)).toEqual([]); expect(s.ids).toBe(1);
  });

  it.each([
    ["check", "save-check"], ["mark-moving", "cas-moving"], ["stop-source", "save-stop-source"],
    ["pull-source", "pull-source"], ["push-destination", "push-destination"],
    ["install-destination", "install-destination"], ["commit-home", "cas-running"],
    ["start-destination", "start-destination"], ["confirm", "save-confirm"],
  ])("fault after %s resumes without two copies", async (step, boundary) => {
    const s = state(); s.failAfter = boundary;
    expect((await relocate(request, ports(s))).ok).toBe(false);
    const pendingId = s.home!.moveId;
    expect((await relocate(request, ports(s))).ok).toBe(true);
    expect(s.home).toMatchObject({ sessionId, machineId: destination, state: "running", epoch: 3,
      moveId: step === "check" ? "v0-move-2" : pendingId });
    expect(s.ids).toBe(step === "check" ? 2 : 1);
    expect(s.snapshots.size).toBe(1); expect(s.segments.size).toBe(1);
    expect(s.installed.size).toBe(1); expect(s.processes).toEqual(new Set([destination]));
    expect(s.backups.has(source)).toBe(true);
  });

  it("pre-CAS orphan is inert and a new move ID completes", async () => {
    const s = state(); s.failAfter = "save-check";
    expect((await relocate(request, ports(s))).ok).toBe(false);
    const orphan = structuredClone(s.journal.get("v0-move-1" as RelocateId));
    expect(s.home).toEqual(running()); expect(s.homesWritten).toEqual([]);
    expect(await relocate(request, ports(s))).toMatchObject({ ok: true, value: { moveId: "v0-move-2" } });
    expect(s.journal.get("v0-move-1" as RelocateId)).toEqual(orphan);
    expect(s.homesWritten.filter(h => h.state === "moving")).toHaveLength(1);
    expect(s.seeds).toEqual(new Set([sessionId])); expect(s.ids).toBe(2);
    expect([...s.captures.keys()]).toEqual(["v0-move-2"]);
    expect([...s.segments]).toEqual(["v0-move-2"]);
  });

  it.each(["before", "after"])("failed source publication restores only the source: %s delivery", async when => {
    const s = state();
    if (when === "before") s.failBefore = "publish-source-moving";
    else s.failAfter = "publish-source-moving";
    const result = await relocate(request, ports(s));
    expect(result).toMatchObject({ ok: false, step: "mark-moving", refusal: {
      code: "sync-failed", message: "Relocation could not finish mark-moving.",
      nextStep: "Run spider roam relocate session-1 source to finish undoing this move, then retry.",
    }, home: { machineId: source, state: "running", epoch: 3, moveId: "v0-move-1" } });
    expect(s.home).toMatchObject({ machineId: source, state: "running", epoch: 3 });
    expect(s.effects).not.toContain("install-destination"); expect(s.effects).not.toContain("start-destination");
    expect(s.processes).toEqual(new Set([source]));
    expect(s.homesWritten).toHaveLength(2);
    const moveId = s.home!.moveId!;
    expect(s.journal.get(moveId)?.result).toBeNull();
    const undone = await relocate({ sessionId, destinationMachine: source }, ports(s));
    expect(undone).toMatchObject({ ok: true, value: { moveId, disposition: "undone", home: s.home } });
    expect(s.journal.get(moveId)?.result).toMatchObject({ moveId, disposition: "undone", home: s.home });
  });

  it("tells the user to close a blocked Mac pi before retrying commit", async () => {
    const s = state(), p = ports(s);
    s.failAfter = "save-install-destination";
    expect(await relocate(request, p)).toMatchObject({ ok: false, step: "install-destination" });
    const pending = structuredClone(s.home), swap = p.homes.compareAndSwap;
    p.homes.compareAndSwap = async () => { throw new MacSessionOccupied(new Error("ID lock occupied")); };
    expect(await relocate(request, p)).toMatchObject({ ok: false, step: "commit-home", home: pending, refusal: {
      code: "session-busy",
      message: expect.stringMatching(/Mac session ID.*free/i),
      nextStep: expect.stringMatching(/Close the session on the Mac, then retry spider roam relocate session-1 destination/i),
    } });
    expect(s.processes.size).toBe(0);
    p.homes.compareAndSwap = swap;
    expect(await relocate(request, p)).toMatchObject({ ok: true, value: { disposition: "relocated" } });
  });

  it.each(["mark-moving", "commit-home"])("CAS conflict has no losing effects: %s", async boundary => {
    const s = state();
    if (boundary === "commit-home") {
      s.failAfter = "save-install-destination";
      expect((await relocate(request, ports(s))).ok).toBe(false);
    }
    const winner = { ...running(), epoch: 20, machineId: third };
    s.casWinner = winner;
    const before = s.effects.length;
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false, refusal: { code: "home-conflict" }, home: winner });
    expect(s.home).toEqual(winner);
    const losing = s.effects.slice(before);
    expect(losing.some(e => e.startsWith("activate-") || e.startsWith("start-") || e.startsWith("publish-"))).toBe(false);
  });

  it.each(["cas-running", "publish-source-running", "start-source", "confirm-source"])("interrupted undo resumes only the source after %s", async boundary => {
    const s = state(); s.failAfter = "save-install-destination";
    expect((await relocate(request, ports(s))).ok).toBe(false);
    s.failAfter = boundary;
    const undo = { sessionId, destinationMachine: source };
    expect((await relocate(undo, ports(s))).ok).toBe(false);
    const before = s.effects.length;
    expect(await relocate(undo, ports(s))).toMatchObject({ ok: true, value: { disposition: "undone", moveId: "v0-move-1" } });
    expect(protocol(s.effects.slice(before))).toEqual(["publish-source-running", "activate-source", "start-source", "confirm-source"]);
    expect(s.home).toMatchObject({ machineId: source, state: "running", epoch: 3 });
    expect(s.processes).toEqual(new Set([source])); expect(s.snapshots.size).toBe(1);
  });

  it.each(["cas-moving", "cas-running"])("lost %s reply reports the durable home", async boundary => {
    const s = state(); s.failAfter = boundary;
    const result = await relocate(request, ports(s));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.home).toEqual(s.home);
  });

  it("capture waits for source lock freedom", async () => {
    const s = state();
    const barrier = deferred();
    const entered = deferred();
    s.stopBarrier = barrier.promise;
    const p = ports(s);
    const stop = p.stopSource;
    p.stopSource = async (...args) => { entered.resolve(); return stop(...args); };
    const pending = relocate(request, p);
    await entered.promise;
    try {
      // Let the immediate journal promises settle without releasing the only
      // real barrier. A missing await must expose an attempted capture here.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      expect(s.attempts).not.toContain("pull-source");
      expect(s.attempts).not.toContain("push-destination");
      expect(s.attempts).not.toContain("install-destination");
      expect(s.attempts).not.toContain("start-destination");
      expect(s.processes).toEqual(new Set([source]));
    } finally { barrier.resolve(); }
    expect((await pending).ok).toBe(true);
    expect(s.effects.indexOf("lock-free")).toBeLessThan(s.effects.indexOf("pull-source"));
  });

  it.each(["destination-not-provisioned", "repo-unmapped", "unsupported-workspace", "destination-unreachable"] as const)("check refusal changes no home: %s", async code => {
    const s = state();
    s.refuse = { effect: "check", code };
    const result = await relocate(request, ports(s));
    expect(result).toMatchObject({ ok: false, step: "check", refusal: { code, message: expect.any(String), nextStep: expect.any(String) } });
    if (!result.ok) expect(Object.keys(result.refusal).sort()).toEqual(["code", "message", "nextStep"]);
    expect(s.home).toEqual(running());
    expect(s.homesWritten).toEqual([]);
    expect(s.effects).toEqual([]);
    expect(s.processes).toEqual(new Set([source]));
  });

  it("source readiness precedes initialization without starting or stopping it", async () => {
    const s = state(); s.home = null;
    s.refuse = { effect: "initial-source", code: "session-not-found" };
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false, refusal: { code: "session-not-found" } });
    expect(s.home).toBeNull(); expect(s.effects).toEqual([]);
  });

  it("a first move refused at check leaves the source ordinary", async () => {
    const s = state(); s.home = null;
    s.refuse = { effect: "check", code: "destination-unreachable" };
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false, home: null, step: "check", refusal: { code: "destination-unreachable" } });
    expect(s.home).toBeNull();
    expect(s.journal.size).toBe(0);
    expect(s.effects).toEqual(["initial-source"]);
    expect(s.processes).toEqual(new Set([source]));
  });

  it("a failed first checkpoint leaves the source ordinary", async () => {
    const s = state(); s.home = null; s.failAfter = "save-check";
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false, home: null, refusal: { code: "journal-unavailable" } });
    expect(s.home).toBeNull();
    expect(s.effects).toEqual(["initial-source", "check", "save-check"]);
    expect(s.processes).toEqual(new Set([source]));
  });

  it.each([false, true])("reports a safe git command for a detached destination (retry=%s)", async retry => {
    const s = state(), p = ports(s);
    const install = p.installDestination;
    p.installDestination = async (...args) => {
      const result = await install(...args);
      return result.ok ? { ok: true, value: { ...result.value, branchDetached: true } } : result;
    };
    if (retry) {
      s.failAfter = "start-destination";
      expect(await relocate(request, p)).toMatchObject({ ok: false, step: "start-destination" });
    }
    expect(await relocate(request, p)).toMatchObject({ ok: true, value: { branchRecovery: {
      savedBranch: "main", command: `git switch -c spider-relocated-3-111111111111 ${"1".repeat(40)}`,
    } } });
  });

  it("waits for a cold destination to confirm without starting twice", async () => {
    vi.useFakeTimers();
    try {
      const s = state(), p = ports(s);
      const confirm = p.confirm;
      let ready = false;
      p.confirm = async (...args) => ready ? confirm(...args) : { ok: false, refusal: refusal("start-pending") };
      const moving = relocate(request, p, { clock: readyClock, timeoutMs: 2_000 });
      await vi.advanceTimersByTimeAsync(500);
      expect(s.home).toMatchObject({ machineId: destination, state: "running" });
      ready = true;
      await vi.advanceTimersByTimeAsync(500);
      expect(await moving).toMatchObject({ ok: true, value: { terminal: "terminal-destination" } });
      expect(s.effects.filter(e => e === "start-destination")).toHaveLength(1);
      expect(s.processes).toEqual(new Set([destination]));
    } finally { vi.useRealTimers(); }
  });

  it("returns a committed start-pending result at the deadline even if a probe stalls", async () => {
    vi.useFakeTimers();
    try {
      const s = state(), p = ports(s), stalled = deferred();
      p.confirm = async () => { await stalled.promise; return { ok: true, value: { terminal: "terminal-destination" } }; };
      const moving = relocate(request, p, { clock: readyClock, timeoutMs: 1_000 });
      let result: Awaited<typeof moving> | undefined;
      void moving.then(value => { result = value; });
      await vi.advanceTimersByTimeAsync(999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      stalled.resolve();
      expect(result).toMatchObject({ ok: false, step: "confirm", home: { machineId: destination, state: "running" }, refusal: {
        code: "start-pending", message: expect.stringContaining("committed"), nextStep: expect.stringContaining("spider roam relocate"),
      } });
      expect(s.processes).toEqual(new Set([destination]));
    } finally { vi.useRealTimers(); }
  });

  it("first move adopts the legacy epoch only after validating it", async () => {
    const s = state(); s.home = null;
    const p = ports(s);
    p.initialEpoch = () => 7;
    const check = p.check;
    p.check = async (req, candidate, moveId) => {
      expect(candidate.epoch).toBe(7);
      return check(req, candidate, moveId);
    };
    p.homes.initialize = async () => {
      s.home = { ...running(), epoch: 7, updatedAt: 137 };
      return s.home;
    };
    expect(await relocate(request, p)).toMatchObject({ ok: true, value: { home: { machineId: destination, epoch: 9 } } });
    expect(s.homesWritten[0]).toMatchObject({ machineId: source, state: "moving", epoch: 8 });
    expect(s.processes).toEqual(new Set([destination]));
  });
});
