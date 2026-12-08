import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore, type FauxResponseFactory, type Message } from "@earendil-works/pi-ai";
import { openDbAt, paths } from "@spider/db-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configValues, controlConfig } from "../control";
import { createHostSessionFixture } from "../__tests__/fixtures/pi-events";
import { windowedHistory } from "../__tests__/fixtures/windowed-session.js";
import { protectAdmissionApi, type Admission, type AdmissionGate } from "../roam/admission";
import { executeDecisionAction } from "./actions";
import { registerDecisionSessions } from "./session";
import { openDecisionStore } from "./store";
import { installStatusNudge } from "./status-nudge";

const nudge = "Update the Spider status report now with spider status set.";
const minute = 60_000;
let cwd: string;
beforeEach(() => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  cwd = mkdtempSync(join(paths.globalRoot, "decisions-nudge-"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(cwd, { force: true, recursive: true });
});
function wire(pi: ExtensionAPI, now: () => number, minutes = () => 20) {
  const sessions = registerDecisionSessions(pi, () => true, {
    openStore(root, id, history) {
      const db = openDbAt(join(root, "project.db"), "worktree");
      return { store: openDecisionStore(db, id, history), close: () => db.close() };
    },
  });
  const dispose = installStatusNudge(pi, { active: sessions.active, minutes, now });
  return { ...sessions, dispose };
}
function controlled(manager: SessionManager, minutes?: () => number, gate?: AdmissionGate) {
  const notices: string[] = [];
  const fixture = createHostSessionFixture({ cwd, sessionId: manager.getSessionId(), sessionManager: manager, notify: text => notices.push(text) });
  const api = { ...fixture.pi, appendEntry: manager.appendCustomEntry.bind(manager) } as unknown as ExtensionAPI;
  const mounted = wire(gate ? protectAdmissionApi(api, gate) : api, () => performance.now(), minutes);
  function emit(type: string, extra = {}) {
    for (const handler of fixture.hooks.get(type) ?? []) handler({ type, ...extra }, fixture.ctx);
  }
  return {
    ...mounted, emit, manager: fixture.ctx.sessionManager, notices,
    reminders: () => manager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "spider.status_nudge"),
    start: () => emit("session_start", { reason: "startup" }),
    shutdown: () => emit("session_shutdown", { reason: "reload" }),
  };
}

it("counts only active time and appends at most one reminder per window", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const manager = SessionManager.inMemory(cwd);
  let pi = controlled(manager);
  pi.start();
  try {
    vi.advanceTimersByTime(120 * minute);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(0);
    pi.emit("agent_start");
    vi.advanceTimersByTime(19 * minute + 59_000);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(0);
    vi.advanceTimersByTime(1_000);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(1);
    for (let turn = 0; turn < 3; turn++) pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(1);
    vi.advanceTimersByTime(20 * minute);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(2);

    const session = pi.active()!;
    executeDecisionAction({ action: "status", op: "set", headline: "Cache is ready", done: [], now: ["Test writes"], next: ["Review results"] },
      { store: session.store, canPost: true, onChange: change => session.notify(change) });
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(2);
    vi.advanceTimersByTime(10 * minute);
    pi.emit("agent_end");
    vi.advanceTimersByTime(120 * minute);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(2);
    pi.shutdown();
    pi.dispose();

    pi = controlled(manager);
    pi.start();
    pi.emit("agent_start");
    vi.advanceTimersByTime(10 * minute - 1);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(3);
    vi.advanceTimersByTime(61 * minute);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(4);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(4);
  } finally { pi.shutdown(); pi.dispose(); }

  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const child = controlled(manager);
  child.start();
  try {
    child.emit("agent_start");
    vi.advanceTimersByTime(20 * minute);
    child.emit("turn_end");
    expect(child.reminders()).toHaveLength(4);
  } finally { child.shutdown(); child.dispose(); }
});

it.each(["stock", "windowed", "wrong-report", "unreadable"])("uses the physical status clock without inventing elapsed time (%s)", mode => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const manager = SessionManager.inMemory(cwd), sessionId = manager.getSessionId();
  const root = manager.appendCustomEntry("root", {});
  const checkpoint = (sessionId: string, reportVersion: number, activeMs: number) => ({ sessionId, reportVersion, activeMs, lastNudgeAtActiveMs: 0 });
  manager.appendCustomEntry("spider.status-clock", checkpoint(sessionId, 0, (mode === "wrong-report" ? 20 : 18) * minute));
  const latest = manager.appendCustomEntry("spider.status-clock", checkpoint(sessionId, mode === "wrong-report" ? 1 : 0, 19 * minute));
  manager.appendCustomEntry("spider.status-clock", checkpoint("other-session", 0, 0));
  manager.branch(root);
  manager.appendCustomEntry("active-branch", {});
  const pi = controlled(manager), full = vi.spyOn(pi.manager, "getEntries");
  if (mode !== "stock") Object.assign(pi.manager, windowedHistory(() => manager.getEntries(), () => manager.getLeafId(), {
    readBody(row) { if (mode === "unreadable" && row.id === latest) throw Error("Cold clock unreadable"); },
  }));
  try {
    pi.start();
    pi.emit("agent_start");
    vi.advanceTimersByTime(minute);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(mode === "wrong-report" || mode === "unreadable" ? 0 : 1);
    pi.emit("agent_end");
    expect(full).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
    if (mode === "unreadable") {
      expect(pi.notices).toEqual([expect.stringMatching(/saved status clock.*history is unavailable/)]);
      expect(manager.getEntries().filter(row => row.type === "custom" && row.customType === "spider.status-clock")).toHaveLength(3);
    }
  } finally { pi.shutdown(); pi.dispose(); }
});

