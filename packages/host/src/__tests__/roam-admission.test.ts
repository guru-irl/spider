import { installCompactionDelivery } from "../compaction/delivery";
import { rollbackMoveId } from "@spider/roam/move-recovery";
import { afterEach, expect, it, vi } from "vitest";
import { createHostSessionFixture } from './fixtures/pi-events';
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Home, SessionState } from "@spider/db-core/roam/types";
import { AdmissionClosedError, protectAdmissionApi, registerAdmission, type AdmissionPorts } from "../roam/admission";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendRunEvent } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { RunStore } from "../../../subagents/src/run-store";
import { adoptReloadedChildren } from "../../../subagents/src/actions/run";
import { registerShared, releaseShared } from "../../../subagents/src/child-registry";
import { teardownAll } from "../../../subagents/src/coordinators";

const sessionId = "session-1";
const local = "origin.invalid";
const home: Home = { sessionId, machineId: local, epoch: 3, moveId: null, updatedAt: 1 };
const active: SessionState = { sessionId, epoch: 3, state: "active", moveId: null, freezeSeq: null };
type Snapshot = Awaited<ReturnType<AdmissionPorts["load"]>>;
const snapshot = (changes: Partial<Snapshot> = {}): Snapshot => ({
  home, states: [active], origin: local, participating: true, captureSafe: true,
  unfinishedFreeze: false, initialConflict: false, ...changes,
});

const gates: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const gate of gates.splice(0)) await gate.close(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fixture(initial = snapshot(), id = sessionId) {
  const messages: string[] = [], warnings: string[] = [], warningKeys = new Set<string>();
  const calls = { admission: 0, lock: 0, local: 0, released: 0 };
  let current = initial, known = initial.participating, readError: Error | undefined;
  let identityError: Error | undefined, lockError: Error | undefined;
  const ports: AdmissionPorts = {
    expectedEpoch: null,
    async localMachine() { calls.local++; if (identityError) throw identityError; return local; },
    knownParticipant: () => known,
    warnOnce(id, reason) { if (!warningKeys.has(id)) { warningKeys.add(id); warnings.push(reason); } },
    async load() { calls.admission++; if (readError) throw readError; if (current.participating) known = true; return current; },
    async lock() { calls.lock++; if (lockError) throw lockError; return async () => { calls.released++; }; },
  };
  const host = createHostSessionFixture({ cwd: "/fixture", sessionId: id, sessionFile: "/fixture/session.jsonl",
    notify: message => messages.push(message), abort: vi.fn() });
  const handlers = host.hooks, ctx = host.ctx;
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports); gates.push(gate);
  async function emit(name: string, event: object = {}) {
    let result: unknown;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  }
  return { gate, ports, calls, ctx, messages, warnings, emit, handlers, pi: host.pi,
    setSnapshot(value: Snapshot) { current = value; },
    failRead(error: Error, alreadyKnown: boolean) { readError = error; known = alreadyKnown; },
    failIdentity(error: Error) { identityError = error; },
    failLock(error: Error) { lockError = error; },
  };
}

it.each(["stopped-local", "stopped-foreign", "moving", "unavailable"] as const)("v0 admission guidance for %s does not bypass home checks", async kind => {
  const f = fixture();
  const row = { sessionId: sessionId as never, machineId: kind === "stopped-foreign" ? "other.invalid" : local,
    epoch: 3, moveId: null, updatedAt: 1, state: "stopped" as const, destination: null };
  f.ports.v0Lookup = async () => kind === "unavailable" ? { kind: "unavailable" } : { kind: "managed", home: kind === "moving" ? { ...row, state: "moving", moveId: "v0-11111111-1111-4111-8111-111111111111" as never, destination: "other.invalid" } : row };
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("blocked");
  const detail = f.gate.inspect().blockers[0].detail;
  if (kind === "stopped-local") expect(detail).toContain("spider roam start session-1");
  else expect(detail).not.toContain("spider roam start");
});

it("retries a transient home lookup before deciding whether work is allowed", async () => {
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }));
  let calls = 0;
  f.ports.v0Lookup = async () => { if (++calls === 1) throw new Error("catalog busy"); return { kind: "unmanaged" }; };
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(await f.emit("input", { text: "continue" })).toBeUndefined();
  expect(calls).toBe(2);
});

it.each(["recovers", "stays busy"] as const)("rechecks a busy catalog within the readiness window when it %s", async outcome => {
  vi.useFakeTimers();
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }));
  let calls = 0;
  f.ports.v0Lookup = async () => ++calls > 2 && outcome === "recovers"
    ? { kind: "unmanaged" } : { kind: "unavailable", retryable: true };
  const starting = f.emit("session_start");
  const input = f.emit("input", { text: "continue" });
  await vi.advanceTimersByTimeAsync(outcome === "recovers" ? 1_000 : 30_000);
  await starting;
  expect(await input).toEqual(outcome === "recovers" ? undefined : { action: "handled" });
  expect(f.gate.inspect().kind).toBe(outcome === "recovers" ? "ordinary" : "blocked");
  expect(calls).toBeGreaterThan(2);
});

it("does not retry away-home evidence into ordinary admission", async () => {
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }));
  let calls = 0;
  f.ports.v0Lookup = async () => { calls++; return { kind: "unavailable", awayMachine: "away.invalid" }; };
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("blocked");
  expect(f.gate.inspect().blockers[0].detail).toContain("away.invalid");
  expect(calls).toBe(1);
});

it("a never-homed session starts normally with one warning when move setup fails", async () => {
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }));
  f.ports.lockUntracked = () => true;
  f.failLock(new Error("herdr-config-unavailable"));
  await expect(f.emit("session_start", { reason: "startup" })).resolves.toBeUndefined();
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(await f.emit("input", { text: "continue" })).toBeUndefined();
  expect(f.warnings).toHaveLength(1);
  expect(f.warnings[0]).toMatch(/move|moving/i);
  await f.emit("session_start", { reason: "reload" });
  expect(f.warnings).toHaveLength(1);
});

it("a homeless session continues with one warning when participant preparation fails", async () => {
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }));
  f.ports.prepare = async () => { throw new Error("move-setup-failed"); };
  await f.emit("session_start", { reason: "startup" });
  expect(f.calls.admission).toBe(1);
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(await f.emit("input", { text: "continue" })).toBeUndefined();
  expect(f.warnings).toHaveLength(1);
  await f.emit("session_start", { reason: "reload" });
  expect(f.warnings).toHaveLength(1);
});

