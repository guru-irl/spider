import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bindSession, openDbAt, openRepo, resolveProject, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { catalogReplica, recordLocation, replicaPath } from "@spider/db-core/roam/catalog";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { registerLinkedFolder, repoKey, storeFixture, worktreeKey } from "../../../db-core/src/__tests__/fixtures/store-links";
import { addMemory } from "@spider/memory";
import { addTodo } from "@spider/todo";
import { RunStore } from "../../../subagents/src/run-store";
import { emitLog } from "../../../subagents/src/run-events";
import { Value } from "typebox/value";
import { openSessionHistoryDb } from "../session-run-db";
import { registerStructuredTools } from "../structured-results";
import spiderExtension from "../extension";

const machine = "11111111-1111-4111-8111-111111111111";
// These fixtures are not Git worktrees. Keep Git discovery out of the tool tests.
vi.mock("../../../db-core/src/native-paths", async importOriginal => ({
  ...await importOriginal<typeof import("../../../db-core/src/native-paths")>(),
  discoverGit: (cwd: string) => ({ root: cwd }),
  gitCommonDir: () => undefined,
}));

const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { setGlobalDbPathForTests(null); vi.unstubAllEnvs(); for (const f of fixtures.splice(0)) f.close(); });

it("session search finds the caller's unroamed history without registration writes", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const global = createReplica("global", machine); fixtures.push(global);
  setGlobalDbPathForTests(global.db.raw.name);
  const local = join(global.root, "local"); mkdirSync(local);
  const db = openDbAt(join(local, ".spider", "project.db"), "worktree");
  try {
    db.prepare("INSERT INTO sessions(id,name,summary,started_at) VALUES ('caller','needle caller','needle summary',1)").run();
    db.prepare("INSERT INTO sessions_fts(id,name,summary,content) VALUES ('caller','needle caller','needle summary','needle transcript')").run();
    addTodo(db, "caller", "needle caller todo");
    const run = new RunStore(db).create({ sessionId: "caller", agent: "worker", task: "needle caller run" });
    emitLog(db, { runId: run.id, sessionId: "caller", summary: "needle caller history" });
    const eventId = db.prepare("SELECT uuid FROM run_events WHERE run_id=? AND type='log'").pluck().get(run.id);
    db.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('other','needle unrelated',1)").run();
    db.prepare("INSERT INTO sessions_fts(id,name,content) VALUES ('other','needle unrelated','needle private')").run();
    const before = global.db.prepare("SELECT * FROM projects").all();
    const tools = new Map<string, any>();
    spiderExtension(withPiEvents({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {}, on() {} } as never), hostUnitPorts);
    const ctx = { cwd: local, sessionManager: { getSessionId: () => "caller" } };
    const result = await tools.get("spider").execute("test", { action: "search", query: "needle", session: "caller" }, undefined, undefined, ctx);
    const text = JSON.stringify(result);
    expect(text).toContain("needle transcript"); expect(text).toContain("needle caller todo");
    expect(text).toContain("needle caller run"); expect(text).toContain("needle caller history");
    expect(text).not.toContain("unrelated"); expect(text).not.toContain("needle private");
    expect(global.db.prepare("SELECT * FROM projects").all()).toEqual(before);
    expect(global.db.prepare("SELECT * FROM roam_locations").all()).toEqual([]);
    const elsewhere = join(global.root, "elsewhere"); mkdirSync(elsewhere);
    bindSession(global.db, "caller", local);
    const bound = await tools.get("spider").execute("test", { action: "search", query: "needle", session: "caller" }, undefined, undefined, { ...ctx, cwd: elsewhere });
    expect(JSON.stringify(bound)).toContain("needle transcript");
    expect(existsSync(join(elsewhere, ".spider"))).toBe(false);

    // A parent tool call must not open the history writer for usage accounting.
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    db.prepare("UPDATE runs SET status='done' WHERE id=?").run(run.id);
    const implicit = await tools.get("spider").execute("test", { action: "search", query: "needle", kinds: ["run"], cwd: elsewhere }, undefined, undefined, { ...ctx, cwd: elsewhere });
    expect(implicit.details).toMatchObject([
      { id: eventId, snippet: "needle caller history" },
      { id: run.id, snippet: "needle caller run" },
    ]);
    expect(global.db.prepare("SELECT * FROM projects").all()).toEqual(before);
    expect(existsSync(join(elsewhere, ".spider"))).toBe(false);
    expect(db.prepare("SELECT count(*) FROM run_events WHERE type='spider_usage_reported'").pluck().get()).toBe(0);
    const unidentified = await tools.get("spider").execute("test", { action: "search", query: "needle", kinds: ["run"] }, undefined, undefined, { cwd: local });
    expect(unidentified.details).toEqual([]);
    expect(unidentified.content[0].text).toMatch(/explicit session/i);

    const overrideDb = openDbAt(join(elsewhere, ".spider", "project.db"), "worktree");
    try { addTodo(overrideDb, "other", "needle override todo"); } finally { overrideDb.close(); }
    const mixed = await tools.get("spider").execute("test", { action: "search", query: "needle", kinds: ["run", "todo"], cwd: elsewhere }, undefined, undefined, { ...ctx, cwd: elsewhere });
    expect(mixed.details.map((hit: { snippet: string }) => hit.snippet).sort()).toEqual([
      "needle caller history", "needle caller run", "needle override todo",
    ]);
    expect(global.db.prepare("SELECT project_key FROM projects").pluck().all()).toEqual([elsewhere]);
    expect(db.prepare("SELECT count(*) FROM run_events WHERE type='spider_usage_reported'").pluck().get()).toBe(0);
  } finally { db.close(); }
}, 5000);

