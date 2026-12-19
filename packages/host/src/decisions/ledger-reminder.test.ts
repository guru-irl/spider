import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore, type FauxResponseFactory, type Message } from "@earendil-works/pi-ai";
import { paths } from "@spider/db-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { protectAdmissionApi, type Admission, type AdmissionGate } from "../roam/admission";
import type { DecisionSession } from "./session";
import { installLedgerReminder } from "./ledger-reminder";

const reminder = "Check the Ledger for outstanding work. Search by topic or read one page of active items.";
let root: string;
beforeEach(() => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  root = mkdtempSync(join(paths.globalRoot, "ledger-reminder-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { force: true, recursive: true });
});

type ReminderContext = Pick<ExtensionContext, "cwd" | "sessionManager">;
type Handler = (event: Record<string, unknown>, ctx: ReminderContext) => void;
function fixture() {
  const manager = SessionManager.inMemory(root);
  const ctx: ReminderContext = { cwd: root, sessionManager: manager };
  const owner = {
    sessionId: manager.getSessionId(), ctx,
    store: { viewStatus: () => undefined }, subscribe: () => () => {},
  } as unknown as DecisionSession;
  const hooks = new Map<string, Handler[]>();
  let currentManager = manager;
  const sent: { message: Parameters<ExtensionAPI["sendMessage"]>[0]; options: Parameters<ExtensionAPI["sendMessage"]>[1] }[] = [];
  const raw = {
    on(name: string, handler: Handler) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      return () => hooks.set(name, (hooks.get(name) ?? []).filter(h => h !== handler));
    },
    sendMessage(message: Parameters<ExtensionAPI["sendMessage"]>[0], options: Parameters<ExtensionAPI["sendMessage"]>[1]) {
      sent.push({ message, options });
      currentManager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
    },
    appendEntry: manager.appendCustomEntry.bind(manager),
  } as unknown as ExtensionAPI;
  let kind: Admission["kind"] = "ordinary";
  let active: DecisionSession | undefined = owner;
  const inspect = (): Admission => ({ kind, home: null, blockers: [] });
  const gate: AdmissionGate = { inspect, refreshInitialHome: async () => inspect(), whenSettled: async () => inspect(),
    async close() {}, async freeze() {}, async unfreeze() {} };
  const dispose = installLedgerReminder(protectAdmissionApi(raw, gate), { active: () => active });
  function emit(name: string, event: Record<string, unknown> = {}, context = ctx) {
    if (name === "session_start") currentManager = context.sessionManager as SessionManager;
    for (const handler of hooks.get(name) ?? []) handler({ type: name, ...event }, context);
  }
  function compact(firstKeptEntryId: string | null = null) {
    const id = manager.appendCompaction("Synthetic summary", firstKeptEntryId, 20);
    const event = { compactionEntry: manager.getEntry(id), reason: "manual", willRetry: false, fromExtension: false };
    emit("session_compact", event);
    return event;
  }
  return { manager, ctx, owner, sent, dispose, emit, compact, setKind: (next: Admission["kind"]) => { kind = next; }, setActive: (next: DecisionSession | undefined) => { active = next; } };
}

it("sends exactly the short reminder after successful compaction, without starting a turn", () => {
  const f = fixture();
  try {
    f.emit("session_start", { reason: "new" });
    f.emit("agent_start");
    f.emit("turn_end");
    f.emit("agent_end");
    f.emit("session_compact_failed", { reason: "manual" });
    expect(f.sent).toEqual([]);
    f.compact();
    expect(f.sent).toEqual([{ message: { customType: "spider.ledger_reminder", content: reminder, display: false }, options: { triggerTurn: false } }]);
    expect(f.manager.buildSessionProjection().messages).toContainEqual(expect.objectContaining({ role: "custom", content: reminder }));
  } finally { f.dispose(); }
});

it("does not report on start, restart, resume or another ordinary turn", () => {
  const f = fixture();
  try {
    for (const reason of ["startup", "reload", "resume", "new", "fork"]) {
      f.emit("session_start", { reason });
      f.emit("agent_start"); f.emit("turn_end"); f.emit("agent_end");
      f.emit("session_shutdown", { reason });
    }
    expect(f.sent).toEqual([]);
    expect(f.manager.getEntries()).toEqual([]);
  } finally { f.dispose(); }
});

