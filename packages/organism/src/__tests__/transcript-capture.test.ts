import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { openDbAt, paths } from "@spider/db-core";
import type { DigestMsg } from "@spider/memory";
import { readOrganismTranscript } from "../../../host/src/session-history.js";
import spiderExtension from "../../../host/src/extension.js";
import { hostUnitPorts, withPiEvents } from "../../../host/src/__tests__/fixtures/pi-events.js";
import { billedAssistant, billingTime, windowedHistory } from "../../../host/src/__tests__/fixtures/windowed-session.js";
import * as processIdentity from "../../../subagents/src/process-identity.js";
import * as organism from "../index.js";
import { registerOrganism, OrganismWorker, ORGANISM_DEFAULTS, CURATOR_DEFAULTS, type DrainReport } from "../index.js";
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

function captureFixture(viaHost = false) {
  const root = mkdtempSync(join(paths.scratch("worktree", process.cwd()), "prose-capture-"));
  const dbPath = join(root, "worktree.db"), repoDbPath = join(root, "repo.db");
  const db = openDbAt(dbPath, "worktree"), repoDb = openDbAt(repoDbPath, "repo");
  const globalDb = openDbAt(join(root, "global.db"), "global");
  let finish!: (report: DrainReport) => void;
  const receipt = new Promise<DrainReport>(resolve => { finish = resolve; });
  const delivered: DigestMsg[][] = [];
  const worker = new OrganismWorker({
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
  onTestFinished(async () => {
    await worker.pause();
    globalDb.close(); db.close(); repoDb.close();
    rmSync(root, { recursive: true, force: true });
  });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const setupErrors: unknown[] = [];
  const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); } };
  const setupError = (_phase: string, error: unknown) => setupErrors.push(error);
  if (viaHost) {
    const register = registerOrganism;
    // Keep the reader and gates supplied by the real Host registration. Use
    // the case-local worker so this test needs no repository or session setup.
    const bind = vi.spyOn(organism, "registerOrganism").mockImplementation((host, _pi, _deps, _onError, admitted, reload, read) =>
      register(host, pi, () => worker, setupError, admitted, reload, read));
    const startTime = vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-process-start");
    try { spiderExtension(withPiEvents({ on: () => () => {}, registerEntryRenderer() {}, sendMessage() {}, appendEntry() {} }) as never, hostUnitPorts); }
    finally { startTime.mockRestore(); bind.mockRestore(); }
  } else {
    registerOrganism(pi, pi, () => worker, setupError, undefined, undefined, readOrganismTranscript);
  }
  const emit = (name: string, event: unknown, sessionManager: object) =>
    handlers.get(name)!(event, { sessionManager: { getSessionId: () => "prose", ...sessionManager } });
  return { worker, receipt, delivered, emit, setupErrors };
}

function user(id: string, parentId: string | null, content: string): SessionEntry {
  return { id, parentId, timestamp: billingTime, type: "message", message: { role: "user", timestamp: 1, content } };
}

it.each([
  ["stock", "session_before_compact"], ["windowed", "session_before_compact"],
  ["stock", "session_shutdown"], ["windowed", "session_shutdown"],
] as const)("captures windowed prose at the right leaf before async work (%s, %s)", async (mode, hook) => {
  const f = captureFixture(mode === "windowed" && hook === "session_before_compact");
  const old = user("old", null, "Keep the old user message.");
  const checkpoint: SessionEntry = { type: "compaction", id: "checkpoint", parentId: old.id,
    firstKeptEntryId: "checkpoint", summary: "Summarized prose", timestamp: billingTime, tokensBefore: 100 };
  const assistant = billedAssistant("answer", checkpoint.id, 8);
  assistant.message.content = [{ type: "text", text: "Keep the assistant answer too." }];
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
  const manager = { ...(mode === "windowed" ? windowedHistory(() => rows, () => leaf, { readBody: row => bodies.push(row.id) }) : {}), getBranch, getSessionFile };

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
  const f = captureFixture();
  const old = user("old", null, "Known before failure");
  const unreadable = user("broken", old.id, "Unreadable cold message");
  const getBranch = vi.fn(() => [old, unreadable]);
  const getSessionFile = vi.fn(() => null);
  const manager = { ...windowedHistory(() => [old, unreadable], () => unreadable.id, { readBody(row) {
    if (row.id === unreadable.id) throw Error("Unreadable cold prose");
  } }), getBranch, getSessionFile };
  await f.emit("session_shutdown", { reason: "quit" }, manager);
  expect(f.setupErrors).toEqual([new Error("Session history is unavailable")]);
  expect(f.worker.getLastDrain()).toBeUndefined();
  expect(f.delivered).toEqual([]);
  expect(getBranch).not.toHaveBeenCalled();
  expect(getSessionFile).not.toHaveBeenCalled();
});