it.each(["prepare", "bindings"] as const)("keeps a verified home usable when %s fails, but refuses moves", async stage => {
  const f = fixture();
  if (stage === "prepare") f.ports.prepare = async () => { throw new Error("participant-pi-unavailable"); };
  else f.ports.activate = async () => { throw new Error("participant-pi-unavailable"); };
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(f.calls.lock).toBe(1);
  expect(await f.emit("input", { text: "continue" })).toBeUndefined();
  expect(f.warnings).toHaveLength(1);
  await expect(f.gate.freeze("move-a", 3)).rejects.toThrow();
});

it("does not admit an away home when preparation fails", async () => {
  const f = fixture(snapshot({ home: { ...home, machineId: "away.invalid" } }));
  f.ports.prepare = async () => { throw new Error("participant-pi-unavailable"); };
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("blocked");
  expect(f.calls.lock).toBe(0);
  expect(f.messages).toContain(f.gate.inspect().blockers[0].detail);
});

it("a known participant still blocks when its move setup fails", async () => {
  const f = fixture();
  f.failLock(new Error("herdr-config-unavailable"));
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("blocked");
  expect(await f.emit("input", { text: "continue" })).toEqual({ action: "handled" });
  expect(f.warnings).toEqual([]);
});

it.each(["untracked", "read-error", "missing-id"] as const)("an exact handoff cannot fall back to ordinary admission: %s", async mode => {
  vi.stubEnv("SPIDER_HERDR_HANDOFF_FILE", "/fixture/handoff.json");
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }), mode === "missing-id" ? "" : sessionId);
  if (mode === "read-error") f.failRead(new Error("unavailable"), false);
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("blocked");
  expect(await f.emit("input", { text: "continue" })).toEqual({ action: "handled" });
  expect(f.calls.lock).toBe(0);
});

it("an inherited subagent flag cannot bypass exact handoff admission", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  vi.stubEnv("SPIDER_HERDR_HANDOFF_FILE", "/fixture/handoff.json");
  const f = fixture();
  await f.emit("session_start", { reason: "startup" });
  expect(f.calls.lock).toBe(1);
  expect(f.gate.inspect().kind).toBe("ordinary");
});

it("admission finishes before first session upsert", async () => {
  const f = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  const startupCalls: string[] = [];
  const load = f.ports.load;
  f.ports.load = async id => { startupCalls.push("admission"); return load(id); };
  await f.emit("session_start", { reason: "resume" });
  if (f.gate.inspect().kind === "ordinary") startupCalls.push("session-upsert");
  expect(startupCalls).toEqual(["admission"]);
  expect(f.gate.inspect().kind).toBe("blocked");
});

it("independent sessions in one process keep separate admission gates", async () => {
  const blocked = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await blocked.emit("session_start", { reason: "resume" });
  const allowed = fixture(snapshot({ home: null, states: [], origin: null, participating: false }), "ordinary-session");
  await allowed.emit("session_start", { reason: "resume" });
  expect(await blocked.emit("input", { text: "continue" })).toEqual({ action: "handled" });
  expect(await allowed.emit("input", { text: "continue" })).toBeUndefined();
  const blockedSend = vi.fn(), allowedSend = vi.fn();
  const blockedApi = protectAdmissionApi({ sendMessage: blockedSend } as unknown as ExtensionAPI, blocked.gate);
  const allowedApi = protectAdmissionApi({ sendMessage: allowedSend } as unknown as ExtensionAPI, allowed.gate);
  expect(() => blockedApi.sendMessage({ customType: "fixture", content: "blocked", display: true })).toThrow(AdmissionClosedError);
  allowedApi.sendMessage({ customType: "fixture", content: "allowed", display: true });
  expect(blockedSend).not.toHaveBeenCalled();
  expect(allowedSend).toHaveBeenCalledOnce();
  await blocked.gate.close();
  expect(await allowed.emit("input", { text: "continue" })).toBeUndefined();
});

it("redelivers a supervised completion exactly once after a closed gate reopens", async () => {
  const f = fixture(snapshot());
  const machine = "11111111-1111-4111-8111-111111111111";
  const worktree = createReplica("worktree", machine), global = createReplica("global", machine);
  const id = "closed-gate-run", directory = join(worktree.root, "supervisor");
  mkdirSync(directory);
  worktree.db.prepare("INSERT INTO runs(id,session_id,agent,status,child_mode) VALUES (?, ?, 'worker', 'running', 'rpc')").run(id, sessionId);
  appendRunEvent(worktree.db, { runId: id, sessionId, ts: Date.now(), type: "child_supervisor", payload: { version: 1, directory } });
  global.db.prepare("INSERT INTO run_routes(run_id,session_id,db_path) VALUES (?,?,?)").run(id, sessionId, worktree.db.raw.name);
  const delivered: any[] = [];
  let signal!: () => void;
  const completion = new Promise<void>(resolve => { signal = resolve; });
  const pi = protectAdmissionApi({ sendMessage: (message: any) => { delivered.push(message); signal(); } } as unknown as ExtensionAPI, f.gate);
  const ctx = { db: worktree.db, globalDb: global.db, sessionId, cwd: worktree.root, runDbPath: worktree.db.raw.name, pi };
  try {
    await f.emit("session_start", { reason: "resume" });
    let exit!: (value: { exitCode: number; result: string }) => void;
    const outcome = new Promise<{ exitCode: number; result: string }>(resolve => { exit = resolve; });
    const handle = { durable: true, wait: () => outcome, kill() {}, detach() {} };
    const entry = registerShared({ runId: id, sessionId, dbPath: worktree.db.raw.name, mode: "rpc", handle, survivable: true });
    entry.state = "independent";
    expect(adoptReloadedChildren(ctx)).toEqual({ adopted: [id], refused: [] });
    await f.gate.close();
    writeFileSync(join(directory, "exit.json"), JSON.stringify({ exitCode: 0, result: "durable result" }));
    exit({ exitCode: 0, result: "durable result" });
    await Promise.resolve();
    expect(new RunStore(worktree.db).get(id)?.status).toBe("done");
    expect(delivered).toEqual([]);
    expect(worktree.db.prepare("SELECT count(*) AS n FROM run_events WHERE run_id=? AND type='completion_delivered'").get(id)).toEqual({ n: 0 });
    expect(global.db.prepare("SELECT run_id FROM run_routes WHERE run_id=?").get(id)).toEqual({ run_id: id });
    f.setSnapshot(snapshot());
    await f.emit("session_start", { reason: "resume" });
    expect(f.gate.inspect().kind).toBe("ordinary");
    expect(adoptReloadedChildren(ctx)).toEqual({ adopted: [id], refused: [] });
    await completion;
    expect(delivered).toHaveLength(1);
    expect(delivered[0].content).toContain("durable result");
    expect(worktree.db.prepare("SELECT count(*) AS n FROM run_events WHERE run_id=? AND type='completion_delivered'").get(id)).toEqual({ n: 1 });
    expect(global.db.prepare("SELECT run_id FROM run_routes WHERE run_id=?").get(id)).toBeUndefined();
    adoptReloadedChildren(ctx);
    expect(delivered).toHaveLength(1);
  } finally { teardownAll(); releaseShared(id); worktree.close(); global.close(); }
});

