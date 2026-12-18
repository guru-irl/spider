import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Runner, type Spawner, type ChildHandle } from "../runner";
import { exactAssignment } from "../worker-policy";
import { runParallel } from "../parallel";
import { RunStore } from "../run-store";
import { RunEventTailer } from "../event-tailer";
import { getChild, teardownSessionAsync } from "../coordinators";
import { freshDb, testScratchPath } from "./helpers/testutil";
import { appendRunEvent, openDbAt, paths } from "@spider/db-core";
import { makeAsyncNotifier } from "../actions/run";
import { latestRunOutput } from "../completion-output";

function fakeSpawn(result: { exitCode: number; result?: string }): Spawner {
  return () => {
    const handle: ChildHandle = {
      pid: 4242,
      wait: async () => result,
      kill: () => {},
      detach: () => {},
    };
    return handle;
  };
}

const deps = (spawn: Spawner) => ({
  scratchRoot: testScratchPath("runner-scratch"),
  dbPath: testScratchPath("runner.db"),
  spawn,
});

describe("Runner", () => {
  it("runForeground: queued -> running -> done, links to parent P", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const runner = new Runner(db, "sess1", "/repo", { store, tailer, ...deps(fakeSpawn({ exitCode: 0, result: "ok" })) });

    const run = await runner.runForeground({ agent: "worker", task: "do it", context: "fresh", parentRunId: "P" });

    expect(run.status).toBe("done");
    expect(run.parent_run_id).toBe("P");
    expect(run.result).toBe("ok");
    expect(run.started_at).toBeTruthy();
    expect(run.ended_at).toBeTruthy();
  });

  // Break: a throwing start observer prevents waiting and leaves the child registered.
  it("finishes and unregisters a child when its start observer throws", async () => {
    const scratch = paths.scratch("global");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "runner-observer-"));
    const sessionId = `observer-${randomUUID()}`;
    const previousPi = process.env.PI_SUBAGENT_PI_BINARY;
    process.env.PI_SUBAGENT_PI_BINARY = join(root, "pi-not-installed");
    let db: ReturnType<typeof openDbAt> | undefined;
    onTestFinished(async () => {
      try {
        await teardownSessionAsync(sessionId, { graceMs: 0 });
        db?.close();
      } finally {
        if (previousPi === undefined) delete process.env.PI_SUBAGENT_PI_BINARY;
        else process.env.PI_SUBAGENT_PI_BINARY = previousPi;
        rmSync(root, { recursive: true, force: true });
      }
    });
    db = openDbAt(join(root, "project.db"), "project");
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const runner = new Runner(db, sessionId, "/repo", { store, tailer, scratchRoot: root, dbPath: join(root, "project.db"), spawn: fakeSpawn({ exitCode: 0, result: "finished" }) });
    let startedId = "";
    const run = await runner.runForeground({ agent: "worker", task: "do it", context: "fresh" }, row => {
      startedId = row.id;
      throw new Error("observer failed");
    });
    expect(run.id).toBe(startedId);
    expect(run.status).toBe("done");
    expect(run.result).toBe("finished");
    expect(store.get(run.id)?.status).toBe("done");
    expect(getChild(sessionId, run.id)).toBeUndefined();
  });

  it("runForeground: non-zero exit code becomes a failed run", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const runner = new Runner(db, "sess1", "/repo", { store, tailer, ...deps(fakeSpawn({ exitCode: 1, result: "boom" })) });

    const run = await runner.runForeground({ agent: "worker", task: "do it", context: "fresh" });

    expect(run.status).toBe("failed");
    expect(run.result).toBe("boom");
  });

  it("runAsync: returns immediately as running and tracks the run in the tailer", () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const trackSpy = vi.spyOn(tailer, "track");
    const spawn: Spawner = () => ({
      wait: () => new Promise(() => {}),
      kill: () => {},
      detach: () => {},
    });
    const runner = new Runner(db, "sess1", "/repo", { store, tailer, ...deps(spawn) });

    const run = runner.runAsync({ agent: "worker", task: "do it", context: "fresh" });

    expect(run.status).toBe("running");
    expect(run.started_at).toBeTruthy();
    expect(trackSpy).toHaveBeenCalledWith(run.id);
  });

  it("runAsync: fires onComplete with the finished run when the child exits", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const onComplete = vi.fn();
    const runner = new Runner(db, "sess1", "/repo", {
      store, tailer, onComplete, ...deps(fakeSpawn({ exitCode: 0, result: "done-result" })),
    });

    const run = runner.runAsync({ agent: "worker", name: "todo-hunt", task: "do it", context: "fresh" });
    expect(run.status).toBe("running");

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    const [finished, status, result] = onComplete.mock.calls[0];
    expect(status).toBe("done");
    expect(result).toBe("done-result");
    expect(finished.id).toBe(run.id);
    expect(finished.name).toBe("todo-hunt");
    expect(finished.status).toBe("done");
  });

  it("runAsync: onComplete reports failed on non-zero exit", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const onComplete = vi.fn();
    const runner = new Runner(db, "sess1", "/repo", {
      store, tailer, onComplete, ...deps(fakeSpawn({ exitCode: 1, result: "boom" })),
    });
    runner.runAsync({ agent: "worker", task: "do it", context: "fresh" });
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][1]).toBe("failed");
  });

  it("runAsync: latestRunOutput captures the child's real final message output", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const onComplete = vi.fn();
    
    // Create a spawner that delays completion so we can append events
    let resolveWait: ((val: any) => void) | null = null;
    const spawn: Spawner = () => {
      const handle: ChildHandle = {
        pid: 4242,
        wait: () => new Promise(resolve => { resolveWait = resolve; }),
        kill: () => {},
        detach: () => {},
      };
      return handle;
    };

    const runner = new Runner(db, "sess1", "/repo", { store, tailer, onComplete, ...deps(spawn) });
    const run = runner.runAsync({ agent: "worker", task: "test everything", context: "fresh" });

    // Give the runner time to set up
    await new Promise(resolve => setTimeout(resolve, 20));

    // Append message events to simulate child output
    appendRunEvent(db, { runId: run.id, sessionId: "sess1", ts: Date.now(), type: "message", summary: "Analyzed 5 files" });
    appendRunEvent(db, { runId: run.id, sessionId: "sess1", ts: Date.now() + 1, type: "tool_intent", tool: "bash", summary: "run tests" });
    appendRunEvent(db, { runId: run.id, sessionId: "sess1", ts: Date.now() + 2, type: "message", summary: "FINAL: All tests passed, 3 TODOs found" });

    // Verify latestRunOutput retrieves the final message before completion
    expect(latestRunOutput(db, run.id)).toBe("FINAL: All tests passed, 3 TODOs found");

    // Now complete the child process
    resolveWait!({ exitCode: 0, result: "generic-result" });

    // Wait for onComplete to be called
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1), { timeout: 1000 });
    
    // Verify onComplete was called with the correct run
    const [finished] = onComplete.mock.calls[0];
    expect(finished.id).toBe(run.id);
  });

  it("runAsync: still fires onComplete when the child finalized its own row before exit is observed (fast clean-exit race)", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const onComplete = vi.fn();
    let resolveWait!: (v: { exitCode: number; result?: string }) => void;
    const spawn: Spawner = () => ({ pid: 1, wait: () => new Promise((r) => { resolveWait = r; }), kill: () => {}, detach: () => {} });
    const runner = new Runner(db, "sess-race", "/repo", { store, tailer, onComplete, ...deps(spawn) });
    const row = runner.runAsync({ agent: "worker", task: "t", context: "fresh", async: true });
    // Simulate the detached child's session_shutdown finalizing the row BEFORE the parent sees exit:
    store.finish(row.id, { status: "done", result: "CHILD-FINAL" });
    resolveWait({ exitCode: 0, result: "CHILD-FINAL" });
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][1]).toBe("done");
  });

  it("releases the child handle from the registry when wait() rejects", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const sessionId = "sess-reject-test";
    
    // a fake spawner whose wait() REJECTS
    const handle: ChildHandle = {
      pid: 9999,
      wait: () => Promise.reject(new Error("spawn blew up")),
      kill: () => {},
      detach: () => {},
    };
    const spawn: Spawner = () => handle;
    
    const runner = new Runner(db, sessionId, "/repo", { store, tailer, ...deps(spawn) });
    const run = runner.runAsync({ agent: "worker", task: "test", context: "fresh" });
    
    // Verify handle is registered initially
    expect(getChild(sessionId, run.id)).toBe(handle);
    
    // Flush microtasks to allow the promise chain to settle
    await new Promise((r) => setImmediate(r));
    
    // The handle should be unregistered even though wait() rejected
    expect(getChild(sessionId, run.id)).toBeUndefined();
  });
});


