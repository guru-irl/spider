import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDb, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { V13 } from "../../../db-core/src/__tests__/fixtures/historical-schemas";
import { createReplica } from "@spider/db-core/testutil";
import { catalogReplica, recordLocation, replicaPath } from "@spider/db-core/roam/catalog";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { createExportPolicy } from "@spider/db-core/roam/event-policy";
import { exportBatch } from "@spider/db-core/roam/export";
import { openDbAt } from "@spider/db-core";
import { addMemory } from "@spider/memory";
import { RunStore } from "../../../subagents/src/run-store";
import { emitLog } from "../../../subagents/src/run-events";
import { runSearch, runSessionSearch } from "../actions/search";
import { seedConversation } from "./helpers/conversations";

const machine = "11111111-1111-4111-8111-111111111111";
const key = "worktree:fixture-repo:fixture-workspace" as const;
const fixtures: ReturnType<typeof createReplica>[] = [];
const replicas: Db[] = [];
afterEach(() => {
  setGlobalDbPathForTests(null);
  for (const db of replicas.splice(0)) if (db.raw.open) db.close();
  for (const f of fixtures.splice(0)) f.close();
});

function setup() {
  const global = createReplica("global", machine), local = createReplica("worktree", machine), repo = createReplica("repo", machine);
  fixtures.push(global, local, repo);
  setGlobalDbPathForTests(global.db.raw.name);
  mkdirSync(join(global.root, "roam", "stores"), { recursive: true, mode: 0o700 });
  const remote = openDbAt(replicaPath(global.db, key), "worktree", { allowRoamStoreCreation: true });
  replicas.push(remote);
  remote.prepare("UPDATE roam_meta SET store_key = ? WHERE id = 1").run(key);
  for (const id of ["selected", "other"]) {
    remote.prepare("INSERT INTO sessions(id,name,summary,started_at) VALUES (?, ?, ?, 1)").run(id, `needle ${id}`, `summary ${id}`);
    remote.prepare("INSERT INTO sessions_fts(id,name,summary,content) VALUES (?, ?, ?, ?)").run(id, `needle ${id}`, `summary ${id}`, `needle text ${id}`);
    const run = new RunStore(remote).create({ sessionId: id, agent: "worker", task: `needle run ${id}` });
    emitLog(remote, { runId: run.id, sessionId: id, summary: `needle history ${id}` });
  }
  remote.prepare("INSERT INTO content(source,chunk,created_at) VALUES ('source', 'needle indexed content', 1)").run();
  addMemory(repo.db, "repo", { category: "insight", content: "needle memory" });
  catalogReplica(global.db, key, remote);
  local.db.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('local','needle local',1)").run();
  local.db.prepare("INSERT INTO sessions_fts(id,name,content) VALUES ('local','needle local','local text')").run();
  return { global, local, repo, remote, ctx: { db: local.db, repoDb: repo.db, globalDb: global.db, cwd: global.root } };
}

it("replica session search matches metadata and notes text stays on origin", async () => {
  const f = setup();
  const origin = "22222222-2222-4222-8222-222222222222";
  const source = createReplica("worktree", origin);
  fixtures.push(source);
  try {
    source.db.exec("UPDATE roam_meta SET capture_enabled = 1; INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('remote-text',1,'active')");
    source.db.prepare("INSERT INTO sessions(id,name,summary,reason,started_at,origin_machine) VALUES ('remote-text','portable name',?,'reasonneedle',1,?)").run(`portable summary ${"x".repeat(400)}`, origin);
    source.db.prepare("INSERT INTO sessions_fts(id,name,summary,content) VALUES ('remote-text','portable name','portable summary','secrettranscript')").run();
    const artifact = await exportBatch(source.db, { after: 0, targetBytes: 1024 * 1024, batchId: "metadata-transfer" }, createExportPolicy((_path, originMachine) => ({ machineId: originMachine, reference: "unavailable" })));
    const now = Date.now();
    const batch = await validateBatch(artifact, { storeKey: key, senderMachine: origin, senderStream: artifact.header.senderStream, now });
    applyBatch(f.remote, batch, { hubMachine: machine, effects: createReplicaEffects(() => {}), now, sessionHome: () => null });
    catalogReplica(f.global.db, key, f.remote);
    const result = await runSearch({ query: "reasonneedle", session: "remote-text", kinds: ["session"] }, f.ctx);
    expect(result.details).toHaveLength(1);
    expect(result.text).toContain("portable name");
    expect(result.text).toContain("portable summary");
    expect(result.text).toMatch(/transcript text.*origin/i);
    expect(result.text).not.toContain("secrettranscript");
    const transcript = await runSearch({ query: "secrettranscript", session: "remote-text", kinds: ["session"] }, f.ctx);
    expect(transcript.details).toEqual([]);
  } finally { f.remote.close(); }
}, 5000);

