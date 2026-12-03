import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore,
  type Message, type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { openDbAt, paths } from "@spider/db-core";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity.js";
import { registerDecisionSessions } from "../decisions/session";
import { installStatusNudge } from "../decisions/status-nudge";
import { openDecisionStore } from "../decisions/store";
import spiderExtension from "../extension";
import { hostUnitPorts } from "./fixtures/pi-events";

async function requestRunner(factory: (cwd: string) => ExtensionFactory) {
  const cwd = mkdtempSync(join(paths.globalRoot, "system-context-"));
  onTestFinished(() => rmSync(cwd, { force: true, recursive: true }));
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory(), extensionFactories: [factory(cwd)],
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
  });
  await loader.reload();
  const { extensions, runtime, errors } = loader.getExtensions();
  expect(errors).toEqual([]);
  const models = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false,
  });
  const manager = SessionManager.inMemory(cwd);
  runtime.appendEntry = manager.appendCustomEntry.bind(manager);
  const runner = new ExtensionRunner(extensions, runtime, cwd, manager, new ModelRegistry(models));
  const handlerErrors: string[] = [];
  const unsubscribe = runner.onError(error => handlerErrors.push(error.error));
  onTestFinished(() => {
    unsubscribe();
    runner.invalidate();
    expect(handlerErrors).toEqual([]);
  });
  return runner;
}

function transcript(resultText: string) {
  const result: ToolResultMessage = {
    role: "toolResult", toolName: "bash", toolCallId: "call-1",
    content: [{ type: "text", text: resultText }], isError: true, timestamp: 7,
  };
  const prefix: Message[] = [
    { role: "system", content: "Base prompt.", sections: { status: "Starting." }, timestamp: 1 },
    { role: "user", content: "Start the check.", timestamp: 2 },
    fauxAssistantMessage("Ready.", { timestamp: 3 }),
    { role: "system", content: "", sections: { status: "In progress." }, timestamp: 4 },
    { role: "user", content: "Run the check.", timestamp: 5 },
    fauxAssistantMessage([
      { type: "thinking", thinking: "Check the output first.", thinkingSignature: "test-signature" },
      fauxToolCall("bash", { command: "false" }, { id: "call-1" }),
    ], { timestamp: 6, stopReason: "toolUse" }),
  ];
  return { prefix, result };
}

// emitContext is the same transform Pi calls before sending a provider request.
it("appends the status nudge without changing the existing request prefix", async () => {
  let now = 0;
  const runner = await requestRunner(cwd => pi => {
    const sessions = registerDecisionSessions(pi, () => true, {
      openStore(_cwd, id) {
        const db = openDbAt(join(cwd, "project.db"), "worktree");
        return { store: openDecisionStore(db, id), close: () => db.close() };
      },
    });
    const dispose = installStatusNudge(pi, { active: sessions.active, minutes: () => 20, now: () => now });
    onTestFinished(dispose);
  });
  try {
    await runner.emit({ type: "session_start", reason: "startup" });
    await runner.emit({ type: "agent_start" });
    now = 20 * 60_000;

    const { prefix, result } = transcript("Check failed.");
    const messages = [...prefix, result];
    expect(await runner.emitContext(messages)).toEqual([...messages, {
      role: "custom", customType: "spider.status_nudge", display: false,
      content: "Update the Spider status report now with spider status set.", timestamp: expect.any(Number),
    }]);
  } finally {
    await runner.emit({ type: "session_shutdown", reason: "quit" });
  }
});

it("repairs a blank tool error without changing the existing request prefix", async () => {
  const runner = await requestRunner(cwd => pi => {
    // Host activation probes project config and process identity. Neither affects the repair.
    const projectRoot = vi.spyOn(paths, "projectRoot").mockReturnValue(cwd);
    const startTime = vi.spyOn(processIdentity, "processStartTime").mockReturnValue("test-start");
    onTestFinished(() => {
      projectRoot.mockRestore();
      startTime.mockRestore();
    });
    spiderExtension(pi as never, hostUnitPorts);
  });
  const { prefix, result } = transcript("");
  expect(await runner.emitContext([...prefix, result])).toEqual([...prefix, {
    ...result, content: [{ type: "text", text: "(tool error with no message)" }],
  }]);
});