it.each(["resume", "reload"])("%s reports pending while ownership is loading without admitting work", async reason => {
  const ordinary = snapshot({ home: null, states: [], origin: null, participating: false });
  const f = fixture(ordinary);
  let finish!: (value: Snapshot) => void, entered!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  f.ports.load = () => new Promise(resolve => { finish = resolve; entered(); });
  const starting = f.emit("session_start", { reason });
  await loading;
  const during = f.gate.inspect().kind;
  const input = f.emit("input", { text: "continue" });
  finish(ordinary);
  await starting;
  expect(during).toBe("pending");
  expect(await input).toBeUndefined();
  expect(f.messages).toEqual([]);
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(f.calls.lock).toBe(0);
});

it.each(["before_agent_start", "turn_start"] as const)("%s waits for startup admission before deciding", async event => {
  const f = fixture();
  let finish!: (value: Snapshot) => void, entered!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  f.ports.load = () => new Promise(resolve => { finish = resolve; entered(); });
  const starting = f.emit("session_start", { reason: "startup" });
  await loading;
  let settled = false;
  const turn = f.emit(event).then(() => { settled = true; });
  await Promise.resolve();
  const settledEarly = settled, abortedEarly = vi.mocked(f.ctx.abort).mock.calls.length;
  finish(snapshot());
  await Promise.all([starting, turn]);
  expect(settledEarly).toBe(false);
  expect(abortedEarly).toBe(0);
  expect(f.ctx.abort).not.toHaveBeenCalled();
});

it.each(["before_agent_start", "turn_start"] as const)("%s reports and aborts after an away home is confirmed", async event => {
  const f = fixture();
  let finish!: (value: Snapshot) => void, entered!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  f.ports.load = () => new Promise(resolve => { finish = resolve; entered(); });
  const starting = f.emit("session_start", { reason: "startup" });
  await loading;
  const turn = f.emit(event);
  finish(snapshot({ home: { ...home, machineId: "away.invalid" } }));
  await Promise.all([starting, turn]);
  expect(f.ctx.abort).toHaveBeenCalledOnce();
  expect(f.messages).toContain(f.gate.inspect().blockers[0].detail);
});

it.each(["input", "before_agent_start"] as const)("%s reports a startup admission timeout", async event => {
  vi.useFakeTimers();
  const f = fixture();
  let finish!: (value: Snapshot) => void, entered!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  f.ports.load = () => new Promise(resolve => { finish = resolve; entered(); });
  const starting = f.emit("session_start", { reason: "startup" });
  await loading;
  const processing = f.emit(event);
  await vi.advanceTimersByTimeAsync(30_000);
  const result = await processing;
  finish(snapshot());
  await starting;
  if (event === "input") expect(result).toEqual({ action: "handled" });
  else expect(f.ctx.abort).toHaveBeenCalledOnce();
  expect(f.messages.some(message => /admission.*still|still.*admission/i.test(message))).toBe(true);
});

it("discovery blocks ordinary work until the owning gate is verified", async () => {
  const f = fixture();
  let finish!: (value: Snapshot) => void;
  f.ports.load = () => new Promise(resolve => { finish = resolve; });
  const starting = f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("pending");
  expect(await f.emit("tool_call")).toMatchObject({ block: true });
  finish(snapshot());
  await starting;
  expect(f.gate.inspect().kind).toBe("ordinary");
});

it("only the admitted lock holder can freeze, and the same freeze is idempotent", async () => {
  const blocked = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await blocked.emit("session_start", { reason: "resume" });
  await expect(blocked.gate.freeze("move-1", 3)).rejects.toThrow();
  expect(blocked.gate.inspect().kind).toBe("blocked");
  const owner = fixture();
  await owner.emit("session_start", { reason: "resume" });
  await owner.gate.freeze("move-1", 3);
  await expect(owner.gate.freeze("move-1", 3)).resolves.toBeUndefined();
  expect(owner.gate.inspect().kind).toBe("control-only");
});