it("finds exact caller run and event hits on the linked store through both tools", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const global = createReplica("global", machine);
  fixtures.push(global);
  setGlobalDbPathForTests(global.db.raw.name);
  const link = storeFixture(global.db, worktreeKey);
  linkVerifiedStore(global.db, link);
  const local = join(global.root, "local");
  mkdirSync(local);
  const source = openDbAt(link.file, "worktree", { allowRoamStoreCreation: true });
  try {
    source.exec("INSERT INTO sessions(id,name,started_at) VALUES ('remote-session','remote',1)");
    addTodo(source, "remote-session", "remote todo");
    const run = new RunStore(source).create({ sessionId: "remote-session", agent: "worker", task: "orchid task" });
    emitLog(source, { runId: run.id, sessionId: "remote-session", summary: "orchid history" });
    const eventId = source.prepare("SELECT uuid FROM run_events WHERE run_id=? AND type='log'").pluck().get(run.id);
    new RunStore(source).create({ sessionId: "other-session", agent: "worker", task: "orchid other run" });
    catalogReplica(global.db, worktreeKey, source);
    const before = global.db.prepare("SELECT * FROM projects").all();
    const tools = new Map<string, any>();
    const pi = { registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {}, on() {} };
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const ctx = { cwd: local, sessionManager: { getSessionId: () => "remote-session" } };
    const result = await tools.get("spider").execute("test", { action: "search", query: "orchid", kinds: ["run"] }, undefined, undefined, ctx);
    const hits = [
      { id: eventId, kind: "run", snippet: "orchid history" },
      { id: run.id, kind: "run", snippet: "orchid task" },
    ];
    expect(result.details).toMatchObject(hits);
    expect(global.db.prepare("SELECT * FROM projects").all()).toEqual(before);
    expect(existsSync(join(local, ".spider"))).toBe(false);
    registerStructuredTools(pi, tools.get("spider"), () => ({ secretScrub: true, injectionScan: true }));
    const structured = tools.get("spider_search");
    expect(structured.parameters.properties).toHaveProperty("session");
    expect(structured.parameters.properties.kinds.items.enum).toContain("run");
    const output = await structured.execute("test", { query: "orchid", kinds: ["run"] }, undefined, undefined, ctx);
    expect(output.structuredContent).toMatchObject({ outcome: "ok", hits });
    const explicit = await structured.execute("test", { query: "orchid", session: "other-session", kinds: ["run"] }, undefined, undefined, ctx);
    expect(explicit.structuredContent).toMatchObject({ outcome: "ok", hits: [{ kind: "run", snippet: "orchid other run" }] });
    expect(Value.Check(structured.outputSchema, output.structuredContent)).toBe(true);
    const todo = await tools.get("spider").execute("test", { action: "todo", op: "view", session: "remote-session" }, undefined, undefined, { cwd: local });
    expect(JSON.stringify(todo)).toContain("remote todo");
    expect(global.db.prepare("SELECT * FROM projects").all()).toEqual(before);
    expect(existsSync(join(local, ".spider"))).toBe(false);
  } finally { source.close(); }
}, 5000);

