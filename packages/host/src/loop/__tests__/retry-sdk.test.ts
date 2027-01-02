import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as localPi from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as localAi from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { registerLoopSchedule, type SessionScheduler } from "../index";
import { fakeTime } from "./harness";

const root = mkdtempSync(join(tmpdir(), "loop-retry-sdk-"));
let session: AgentSession | undefined;
afterEach(async () => {
  if (session) {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose(); session = undefined;
  }
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("waits through Pi's own retries and sees errors removed by context edits", async () => {
  const virtual = process.env.PI_TEST_VIRTUAL_MODULES
    ? (await import(/* @vite-ignore */ process.env.PI_TEST_VIRTUAL_MODULES)).VIRTUAL_MODULES : undefined;
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = (virtual?.["@earendil-works/pi-coding-agent"] ?? localPi) as typeof localPi;
  const { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } = (virtual?.["@earendil-works/pi-ai"] ?? localAi) as typeof localAi;
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const faux = fauxProvider({ models: [{ id: "scheduler-retry" }], tokensPerSecond: 0 });
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  models.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 }, cacheWarming: "off" });
  let scheduler!: SessionScheduler, ctx!: ExtensionContext;
  const extensionRetries: unknown[] = [];
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: process.env.PI_CODING_AGENT_DIR!, settingsManager: settings,
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    systemPromptOverride: () => "Scheduler retry test.",
    extensionFactories: [pi => {
      scheduler = registerLoopSchedule(pi, fakeTime()).scheduler;
      pi.on("session_start", (_e, context) => { ctx = context; });
      (pi.on as unknown as (type: string, handler: (event: unknown) => void) => void)("auto_retry_end", event => { extensionRetries.push(event); });
    }],
  });
  await loader.reload();
  ({ session } = await createAgentSession({ cwd: root, agentDir: process.env.PI_CODING_AGENT_DIR!, resourceLoader: loader, modelRuntime: models, model: faux.getModel(), settingsManager: settings, sessionManager: SessionManager.inMemory(root), tools: [] }));
  await session.bindExtensions({ mode: "tui" });
  await session.extensionRunner.emit({ type: "session_start", reason: "startup" });
  const events: string[] = [], aborted: boolean[] = [], retryEnds: { success: boolean; finalError?: string }[] = [];
  session.subscribe(event => {
    if (["agent_start", "agent_end", "agent_settled", "auto_retry_start"].includes(event.type)) events.push(event.type);
    if (event.type === "agent_settled") aborted.push(event.aborted);
    if (event.type === "auto_retry_end") retryEnds.push(event);
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-10-20T12:00:00Z"));
  const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out" });
  faux.setResponses([failure(), failure(), failure(), fauxAssistantMessage("Done")]);
  await scheduler.schedule({ prompt: "check CI", delaySeconds: 60 }, ctx);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(events).toContain("auto_retry_start");
  expect(events).not.toContain("agent_settled");
  expect(session.sessionManager.getEntries().some(entry => entry.type === "context_edit")).toBe(true);
  expect(scheduler.listTriggers()).toEqual([]);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(events.filter(type => type === "agent_start")).toHaveLength(3);
  expect(events.filter(type => type === "agent_settled")).toHaveLength(1);
  expect(scheduler.listTriggers()).toEqual([expect.objectContaining({ name: "wakeup" })]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  await session.waitForIdle();
  expect(session.messages.filter(message => message.role === "user")).toHaveLength(2);
  expect(scheduler.listTriggers()).toEqual([]);

  faux.setResponses([failure(), fauxAssistantMessage("Done")]);
  await scheduler.schedule({ prompt: "stopped work", delaySeconds: 60 }, ctx);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(session.isRetrying).toBe(true);
  session.abortRetry();
  await vi.advanceTimersByTimeAsync(0);
  await session.waitForIdle();
  expect(aborted.at(-1)).toBe(false); // Pi's TUI uses abortRetry() for Escape during backoff.
  expect(retryEnds.at(-1)).toMatchObject({ success: false, finalError: "Retry cancelled" });
  expect(extensionRetries).toEqual([]);
  expect(scheduler.listTriggers()).toEqual([expect.objectContaining({ name: "wakeup" })]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  await session.waitForIdle();
  expect(session.messages.filter(message => message.role === "user")).toHaveLength(4);
  expect(scheduler.listTriggers()).toEqual([]);
});
