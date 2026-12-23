import { describe, it, expect, vi, afterEach } from "vitest";
import { AgentStore, projectRow } from "../agents/store";
import type { RunRow, RunSource, RunEvent } from "../agents/types";
import { openDb, migrate } from "@spider/db-core";
import { scratchDbPath, cleanupScratch } from "@spider/db-core/testutil";
import { createRunSource as createHostRunSource } from "../../../host/src/agents/run-source";

const opened: { close(): void }[] = [];
afterEach(() => { for (const d of opened) d.close(); opened.length = 0; cleanupScratch(); });

function row(over: Partial<RunRow>): RunRow {
  return { id: "r1", session_id: "s", agent: "worker", status: "running",
    step_count: 0, token_count: 0, ...over };
}

class FakeSource implements RunSource {
  rows = new Map<string, RunRow>();
  private fn?: (e: RunEvent) => void;
  listActive() { return [...this.rows.values()]; }
  getRun(id: string) { return this.rows.get(id); }
  subscribe(fn: (e: RunEvent) => void) { this.fn = fn; return () => { this.fn = undefined; }; }
  emit(e: RunEvent) { this.fn?.(e); }
}

describe("projectRow", () => {
  it("prefers self-name then role then agent", () => {
    expect(projectRow(row({ name: "scribe" })).name).toBe("scribe");
    expect(projectRow(row({ name: null, role: "reviewer" })).name).toBe("reviewer");
    expect(projectRow(row({ name: null, role: null, agent: "worker" })).name).toBe("worker");
  });
  it("maps the task/instructions onto the snapshot", () => {
    expect(projectRow(row({ task: "summarize packages/ui" })).task).toBe("summarize packages/ui");
    expect(projectRow(row({ task: null })).task).toBeUndefined();
  });
});

describe("AgentStore", () => {
  it("seeds from listActive on start", () => {
    const src = new FakeSource();
    src.rows.set("r1", row({ id: "r1" }));
    const store = new AgentStore(src);
    store.start();
    expect(store.snapshot().map(a => a.runId)).toEqual(["r1"]);
    store.stop();
  });

  it("refreshes a new row and notifies even when a later row is missing", () => {
    const src = new FakeSource();
    const store = new AgentStore(src);
    const changed = vi.fn();
    store.onChange(changed);
    store.start();
    src.rows.set("r2", row({ id: "r2", name: "reviewer", step_count: 2 }));
    src.emit({ runId: "r2", sessionId: "s", ts: 1, type: "status" });
    expect(store.snapshot().map(a => [a.runId, a.name, a.stepCount])).toEqual([["r2", "reviewer", 2]]);
    expect(changed).toHaveBeenCalledTimes(1);
    src.rows.delete("r2");
    src.emit({ runId: "r2", sessionId: "s", ts: 2, type: "handoff", payload: { from: "r2", to: "r3" } });
    expect(store.snapshot().map(a => [a.runId, a.name, a.stepCount])).toEqual([["r2", "reviewer", 2]]);
    expect(changed).toHaveBeenCalledTimes(2);
    src.emit({ sessionId: "s", ts: 3, type: "status" });
    expect(changed).toHaveBeenCalledTimes(3);
    store.stop();
  });

  it("keeps a finished run readable by ID after retention", () => {
    const db = openDb(scratchDbPath("store-retained-events")); opened.push(db); migrate(db, "project");
    db.prepare(`INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at, ended_at)
                VALUES ('r1','s','worker','done',0,0,0,1)`).run();
    const persistence = createHostRunSource(db, "s");
    const source: RunSource = { ...persistence, listActive: () => [persistence.getRun("r1")!] };
    let now = 1;
    const store = new AgentStore(source, () => now);
    store.start();
    try {
      const before = store.getById("r1");
      expect(before?.status).toBe("done");
      now = 10_002;
      expect(store.snapshot()).toEqual([]);
      expect(store.getById("r1")).toEqual(before);
    } finally { store.stop(); }
  });

  it("updates counts on a bus event and notifies once", () => {
    const src = new FakeSource();
    src.rows.set("r1", row({ id: "r1", step_count: 1, token_count: 10 }));
    const store = new AgentStore(src);
    const spy = vi.fn();
    store.onChange(spy);
    store.start();
    src.rows.set("r1", row({ id: "r1", step_count: 2, token_count: 25 }));
    src.emit({ runId: "r1", sessionId: "s", ts: 1, type: "tool_intent", tool: "bash", summary: "ls" });
    const a = store.snapshot()[0];
    expect(a.stepCount).toBe(2);
    expect(a.tokenCount).toBe(25);
    expect(spy).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("hasActive excludes finished agents", () => {
    const src = new FakeSource();
    src.rows.set("r1", row({ id: "r1", status: "done", ended_at: Date.now() }));
    const store = new AgentStore(src);
    store.start();
    expect(store.hasActive()).toBe(false);
    store.stop();
  });

});

  it("projectRow maps the thinking level", () => {
    const snap = projectRow(row({ id: "r", session_id: "s", agent: "worker", name: "n", role: null, status: "running", phase: null, model: "m", task: null, thinking: "medium", step_count: 0, token_count: 0, started_at: 0, ended_at: null, result: null }));
    expect(snap.thinking).toBe("medium");
  });
