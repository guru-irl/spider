import { describe, it, expect, onTestFinished } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDbAt, paths, bus } from "@spider/db-core";
import { PipelineCoordinator } from "../pipeline";
import { exactAssignment } from "../worker-policy";
import type { RunOpts } from "../runner";
import { RunStore } from "../run-store";
import { freshDb } from "./helpers/testutil";

function freshGlobal() {
  return openDbAt(join(paths.scratch("global"), `pg-${randomUUID()}.db`), "global");
}

function fakePi() {
  const h: Record<string, Function[]> = {};
  return {
    events: {
      on: (n: string, f: Function) => ((h[n] ??= []).push(f), () => {}),
      emit: (n: string, p: any) => {
        (h[n] ?? []).forEach((f) => f(p));
        if (n === "subagent:result-intercom") (h["subagent:result-intercom-delivery"] ?? []).forEach((f) => f({ requestId: p.requestId, delivered: true }));
      },
    },
  } as any;
}

describe("PipelineCoordinator", () => {
  it("persists supplied names for stages with matching task prefixes", () => {
    const db = freshDb();
    const store = new RunStore(db);
    const runner: any = {
      runAsync(opts: any) {
        const { id } = store.create({
          sessionId: "named-pipeline",
          agent: opts.agent,
          role: opts.role,
          name: opts.name,
          task: opts.task,
          phase: opts.phase,
          parentRunId: opts.parentRunId,
        });
        store.start(id);
        return store.get(id);
      },
    };
    const coord = new PipelineCoordinator({ db, globalDb: db, store, runner, pi: fakePi(), sessionId: "named-pipeline" });
    onTestFinished(() => { coord.dispose(); db.close(); });

    const first = coord.start({
      pipeline: [
        { agent: "worker", role: "implementer", phase: "build", name: "implementation", task: "Work inline, no subagents. Build the public example." },
        { agent: "reviewer", phase: "review", name: "verification", task: "Work inline, no subagents. Check the public example." },
      ],
      handoff: "intercom",
    });
    store.finish(first.firstRunId, { status: "done", result: "example ready" });
    bus.emit({ runId: first.firstRunId, sessionId: "named-pipeline", ts: Date.now(), type: "status", payload: { status: "done" } });

    const rows = (db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all("named-pipeline") as ReturnType<RunStore["listActive"]>);
    expect(rows).toHaveLength(2);
    const worker = rows.find((row) => row.id === first.firstRunId);
    const reviewer = rows.find((row) => row.parent_run_id === first.firstRunId);
    expect(rows.map(row => row.task?.startsWith("Work inline, no subagents."))).toEqual([true, true]);
    expect(worker?.name).toBe("implementation");
    expect(reviewer?.name).toBe("verification");
    expect(worker?.role).toBe("implementer");
    expect(reviewer?.role).toBeNull();
    expect(worker?.phase).toBe("build");
    expect(reviewer?.phase).toBe("review");
  });

  it("advances through fresh task handoffs without creating an unreachable child mailbox", async () => {
    const db = freshDb();
    const globalDb = freshGlobal();
    const store = new RunStore(db);
    const runner: any = {
      runAsync(opts: any) {
        const { id } = store.create({ sessionId: "s1", agent: opts.agent, role: opts.role, name: opts.name, phase: opts.phase, task: opts.task, parentRunId: opts.parentRunId });
        store.start(id);
        store.finish(id, { status: "done", result: `${opts.agent}-out` });
        setTimeout(() => bus.emit({ runId: id, sessionId: "s1", ts: Date.now(), type: "status", payload: { status: "done" } }), 0);
        return store.get(id);
      },
    };
    const pi = fakePi();
    const coord = new PipelineCoordinator({ db, globalDb, store, runner, pi, sessionId: "s1" });
    coord.start({ pipeline: [{ agent: "worker", role: "impl" }, { agent: "worker", role: "reviewer", task: "review {previous}" }], handoff: "intercom" });
    await new Promise((r) => setTimeout(r, 40));
    const handoffs = db.prepare(`SELECT * FROM run_events WHERE type='handoff'`).all() as any[];
    expect(handoffs.length).toBe(1);
    const mirror = globalDb.prepare(`SELECT * FROM message_mirror WHERE kind='handoff'`).all() as any[];
    expect(mirror.length).toBe(0);
    const reviewer = (db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all("s1") as ReturnType<RunStore["listActive"]>).find((r) => r.role === "reviewer")!;
    expect(reviewer.task).toContain("worker-out");
    expect(reviewer.name).toBe("reviewer:review-worker-out");
    expect(reviewer.phase).toBe("stage-1");
    coord.dispose();
  });
});

describe("checked pipeline", () => {
  it.each(["refused", "failed", "cancelled"] as const)("handles a %s first stage exactly once", outcome => {
    const db = freshDb();
    const file = db.raw.name;
    const store = new RunStore(db);
    const sessionId = randomUUID();
    const launches: string[] = [];
    const runner = { runAsync(opts: RunOpts) {
      const { id } = store.create({ agent: opts.agent, task: opts.task, sessionId });
      launches.push(id);
      if (outcome === "refused") store.finish(id, { status: "failed", result: "Child launch failed" });
      else store.start(id);
      return store.get(id)!;
    } };
    let disposals = 0;
    const coord = new PipelineCoordinator({ db, globalDb: db, store, runner, pi: fakePi(), sessionId, onDispose: () => disposals++ });
    onTestFinished(() => { coord.dispose(); db.close(); rmSync(file, { force: true }); });
    const pick = { model: "github-copilot/gpt-6.1-terra", thinking: "max" } as const;
    const stage = { agent: "worker", ...pick, [exactAssignment]: pick };
    const { firstRunId } = coord.start({ pipeline: [stage, stage], handoff: "intercom" });
    const status = outcome === "refused" ? "failed" : outcome;
    if (outcome !== "refused") store.finish(firstRunId, { status });
    // A replayed terminal event must never advance a refused stage.
    bus.emit({ runId: firstRunId, sessionId, ts: Date.now(), type: "status", payload: { status } });
    expect(launches).toHaveLength(outcome === "failed" ? 2 : 1);
    expect(coord.isActive()).toBe(outcome === "failed");
    expect(disposals).toBe(outcome === "failed" ? 0 : 1);
    expect(coord.pending()).toBeUndefined();
  });
});