it("waiting for admission follows a superseding reload", async () => {
  const ordinary = snapshot({ home: null, states: [], origin: null, participating: false });
  const f = fixture(ordinary);
  let firstFinish!: (value: Snapshot) => void, secondFinish!: (value: Snapshot) => void;
  let firstEntered!: () => void, secondEntered!: () => void, calls = 0;
  const firstLoading = new Promise<void>(resolve => { firstEntered = resolve; });
  const secondLoading = new Promise<void>(resolve => { secondEntered = resolve; });
  f.ports.load = () => new Promise(resolve => {
    calls++;
    if (calls === 1) { firstFinish = resolve; firstEntered(); }
    else { secondFinish = resolve; secondEntered(); }
  });
  const first = f.emit("session_start", { reason: "resume" });
  await firstLoading;
  let settled = false;
  const waiting = f.gate.whenSettled().then(value => { settled = true; return value; });
  const second = f.emit("session_start", { reason: "reload" });
  firstFinish(ordinary);
  await secondLoading;
  await Promise.resolve();
  const settledDuringReload = settled;
  secondFinish(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await Promise.all([first, second]);
  const result = await waiting;
  expect(settledDuringReload).toBe(false);
  expect(result.kind).toBe("blocked");
  expect(result.home?.machineId).toBe("destination.invalid");
});

it("a superseded pending claim releases before its replacement claims", async () => {
  const f = fixture(), order: string[] = [];
  let finishClaim!: () => void, entered!: () => void, claims = 0;
  const claiming = new Promise<void>(resolve => { entered = resolve; });
  f.ports.lock = async () => {
    order.push("claim"); claims++;
    if (claims > 1) return async () => {};
    return new Promise<() => Promise<void>>(resolve => {
      finishClaim = () => resolve(async () => { order.push("release"); }); entered();
    });
  };
  const stale = f.emit("session_start", { reason: "resume" });
  await claiming;
  const replacement = f.emit("session_start", { reason: "resume" });
  try {
    await Promise.resolve(); await Promise.resolve();
    expect(order).toEqual(["claim"]);
  } finally { finishClaim(); await Promise.all([stale, replacement]); }
  expect(order).toEqual(["claim", "release", "claim"]);
  expect(f.gate.inspect().kind).toBe("ordinary");
});

it("close waits for a pending claim to be released", async () => {
  const f = fixture(), release = vi.fn(async () => {});
  let finishClaim!: () => void, entered!: () => void;
  const claiming = new Promise<void>(resolve => { entered = resolve; });
  f.ports.lock = () => new Promise<() => Promise<void>>(resolve => {
    finishClaim = () => resolve(release); entered();
  });
  const starting = f.emit("session_start", { reason: "resume" });
  await claiming;
  let closed = false;
  const closing = f.gate.close().then(() => { closed = true; });
  try {
    await Promise.resolve(); await Promise.resolve();
    expect(closed).toBe(false);
    expect(f.gate.inspect().kind).toBe("blocked");
  } finally { finishClaim(); await Promise.all([starting, closing]); }
  expect(release).toHaveBeenCalledOnce();
  expect(f.gate.inspect().kind).toBe("blocked");
});

it("a replacement waits for the previous ownership release before claiming", async () => {
  const f = fixture();
  let finishRelease!: () => void, entered!: () => void, claims = 0;
  const releasing = new Promise<void>(resolve => { entered = resolve; });
  f.ports.lock = async () => {
    claims++;
    if (claims > 1) return async () => {};
    return () => new Promise<void>(resolve => { finishRelease = resolve; entered(); });
  };
  await f.emit("session_start", { reason: "resume" });
  f.ctx.sessionManager.getSessionFile = () => "/fixture/replacement.jsonl";
  const stale = f.emit("session_start", { reason: "resume" });
  await releasing;
  const replacement = f.emit("session_start", { reason: "resume" });
  try {
    await Promise.resolve(); await Promise.resolve();
    expect(claims).toBe(1);
    expect(f.gate.inspect().kind).toBe("pending");
  } finally { finishRelease(); await Promise.all([stale, replacement]); }
  expect(claims).toBe(2);
  expect(f.gate.inspect().kind).toBe("ordinary");
});

it("a failed superseded release is retried before replacement", async () => {
  const f = fixture();
  let rejectRelease!: (error: Error) => void, entered!: () => void, claims = 0, releases = 0;
  const releasing = new Promise<void>(resolve => { entered = resolve; });
  f.ports.lock = async () => {
    claims++;
    if (claims > 1) return async () => {};
    return () => {
      releases++;
      return releases === 1 ? new Promise<void>((_resolve, reject) => { rejectRelease = reject; entered(); }) : Promise.resolve();
    };
  };
  await f.emit("session_start", { reason: "resume" });
  f.ctx.sessionManager.getSessionFile = () => "/fixture/replacement.jsonl";
  const stale = f.emit("session_start", { reason: "resume" });
  await releasing;
  f.ctx.sessionManager.getSessionFile = () => "/fixture/session.jsonl";
  const replacement = f.emit("session_start", { reason: "resume" });
  await Promise.resolve(); await Promise.resolve();
  rejectRelease(new Error("old release failed"));
  await Promise.all([stale, replacement]);
  expect(releases).toBe(2);
  expect(claims).toBe(2);
  expect(f.gate.inspect().kind).toBe("ordinary");
});

it("child processes do not install top-level admission hooks or claim locks", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const f = fixture();
  await f.emit("session_start", { reason: "resume" });
  expect(f.calls.admission).toBe(0);
  expect(f.calls.lock).toBe(0);
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(f.handlers.has("cache_warming_decision")).toBe(false);
});

it("nonparticipating sessions keep existing startup without ID lock", async () => {
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }));
  await f.emit("session_start", { reason: "resume" });
  const nonparticipantIdLockCalls = f.calls.lock;
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(f.gate.inspect().kind === "ordinary").toBe(true);
  expect(nonparticipantIdLockCalls).toBe(0);
  expect(f.calls.local).toBe(0);
});

it("nonowner input is handled with a home message", async () => {
  const f = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await f.emit("session_start", { reason: "resume" });
  expect(await f.emit("input", { text: "continue", source: "interactive" })).toEqual({ action: "handled" });
  expect(f.messages.join(" ")).toContain("destination.invalid");
  expect(f.gate.inspect().kind === "ordinary").toBe(false);
});

it.each(["before_agent_start", "turn_start"])("nonowner %s aborts the agent", async event => {
  const f = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await f.emit("session_start", { reason: "resume" });
  await f.emit(event);
  expect(f.ctx.abort).toHaveBeenCalledOnce();
});

it.each(["session_before_compact", "session_before_tree", "session_before_fork"])("nonowner %s cancels transcript mutation", async event => {
  const f = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await f.emit("session_start", { reason: "resume" });
  expect(await f.emit(event)).toEqual({ cancel: true });
});

it("nonowner tool and shell calls return native blocks", async () => {
  const f = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await f.emit("session_start", { reason: "resume" });
  expect(await f.emit("tool_call", { toolName: "write", input: {} })).toMatchObject({ block: true });
  expect(await f.emit("user_bash", { command: "echo unsafe" })).toMatchObject({ result: { exitCode: 1, cancelled: false } });
});

it("nonowner shortcuts and direct subprocesses cannot start work", async () => {
  const f = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await f.emit("session_start", { reason: "resume" });
  let shortcut: ((ctx: unknown) => void) | undefined;
  const effect = vi.fn(), exec = vi.fn();
  const pi = { registerShortcut(_key: string, value: { handler: (ctx: unknown) => void }) { shortcut = value.handler; }, exec } as unknown as ExtensionAPI;
  const guarded = protectAdmissionApi(pi, f.gate);
  guarded.registerShortcut("ctrl+alt+k", { handler: effect });
  shortcut!(f.ctx);
  expect(effect).not.toHaveBeenCalled();
  await expect(guarded.exec("unused", [])).rejects.toThrow();
  expect(exec).not.toHaveBeenCalled();
});

