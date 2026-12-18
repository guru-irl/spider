import { installLedgerDb } from "./fixtures/ledger-db";
const processAttempt = vi.hoisted(() => vi.fn((): never => { throw Error("Unexpected process operation"); }));
vi.mock("../../../subagents/src/kill-process.js", () => ({
  isProcessAlive: processAttempt, killProcessGroup: processAttempt,
  isProcessGroupAlive: processAttempt, isProcessOrGroupAlive: processAttempt,
}));

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import {
  bindSession, openDb, openDbReadOnly, openGlobal, paths, SCHEMA_VERSION,
  resolveProjectReadOnlyIn, setGlobalDbPathForTests, type Db,
} from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { complete, pick, type CompleteOpts } from "@spider/models";
import { digestHistory, listPending } from "@spider/memory";
import * as organism from "@spider/organism";
import { commitChange, type Owner } from "@spider/ledger";
import { finalSkillBody } from "../../../organism/src/__tests__/helpers/skill";
import * as native from "../../../db-core/src/native-paths";
import { backgroundModel, configuredAux, BACKGROUND_THINKING } from "../control/background-model";
import { listCatalog } from "../control/models-cmd";
import { controlConfig } from "../control";
import { clearActions } from "../dispatch";
import spiderExtension from "../extension";
import * as runtime from "../organism-runtime";
import * as history from "../session-run-db";
import { skillReviewOptions } from "../skill-reviewer";
import * as admission from "../roam/admission";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events";

afterAll(() => {
  expect(processAttempt).not.toHaveBeenCalled();
});
const machineId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "parent";

function host() {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger-learning")), "learning-")));
  const previous = paths.globalRoot;
  const handles: Db[] = [];
  const workers: organism.OrganismWorker[] = [];
  let finish: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try {
      await Promise.all(workers.map(worker => worker.pause()));
      await finish?.();
    } finally {
      clearActions();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      for (const db of handles.reverse()) if (db.raw.open) db.close();
      setGlobalDbPathForTests(null);
      paths.globalRoot = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  for (const key of ["SPIDER_HERDR_HANDOFF_FILE", "SPIDER_HERDR_HANDOFF_NONCE", "SPIDER_HERDR_HANDOFF_OPERATION_ID", "SPIDER_ROAM_V0_LAUNCH"]) {
    vi.stubEnv(key, undefined);
  }
  paths.globalRoot = join(root, "global");
  vi.stubEnv("SPIDER_GLOBAL_ROOT", paths.globalRoot);
  mkdirSync(paths.globalRoot);
  const catalog = join(paths.globalRoot, "spider.db");
  setGlobalDbPathForTests(catalog);
  const cwd = join(root, "project"), otherCwd = join(root, "other-project");
  mkdirSync(cwd);
  mkdirSync(otherCwd);
  vi.spyOn(native, "discoverGit").mockReturnValue({ checkedAt: 0, fingerprint: "" });
  const prompts: Array<{ system: string; input: string }> = [];
  const model = { provider: "github-copilot", id: "gpt-6-luna", reasoning: true, input: ["text"], contextWindow: 128000 };
  const registry = {
    getAvailable: () => [model],
    find: () => model,
    streamSimple(_model: unknown, context: { systemPrompt: string; messages: Array<{ content: string }> }) {
      prompts.push({ system: context.systemPrompt, input: context.messages.map(m => m.content).join("\n") });
      const learning = context.systemPrompt.includes("Review the conversation above");
      const text = learning ? JSON.stringify({
        memory: [{ category: "convention", content: "Keep fixture identifiers stable in regression tests.", scope: "repo", justification: "A durable project testing practice useful to future agents.", evidence: "src/fixture.ts:12" }],
        skills: [{ name: "trace-fixtures", body: finalSkillBody("trace-fixtures", "Use isolated fixtures to trace regression behavior.") }],
      }) : '{"memory":[],"skills":[]}';
      return { result: async () => ({ stopReason: "stop", provider: model.provider, model: model.id, content: [{ type: "text", text }] }) };
    },
  };
  const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
  vi.spyOn(admission, "registerAdmission").mockImplementation((pi, ports) => {
    pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
    pi.on("session_shutdown", () => ports.setContext?.(undefined));
    pi.on("before_agent_start", () => {});
    return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  });
  const { pi, hooks, ctx } = createHostSessionFixture({ cwd, sessionId, hasUI: false });
  Object.assign(ctx, { modelRegistry: registry });
  // Drive only admission and Ledger. Do not start any operational producers.
  const lifecycle = async (name: string) => {
    const handlers = hooks.get(name)!;
    for (const hook of [handlers[0], handlers[2]]) await hook({ type: name, reason: "reload" }, ctx);
  };
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await lifecycle("session_shutdown"); } };
  finish = async () => {
    await stop();
    const last = hooks.get("session_shutdown")!.at(-1)!;
    await last({ type: "session_shutdown", reason: "reload" }, ctx);
  };
  return { cwd, otherCwd, catalog, registry, prompts, gate, pi, ctx, handles, workers, stop,
    start: () => lifecycle("session_start") };
}