it("session search returns only that session's rows", async () => {
  const f = setup();
  try {
    const result = await runSearch({ query: "needle", session: "selected" }, f.ctx);
    const text = JSON.stringify(result.details);
    expect(text).toContain("needle selected");
    expect(text).toContain("needle text selected");
    expect(text).toContain("needle run selected");
    expect(text).toContain("needle history selected");
    expect(text).not.toContain("other");
    expect(text).not.toContain("local");
  } finally { f.remote.close(); }
}, 5000);

it("keeps the newest run and event when the run history exceeds the limit", async ({ onTestFinished }) => {
  const store = createReplica("worktree", machine);
  onTestFinished(() => store.close());
  const run = store.db.prepare("INSERT INTO runs(id,session_id,agent,status,task,started_at) VALUES (?,'caller','worker','done',?,?)");
  run.run("run-z", "needle oldest run", 10);
  run.run("run-a", "needle newest run", 30);
  run.run("run-b", "needle middle run", 20);
  const event = store.db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('run-a','caller',?,'log',?)");
  event.run(40, "needle newest event");
  event.run(25, "needle old event");
  event.run(15, "needle oldest event");
  const args = { query: "needle", limit: 2 };
  const ctx = { db: store.db, repoDb: store.db, cwd: store.root };
  const callerRuns = runSessionSearch({ ...args, session: "caller", kinds: ["run"] }, undefined, store.db);
  const expected = ["needle newest event", "needle newest run"];
  expect(callerRuns.details.map(hit => hit.snippet)).toEqual(expected);
  const mixed = await runSearch({ ...args, kinds: ["run", "memory"] }, { ...ctx, callerRuns });
  expect(mixed.details.map(hit => hit.snippet)).toEqual(expected);
}, 5000);

it("session search excludes memory and content", async () => {
  const f = setup();
  try {
    const result = await runSearch({ query: "needle", session: "selected", kinds: ["memory", "content"] }, f.ctx);
    expect(result.details).toEqual([]);
    expect(result.text).not.toMatch(/error|not found/i);
  } finally { f.remote.close(); }
}, 5000);

it("searches an uncataloged local session without crossing its boundary", async () => {
  const f = setup();
  try {
    const run = new RunStore(f.local.db).create({ sessionId: "local", agent: "worker", task: "needle local run" });
    emitLog(f.local.db, { runId: run.id, sessionId: "local", summary: "needle local history" });
    f.local.db.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('local-other','needle unrelated',1)").run();
    f.local.db.prepare("INSERT INTO sessions_fts(id,name,content) VALUES ('local-other','needle unrelated','needle private')").run();
    const other = new RunStore(f.local.db).create({ sessionId: "local-other", agent: "worker", task: "needle unrelated run" });
    emitLog(f.local.db, { runId: other.id, sessionId: "local-other", summary: "needle unrelated history" });
    const result = await runSearch({ query: "needle", session: "local" }, f.ctx);
    const text = JSON.stringify(result.details);
    expect(text).toContain("needle local");
    expect(text).toContain("needle local run");
    expect(text).toContain("needle local history");
    expect(text).not.toContain("unrelated");
    expect(text).not.toContain("selected");
  } finally { f.remote.close(); }
}, 5000);

it("does not discover sessions or repository hits from the retired index", async () => {
  const f = setup();
  const legacy = openDb(join(f.local.root, "orphan-v13.db"));
  try {
    legacy.exec(V13.worktree);
    legacy.exec(`INSERT INTO todos(session_id,seq,text,created_at) VALUES ('orphan',1,'needle orphan',1);
      INSERT INTO todos_fts(rowid,text) SELECT id,text FROM todos`);
    const ctx = { ...f.ctx, db: legacy };
    const result = await runSearch({ query: "needle", session: "orphan" }, ctx);
    expect(result.details).toEqual([]);
    expect(result.text).toMatch(/session not found/i);
    expect(JSON.stringify(await runSearch({ query: "needle" }, ctx))).not.toContain("needle orphan");
    expect((await runSearch({ query: "needle", kinds: ["todo"] }, ctx)).text).toMatch(/ledger/i);
  } finally { legacy.close(); f.remote.close(); }
}, 5000);

it("reports a cataloged but unavailable replica without mislabeling it as unknown", async () => {
  const f = setup();
  try {
    f.local.db.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('missing-replica','needle stale',1)").run();
    recordLocation(f.global.db, { sessionId: "missing-replica", stores: ["worktree:fixture-repo:missing"], home: null });
    const result = await runSearch({ query: "needle", session: "missing-replica" }, f.ctx);
    expect(result.details).toEqual([]);
    expect(result.text).toMatch(/unavailable/i);
    expect(result.text).not.toMatch(/not found/i);
  } finally { f.remote.close(); }
}, 5000);

