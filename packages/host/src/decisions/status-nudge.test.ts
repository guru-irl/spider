import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ContextEventResult, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { openDbAt, paths } from "@spider/db-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configValues, controlConfig } from "../control";
import { createHostSessionFixture } from "../__tests__/fixtures/pi-events";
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
    openStore(_cwd, id) {
      const db = openDbAt(join(cwd, "project.db"), "worktree");
      return { store: openDecisionStore(db, id), close: () => db.close() };
    },
  });
  const dispose = installStatusNudge(pi, { active: sessions.active, minutes, now });
  return { ...sessions, dispose };
}
function controlled(manager: SessionManager, minutes?: () => number) {
  const fixture = createHostSessionFixture({ cwd, sessionId: manager.getSessionId(), sessionManager: manager });
  const mounted = wire({ ...fixture.pi, appendEntry: manager.appendCustomEntry.bind(manager) } as unknown as ExtensionAPI,
    () => performance.now(), minutes);
  function emit(type: string, extra = {}) {
    return (fixture.hooks.get(type) ?? []).flatMap(handler =>
      (handler({ type, messages: [], ...extra }, fixture.ctx) as ContextEventResult | undefined)?.messages ?? []);
  }
  return {
    ...mounted, emit,
    reminders: () => emit("context_with_system").filter(message => message.role === "custom").map(message => message.content),
    start: () => emit("session_start", { reason: "startup" }),
    shutdown: () => emit("session_shutdown", { reason: "reload" }),
  };
}

it("counts only active time and nudges once at the next model step", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const manager = SessionManager.inMemory(cwd);
  let pi = controlled(manager);
  pi.start();
  try {
    vi.advanceTimersByTime(120 * minute);
    expect(pi.reminders()).toEqual([]);
    pi.emit("agent_start");
    vi.advanceTimersByTime(19 * minute + 59_000);
    pi.emit("turn_end");
    expect(pi.reminders()).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(pi.reminders()).toEqual([nudge]);
    expect(pi.reminders()).toEqual([]);
    expect(pi.reminders()).toEqual([]);
    vi.advanceTimersByTime(20 * minute);
    expect(pi.reminders()).toEqual([nudge]);

    const session = pi.active()!;
    executeDecisionAction({ action: "status", op: "set", headline: "Cache is ready", done: [], now: ["Test writes"], next: ["Review results"] },
      { store: session.store, canPost: true, onChange: change => session.notify(change) });
    expect(pi.reminders()).toEqual([]);
    vi.advanceTimersByTime(10 * minute);
    pi.emit("agent_end");
    pi.shutdown();
    pi.dispose();

    pi = controlled(manager);
    pi.start();
    vi.advanceTimersByTime(120 * minute);
    pi.emit("agent_start");
    vi.advanceTimersByTime(10 * minute - 1);
    expect(pi.reminders()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(pi.reminders()).toEqual([nudge]);
    vi.advanceTimersByTime(61 * minute);
    expect(pi.reminders()).toEqual([nudge]);
    expect(pi.reminders()).toEqual([]);
    expect(JSON.stringify(manager.getEntries())).not.toContain(nudge);
  } finally { pi.shutdown(); pi.dispose(); }

  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const child = controlled(manager);
  child.start();
  try {
    child.emit("agent_start");
    vi.advanceTimersByTime(20 * minute);
    expect(child.reminders()).toEqual([]);
  } finally { child.shutdown(); child.dispose(); }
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
    expect(pi.reminders()).toEqual([nudge]);
    writeFileSync(join(local, "config.json"), JSON.stringify({ [key]: 0 }));
    expect(read().errors).toContainEqual(expect.stringContaining(`invalid ${key}`));
    expect(read().config[key]).toBe(20);
    vi.advanceTimersByTime(5 * minute);
    expect(pi.reminders()).toEqual([]);
  } finally { pi.shutdown(); pi.dispose(); }
});

it("sends the reminder to the provider without adding it to the transcript", async () => {
  let now = 0;
  const requests: string[] = [];
  const faux = fauxProvider({ models: [{ id: "decisions-nudge-test" }], tokensPerSecond: 100000 });
  faux.setResponses([context => {
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage("Done.");
  }]);
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir);
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: true,
    noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true, systemPromptOverride: () => "Test status reminder.",
    extensionFactories: [pi => {
      wire(pi, () => now);
      pi.on("agent_start", () => { now += 20 * minute; });
    }],
  });
  await loader.reload();
  const manager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, modelRuntime: runtime,
    model: faux.getModel(), settingsManager: settings, sessionManager: manager, noTools: "all" });
  try {
    const errors: string[] = [];
    await session.bindExtensions({ mode: "tui", onError: error => errors.push(error.error) });
    await session.prompt("Review the cache.");
    expect(errors).toEqual([]);
    expect(requests[0]).toContain(nudge);
    expect(JSON.stringify(session.messages)).not.toContain(nudge);
    expect(JSON.stringify(manager.getEntries())).not.toContain(nudge);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});