it("resolves separate registered workers across native bindings only while admitted", async () => {
  const { cwd, otherCwd, pi, ctx, gate, workers } = host();
  const registration = vi.spyOn(organism, "registerOrganism");
  spiderExtension(pi, hostUnitPorts);
  expect(registration).toHaveBeenCalledOnce();
  const resolve = registration.mock.calls[0][2];
  if (typeof resolve !== "function") throw Error("Expected the registered worker resolver");
  const globalDb = openGlobal();
  const worker = (dir: string) => {
    bindSession(globalDb, sessionId, dir);
    const result = resolve({ ...ctx, cwd: dir } as never);
    if (!(result instanceof organism.OrganismWorker)) throw Error("Missing host worker");
    workers.push(result);
    const project = resolveProjectReadOnlyIn(globalDb, dir, sessionId);
    expect(project.realPath).toBe(dir);
    const db = openDbReadOnly(project.dbPath)!;
    try {
      expect(db.pragma("user_version")).toBe(SCHEMA_VERSION);
      expect(db.prepare("SELECT id FROM sessions WHERE id=?").get(sessionId)).toEqual({ id: sessionId });
    } finally { db.close(); }
    return result;
  };
  const first = worker(cwd);
  expect(worker(otherCwd)).not.toBe(first);
  bindSession(globalDb, sessionId, cwd);
  expect(resolve(ctx as never)).toBe(first);
  gate.kind = "blocked";
  expect(() => resolve(ctx as never)).toThrow(/ownership/);
  gate.kind = "ordinary";
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  expect(() => resolve(ctx as never)).toThrow(/disabled in subagent/);
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
});

