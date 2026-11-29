import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
  CustomEditor, CustomMessageComponent, DefaultResourceLoader, ExtensionRunner, ModelRegistry,
  ModelRuntime, SessionManager, SettingsManager, getAgentDir, initTheme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, expect, it } from "vitest";
import spiderExtension from "../extension.js";
import { hostUnitPorts } from "./fixtures/pi-events.js";

let runner: ExtensionRunner;

beforeAll(async () => {
  initTheme("dark", false);
  const cwd = process.cwd();
  const loader = new DefaultResourceLoader({
    cwd, agentDir: getAgentDir(), settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    extensionFactories: [pi => spiderExtension(pi, { ...hostUnitPorts, inputBand: { CustomEditor } })],
  });
  await loader.reload();
  const { extensions, runtime } = loader.getExtensions();
  const models = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  runner = new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(), new ModelRegistry(models));
});

// Pi rebuilds the transcript with the new extension runner before session_start on reload.
it.each([
  {
    customType: "intercom_message", content: "Raw intercom envelope.",
    details: {
      from: { id: "demo-sender", name: "Alex", remote: true, machineAlias: "demo-desk" },
      message: { id: "demo-message", timestamp: 0, content: { text: "Review the draft." } },
      bodyText: "The draft is ready for review.",
      intercom: { sessionId: "demo-session", activationEpoch: "demo-epoch" },
    },
    shown: ["from Alex · demo-desk", "The draft is ready for review."],
  },
  {
    customType: "spider.subagent_done", content: "Raw completion notice.",
    details: { name: "audit", agent: "worker", status: "done", output: "Manifest checked." },
    shown: ["Manifest checked."],
  },
  {
    customType: "spider.escalation", content: "Raw escalation notice.",
    details: { name: "audit", agent: "worker", severity: "warning", summary: "Check the manifest." },
    shown: ["Check the manifest."],
  },
  {
    customType: "spider.command", content: "Raw slash command output.",
    details: { args: { command: "doctor" }, result: { text: "Storage is ready." } },
    shown: ["Storage is ready."],
  },
  {
    customType: "spider.decision", content: "Raw decision answer.",
    details: {
      sessionId: "demo-session", id: "D1", answerSeq: 1, title: "Release timing",
      answer: { kind: "options", labels: ["Tomorrow"] },
    },
    shown: ["Release timing: Tomorrow"],
  },
])("renders $customType without Pi's fallback before session_start", ({ customType, content, details, shown }) => {
  const message = new CustomMessageComponent(
    { role: "custom", customType, content, details, display: true, timestamp: 0 },
    runner.getMessageRenderer(customType),
  );
  const text = message.render(80).map(stripTerminalSequences).join("\n");
  expect(text).not.toContain(`[${customType}]`);
  for (const fragment of shown) expect(text).toContain(fragment);
});