it("keeps a fresh parent separate and only reminds it after its own compaction", () => {
  const f = fixture();
  try {
    f.emit("session_start", { reason: "startup" });
    f.compact();
    f.emit("session_shutdown", { reason: "new" });
    const fresh = SessionManager.inMemory(root);
    const ctx: ReminderContext = { cwd: root, sessionManager: fresh };
    const owner = { sessionId: fresh.getSessionId(), ctx } as DecisionSession;
    f.setActive(owner);
    f.emit("session_start", { reason: "new" }, ctx);
    f.emit("turn_end", {}, ctx);
    expect(f.sent).toHaveLength(1);
    expect(fresh.getEntries()).toEqual([]);
    const id = fresh.appendCompaction("Fresh summary", null, 20);
    f.emit("session_compact", { compactionEntry: fresh.getEntry(id) }, ctx);
    expect(f.sent).toHaveLength(2);
    expect(fresh.buildSessionProjection().messages.filter(message => message.role === "custom" && message.content === reminder)).toHaveLength(1);
  } finally { f.dispose(); }
});

it("does not duplicate a compaction event or a reminder retained by a later compaction", () => {
  const f = fixture();
  try {
    f.emit("session_start", { reason: "startup" });
    const first = f.compact();
    f.emit("session_compact", first);
    expect(f.sent).toHaveLength(1);
    const prior = f.manager.getEntries().find(entry => entry.type === "custom_message")!;
    f.compact(prior.id);
    expect(f.sent).toHaveLength(1);
    f.compact();
    expect(f.sent).toHaveLength(2);
    expect(f.manager.buildSessionProjection().messages.filter(message => message.role === "custom" && message.content === reminder)).toHaveLength(1);
  } finally { f.dispose(); }
});

it("reminds again when a new compaction summarizes the previous reminder", () => {
  const f = fixture();
  try {
    f.emit("session_start", { reason: "startup" });
    const first = f.compact();
    // Pi can report the older matching entry when compaction summaries are identical.
    f.manager.appendCompaction("Synthetic summary", null, 20);
    f.emit("session_compact", first);
    expect(f.sent).toHaveLength(2);
    expect(f.manager.buildSessionProjection().messages.filter(message => message.role === "custom" && message.content === reminder)).toHaveLength(1);
  } finally { f.dispose(); }
});

it("does not inject into a child, another session, or a session that lost admission", () => {
  const f = fixture();
  try {
    f.emit("session_start", { reason: "startup" });
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    f.compact();
    vi.stubEnv("PI_SUBAGENT_CHILD", "");
    const other: ReminderContext = { ...f.ctx, sessionManager: SessionManager.inMemory(root) };
    const id = f.manager.appendCompaction("Synthetic summary", null, 20);
    f.emit("session_compact", { compactionEntry: f.manager.getEntry(id) }, other);
    f.setActive(undefined);
    f.compact();
    f.setActive(f.owner);
    f.setKind("control-only");
    expect(() => f.compact()).not.toThrow();
    expect(f.sent).toEqual([]);
  } finally { f.dispose(); }
});

it("keeps the reminder in the next real Pi request without dispatching a report", async () => {
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const manager = SessionManager.inMemory(root);
  for (let i = 0; i < 4; i++) {
    manager.appendMessage({ role: "user", content: [{ type: "text", text: `Question ${i}: ` + "detail ".repeat(300) }], timestamp: i + 1 });
    manager.appendMessage(fauxAssistantMessage(`Answer ${i}: ` + "detail ".repeat(300)));
  }
  const requests: Message[][] = [];
  const faux = fauxProvider({ models: [{ id: "ledger-reminder-test" }], tokensPerSecond: 100000 });
  const capture: FauxResponseFactory = context => { requests.push(structuredClone(context.messages)); return fauxAssistantMessage("Done."); };
  faux.setResponses([capture, capture]);
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 100 }, retry: { enabled: false }, cacheWarming: "off" });
  const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager: settings, noExtensions: true,
    noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true, systemPromptOverride: () => "Synthetic test.",
    extensionFactories: [pi => {
      let owner: DecisionSession | undefined;
      pi.on("session_start", (_event, ctx) => { owner = { sessionId: ctx.sessionManager.getSessionId(), ctx, store: { viewStatus: () => undefined }, subscribe: () => () => {} } as unknown as DecisionSession; });
      installLedgerReminder(pi, { active: () => owner });
      pi.on("session_before_compact", event => ({ compaction: { summary: "Synthetic summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } }));
    }],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: root, agentDir, resourceLoader: loader, modelRuntime: runtime,
    model: faux.getModel(), settingsManager: settings, sessionManager: manager, tools: [] });
  try {
    const errors: string[] = [];
    await session.bindExtensions({ mode: "tui", onError: error => errors.push(error.error) });
    await session.compact();
    expect(requests).toEqual([]);
    expect(manager.getEntries().filter(entry => entry.type === "custom_message")).toMatchObject([{ customType: "spider.ledger_reminder", content: reminder, display: false }]);
    await session.prompt("Continue.");
    expect(requests).toHaveLength(1);
    const reminders = requests[0].filter(message => message.role === "user" && Array.isArray(message.content) && message.content.some(block => block.type === "text" && block.text === reminder));
    expect(reminders).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
    finally { session.dispose(); }
  }
});
