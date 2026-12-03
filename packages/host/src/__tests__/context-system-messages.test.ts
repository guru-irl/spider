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
import { paths } from "@spider/db-core";
import { expect, it, onTestFinished, vi } from "vitest";
import * as nativePaths from "../../../db-core/src/native-paths.js";
import * as processIdentity from "../../../subagents/src/process-identity.js";
import * as admission from "../roam/admission";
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
  runtime.getSessionName = manager.getSessionName.bind(manager);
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
it("keeps the blank tool error repair stable when admission closes mid-session", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  vi.stubEnv("HC_TERMINAL_ID", undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  let kind: admission.Admission["kind"] = "ordinary";
  const registerAdmission = admission.registerAdmission;
  const gate = vi.spyOn(admission, "registerAdmission").mockImplementation((...args) => ({
    ...registerAdmission(...args),
    inspect: () => ({ kind, home: null, blockers: [] }),
  }));
  onTestFinished(() => gate.mockRestore());
  const runner = await requestRunner(cwd => pi => {
    // This session has a standalone project and does not need live process identity.
    const discoverGit = vi.spyOn(nativePaths, "discoverGit").mockReturnValue({ root: cwd, checkedAt: 0, fingerprint: "" });
    const startTime = vi.spyOn(processIdentity, "processStartTime").mockReturnValue("test-start");
    onTestFinished(() => {
      discoverGit.mockRestore();
      startTime.mockRestore();
    });
    spiderExtension(pi as never, hostUnitPorts);
  });
  try {
    await runner.emit({ type: "session_start", reason: "startup" });
    const { prefix, result } = transcript("");
    const messages = [...prefix, result];
    const repaired = await runner.emitContext(messages);
    expect(repaired).toEqual([...prefix, {
      ...result, content: [{ type: "text", text: "(tool error with no message)" }],
    }]);
    kind = "control-only";
    expect(await runner.emitContext(messages)).toEqual(repaired);
  } finally {
    await runner.emit({ type: "session_shutdown", reason: "quit" });
  }
});
