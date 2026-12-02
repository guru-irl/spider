import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
  CustomEditor, CustomMessageComponent, DefaultResourceLoader, ModelRuntime, SessionManager,
  SettingsManager, createAgentSession, getAgentDir, initTheme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, expect, it, vi } from "vitest";
import spiderExtension from "../extension.js";
import { hostUnitPorts } from "./fixtures/pi-events.js";

const messages = [
  {
    customType: "intercom_message", content: "Raw intercom envelope.",
    details: {
      from: { id: "demo-sender", name: "Alex", remote: true, machineAlias: "demo-desk" },
      message: { id: "demo-message", timestamp: 0, content: { text: "Review the draft." } },
      bodyText: "The draft is ready for review.",
      intercom: { sessionId: "demo-session", activationEpoch: "demo-epoch" },
    },
    shown: ["from  Alex  · demo-desk", "The draft is ready for review."],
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
];

const render = (card: CustomMessageComponent) => card.render(80).map(stripTerminalSequences).join("\n");
const restored = new Map<string, string>();
const fresh = new Map<string, string>();

beforeAll(async () => {
  initTheme("dark", false);
  const agentDir = getAgentDir();
  const cwd = join(agentDir, "project");
  mkdirSync(cwd, { recursive: true });
  execFileSync("git", ["init", "-q", cwd]);
  const settings = SettingsManager.inMemory();
  const lifecycle: string[] = [];
  const errors: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    extensionFactories: [pi => {
      spiderExtension(pi as never, { ...hostUnitPorts, inputBand: { CustomEditor } });
      pi.on("session_start", event => { if (event.reason === "reload") lifecycle.push("start"); });
    }],
  });
  const models = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: "fixture" }], tokensPerSecond: 0 });
  models.registerNativeProvider(provider.provider);
  const sessionManager = SessionManager.inMemory(cwd);
  for (const { customType, content, details } of messages) {
    sessionManager.appendCustomMessageEntry(customType, content, true, details);
  }
  // RPC child mode disables background host work but still starts the intercom fork.
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  try {
    await loader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir, resourceLoader: loader, settingsManager: settings, sessionManager,
      modelRuntime: models, model: provider.getModel(),
    });
    try {
      const mountTranscript = () => session.messages.flatMap(message => message.role === "custom" ? [{
        type: message.customType,
        card: new CustomMessageComponent(message, session.extensionRunner.getMessageRenderer(message.customType)),
      }] : []);
      await session.bindExtensions({ mode: "rpc", onError: ({ error }) => errors.push(error) });
      let chat: ReturnType<typeof mountTranscript> = [];
      await session.reload({ beforeSessionStart: () => {
        lifecycle.push("restore");
        chat = mountTranscript();
      } });
      expect(lifecycle).toEqual(["restore", "start"]);
      expect(errors).toEqual([]);
      expect(session.getAllTools().filter(tool => tool.name === "intercom")).toHaveLength(1);
      for (const { type, card } of chat) restored.set(type, render(card));
      for (const { type, card } of mountTranscript()) fresh.set(type, render(card));
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(messages)("restores $customType without Pi's fallback on reload", ({ customType, shown }) => {
  const text = restored.get(customType);
  expect(text).toBeDefined();
  expect(text).not.toContain(`[${customType}]`);
  for (const fragment of shown) expect(text).toContain(fragment);
  expect(fresh.get(customType)).toBe(text);
});