// The fixture owns these empty destinations and lends independent connections
// to the worker and Ledger. This tests the registered reader, not v15 activation.
function fixture() {
  const { cwd, otherCwd, catalog, registry, prompts, gate, pi, ctx, handles, workers, stop, start } = host();
  const streams = new Map<Db, string>();
  function stage(file: string, scope: "global" | "worktree" | "repo") {
    const db = openDb(file);
    handles.push(db);
    streams.set(db, installLedgerDb(db, machineId, scope));
    return db;
  }
  function borrow(source: Db) {
    const stream = streams.get(source);
    if (!stream || !source.raw.open) throw Error("Not an active fixture stage");
    const db = openDb(source.raw.name, { fileMustExist: true });
    handles.push(db);
    expect(db.prepare("SELECT machine_id, stream_id FROM roam_meta WHERE id=1").get())
      .toEqual({ machine_id: machineId, stream_id: stream });
    return db;
  }
  const globalDb = stage(catalog, "global");
  function stageProject(dir: string) {
    const project = resolveProjectReadOnlyIn(globalDb, dir, sessionId);
    expect(project.realPath).toBe(dir);
    expect(project.storage).toBe("native");
    const db = stage(project.dbPath, "worktree"), repoDb = stage(project.repoDbPath, "repo");
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machineId);
    for (const name of ["runMemory", "consolidation", "reflection", "insights"]) controlConfig("set", project, `organism.passes.${name}`, false);
    return { project, db, repoDb };
  }
  const parent = stageProject(cwd);
  const { project, db, repoDb } = parent;
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run("other", machineId);
  const owner: Owner = { project: project.projectKey, sessionId, home: "native" };
  const other: Owner = { ...owner, sessionId: "other" };
  const opened: Db[] = [];
  vi.spyOn(history, "openSessionHistoryDb").mockImplementation((dir, id) => {
    if (dir !== cwd || id !== sessionId) throw Error("Unexpected history context");
    return { db: openDbReadOnly(project.dbPath)!, dbPath: project.dbPath };
  });
  const Runtime = runtime.HostOrganismRuntime;
  const constructor = vi.spyOn(runtime, "HostOrganismRuntime").mockImplementation(function (...args: ConstructorParameters<typeof Runtime>) {
    return new Runtime(...args);
  });
  spiderExtension(pi, { ...hostUnitPorts, ledger: {
    open(dir, id) {
      if (dir !== cwd || id !== sessionId) throw Error("Unexpected context");
      const pair = { db: borrow(db), globalDb: borrow(globalDb), project };
      opened.push(pair.db, pair.globalDb);
      return pair;
    },
    schedule() {},
  } });
  expect(constructor).toHaveBeenCalledOnce();
  const [, , , , admitted, read] = constructor.mock.calls[0];
  if (!admitted || !read) throw Error("Missing registered learning dependencies");
  const learn = (stores: typeof parent) => {
    const { project } = stores;
    const config = () => controlConfig("get", project);
    const worker = new organism.OrganismWorker({
      project, db: borrow(stores.repoDb), worktreeDb: borrow(stores.db), globalDb: borrow(globalDb),
      getEmbedder: async () => null,
      get org() { return organism.readOrganismConfig(config()); },
      get curator() { return organism.readCuratorConfig(config()); },
      get skillReview() { return skillReviewOptions(project, registry); },
      readCompletedWork: (id, limit) => admitted() && id === sessionId ? read(project, id, limit) : [],
      makeModel(signal) {
        const available = listCatalog(registry);
        const selected = pick(available, { model: backgroundModel(configuredAux(config()), available) }, {});
        return { complete: (system, messages) => complete(selected,
          digestHistory(messages).map(m => `${m.role.toUpperCase()}: ${m.content}`).join("\n\n"),
          { registry: registry as unknown as CompleteOpts["registry"], signal, system, thinkingLevel: BACKGROUND_THINKING, maxTokens: 4096 }) };
      },
    });
    workers.push(worker);
    return worker;
  };
  const worker = learn(parent);
  function add(who: Owner, goal: string) {
    return commitChange(db, who, { op: "add", operationId: `add:${who.sessionId}:${goal}`, goal, doneWhen: "Verified", next: "Check" });
  }
  function deliver(who: Owner, goal: string) {
    const added = add(who, goal);
    commitChange(db, who, { op: "record", operationId: `record:${who.sessionId}:${goal}`, id: added.id, expectedRevision: 1, checkpoint: "Checked" });
    return commitChange(db, who, { op: "deliver", operationId: `deliver:${who.sessionId}:${goal}`, id: added.id, expectedRevision: 2,
      outcome: `Verified outcome ${goal}`, verification: { kind: "test", destination: "local-test", label: "Verified" } });
  }
  const drain = (transcript: Array<{ role: "user"; content: string }> = []) => worker.runDrain(sessionId, "shutdown", { transcript });
  type Tool = Parameters<Parameters<typeof spiderExtension>[0]["registerTool"]>[0];
  const tool = (pi as typeof pi & { getAllTools(): Tool[] }).getAllTools().find(item => item.name === "spider")!;
  function list() {
    const args = tool.prepareArguments!({ action: "ledger", op: "list", state: "delivered" });
    const input = validateToolArguments(tool as Parameters<typeof validateToolArguments>[0],
      { type: "toolCall", id: "list", name: tool.name, arguments: args as ToolCall["arguments"] });
    return tool.execute("list", input, undefined, undefined, ctx);
  }
  return { db, repoDb, globalDb, project, owner, other, gate, worker, prompts, opened, add, deliver, drain, stop, list, start, read,
    otherProject() {
      const stores = stageProject(otherCwd);
      return { ...stores, worker: learn(stores) };
    } };
}