it("nonowner cache warming stops", async () => {
  const f = fixture(snapshot({ home: { ...home, machineId: "destination.invalid" } }));
  await f.emit("session_start", { reason: "resume" });
  expect(await f.emit("cache_warming_decision", { action: "warm" })).toEqual({ action: "stop" });
});

it("all stores must be active", async () => {
  const f = fixture(snapshot({ states: [active, { ...active, state: "retired" }] }));
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("blocked");
  expect(f.gate.inspect().kind === "ordinary").toBe(false);
});

it("unfinished freeze blocks despite active rows", async () => {
  const f = fixture(snapshot({ unfinishedFreeze: true }));
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("control-only");
  expect(f.gate.inspect().kind === "ordinary").toBe(false);
});

it("restart holds ownership and recovers a journal-only partial freeze", async () => {
  const f = fixture(snapshot({ unfinishedFreeze: true, freezeRecovery: { moveId: "move-1", epoch: 3 } }));
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("control-only");
  expect(f.calls.lock).toBe(1);
  f.setSnapshot(snapshot());
  await f.gate.unfreeze("move-1", 3);
  expect(f.gate.inspect().kind).toBe("ordinary");
});

it("reload cannot clear frozen state", async () => {
  const f = fixture(snapshot({ states: [{ ...active, state: "frozen", moveId: "move-1" }] }));
  await f.emit("session_start", { reason: "reload" });
  expect(f.gate.inspect().kind).toBe("control-only");
  await f.emit("session_start", { reason: "reload" });
  expect(f.gate.inspect().kind).toBe("control-only");
  expect(f.gate.inspect().kind === "ordinary").toBe(false);
});

it("admission read failure on a nonparticipating session admits and logs once", async () => {
  const f = fixture(snapshot({ home: null, states: [], origin: null, participating: false }));
  f.failRead(new Error("SQLITE_BUSY after retries"), false);
  await f.emit("session_start", { reason: "resume" });
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(f.calls.lock).toBe(0);
  expect(f.calls.local).toBe(0);
  expect(f.warnings).toEqual(["Cannot verify this session's home. Retry or run /spider roam doctor for details."]);
});

it.each(["read", "identity", "lock"] as const)("known participant %s failure blocks plainly", async failure => {
  const f = fixture();
  if (failure === "read") f.failRead(new Error("SQLITE_BUSY after retries"), true);
  if (failure === "identity") f.failIdentity(new Error("machine.json missing"));
  if (failure === "lock") f.failLock(new Error("session ownership unavailable"));
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("blocked");
  await f.emit("input", { text: "work" });
  expect(f.messages.join(" ")).toContain("Cannot verify this session's home. Retry or run /spider roam doctor for details.");
  expect(f.gate.inspect().kind === "ordinary").toBe(false);
});

it("a previously observed participant cannot silently become ordinary when its rows disappear", async () => {
  const f = fixture();
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("ordinary");
  f.setSnapshot(snapshot({ home: null, states: [], origin: null, participating: false }));
  await f.emit("session_start", { reason: "reload" });
  expect(f.gate.inspect().kind).toBe("blocked");
  expect(f.gate.inspect().kind === "ordinary").toBe(false);
});

it("an active local home remains usable without the hub", async () => {
  const f = fixture();
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("ordinary");
  expect(f.calls.lock).toBe(1);
  expect(f.gate.inspect().kind === "ordinary").toBe(true);
});

it("an unassigned origin admits only its active local epoch-one copy", async () => {
  const f = fixture(snapshot({ home: null, states: [{ ...active, epoch: 1 }], origin: local }));
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("ordinary");
  f.setSnapshot(snapshot({ home: null, states: [{ ...active, epoch: 1 }], origin: "destination.invalid" }));
  await f.emit("session_start", { reason: "reload" });
  expect(f.gate.inspect().kind).toBe("blocked");
});

it("a conflicting initial home and incompatible epoch never admit", async () => {
  const f = fixture(snapshot({ initialConflict: true }));
  await f.emit("session_start", { reason: "resume" });
  expect(f.gate.inspect().kind).toBe("blocked");
  expect(f.gate.inspect().blockers[0]?.detail).toBe("This session has conflicting initial homes. Run /spider roam doctor for details.");
  f.setSnapshot(snapshot({ states: [{ ...active, epoch: 2 }] }));
  await f.emit("session_start", { reason: "reload" });
  expect(f.gate.inspect().kind).toBe("blocked");
  f.setSnapshot(snapshot({ captureSafe: false }));
  await f.emit("session_start", { reason: "reload" });
  expect(f.gate.inspect().kind).toBe("blocked");
});


it.each([false, true])('keeps a running session working throughout late readiness (failure %s)', async failure => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let version = 'uncaptured', enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), waiting = new Promise<void>(resolve => { finish = resolve; });
  Object.assign(f.ports, { captureVersion: () => version, ready: async () => {
    enter(); await waiting; if (failure) throw new Error('participant-launch-provenance-unavailable');
  } });
  await f.emit('session_start');
  f.setSnapshot(snapshot({ home: { ...home, epoch: 1 }, states: [{ ...active, epoch: 1 }] })); version = 'captured';
  const refreshing = f.gate.refreshInitialHome(); await entered;
  const during = f.gate.inspect(), tool = await f.emit('tool_call'), input = await f.emit('input');
  await f.emit('turn_start'); await f.emit('before_agent_start');
  finish(); await refreshing;
  expect(during).toEqual({ kind: 'ordinary', home: null, blockers: [] });
  expect(tool).toBeUndefined(); expect(input).toBeUndefined(); expect(f.ctx.abort).not.toHaveBeenCalled();
  expect(f.gate.inspect()).toMatchObject({ kind: 'ordinary', home: failure ? null : { ...home, epoch: 1 } });
  expect(await f.emit('tool_call')).toBeUndefined();
  if (failure) {
    expect(f.gate.inspect().blockers[0]?.detail).toContain('late-admission-readiness-failed');
    expect(f.warnings[0]).toContain('participant-launch-provenance-unavailable');
    expect(f.calls.released).toBe(1);
    await expect(f.gate.freeze('not-a-participant', 1)).rejects.toThrow();
  }
});

