import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { openDbAt, paths } from "@spider/db-core";
import type { DigestMsg } from "@spider/memory";
import { registerOrganism, OrganismWorker, ORGANISM_DEFAULTS, CURATOR_DEFAULTS, type DrainReport, type OrganismTranscriptReader } from "../index.js";
import { makeOrgDb } from "./helpers/tmpdb";

let databases: ReturnType<typeof makeOrgDb> | undefined;
beforeEach(() => vi.stubEnv("PI_SUBAGENT_CHILD", "0"));
afterEach(() => { databases?.cleanup(); databases = undefined; vi.unstubAllEnvs(); });

it.each(["session_before_compact", "session_shutdown"])("%s captures prose without accessing tool output", async event => {
  databases = makeOrgDb();
  const { db, repoDb } = databases;
  const root = dirname(db.raw.name);
  let finish!: (report: DrainReport) => void, fail!: (error: unknown) => void;
  const receipt = new Promise<DrainReport>((resolve, reject) => { finish = resolve; fail = reject; });
  const worker = new OrganismWorker({
    db: repoDb, globalDb: repoDb, worktreeDb: db,
    project: { projectKey: root, realPath: root, cwd: root, worktreeRoot: root,
      dbPath: db.raw.name, repoDbPath: repoDb.raw.name, stateRoot: root, storage: "native" },
    getEmbedder: async () => null, makeModel: () => null,
    org: { ...ORGANISM_DEFAULTS, passes: { ...ORGANISM_DEFAULTS.passes } }, curator: { ...CURATOR_DEFAULTS }, onDrainReport: finish,
  });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); } };
  registerOrganism(pi, pi, () => worker, (_phase, error) => fail(error));
  const branch = [
    { type: "message", message: { role: "user", content: "Keep the selected approach." } },
    { type: "message", message: { role: "toolResult", get content(): never { throw new Error("Excluded output was read"); } } },
    { type: "message", message: { role: "assistant", content: "Confirmed." } },
  ];
  await handlers.get(event)!({ branchEntries: branch }, { sessionManager: { getSessionId: () => "capture", getBranch: () => branch } });
  const report = await receipt;
  expect(report.inputs.messages).toBe(2);
  expect(report.errors).toEqual([]);
});

function captureFixture(readTranscript?: OrganismTranscriptReader) {
  const root = mkdtempSync(join(paths.scratch("worktree", process.cwd()), "prose-capture-"));
  let db: ReturnType<typeof openDbAt> | undefined, repoDb: ReturnType<typeof openDbAt> | undefined;
  let globalDb: ReturnType<typeof openDbAt> | undefined, worker: OrganismWorker | undefined;
  onTestFinished(async () => {
    let failure: unknown;
    try { await worker?.pause(); } catch (error) { failure = error; }
    for (const handle of [globalDb, db, repoDb]) {
      try { handle?.close(); } catch (error) { failure ??= error; }
    }
    try { rmSync(root, { recursive: true, force: true }); } catch (error) { failure ??= error; }
    if (failure) throw failure;
  });
  const dbPath = join(root, "worktree.db"), repoDbPath = join(root, "repo.db");
  db = openDbAt(dbPath, "worktree");
  repoDb = openDbAt(repoDbPath, "repo");
  globalDb = openDbAt(join(root, "global.db"), "global");
  let finish!: (report: DrainReport) => void;
  const receipt = new Promise<DrainReport>(resolve => { finish = resolve; });
  const delivered: DigestMsg[][] = [];
  worker = new OrganismWorker({
    db: repoDb, globalDb, worktreeDb: db,
    project: { projectKey: root, realPath: root, cwd: root, worktreeRoot: root, dbPath, repoDbPath, stateRoot: root, storage: "native" },
    getEmbedder: async () => null,
    makeModel: () => ({ async complete(_system, messages) {
      delivered.push([...messages]);
      return '{"memory":[],"skills":[],"todos":[]}';
    } }),
    org: { ...ORGANISM_DEFAULTS, passes: {
      learning: true, runMemoryTodo: false, todoMemory: false, consolidation: false, reflection: false, insights: false,
    } },
    curator: CURATOR_DEFAULTS,
    onDrainReport: finish,
  });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const setupErrors: unknown[] = [];
  const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); } };
  const setupError = (_phase: string, error: unknown) => setupErrors.push(error);
  registerOrganism(pi, pi, () => worker!, setupError, undefined, undefined, readTranscript);
  const emit = (name: string, event: unknown, sessionManager: object) =>
    handlers.get(name)!(event, { sessionManager: { getSessionId: () => "prose", ...sessionManager } });
  return { worker, receipt, delivered, emit, setupErrors };
}