it("keeps cwd-scoped hits but never substitutes local history for a missing linked store", async ({ onTestFinished }) => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const global = createReplica("global", machine);
  let local: Db | undefined;
  onTestFinished(() => { try { local?.close(); } finally { global.close(); } });
  setGlobalDbPathForTests(global.db.raw.name);
  const link = storeFixture(global.db, worktreeKey);
  linkVerifiedStore(global.db, link);
  const source = openDbAt(link.file, "worktree", { allowRoamStoreCreation: true });
  try {
    new RunStore(source).create({ sessionId: "linked", agent: "worker", task: "orchid linked run" });
    catalogReplica(global.db, worktreeKey, source);
  } finally { source.close(); }
  const cwd = join(global.root, "override");
  mkdirSync(cwd);
  local = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  addTodo(local, "unrelated", "orchid local todo");
  new RunStore(local).create({ sessionId: "linked", agent: "worker", task: "orchid stale run" });
  new RunStore(local).create({ sessionId: "unrelated", agent: "worker", task: "orchid unrelated run" });
  const tools = new Map<string, any>();
  spiderExtension(withPiEvents({ registerTool: (tool: any) => tools.set(tool.name, tool), on() {} } as never), hostUnitPorts);
  const ctx = { cwd, sessionManager: { getSessionId: () => "linked" } };
  const search = { action: "search", query: "orchid", kinds: ["todo", "run"], cwd };
  recordLocation(global.db, { sessionId: "linked", stores: [worktreeKey, "worktree:fixture-repo:second"], home: null });
  const mixed = await tools.get("spider").execute("test", search, undefined, undefined, ctx);
  expect(mixed.details.map((hit: { snippet: string }) => hit.snippet).sort()).toEqual(["orchid linked run", "orchid local todo"]);
  expect.soft(mixed.content[0].text).toMatch(/only the first worktree store was searched/i);

  renameSync(link.file, `${link.file}.missing`);
  const missing = await tools.get("spider").execute("test", search, undefined, undefined, ctx);
  expect(missing.details).toMatchObject([{ kind: "todo", snippet: "orchid local todo" }]);
  expect(missing.content[0].text).toMatch(/history unavailable/i);
}, 5000);

it("keeps memory hits when reading the caller's run catalog throws", async ({ onTestFinished }) => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const global = createReplica("global", machine);
  onTestFinished(() => global.close());
  setGlobalDbPathForTests(global.db.raw.name);
  const cwd = join(global.root, "local");
  mkdirSync(cwd);
  const repo = openRepo(resolveProject(cwd));
  try { addMemory(repo, "repo", { category: "insight", content: "orchid memory" }); }
  finally { repo.close(); }
  recordLocation(global.db, { sessionId: "caller", stores: [worktreeKey], home: null });
  global.db.prepare("UPDATE roam_locations SET stores_json=? WHERE session_id='caller'").run("malformed fixture\nsecond line");
  const tools = new Map<string, any>();
  spiderExtension(withPiEvents({ registerTool: (tool: any) => tools.set(tool.name, tool), on() {} } as never), hostUnitPorts);
  const ctx = { cwd, sessionManager: { getSessionId: () => "caller" } };
  const mixed = await tools.get("spider").execute("test", { action: "search", query: "orchid", kinds: ["run", "memory"] }, undefined, undefined, ctx);
  expect(mixed.details).toMatchObject([{ kind: "memory", snippet: "orchid memory" }]);
  expect(mixed.content[0].text.split("\n").at(-1)).toMatch(/^run history unavailable: .+/i);
  expect(mixed.content[0].text).not.toContain("malformed");
}, 5000);

it("prefers the linked relocate placement to the first catalog store for caller run search", async ({ onTestFinished }) => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const global = createReplica("global", machine);
  onTestFinished(() => global.close());
  setGlobalDbPathForTests(global.db.raw.name);
  const cwd = join(global.root, "arrival");
  mkdirSync(cwd);
  const { worktree } = registerLinkedFolder(global.db, cwd);
  writeLocal(global.db, "relocate-managed", "linked", { version: 1, sessionId: "linked", machineId: machine, cwd, stores: [worktreeKey, repoKey] });
  const first = "worktree:fixture-repo:older";
  for (const [key, file, task] of [
    [first, replicaPath(global.db, first), "orchid catalog run"],
    [worktreeKey, worktree.file, "orchid placement run"],
  ] as const) {
    const db = openDbAt(file, "worktree", { allowRoamStoreCreation: true });
    try {
      db.prepare("UPDATE roam_meta SET store_key = ? WHERE id = 1").run(key);
      new RunStore(db).create({ sessionId: "linked", agent: "worker", task });
    } finally { db.close(); }
  }
  recordLocation(global.db, { sessionId: "linked", stores: [first, worktreeKey, repoKey], home: null });
  const tools = new Map<string, any>();
  spiderExtension(withPiEvents({ registerTool: (tool: any) => tools.set(tool.name, tool), on() {} } as never), hostUnitPorts);
  // Use parent mode for resolution, but not for unrelated startup probes.
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const history = openSessionHistoryDb(cwd, "linked");
  try { expect(history.dbPath).toBe(worktree.file); }
  finally { history.db.close(); }
  const ctx = { cwd, sessionManager: { getSessionId: () => "linked" } };
  const result = await tools.get("spider").execute("test", { action: "search", query: "orchid", kinds: ["run"] }, undefined, undefined, ctx);
  expect(result.details).toMatchObject([{ kind: "run", snippet: "orchid placement run" }]);
  expect(result.content[0].text).not.toMatch(/only the first worktree store was searched/i);
}, 5000);