it('registers a new session after its first answer has written the transcript', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let written = false, prepared = 0, ready = 0;
  Object.assign(f.ports, { captureVersion: () => written ? 'written' : 'no-session-file',
    prepare: async () => {
      if (!written) return 'pending-file';
      prepared++; f.setSnapshot(snapshot({ home: null, states: [{ ...active, epoch: 1 }] })); },
    ready: async () => { ready++; } });
  await f.emit('session_start');
  expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
  await f.emit('agent_end');
  expect(ready).toBe(0);
  written = true;
  await f.emit('agent_end');
  await vi.waitFor(() => expect(ready).toBe(1));
  await f.gate.whenSettled(); await f.emit('agent_end'); await f.gate.whenSettled();
  expect({ prepared, ready }).toEqual({ prepared: 1, ready: 1 });
  expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
  expect(f.warnings).toEqual([]); expect(f.ctx.abort).not.toHaveBeenCalled();
});

it('keeps a new session working quietly if its folder cannot take part in moves', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let written = false, tries = 0;
  Object.assign(f.ports, { captureVersion: () => written ? 'written' : 'no-session-file',
    prepare: async () => { if (!written) return 'pending-file'; tries++; throw new Error('participant-store-mapping-failed'); } });
  await f.emit('session_start'); written = true; await f.emit('agent_end');
  await vi.waitFor(() => expect(f.gate.inspect().blockers[0]?.detail).toContain('participant-store-mapping-failed'));
  await f.emit('agent_end'); await f.gate.whenSettled();
  // The doctor can name the reason, and the next start warns about it.
  expect(f.gate.inspect().kind).toBe('ordinary'); expect(f.warnings).toEqual([]); expect(tries).toBe(1);
  expect(await f.emit('input')).toBeUndefined(); expect(await f.emit('tool_call')).toBeUndefined();
});

it('registers a new session on a later try after its home could not be read', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let written = false, readable = true, ready = 0;
  Object.assign(f.ports, { captureVersion: () => written ? 'written' : 'no-session-file',
    v0Lookup: async () => ({ kind: readable ? 'unmanaged' : 'unavailable' }),
    prepare: async () => { if (!written) return 'pending-file'; f.setSnapshot(snapshot({ home: null, states: [{ ...active, epoch: 1 }] })); },
    ready: async () => { ready++; } });
  await f.emit('session_start'); written = true; readable = false;
  await f.emit('agent_end'); await f.gate.whenSettled();
  expect(f.gate.inspect().kind).toBe('ordinary'); expect(ready).toBe(0);
  expect(await f.emit('input')).toBeUndefined(); expect(await f.emit('tool_call')).toBeUndefined();
  readable = true; await f.emit('agent_end');
  await vi.waitFor(() => expect(ready).toBe(1)); await f.gate.whenSettled();
  expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] }); expect(f.warnings).toEqual([]);
});

it('does not register a run without a terminal when it ends', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let written = false, tries = 0;
  Object.assign(f.ctx, { mode: 'print', hasUI: false });
  Object.assign(f.ports, { captureVersion: () => written ? 'written' : 'no-session-file',
    prepare: async () => { if (!written) return 'pending-file'; tries++; } });
  await f.emit('session_start'); written = true; await f.emit('agent_end'); await f.gate.whenSettled();
  expect(tries).toBe(0); expect(f.gate.inspect().kind).toBe('ordinary');
});

it.each([['quit', 'ready'], ['reload', 'ready'], ['quit', 'diagnostic'], ['SIGTERM', 'ready']])('records a new session as stopped only if it is closed while registering (%s during %s)', async (reason, during) => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let written = false, enter!: () => void, finish!: () => void; const order: string[] = [];
  const entered = new Promise<void>(resolve => { enter = resolve; }), waiting = new Promise<void>(resolve => { finish = resolve; });
  Object.assign(f.ports, { captureVersion: () => written ? 'written' : 'no-session-file',
    prepare: async () => { if (!written) return 'pending-file'; f.setSnapshot(snapshot({ home: null, states: [{ ...active, epoch: 1 }] })); },
    ready: async () => { if (during === 'ready') { enter(); await waiting; } order.push('running'); },
    setupDiagnostic: async () => { if (order.length && during === 'diagnostic') { enter(); await waiting; } }, stopped: async (id: string) => { order.push(`stopped ${id}`); } });
  const before = new Set(process.listeners('SIGTERM'));
  await f.emit('session_start'); written = true; await f.emit('agent_end'); await entered;
  const added = process.listeners('SIGTERM').filter(listener => !before.has(listener));
  expect(added).toHaveLength(1);
  // Pi starts the shutdown from its own signal listener and reports a quit.
  const ending = f.emit('session_shutdown', { reason: reason === 'SIGTERM' ? 'quit' : reason });
  if (reason === 'SIGTERM') added[0]('SIGTERM');
  await ending; finish(); await f.gate.close();
  expect(process.listeners('SIGTERM').every(listener => before.has(listener))).toBe(true);
  expect(order).toEqual(reason === 'quit' ? ['running', `stopped ${sessionId}`] : ['running']);
});

it.each([['on another machine', { awayMachine: 'away.invalid' }, 'away.invalid'], ['behind a fence that cannot be read', { fenceUnreadable: true }, 'away-home fence']] as const)(
  'stops a new session whose home turns out to be %s', async (_name, lookup, detail) => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let written = false;
  Object.assign(f.ports, { captureVersion: () => written ? 'written' : 'no-session-file', prepare: async () => written ? undefined : 'pending-file',
    v0Lookup: async () => written ? { kind: 'unavailable', ...lookup } : { kind: 'unmanaged' } });
  await f.emit('session_start'); written = true; await f.emit('agent_end');
  await vi.waitFor(() => expect(f.gate.inspect().kind).toBe('blocked'));
  expect(f.gate.inspect().blockers[0]?.detail).toContain(detail);
});

it('keeps a new session working if registering stops after some of its rows were prepared', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let written = false;
  Object.assign(f.ports, { captureVersion: () => written ? 'written' : 'no-session-file', prepare: async () => {
    if (!written) return 'pending-file';
    f.setSnapshot(snapshot({ home: null, states: [{ ...active, epoch: 1 }] })); throw new Error('participant-seed-failed'); } });
  await f.emit('session_start'); written = true; await f.emit('agent_end');
  await vi.waitFor(() => expect(f.gate.inspect().blockers[0]?.detail).toContain('participant-seed-failed'));
  expect(f.gate.inspect().kind).toBe('ordinary'); expect(f.warnings).toEqual([]);
  expect(await f.emit('input')).toBeUndefined(); expect(await f.emit('tool_call')).toBeUndefined();
  await expect(f.gate.freeze('move-1', 1)).rejects.toThrow();
});