const billingTime = "2026-10-04T12:00:00.000Z";
function user(id: string, parentId: string | null, content: string): SessionEntry {
  return { id, parentId, timestamp: billingTime, type: "message", message: { role: "user", timestamp: 1, content } };
}

it.each([
  ["stock", "session_before_compact"], ["windowed", "session_before_compact"],
  ["stock", "session_shutdown"], ["windowed", "session_shutdown"],
] as const)("captures windowed prose at the right leaf before async work (%s, %s)", async (mode, hook) => {
  const old = user("old", null, "Keep the old user message.");
  const checkpoint: SessionEntry = { type: "compaction", id: "checkpoint", parentId: old.id,
    firstKeptEntryId: "checkpoint", summary: "Summarized prose", timestamp: billingTime, tokensBefore: 100 };
  const assistant: SessionEntry = { type: "message", id: "answer", parentId: checkpoint.id, timestamp: billingTime,
    message: { role: "assistant", content: [{ type: "text", text: "Keep the assistant answer too." }], api: "openai-responses",
      provider: "fixture", model: "fixture", timestamp: 1, stopReason: "stop", usage: { input: 8, output: 0, cacheRead: 0,
        cacheWrite: 0, totalTokens: 8, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
  const tool: SessionEntry = { type: "message", id: "tool", parentId: assistant.id, timestamp: billingTime, message: {
    role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "Do not learn from tools." }], timestamp: 2, isError: false,
  } };
  const snapshot = [old, checkpoint, assistant, tool];
  const late = user("late", tool.id, "A hook appended this after preparation.");
  const sibling = user("sibling", checkpoint.id, "This belongs to another branch.");
  const rows = [...snapshot, late, sibling];
  let leaf = hook === "session_before_compact" ? late.id : tool.id;
  const getBranch = vi.fn(() => leaf === tool.id ? snapshot : leaf === late.id ? [...snapshot, late] : [old, checkpoint, sibling]);
  const getSessionFile = vi.fn(() => null);
  const branchEntries = vi.fn(() => snapshot);
  const event = { branchLeafId: tool.id, get branchEntries() { return branchEntries(); } };
  const bodies: string[] = [];
  const readTranscript: OrganismTranscriptReader = (_manager, snapshot) => {
    if (mode === "stock") return { kind: "stock" };
    const target = snapshot ? (snapshot.event as { branchLeafId: string }).branchLeafId : leaf;
    const byId = new Map(rows.map(row => [row.id, row])), path: SessionEntry[] = [];
    for (let row = byId.get(target); row; row = row.parentId === null ? undefined : byId.get(row.parentId)) path.push(row);
    const prose = path.reverse().filter(row => row.type === "message" && (row.message.role === "user" || row.message.role === "assistant"));
    bodies.push(...prose.map(row => row.id));
    return { kind: "known", value: prose };
  };
  const f = captureFixture(readTranscript);
  const manager = { getBranch, getSessionFile };

  const pending = f.emit(hook, event, manager);
  leaf = sibling.id;
  await pending;
  expect(f.setupErrors).toEqual([]);
  const report = await f.receipt;
  expect(report.inputs.messages).toBe(2);
  expect(report.errors).toEqual([]);
  expect(f.delivered).toEqual([[{ role: "user", content: "Keep the old user message." }, { role: "assistant", content: "Keep the assistant answer too." }]]);
  expect(branchEntries).toHaveBeenCalledTimes(mode === "stock" && hook === "session_before_compact" ? 2 : 0);
  expect(getBranch).toHaveBeenCalledTimes(mode === "stock" && hook === "session_shutdown" ? 1 : 0);
  expect(getSessionFile).not.toHaveBeenCalled();
  expect(bodies).toEqual(mode === "windowed" ? ["old", "answer"] : []);
});

it("reports unavailable prose without starting a drain from partial data or a file", async () => {
  const f = captureFixture(() => ({ kind: "unknown" }));
  const old = user("old", null, "Known before failure");
  const unreadable = user("broken", old.id, "Unreadable cold message");
  const getBranch = vi.fn(() => [old, unreadable]);
  const getSessionFile = vi.fn(() => null);
  const manager = { getBranch, getSessionFile };
  await f.emit("session_shutdown", { reason: "quit" }, manager);
  expect(f.setupErrors).toEqual([new Error("Session history is unavailable")]);
  expect(f.worker.getLastDrain()).toBeUndefined();
  expect(f.delivered).toEqual([]);
  expect(getBranch).not.toHaveBeenCalled();
  expect(getSessionFile).not.toHaveBeenCalled();
});