it("uses configured active minutes and reports invalid values with fallback", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const key = "decisions.statusNudgeMinutes";
  const local = join(cwd, "local"), global = join(cwd, "global");
  mkdirSync(local); mkdirSync(global);
  expect(() => controlConfig("set", cwd, key, Infinity)).toThrow(/positive finite/);
  writeFileSync(join(local, "config.json"), JSON.stringify({ [key]: 5 }));
  const read = () => configValues(cwd, local, global);
  expect(read().config[key]).toBe(5);
  const pi = controlled(SessionManager.inMemory(cwd), () => Number(read().config[key]));
  pi.start();
  try {
    pi.emit("agent_start");
    vi.advanceTimersByTime(5 * minute);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(1);
    writeFileSync(join(local, "config.json"), JSON.stringify({ [key]: 0 }));
    expect(read().errors).toContainEqual(expect.stringContaining(`invalid ${key}`));
    expect(read().config[key]).toBe(20);
    vi.advanceTimersByTime(5 * minute);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(1);
  } finally { pi.shutdown(); pi.dispose(); }
});

it("retries a reminder at the next turn boundary if admission blocked the send", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  let kind: Admission["kind"] = "ordinary";
  const inspect = (): Admission => ({ kind, home: null, blockers: [] });
  const pi = controlled(SessionManager.inMemory(cwd), undefined, {
    inspect, refreshInitialHome: async () => inspect(), whenSettled: async () => inspect(),
    async close() {}, async freeze() {}, async unfreeze() {},
  });
  pi.start();
  try {
    pi.emit("agent_start");
    vi.advanceTimersByTime(20 * minute);
    kind = "control-only";
    expect(() => pi.emit("turn_end")).not.toThrow();
    expect(pi.reminders()).toHaveLength(0);

    // No clock advance: a failed append must not consume this window.
    kind = "ordinary";
    pi.emit("turn_end");
    expect(pi.reminders()).toMatchObject([{ content: nudge, display: false }]);
    pi.emit("turn_end");
    expect(pi.reminders()).toHaveLength(1);
  } finally { pi.shutdown(); pi.dispose(); }
});

async function runToolLoop(crossAfterTurn?: number) {
  const root = mkdtempSync(join(cwd, "transcript-"));
  let now = 0;
  let turns = 0;
  const requests: Message[][] = [];
  const faux = fauxProvider({ models: [{ id: "decisions-nudge-test" }], tokensPerSecond: 100000 });
  const capture: FauxResponseFactory = context => {
    requests.push(structuredClone(context.messages));
    const turn = requests.length;
    if (turn === crossAfterTurn) now = 20 * minute;
    return turn <= 2
      ? fauxAssistantMessage(fauxToolCall("fixture_tool", {}, { id: `call-${turn}` }), { stopReason: "toolUse" })
      : fauxAssistantMessage("Done.");
  };
  // Leave one response available so an unexpected extra turn is observable.
  faux.setResponses([capture, capture, capture, capture]);
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings, noExtensions: true,
    noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true, systemPromptOverride: () => "Test status reminder.",
    extensionFactories: [pi => {
      wire(pi, () => now);
      pi.on("turn_end", () => { turns++; });
      pi.registerTool({
        name: "fixture_tool", label: "Fixture tool", description: "Return a fixture result", parameters: Type.Object({}),
        async execute(id) { return { content: [{ type: "text", text: `Result for ${id}` }], details: {} }; },
      });
    }],
  });
  await loader.reload();
  const manager = SessionManager.inMemory(root);
  const { session } = await createAgentSession({ cwd: root, agentDir: root, resourceLoader: loader, modelRuntime: runtime,
    model: faux.getModel(), settingsManager: settings, sessionManager: manager, tools: ["fixture_tool"] });
  try {
    const errors: string[] = [];
    await session.bindExtensions({ mode: "tui", onError: error => errors.push(error.error) });
    await session.prompt("Review the cache.");
    expect(errors).toEqual([]);
    return { turns, requests, entries: manager.getEntries() };
  } finally {
    try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
    finally { session.dispose(); }
  }
}

it("keeps the reminder in each later provider request without adding a turn", async () => {
  const baseline = await runToolLoop();
  const { turns, requests, entries } = await runToolLoop(1);
  expect(baseline.turns).toBe(3);
  expect(turns).toBe(baseline.turns);
  expect(requests).toHaveLength(turns);
  for (const [i, request] of requests.slice(1).entries()) {
    expect(request.slice(0, requests[i].length), `request ${i + 2} extends request ${i + 1}`).toEqual(requests[i]);
  }

  const isReminder = (message: Message) => message.role === "user" && Array.isArray(message.content) &&
    message.content.some(block => block.type === "text" && block.text === nudge);
  expect(requests.map(request => request.filter(isReminder).length)).toEqual([0, 1, 1]);
  const reminder = requests[1].findIndex(isReminder);
  expect(requests[1][reminder - 1]).toMatchObject({ role: "toolResult", toolCallId: "call-1" });
  expect(requests[2].filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "call-1", isError: false, content: [{ type: "text", text: "Result for call-1" }] },
    { toolCallId: "call-2", isError: false, content: [{ type: "text", text: "Result for call-2" }] },
  ]);
  expect(entries.filter(entry => entry.type === "custom_message")).toMatchObject([
    { customType: "spider.status_nudge", display: false, content: nudge },
  ]);
});

it("stores a reminder at the final turn without starting another provider request", async () => {
  const { turns, requests, entries } = await runToolLoop(3);
  expect(turns).toBe(3);
  expect(requests).toHaveLength(3);
  expect(entries.filter(entry => entry.type === "custom_message")).toMatchObject([
    { customType: "spider.status_nudge", display: false, content: nudge },
  ]);
});