it('late freeze recovery keeps the running session ordinary and releases provisional ownership', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let version = 'uncaptured', enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), waiting = new Promise<void>(resolve => { finish = resolve; });
  const lock = f.ports.lock;
  Object.assign(f.ports, { captureVersion: () => version, lock: async (id: string, file: string) => {
    enter(); await waiting; return lock(id, file);
  } });
  await f.emit('session_start');
  f.setSnapshot(snapshot({ unfinishedFreeze: true, freezeRecovery: { moveId: 'recovering-freeze', epoch: 3 } }));
  version = 'captured';
  const refreshing = f.gate.refreshInitialHome(); await entered;
  const during = f.gate.inspect(), tool = await f.emit('tool_call'), input = await f.emit('input');
  await f.emit('turn_start'); await f.emit('before_agent_start');
  finish(); await refreshing;
  expect(during).toEqual({ kind: 'ordinary', home: null, blockers: [] });
  expect(tool).toBeUndefined(); expect(input).toBeUndefined(); expect(f.ctx.abort).not.toHaveBeenCalled();
  expect(f.gate.inspect()).toMatchObject({ kind: 'ordinary', home: null });
  expect(f.warnings[0]).toContain('This session is frozen for a move');
  expect(f.calls.released).toBe(1);
  await expect(f.gate.freeze('recovering-freeze', 3)).rejects.toThrow();
});

it('keeps a running session outside participation after a failed late lookup', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let version = 'uncaptured'; f.ports.captureVersion = () => version;
  await f.emit('session_start'); version = 'captured'; f.failRead(new Error('lookup-unavailable'), false);
  await expect(f.gate.refreshInitialHome()).resolves.toMatchObject({ kind: 'ordinary', home: null });
  expect(f.gate.inspect().blockers[0]?.detail).toContain('late-admission-load-failed');
  expect(await f.emit('tool_call')).toBeUndefined();
  expect(f.calls.lock).toBe(0);
});

it.each(["prepare", "activate"] as const)("warns when %s fails during late admission", async stage => {
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let version = "uncaptured";
  f.ports.captureVersion = () => version;
  await f.emit("session_start");
  f.ports[stage] = async () => { throw new Error("participant-pi-unavailable"); };
  f.setSnapshot(snapshot({ home: null, states: [{ ...active, epoch: 1 }] }));
  version = "captured";
  await f.gate.refreshInitialHome();
  expect(await f.emit("input", { text: "continue" })).toBeUndefined();
  expect(f.warnings).toEqual([expect.stringContaining("participant-pi-unavailable")]);
  expect(f.gate.inspect()).toMatchObject({ kind: "ordinary", setupFailure: { causeCode: "participant-pi-unavailable" }, blockers: [{ detail: f.warnings[0] }] });
  await expect(f.gate.freeze("move-1", 1)).rejects.toThrow();
});

it('late-capture refresh never admits an ordinary subagent child', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '1');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let version = 'uncaptured';
  Object.assign(f.ports, { captureVersion: () => version });
  await f.emit('session_start');
  f.setSnapshot(snapshot({ home: { ...home, epoch: 1 }, states: [{ ...active, epoch: 1 }] }));
  version = 'captured';
  await f.gate.refreshInitialHome();
  expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
  expect(f.calls.admission).toBe(0); expect(f.calls.lock).toBe(0);
});

it('capture rediscovery cannot reopen a superseded activation', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let version = 'uncaptured';
  Object.assign(f.ports, { captureVersion: () => version });
  await f.emit('session_start');
  const captured = snapshot({ home: { ...home, epoch: 1 }, states: [{ ...active, epoch: 1 }] });
  let entered!: () => void, finish!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), complete = new Promise<void>(resolve => { finish = resolve; });
  const original = f.ports.load;
  f.ports.load = async id => { if (id === sessionId) { entered(); await complete; return captured; } return original(id); };
  version = 'captured';
  const refresh = f.gate.refreshInitialHome(); await waiting;
  Object.assign(f.ctx.sessionManager, { getSessionId: () => 'new-session', getSessionFile: () => '/fixture/new-session.jsonl' });
  f.setSnapshot(snapshot({ home: null, states: [], origin: null, participating: false }));
  await f.emit('session_start');
  const lookups = f.calls.admission;
  finish(); await refresh;
  expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
  expect(f.calls.admission).toBe(lookups);
  expect(f.calls.lock).toBe(0);
});

it('late-capture refresh cannot reopen a deliberately blocked handoff', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  vi.stubEnv('SPIDER_HERDR_HANDOFF_FILE', '/fixture/handoff.json');
  const f = fixture(snapshot({ home: null, states: [], participating: false }));
  let version = 'uncaptured';
  Object.assign(f.ports, { captureVersion: () => version });
  await f.emit('session_start');
  const before = f.gate.inspect(), lookups = f.calls.admission;
  f.setSnapshot(snapshot({ home: { ...home, epoch: 1 }, states: [{ ...active, epoch: 1 }] }));
  version = 'captured';
  await f.gate.refreshInitialHome();
  expect(f.gate.inspect()).toEqual(before); expect(before.kind).toBe('blocked');
  expect(f.calls.admission).toBe(lookups); expect(f.calls.lock).toBe(0);
});

it("formalizes a running origin's first home through ownership readiness without reacquiring its lock", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const initial = snapshot({ home: null, states: [{ ...active, epoch: 1 }] });
  const f = fixture(initial), ready = vi.fn(async () => {}); f.ports.ready = ready;
  await f.emit("session_start");
  const firstHome = { ...home, epoch: 1 };
  f.setSnapshot({ ...initial, home: firstHome });
  await f.gate.refreshInitialHome();
  expect(f.gate.inspect()).toEqual({ kind: "ordinary", home: firstHome, blockers: [] });
  expect(ready).toHaveBeenLastCalledWith(sessionId, "/fixture/session.jsonl", 1, firstHome);
  expect(f.calls.lock).toBe(1); expect(f.calls.released).toBe(0);
  await f.gate.freeze("move-after-formalization", 1);
  expect(f.gate.inspect().kind).toBe("control-only");
});