describe("thinking diagnostics on real runs with fixture registries", () => {
  it.each([
    ["supported", { reasoning: true, thinkingLevelMap: { max: "maximum" } }, "max", "max", undefined],
    ["unchanged high", { reasoning: true }, "high", "high", undefined],
    ["no request on non-reasoning", { reasoning: false }, undefined, "off", undefined],
    ["explicit off", { reasoning: false }, "off", "off", undefined],
    ["capped", { reasoning: true, thinkingLevelMap: { xhigh: "extra", max: null } }, "max", "xhigh", /thinking capped: requested max.*xhigh/],
    ["off", { reasoning: false }, "max", "off", /thinking is off for this model/],
    ["unknown", undefined, "max", null, /unknown model.*cannot verify/],
  ])("records actual thinking and reports %s in completion notices", async (_name, model, requested, effective, note) => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const notices: string[] = [];
    let argv: string[] = [];
    const ctx = { db, pi: { sendMessage: (message: any) => notices.push(message.content) } };
    const runner = new Runner(db, "thinking-diagnostics", process.cwd(), {
      store, tailer, ...deps(spec => { argv = spec.argv; return fakeSpawn({ exitCode: 0, result: "deliverable" })(spec); }),
      childMode: "print", modelRegistry: { find: (provider: string, id: string) => provider === "acme" && id === "model" ? model : undefined }, onComplete: makeAsyncNotifier(ctx),
    } as any);
    try {
      const run = await runner.runForeground({ agent: "worker", task: "fixture", model: "acme/model", thinking: requested, context: "fresh" });
      expect(run.thinking).toBe(effective);
      const eventText = db.prepare("SELECT summary FROM run_events WHERE run_id=?").all(run.id).map((e: any) => e.summary).join("\n");
      makeAsyncNotifier(ctx)(run, run.status, run.result ?? undefined);
      if (note) {
        expect(eventText).toMatch(note);
        expect(notices.join("\n")).toMatch(note);
      } else {
        expect(eventText).not.toMatch(/thinking:|thinking (?:capped|adjusted|is off)/);
        expect(notices.join("\n")).not.toMatch(/thinking:|thinking (?:capped|adjusted|is off)/);
      }
      expect(argv.slice(argv.indexOf("--thinking"), argv.indexOf("--thinking") + 2)).toEqual(["--thinking", effective ?? requested]);
    } finally { tailer.stop(); db.close(); }
  });
});

