import { describe, it, expect, vi, onTestFinished } from "vitest";
import { RunStore } from "../run-store";
import { reapOrphanRuns } from "../reaper";
import { freshDb } from "./helpers/testutil";

describe("reapOrphanRuns", () => {
  it("cancels a running run whose owning host is dead", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 12345);
    const res = await reapOrphanRuns({ db, alive: (pid) => pid === 999, kill: vi.fn(async () => {}), selfPid: 1, probeCommand: () => 'pi --mode json -p' });
    expect(res.reaped).toContain(id);
    expect(store.get(id)!.status).toBe("cancelled");
    const event = db.prepare(
      `SELECT payload FROM run_events WHERE run_id = ? AND type = 'status' ORDER BY id DESC LIMIT 1`
    ).get(id) as { payload: string } | undefined;
    expect(event && JSON.parse(event.payload)).toEqual({ status: "cancelled" });
  });

  it("kills the orphaned child process when it is still alive", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 12345);
    const kill = vi.fn(async () => {});
    const probeCommand = vi.fn(() => "pi --mode json -p --session /x/session.jsonl Task: work");
    await reapOrphanRuns({ db, alive: (pid) => pid === 999, kill, selfPid: 1, probeCommand });
    expect(kill).toHaveBeenCalledWith(999);
  });

  it.each([true, false])("signals only the orphan's own fork (matching=%s)", async matching => {
    const db = freshDb(), store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id); store.setPid(id, 999, 12345);
    const commandId = matching ? id : "another-run";
    const kill = vi.fn(async () => {});
    await reapOrphanRuns({ db, alive: pid => pid === 999, kill, selfPid: 1,
      probeCommand: () => `pi --mode rpc --fork /parent.jsonl --session-id ${commandId} --session-dir /p/subagent-sessions/${commandId}` });
    expect(store.get(id)!.status).toBe(matching ? "cancelled" : "running");
    if (matching) expect(store.get(id)!.result).toContain("Matching child was terminated");
    expect(kill.mock.calls).toHaveLength(matching ? 1 : 0);
  });

  it("LEAVES ALONE a run whose owning host is still alive", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 4242);
    const kill = vi.fn(async () => {});
    const res = await reapOrphanRuns({ db, alive: () => true, kill, selfPid: 1 });
    expect(res.reaped).toHaveLength(0);
    expect(kill).not.toHaveBeenCalled();
    expect(store.get(id)!.status).toBe("running");
  });

  it("ignores runs that never recorded a host pid", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    const res = await reapOrphanRuns({ db, alive: () => false, kill: vi.fn(async () => {}), selfPid: 1 });
    expect(res.reaped).toHaveLength(0);
    expect(store.get(id)!.status).toBe("running");
  });

  it("never reaps runs owned by selfPid", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 5555);
    const kill = vi.fn(async () => {});
    const res = await reapOrphanRuns({ db, alive: () => false, kill, selfPid: 5555 });
    expect(res.reaped).toHaveLength(0);
    expect(kill).not.toHaveBeenCalled();
    expect(store.get(id)!.status).toBe("running");
  });

  it("does not signal a child pid that is already dead", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 12345);
    const kill = vi.fn(async () => {});
    // Provide probeCommand that would confirm identity, so alive() is the only guard
    const probeCommand = vi.fn(() => "pi --mode json -p --session /x/session.jsonl Task: work");
    const res = await reapOrphanRuns({ db, alive: () => false, kill, selfPid: 1, probeCommand });
    expect(kill).not.toHaveBeenCalled();
    expect(res.reaped).toContain(id);
  });

  it("returns error when SELECT throws", async () => {
    const db = freshDb();
    const badDb = new Proxy(db, { get(target, key) {
      if (key === "prepare") return (sql: string) => {
        if (sql.includes("FROM runs r WHERE status")) throw new Error("SQLITE_BUSY");
        return target.prepare(sql);
      };
      return Reflect.get(target, key);
    } });
    const res = await reapOrphanRuns({ db: badDb });
    expect(res.reaped).toEqual([]);
    expect(res.error).toBe("SQLITE_BUSY");
  });

  it("uses production defaults when no doubles are provided", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 12345, process.pid); // host_pid is this process, so shouldn't be reaped
    const res = await reapOrphanRuns({ db });
    expect(res.reaped).toHaveLength(0);
    expect(store.get(id)!.status).toBe("running");
  });
});

  it("kills orphaned child when process identity confirms it is a subagent", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 12345);
    const kill = vi.fn(async () => {});
    const probeCommand = vi.fn(() => "pi --mode json -p --session /x/session.jsonl Task: work");
    await reapOrphanRuns({ db, alive: (pid) => pid === 999, kill, selfPid: 1, probeCommand });
    expect(kill).toHaveBeenCalledWith(999);
    expect(store.get(id)!.status).toBe("cancelled");
  });

  it("cancels a run whose legacy pid belongs to an unrelated program without signalling it", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 12345);
    const kill = vi.fn(async () => {});
    const probeCommand = vi.fn(() => "/usr/bin/postgres -D /var/lib/postgresql/data");
    await reapOrphanRuns({ db, alive: (pid) => pid === 999, kill, selfPid: 1, probeCommand });
    expect(kill).not.toHaveBeenCalled();
    expect(store.get(id)!.status).toBe("cancelled");
  });

  it("leaves the run active and sends no signal when the legacy identity is unknown", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const { id } = store.create({ sessionId: "s1", agent: "worker", task: "t" });
    store.start(id);
    store.setPid(id, 999, 12345);
    const kill = vi.fn(async () => {});
    const probeCommand = vi.fn(() => null);
    await reapOrphanRuns({ db, alive: (pid) => pid === 999, kill, selfPid: 1, probeCommand });
    expect(kill).not.toHaveBeenCalled();
    expect(store.get(id)!.status).toBe("running");
  });

it.each([
  { hostAlive: true, match: true, reaped: false, signals: [] },
  { hostAlive: false, match: true, reaped: true, signals: [[999]] },
  { hostAlive: false, match: false, reaped: true, signals: [] },
])("only signals an orphaned waiting child with the same birth identity ($hostAlive / $match)", async ({ hostAlive, match, reaped, signals }) => {
  const db = freshDb(), store = new RunStore(db);
  onTestFinished(() => db.close());
  const { id } = store.create({ sessionId: "owner", agent: "worker" });
  store.start(id);
  store.setLaunch(id, { childMode: "rpc" });
  store.setPid(id, 999, 12345, "original-child");
  store.applyRpcWaitEdge(id, { status: "waiting", waitId: "wait", severity: "question", summary: "Continue?" });
  const kill = vi.fn(async (_pid: number) => {});
  const result = await reapOrphanRuns({ db, alive: pid => pid === 999 || (pid === 12345 && hostAlive), selfPid: 1,
    probeStartTime: () => match ? "original-child" : "reused-pid", kill });
  expect(result.reaped).toEqual(reaped ? [id] : []);
  expect(kill.mock.calls).toEqual(signals);
  expect(store.get(id)?.status).toBe(reaped ? "cancelled" : "waiting");
});