it.each(["different-machine", "higher-epoch", "already-homed", "frozen"] as const)("does not silently refresh ownership for %s", async mode => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const firstHome = { ...home, epoch: 1 };
  const initial = snapshot({ home: mode === "already-homed" ? firstHome : null, states: [{ ...active, epoch: 1 }] });
  const f = fixture(initial), ready = vi.fn(async () => {}); f.ports.ready = ready;
  await f.emit("session_start");
  if (mode === "frozen") await f.gate.freeze("in-progress-move", 1);
  const before = f.gate.inspect(); ready.mockClear();
  f.setSnapshot({ ...initial, home: { ...firstHome, machineId: mode === "different-machine" ? "other.invalid" : local,
    epoch: mode === "higher-epoch" || mode === "already-homed" ? 2 : 1 } });
  await f.gate.refreshInitialHome();
  expect(f.gate.inspect()).toEqual(before);
  expect(ready).not.toHaveBeenCalled();
});

it("a concurrent freeze wins over first-home readiness", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const initial = snapshot({ home: null, states: [{ ...active, epoch: 1 }] }), f = fixture(initial);
  await f.emit("session_start");
  let entered!: () => void, finish!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), complete = new Promise<void>(resolve => { finish = resolve; });
  f.ports.ready = async () => { entered(); await complete; };
  f.setSnapshot({ ...initial, home: { ...home, epoch: 1 } });
  const refreshing = f.gate.refreshInitialHome(); await waiting;
  const freezing = f.gate.freeze("concurrent-move", 1); finish();
  await Promise.all([refreshing, freezing]);
  expect(f.gate.inspect().kind).toBe("control-only");
  expect(f.gate.inspect().home).toBeNull();
});

it("rollback readmission opens only the held owner after e+2 membership advancement", async () => {
  const f = fixture(); await f.emit("session_start", { reason: "startup" });
  await f.gate.freeze("move-a", 3);
  const restored = { ...home, epoch: 5, moveId: rollbackMoveId("move-a"), updatedAt: 3 };
  f.setSnapshot(snapshot({ home: restored, states: [{ ...active, epoch: 5, moveId: restored.moveId }], unfinishedFreeze: true }));
  await f.gate.readmit!("move-a", home, restored);
  expect(f.gate.inspect()).toMatchObject({ kind: "ordinary", home: restored });
  expect(f.calls.lock).toBe(1); expect(f.calls.released).toBe(0);
  expect(await f.emit("input", { text: "continued" })).toBeUndefined();
});
it.each(["epoch", "home", "membership", "revoked", "missing-owner"])("rollback readmission refuses %s without unlocking or admission", async kind => {
  const f = fixture(); await f.emit("session_start", { reason: "startup" });
  await f.gate.freeze("move-a", 3);
  const restored = { ...home, epoch: 5, moveId: rollbackMoveId("move-a"), updatedAt: 3 };
  f.setSnapshot(snapshot({ home: restored, states: [{ ...active, epoch: 5, moveId: restored.moveId }], unfinishedFreeze: true,
    ...(kind === "home" ? { home: { ...restored, machineId: "foreign.invalid" } } : {}),
    ...(kind === "membership" ? { states: [active] } : {}), ...(kind === "revoked" ? { captureSafe: false } : {}) }));
  if (kind === "epoch") restored.epoch = 4;
  if (kind === "missing-owner") await f.gate.close();
  await expect(f.gate.readmit!("move-a", home, restored)).rejects.toThrow("Cannot verify this session's home.");
  expect(f.gate.inspect().kind).not.toBe("ordinary");
  expect(f.calls.lock).toBe(1);
});

it("a refused admission freeze never closes the ordinary session intake", async () => {
  const { freezeAdmissionAndIntake } = await import("../roam/admission");
  const f = fixture(); await f.emit("session_start", { reason: "startup" });
  let closes = 0;
  await expect(freezeAdmissionAndIntake(f.gate, "move-a", 99, async () => { closes++; return "closed"; })).rejects.toThrow();
  expect(closes).toBe(0);
  expect(f.gate.inspect().kind).toBe("ordinary");
});


it.each(["load", "ownership", "lock", "readiness"] as const)("names the initial admission %s failure without exposing arbitrary errors", async stage => {
  const f = fixture(), privateDetail = ["private", "diagnostic", "value"].join("-");
  if (stage === "load") f.failRead(new Error(privateDetail), true);
  else if (stage === "ownership") f.failIdentity(new Error(privateDetail));
  else if (stage === "lock") f.failLock(new Error(privateDetail));
  else f.ports.ready = async () => { throw new Error("participant-stopped"); };
  await f.emit("session_start", { reason: "startup" });
  expect(f.gate.inspect().kind).toBe("blocked");
  const detail = f.gate.inspect().blockers[0].detail;
  expect(detail).toContain(`admission-${stage}-failed`); expect(detail).not.toContain(privateDetail);
  if (stage === "readiness") { expect(detail).toContain("participant-stopped"); expect(detail).toContain("roaming-upgrade.md#settle-old-work-only-after-approval"); expect(detail).not.toContain("spider roam start"); }
  expect(await f.emit("input", { text: "continue" })).toEqual({ action: "handled" });
});

it('resumes a completion held during a freeze only after ordinary work is restored', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  vi.useFakeTimers();
  const f = fixture();
  const sent = vi.fn();
  const api = f.pi as unknown as ExtensionAPI;
  api.sendMessage = sent;
  const delivery = installCompactionDelivery(api, () => f.gate.inspect().kind === 'ordinary');
  f.ports.onOrdinary = delivery.ready;
  await f.emit('session_start', { reason: 'resume' });
  const release = delivery.beginManaged();
  delivery.pi.sendMessage({ customType: 'done', content: 'done', display: true }, { triggerTurn: true });
  await f.gate.freeze('move-1', 3);
  release();
  await vi.runOnlyPendingTimersAsync();
  expect(sent).not.toHaveBeenCalled();
  await f.gate.unfreeze('move-1', 3);
  // The deferred drain must recheck ownership, not trust the earlier signal.
  await f.gate.freeze('move-2', 3);
  await vi.runOnlyPendingTimersAsync();
  expect(sent).not.toHaveBeenCalled();
  await f.gate.unfreeze('move-2', 3);
  await vi.runOnlyPendingTimersAsync();
  expect(sent).toHaveBeenCalledTimes(1);
});