describe("checked runner", () => {
  it.each(["model", "thinking", "catalog"])("refuses %s drift before starting a foreground copy", async drift => {
    const root = mkdtempSync(testScratchPath("checked-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, "project.db");
    const db = openDbAt(dbPath, "project");
    const store = new RunStore(db);
    const tailer = new RunEventTailer(db);
    const sessionId = randomUUID();
    onTestFinished(async () => { await teardownSessionAsync(sessionId); tailer.stop(); db.close(); });
    const onComplete = vi.fn();
    const spawn = vi.fn(fakeSpawn({ exitCode: 0, result: "done" }));
    const entry = { provider: "github-copilot", id: "gpt-6.1-terra", reasoning: true, thinkingLevelMap: { max: "max" } };
    // Both alternatives are available. Only the frozen assignment rules them out.
    const models = [entry, { ...entry, id: "other" }];
    const modelRegistry = { getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: true }),
      getAvailable: () => models, find: (provider: string, id: string) => drift === "catalog" ? undefined
        : models.find(model => model.provider === provider && model.id === id) };
    const options = { dbPath, scratchRoot: root, spawn, store, tailer, onComplete, modelRegistry,
      parentModel: "github-copilot/parent", childMode: "print" as const };
    const runner = new Runner(db, sessionId, process.cwd(), options);
    const pick = { model: "github-copilot/gpt-6.1-terra", thinking: "max" } as const;
    const item = { agent: "worker", task: "test", [exactAssignment]: pick,
      model: drift === "model" ? "github-copilot/other" : pick.model, thinking: drift === "thinking" ? "high" : pick.thinking };
    const [row] = await runParallel(runner, [item], { context: "fresh" });
    expect(row).toMatchObject({ status: "failed", started_at: null, result: expect.stringMatching(/launch failed: .*assignment/i) });
    expect(spawn).not.toHaveBeenCalled();
    expect(getChild(sessionId, row.id)).toBeUndefined();
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: row.id }), "failed", row.result);
  });
});