it("feeds only the five newest parent-delivered summaries to the real learner", async () => {
  const f = fixture();
  for (let n = 1; n <= 6; n++) f.deliver(f.owner, `Delivery ${n}`);
  f.deliver(f.other, "Foreign delivery");
  const reopened = f.deliver(f.owner, "Reopened delivery");
  commitChange(f.db, f.owner, { op: "reopen", id: reopened.id, expectedRevision: 3, operationId: "reopen", reason: "New work", next: "Check again" });
  const paused = f.add(f.owner, "Paused work");
  commitChange(f.db, f.owner, { op: "pause", id: paused.id, expectedRevision: 1, operationId: "pause", reason: "Waiting", resumeWhen: "Ready" });
  const abandoned = f.add(f.owner, "Abandoned work");
  commitChange(f.db, f.owner, { op: "abandon", id: abandoned.id, expectedRevision: 1, operationId: "abandon", reason: "Obsolete" });
  const partial = f.add(f.owner, "Partial work");
  commitChange(f.db, f.owner, { op: "record", id: partial.id, expectedRevision: 1, operationId: "partial", checkpoint: "Worker and merge finished" });
  await f.start();
  expect(await f.list()).toMatchObject({ details: { rows: expect.arrayContaining([expect.objectContaining({ text: "Delivery 6" })]) } });
  expect(f.read(f.project, "parent", 5)).toHaveLength(5);
  await f.drain([{ role: "user", content: "Keep fixture identifiers stable in regression tests." }]);
  expect(f.prompts.some(p => p.input.includes("Keep fixture identifiers stable"))).toBe(true);
  expect(listPending(f.repoDb, "repo")).toHaveLength(1);
  expect(f.repoDb.prepare("SELECT count(*) AS n FROM skill_review_queue").get()).toEqual({ n: 1 });
  const completed = f.prompts.filter(p => p.system.includes("completed work"));
  expect(completed).toHaveLength(1);
  expect(completed[0].input).toContain("Delivery 6");
  expect(completed[0].input).toContain("Verified outcome Delivery 6");
  expect(completed[0].input).toContain("Delivery 2");
  for (const excluded of ["Delivery 1", "Foreign delivery", "Reopened delivery", "Paused work", "Abandoned work", "Partial work", "Worker and merge finished"]) {
    expect(completed[0].input).not.toContain(excluded);
  }
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(5);
  await f.stop();
  expect(f.opened.map(db => db.raw.open)).toEqual([false, false]);
  expect(f.read(f.project, "parent", 5)).toEqual([]);
  await f.drain();
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(0);
});

it("drops revoked and retired authority while preserving independent memory and skill learning", async () => {
  const f = fixture();
  f.deliver(f.owner, "Private delivery");
  await f.start();
  expect(await f.list()).toMatchObject({ details: { rows: [expect.objectContaining({ text: "Private delivery" })] } });
  await f.drain();
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(1);
  f.globalDb.prepare("UPDATE roam_meta SET importing=1 WHERE id=1").run();
  expect(await f.list()).toMatchObject({ isError: true, details: { rows: [] } });
  f.prompts.length = 0;
  await f.drain([{ role: "user", content: "Keep fixture identifiers stable in regression tests." }]);
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(0);
  expect(f.prompts.some(p => p.input.includes("Private delivery"))).toBe(false);
  expect(listPending(f.repoDb, "repo")).toHaveLength(1);
  expect(f.repoDb.prepare("SELECT count(*) AS n FROM skill_review_queue").get()).toEqual({ n: 1 });
  await f.stop();
  await f.drain();
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(0);
});

it("does not give a different project or session the parent's evidence", async () => {
  const f = fixture();
  f.deliver(f.owner, "Owner only");
  await f.start();
  expect(await f.list()).toMatchObject({ details: { rows: [expect.objectContaining({ text: "Owner only" })] } });
  const { worker: otherWorker, repoDb, project } = f.otherProject();
  expect(project.projectKey).not.toBe(f.project.projectKey);
  expect(f.read(f.project, "parent", 5)).toEqual(["Owner only: Verified outcome Owner only"]);
  expect(f.read(project, "parent", 5)).toEqual([]);
  await otherWorker.runDrain("parent", "shutdown", { transcript: [{ role: "user", content: "Other project input." }] });
  expect(otherWorker.getLastDrain()?.inputs.completedWork).toBe(0);
  expect(listPending(repoDb, "repo")).toHaveLength(1);
  expect(listPending(f.repoDb, "repo")).toHaveLength(0);
  await f.worker.runDrain("other", "shutdown", { transcript: [{ role: "user", content: "Other session input." }] });
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(0);
  expect(f.prompts.some(p => p.input.includes("Owner only"))).toBe(false);
});

