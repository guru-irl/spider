import { afterEach, describe, expect, it, vi } from "vitest";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Clock } from "../contracts";
import type { RelocateHome, RunningHome, SessionId, SessionOwner, SessionPlacement, SupervisorEntry } from "../relocate/types";
import { createHomeSupervisor, type StopSupervisorPorts } from "../relocate/supervisor";
import { arrivalNotes, contextRelocateFixture, destination, id as movedSession } from "./fixtures/stopped-relocate";
import nodeFs, { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { openDb, paths } from "@spider/db-core";
import { contextStoreLinks } from "../relocate/context-placement";
import type { PlacementV1 } from "../relocate/types";
import { createReplica } from "@spider/db-core/testutil";
import { createHomeStore } from "../relocate/home";

const local = "box-a" as MachineId;
const foreign = "box-b" as MachineId;
const id = "session-a" as SessionId;
const running = (epoch = 1): RunningHome => ({ sessionId: id, machineId: local, epoch, moveId: null, updatedAt: 1, state: "running", destination: null });
const placement: SessionPlacement = { sessionId: id, machineId: local, repoKey: "repo", workspaceId: "ws", repository: "/repo", cwd: "/repo", file: "/session.jsonl", stores: [], historyMachine: local };
const ok = { ok: true as const, value: undefined } as const;
function fixture() {
  let entries: readonly SupervisorEntry[] = [{ sessionId: id, home: running(), placement }];
  let owner: SessionOwner = { kind: "free" };
  const effects: string[] = [];
  const clock: Clock = { now: Date.now, later: (ms, fn) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } };
  const ports: StopSupervisorPorts = {
    machineId: local, clock, entries: vi.fn(async () => entries), owner: vi.fn(async () => owner),
    stop: vi.fn(async (session) => { effects.push(`stop:${session}`); return ok; }),
    stopStopped: vi.fn(async home => ({ sessionId: home.sessionId, machineId: local, home, bootId: "boot",
      observedAt: 1, evidence: { kind: "confirmed" as const, owner: null } })),
    activate: vi.fn(async (home) => { effects.push(`activate:${home.epoch}`); return ok; }),
    start: vi.fn(async (home) => { effects.push(`start:${home.epoch}`); return { ok: true as const, value: { terminal: "core:term" } }; }),
    report: vi.fn(),
  };
  return { ports, effects, setEntries: (value: readonly SupervisorEntry[]) => { entries = value; }, setOwner: (value: SessionOwner) => { owner = value; } };
}
afterEach(() => vi.useRealTimers());
describe("v0 home supervisor", () => {
  it("restarts a context-bound home while its own detached job remains live", async () => {
    const f = await contextRelocateFixture({ nativeEffects: true });
    f.faultAtCommit("after");
    const moved = await f.relocate();
    expect(moved).toMatchObject({ ok: false, home: { machineId: destination, state: "running" } });
    if (moved.ok || !moved.home || moved.home.state !== "running") throw new Error("Expected a committed running home");
    expect(await f.runtime.adapters.ports.publishHome(moved.home, destination)).toMatchObject({ ok: true });
    expect(f.launches).toEqual([]);
    await f.onBox(async () => {
      const entry = (await f.target.adapters.supervisor.entries()).find(row => row.sessionId === movedSession);
      if (!entry?.placement || entry.placement.version !== 1) throw new Error("Missing context placement");
      const { project } = contextStoreLinks(entry.placement as PlacementV1, f.target.options);
      const dir = join(paths.scratch("project", project), "bg", "job-z");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "job.json"), JSON.stringify({ schema: 1, id: "job-z", cwd: entry.placement.cwd,
        ownerSessionId: movedSession, childPid: process.pid, childStartIdentity: "context-fixture-process", argv: ["node"] }));
      const bg = dirname(dir);
      mkdirSync(join(bg, "damaged", "job.json"), { recursive: true });
      mkdirSync(join(bg, "other"));
      writeFileSync(join(bg, "other", "job.json"), JSON.stringify({ schema: 1, id: "other", cwd: entry.placement.cwd,
        ownerSessionId: "another-session", argv: ["node"] }));
      symlinkSync("missing", join(bg, "link"));
      const reports: string[] = [];
      expect(await f.target.adapters.supervisor.owner(movedSession)).toEqual({ kind: "free" });
      const loop = createHomeSupervisor(f.target.adapters.supervisor, line => reports.push(line));
      try { await loop.tick(); } finally { await loop.stop(); }
      expect(reports).toEqual([]);
    });
    expect(f.launches).toEqual([destination]);
  });

  it.each([false, true])("restarts the supervisor with a pending arrival (stopped=%s)", async stopped => {
    const f = await contextRelocateFixture({ stopped });
    f.faultAtCommit("after");
    const result = await f.relocate();
    const epoch = stopped ? 4 : 3;
    expect(result).toMatchObject({ ok: false, home: { machineId: destination, epoch, state: stopped ? "stopped" : "running" } });
    if (result.ok || !result.home || result.home.state === "moving") throw new Error("Expected a settled arrival");
    expect(await f.runtime.adapters.ports.publishHome(result.home, destination)).toMatchObject({ ok: true });
    expect(arrivalNotes(f.boxTranscript)).toEqual([]);
    expect(f.launches).toEqual([]);
    await f.onBox(async () => {
      const loop = createHomeSupervisor(f.target.adapters.supervisor, () => {});
      try { await loop.tick(); } finally { await loop.stop(); }
    });
    expect(arrivalNotes(f.boxTranscript)).toMatchObject([{ details: { sessionId: movedSession, epoch } }]);
    expect(f.launches).toEqual(stopped ? [] : [destination]);
    const transcript = readFileSync(f.boxTranscript);
    expect(await f.relocate()).toMatchObject({ ok: true, value: { home: result.home } });
    expect(readFileSync(f.boxTranscript)).toEqual(transcript);
  });

  it("local running home starts one missing session", async () => {
    const f = fixture(); const loop = createHomeSupervisor(f.ports);
    await loop.tick(); expect(f.effects).toEqual(["activate:1", "start:1"]);
    f.setOwner({ kind: "live", pid: 42, terminal: "core:term" });
    await loop.tick(); f.setEntries([{ sessionId: id, home: running(3), placement }]); await loop.tick();
    expect(f.effects).toEqual(["activate:1", "start:1", "activate:1", "activate:3"]);
    f.setOwner({ kind: "free" });
    const denied: (RelocateHome | null)[] = [null, { ...running(), machineId: foreign }, { ...running(), state: "stopped" }, { ...running(), state: "moving", moveId: "v0-move" as never, destination: local }];
    for (const home of denied) { f.setEntries([{ sessionId: id, home, placement }]); await loop.tick(); }
    expect(f.ports.start).toHaveBeenCalledTimes(1);
  });
  it("routes stopped homes separately from other non-running entries", async () => {
    const f = fixture(); const loop = createHomeSupervisor(f.ports);
    f.setOwner({ kind: "live", pid: 42, terminal: null }); await loop.tick();
    const stopped = { ...running(2), state: "stopped" as const };
    const moving = { ...running(), state: "moving" as const, moveId: "v0-move" as never, destination: foreign };
    for (const home of [null, { ...running(), machineId: foreign }, stopped, moving, { ...moving, machineId: foreign, destination: local }]) {
      f.setEntries([{ sessionId: id, home, placement }]); await loop.tick();
    }
    f.setEntries([]); await loop.tick();
    expect(vi.mocked(f.ports.stop).mock.calls).toEqual([[id], [id]]);
    expect(f.ports.stopStopped).toHaveBeenCalledExactlyOnceWith(stopped);
    expect(f.ports.start).not.toHaveBeenCalled();
    expect(f.effects.every(effect => !effect.includes("ordinary-session"))).toBe(true);
  });
  it.each([true, false])("crashed pi restarts within one minute while hub is offline (sync enabled=%s)", async (enabled) => {
    vi.useFakeTimers(); const f = fixture();
    // Replication configuration is not a permission to run; only the local home is.
    Object.assign(f.ports, { enabled, hub: vi.fn(() => { throw new Error("offline"); }), intercom: vi.fn(), preflight: vi.fn(), intent: vi.fn(), reservation: vi.fn(), power: vi.fn() });
    f.setOwner({ kind: "live", pid: 42, terminal: null }); const loop = createHomeSupervisor(f.ports); loop.start();
    await vi.advanceTimersByTimeAsync(0); f.setOwner({ kind: "free" });
    await vi.advanceTimersByTimeAsync(10_000); expect(f.ports.start).toHaveBeenCalledTimes(1);
    for (const name of ["hub", "intercom", "preflight", "intent", "reservation", "power"]) expect((f.ports as unknown as Record<string, unknown>)[name]).not.toHaveBeenCalled();
    await loop.stop();
  });
  it("unknown owner never starts", async () => {
    const f = fixture(); f.setOwner({ kind: "unknown" }); const loop = createHomeSupervisor(f.ports);
    await loop.tick(); expect(f.ports.start).not.toHaveBeenCalled(); expect(f.ports.report).toHaveBeenCalledTimes(1);
    vi.mocked(f.ports.entries).mockRejectedValueOnce(new Error("db offline")); await loop.tick();
    expect(f.ports.stop).not.toHaveBeenCalled(); expect(f.ports.owner).toHaveBeenCalledTimes(1);
    expect(f.ports.report).toHaveBeenLastCalledWith(null, expect.objectContaining({ code: "home-unavailable" }));
  });
  it("logs an actionable refusal once for repeated supervisor failures", async () => {
    const f = fixture(); f.setOwner({kind:"unknown"});
    const output: string[] = [];
    const loop = createHomeSupervisor(f.ports, line => output.push(line));
    await loop.tick(); await loop.tick();
    expect(output).toHaveLength(1);
    expect(output[0]).toContain("session-a");
    expect(output[0]).toContain("start-pending");
    expect(output[0]).toContain("Check the local session owner before trying again.");
  });
  it("reports a pending Stop as pending", async () => {
    const f = fixture();
    const home = { ...running(2), state: "stopped" as const };
    f.setEntries([{ sessionId: id, home, placement }]);
    vi.mocked(f.ports.stopStopped).mockResolvedValueOnce({ sessionId: id, machineId: local, home, bootId: "boot",
      observedAt: 1, evidence: { kind: "pending", reason: "Waiting for exit.", blockers: [] } });
    await createHomeSupervisor(f.ports, () => {}).tick();
    expect(f.ports.report).toHaveBeenCalledExactlyOnceWith(id, {
      code: "stop-pending", message: "Waiting for exit.", nextStep: "Check the Stop status on the Mac before starting this session.",
    });
  });
  it.each(["stopped", "displaced"] as const)("clears a saved refusal after confirming a %s session", async kind => {
    const f = fixture(), saved = new Map();
    f.ports.report = (sessionId, refusal) => { saved.set(sessionId, refusal); };
    f.ports.clearRefusal = sessionId => { saved.delete(sessionId); };
    const home = { ...running(2), state: "stopped" as const };
    if (kind === "stopped") {
      f.setEntries([{ sessionId: id, home, placement }]);
      vi.mocked(f.ports.stopStopped).mockResolvedValueOnce({ sessionId: id, machineId: local, home, bootId: "boot",
        observedAt: 1, evidence: { kind: "pending", reason: "Waiting for exit.", blockers: [] } });
    } else {
      f.setEntries([{ sessionId: id, home: { ...running(2), machineId: foreign }, placement }]);
      vi.mocked(f.ports.stop).mockRejectedValueOnce(new Error("check failed"));
    }
    const supervisor = createHomeSupervisor(f.ports, () => {});
    await supervisor.tick();
    expect(saved.has(id)).toBe(true);
    await supervisor.tick();
    expect(saved.has(id)).toBe(false);
  });
  it.each(["notice", "registration gap", "busy sweep"])("enforces a committed stop before the next poll: %s", async scenario => {
    const machine = "11111111-1111-4111-8111-111111111111";
    const catalog = createReplica("global", machine);
    const file = catalog.db.raw.name;
    const writer = openDb(file, { fileMustExist: true, checkpointOnClose: false });
    const homes = createHomeStore({ db: writer, localMachineId: machine, hubMachineId: machine });
    const before = await homes.initialize(id, machine);
    const home = { ...before, state: "stopped" as const, epoch: before.epoch + 1 };
    const f = fixture(), close = vi.fn();
    const ports = { ...f.ports, machineId: machine, catalog: catalog.db };
    let notify = (_event: string, _name: string) => {};
    const watch = vi.spyOn(nodeFs, "watch").mockImplementation(((_dir: string, _options: unknown, listener: typeof notify) => {
      notify = listener;
      return Object.assign(new EventEmitter(), { close });
    }) as unknown as typeof nodeFs.watch);
    syncBuiltinESMExports();
    vi.useFakeTimers();
    const loop = createHomeSupervisor(ports);
    let release!: () => void;
    const blocked = new Promise<void>(done => { release = done; });
    try {
      if (scenario === "busy sweep") vi.mocked(ports.entries).mockImplementationOnce(async () => { await blocked; return []; });
      f.setEntries([]);
      loop.start();
      if (scenario !== "registration gap") await vi.advanceTimersByTimeAsync(0);
      expect(await homes.compareAndSwap(before, home)).toMatchObject({ kind: "applied" });
      f.setEntries([{ sessionId: id, home, placement: null }, { sessionId: "other" as SessionId, home: running(), placement }]);
      if (scenario !== "registration gap") notify("change", `${basename(file)}-wal`);
      await vi.advanceTimersByTimeAsync(0);
      if (scenario === "busy sweep") expect(ports.stopStopped).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(ports.stopStopped).toHaveBeenCalledExactlyOnceWith(home);
      expect(watch.mock.calls.map(([dir]) => dir)).toEqual([dirname(file)]);
      // Proof writes and unrelated catalog activity must not start a feedback loop.
      await homes.initialize("another-session" as SessionId, machine);
      notify("change", basename(file));
      await vi.advanceTimersByTimeAsync(0);
      expect(ports.stopStopped).toHaveBeenCalledTimes(1);
      expect(ports.start).not.toHaveBeenCalled();
      await loop.stop();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      release();
      await loop.stop();
      watch.mockRestore(); syncBuiltinESMExports(); writer.close(); catalog.close();
    }
  });
  it("ticks serialize and stop drains", async () => {
    vi.useFakeTimers(); const f = fixture(); let release!: () => void;
    vi.mocked(f.ports.start).mockImplementationOnce(async () => { await new Promise<void>(r => { release = r; }); return { ok: true as const, value: { terminal: "term" } }; });
    const loop = createHomeSupervisor(f.ports); const first = loop.tick();
    await vi.waitFor(() => expect(f.ports.start).toHaveBeenCalledTimes(1));
    const second = loop.tick(); let drained = false; const stopping = loop.stop().then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false); expect(f.ports.start).toHaveBeenCalledTimes(1);
    release(); await Promise.all([first, second, stopping]); expect(drained).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000); expect(f.ports.start).toHaveBeenCalledTimes(1);
  });
  it("one session failure does not prevent another eligible session", async () => {
    const f = fixture(); const other = "session-b" as SessionId;
    f.setEntries([{ sessionId: id, home: running(), placement }, { sessionId: other, home: { ...running(), sessionId: other }, placement: { ...placement, sessionId: other } }]);
    vi.mocked(f.ports.activate).mockRejectedValueOnce(new Error("failed"));
    await createHomeSupervisor(f.ports).tick();
    expect(f.ports.report).toHaveBeenCalledTimes(1); expect(f.ports.start).toHaveBeenCalledWith({ ...running(), sessionId: other }, { ...placement, sessionId: other });
  });
});