it("searches real schema-13 local history without migration or a roaming catalog", async () => {
  const f = setup();
  const legacy = openDb(join(f.local.root, "worktree-v13.db")), global = openDb(join(f.local.root, "global-v13.db"));
  try {
    legacy.exec(V13.worktree); legacy.raw.pragma("user_version = 13");
    global.exec(V13.global); global.raw.pragma("user_version = 13");
    legacy.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('legacy','needle session',1)").run();
    legacy.prepare("INSERT INTO sessions_fts(id,name,content) VALUES ('legacy','needle session','needle transcript')").run();
    legacy.prepare("INSERT INTO todos(session_id,seq,text,created_at) VALUES ('legacy',1,'needle todo',1)").run();
    legacy.prepare("INSERT INTO todos_fts(rowid,text) SELECT id,text FROM todos WHERE session_id='legacy'").run();
    legacy.prepare("INSERT INTO runs(id,session_id,agent,status,task) VALUES ('legacy-run','legacy','worker','done','needle run')").run();
    legacy.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary) VALUES ('legacy-run','legacy',1,'log','needle history')").run();
    const result = await runSearch({ query: "needle", session: "legacy" }, { ...f.ctx, db: legacy, globalDb: global });
    const text = JSON.stringify(result.details);
    expect(text).toContain("needle transcript"); expect(text).not.toContain("needle todo");
    expect(text).toContain("needle run"); expect(text).toContain("needle history");
    expect(legacy.pragma("user_version")).toBe(13); expect(global.pragma("user_version")).toBe(13);
  } finally { legacy.close(); global.close(); f.remote.close(); }
}, 5000);

it("ranks only the caller's runs alongside ordinary worktree and repo hits", async () => {
  const f = setup();
  new RunStore(f.local.db).create({ sessionId: "selected", agent: "worker", task: "needle stale run" });
  const args = { query: "needle", kinds: ["run", "session", "memory"] };
  const ctx = { ...f.ctx, callerRuns: runSessionSearch({ query: args.query, session: "selected", kinds: ["run"] }, f.global.db) };
  const result = await runSearch(args, ctx);
  expect(result.details).toHaveLength(4);
  expect(result.details).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "run", snippet: "needle run selected", rrfScore: expect.any(Number) }),
    expect.objectContaining({ kind: "run", snippet: "needle history selected", rrfScore: expect.any(Number) }),
    expect.objectContaining({ kind: "session", id: "local" }),
    expect.objectContaining({ kind: "memory", snippet: "needle memory" }),
  ]));
  expect((await runSearch({ ...args, limit: 1 }, ctx)).details).toEqual(result.details.slice(0, 1));
  const defaults = await runSearch({ query: "needle" }, ctx);
  expect(defaults.details.map(row => row.kind).sort()).toEqual(["memory", "session"]);
});

it("does not substitute local runs when the caller's known replica is missing", async () => {
  const f = setup();
  recordLocation(f.global.db, { sessionId: "selected", stores: ["worktree:fixture-repo:missing"], home: null });
  new RunStore(f.local.db).create({ sessionId: "selected", agent: "worker", task: "needle stale caller" });
  new RunStore(f.local.db).create({ sessionId: "local", agent: "worker", task: "needle unrelated run" });
  const args = { query: "needle", kinds: ["run"] };
  const callerRuns = runSessionSearch({ ...args, session: "selected" }, f.global.db);
  const ctx = { ...f.ctx, callerRuns };
  const runs = await runSearch(args, ctx);
  expect(runs.details).toEqual([]);
  expect(runs.text).toMatch(/history unavailable/i);
  const mixed = await runSearch({ query: "needle", kinds: ["run", "memory"] }, ctx);
  expect(mixed.details).toMatchObject([{ kind: "memory", snippet: "needle memory" }]);
  expect(mixed.text).toMatch(/history unavailable/i);
});

it("honors around before an explicit session or caller run lookup", async () => {
  const f = setup();
  const date = "2026-10-02T17:27:00.000Z";
  seedConversation(f.repo.db, { sessionId: "indexed", startedAt: date, messages: [
    { entryAt: date, entryId: "entry", part: 0, kind: "user", text: "needle conversation" },
  ] });
  const result = await runSearch({ around: "conv:indexed:2", session: "other", query: "needle", kinds: ["run"] }, f.ctx);
  expect(result.details).toMatchObject([{ id: "conv:indexed:2", kind: "conversation", snippet: "needle conversation" }]);
});

it("unknown session search does not fall back", async () => {
  const f = setup();
  try {
    const result = await runSearch({ query: "needle", session: "unknown" }, f.ctx);
    expect(result.details).toEqual([]);
    expect(result.text).toMatch(/session not found/i);
  } finally { f.remote.close(); }
}, 5000);

it("does not include global memory in ordinary search", async () => {
  const f = setup();
  try {
    addMemory(f.global.db, "global", { category: "insight", content: "needle global sentinel" });
    const result = await runSearch({ query: "needle" }, f.ctx);
    expect(JSON.stringify(result.details)).toContain("needle memory");
    expect(JSON.stringify(result.details)).not.toContain("needle global sentinel");
  } finally { f.remote.close(); }
}, 5000);

it("default search retains current worktree scope", async () => {
  const f = setup();
  try {
    const result = await runSearch({ query: "needle", kinds: ["session"] }, f.ctx);
    expect(result.details.map(row => row.id)).toEqual(["local"]);
  } finally { f.remote.close(); }
}, 5000);