it("ignores partial delivered rows and worker-only delivery claims", async () => {
  const f = fixture();
  f.deliver(f.owner, "Parent verified");
  for (const [id, number] of [["partial", 100], ["worker-claim", 101], ["parent-claim", 102]] as const) {
    f.db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
      outcome,revision,owner_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'delivered',?,1,?,'2026-01-01','2026-01-01')`)
      .run(id, f.owner.project, f.owner.sessionId, number, id, id, "Complete", `Unverified ${id}`, 1000 + number);
  }
  f.db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,source_event_id,
    time,phase,decision,reason,evidence,result,step_facts,change_json) VALUES (?,?,?,?,1,1101,'worker','worker:1',
    '2026-01-01','deliver','claim','','','Unverified worker-claim','','{}')`).run("worker-event", f.owner.project, f.owner.sessionId, "worker-claim");
  f.db.prepare(`INSERT INTO ledger_references(id,work_id,event_id,role,kind,destination,label)
    VALUES ('worker-ref','worker-claim','worker-event','verification','test','local','claim')`).run();
  f.db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,source_event_id,
    time,phase,decision,reason,evidence,result,step_facts,change_json) VALUES (?,?,?,?,1,1102,?,'parent:claim',
    '2026-01-01','deliver','claim','','','Unverified parent-claim','','{}')`)
    .run("parent-event", f.owner.project, f.owner.sessionId, "parent-claim", f.owner.sessionId);
  await f.start();
  expect(f.read(f.project, "parent", 5)).toEqual([
    "Parent verified: Verified outcome Parent verified",
  ]);
});

it("limits direct reads and discards a snapshot when authority changes during the read", async () => {
  const f = fixture();
  for (let n = 1; n <= 6; n++) f.deliver(f.owner, `Bound ${n}`);
  await f.start();
  const { read } = f;
  const changes = () => f.opened.map(db => db.prepare("SELECT total_changes() AS n").get());
  const before = changes();
  expect(read(f.project, "parent", 1)).toEqual(["Bound 6: Verified outcome Bound 6"]);
  expect(read(f.project, "parent", 100)).toHaveLength(5);
  expect(read(f.project, "parent", 0)).toEqual([]);
  expect(read(f.project, "parent", 1.5)).toEqual([]);
  expect(read(f.project, "other", 5)).toEqual([]);
  expect(read({ ...f.project, repoDbPath: `${f.project.repoDbPath}.other` }, "parent", 5)).toEqual([]);
  expect(changes()).toEqual(before);
  // Withdraw authority after SQLite has returned real rows, before the
  // registered reader can release the snapshot to its caller.
  const [ledger] = f.opened;
  const prepare = ledger.prepare.bind(ledger);
  let returned = 0;
  vi.spyOn(ledger, "prepare").mockImplementation(sql => {
    const statement = prepare(sql);
    if (/\bFROM\s+ledger_work\b/i.test(sql)) {
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...args) => {
        const rows = all(...args);
        returned = rows.length;
        f.globalDb.prepare("UPDATE roam_meta SET importing=1 WHERE id=1").run();
        return rows;
      });
    }
    return statement;
  });
  expect(read(f.project, "parent", 5)).toEqual([]);
  expect(returned).toBe(5);
  expect(read(f.project, "parent", 5)).toEqual([]);
});

it("bounds escaped delivered evidence and never starts a learner in a child", async () => {
  const f = fixture();
  for (let n = 0; n < 6; n++) f.deliver(f.owner, `${n}:${"\u0001".repeat(300)}😀`);
  await f.start();
  await f.drain();
  const completed = f.prompts.filter(p => p.system.includes("completed work"));
  expect(completed).toHaveLength(1);
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(5);
  expect(Buffer.byteLength(JSON.stringify(completed[0].input))).toBeLessThanOrEqual(8192);
  expect(completed[0].input.isWellFormed()).toBe(true);
  expect(f.read(f.project, "parent", 5)).toHaveLength(5);
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  expect(f.read(f.project, "parent", 5)).toEqual([]);
  await expect(f.drain()).rejects.toThrow(/disabled in subagent/);
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  f.gate.kind = "blocked";
  await f.drain();
  expect(f.worker.getLastDrain()?.inputs.completedWork).toBe(0);
  expect(f.read(f.project, "parent", 5)).toEqual([]);
});
