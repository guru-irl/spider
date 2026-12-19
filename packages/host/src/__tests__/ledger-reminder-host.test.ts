import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { paths, setGlobalDbPathForTests } from "@spider/db-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPiEvents, hostUnitPorts } from "./fixtures/pi-events";

// Keep the real admission proxy but control the ownership state without a live roam store.
const admission = vi.hoisted(() => ({ kind: "ordinary" as "ordinary" | "blocked" }));
vi.mock("../roam/admission.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../roam/admission.js")>();
  const inspect = () => ({ kind: admission.kind, home: null, blockers: [] });
  return { ...actual, registerAdmission: () => ({ inspect, refreshInitialHome: async () => inspect(),
    whenSettled: async () => inspect(), close: async () => {}, freeze: async () => {}, unfreeze: async () => {} }) };
});
import spiderExtension from "../extension";

let root: string;
let previousRoot: string;
let previousCwd: string;
beforeEach(() => {
  const parent = resolve(".spider/scratch");
  mkdirSync(parent, { recursive: true });
  root = mkdtempSync(join(parent, "reminder-host-"));
  execFileSync("git", ["init", "-q", root]);
  previousRoot = paths.globalRoot;
  previousCwd = process.cwd();
  paths.globalRoot = join(root, "global");
  mkdirSync(paths.globalRoot, { recursive: true });
  writeFileSync(join(paths.globalRoot, "config.json"), JSON.stringify({
    "embeddings.drain": false, "organism.enabled": false, "conversations.enabled": false,
    "herdr.enabled": false, "reload.auto": false, "usage.counter.poll": false, "usage.footer": false,
  }));
  setGlobalDbPathForTests(join(root, "global.db"));
  process.chdir(root);
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  admission.kind = "ordinary";
});
afterEach(() => {
  process.chdir(previousCwd);
  paths.globalRoot = previousRoot;
  setGlobalDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

type Handler = (event: any, ctx: ExtensionContext) => unknown;
function fixture(manager = SessionManager.inMemory(root)) {
  const hooks = new Map<string, Handler[]>();
  const sent: { message: Parameters<ExtensionAPI["sendMessage"]>[0]; options: Parameters<ExtensionAPI["sendMessage"]>[1] }[] = [];
  const attempts = { credentials: 0, userMessages: 0 };
  const denyCredentials = () => { attempts.credentials++; throw new Error("unexpected model credentials"); };
  const ctx = { cwd: root, sessionManager: manager, mode: "rpc", hasUI: false, isIdle: () => true,
    ui: { notify() {}, setStatus() {} }, modelRegistry: { getApiKey: denyCredentials, getApiKeyForProvider: denyCredentials } } as unknown as ExtensionContext;
  const pi = {
    events: createPiEvents(),
    on(name: string, handler: Handler) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      return () => { hooks.set(name, (hooks.get(name) ?? []).filter(existing => existing !== handler)); };
    },
    registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, registerEntryRenderer() {},
    getAllTools: () => [], getActiveTools: () => [], getSessionName: () => undefined,
    sendMessage(message: Parameters<ExtensionAPI["sendMessage"]>[0], options: Parameters<ExtensionAPI["sendMessage"]>[1]) {
      sent.push({ message, options });
      manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
    },
    sendUserMessage() { attempts.userMessages++; throw new Error("unexpected user message"); }, appendEntry() {},
    exec() { throw new Error("unexpected command"); },
  };
  spiderExtension(pi as never, { ...hostUnitPorts, decisions: { openStore: () => ({
    store: { pendingAnswers: () => [] } as never, close() {},
  }) } });
  const emit = async (name: string, event: Record<string, unknown> = {}) => {
    for (const handler of [...hooks.get(name) ?? []]) await handler({ type: name, ...event }, ctx);
  };
  const compact = async () => {
    const id = manager.appendCompaction("Synthetic summary", null, 20);
    const event = { compactionEntry: manager.getEntry(id), reason: "manual", willRetry: false, fromExtension: false };
    await emit("session_compact", event);
    return event;
  };
  return { manager, sent, attempts, emit, compact };
}

it("wires one non-triggering reminder after compaction, not on start or resume", async () => {
  const f = fixture();
  let stopped = false;
  let resumed: ReturnType<typeof fixture> | undefined;
  try {
    await f.emit("session_start", { reason: "startup" });
    expect(f.sent).toEqual([]);
    const event = await f.compact();
    expect(f.sent).toEqual([{ message: { customType: "spider.ledger_reminder", content: "Check the Ledger for outstanding work. Search by topic or read one page of active items.", display: false }, options: { triggerTurn: false } }]);
    await f.emit("session_compact", event);
    expect(f.sent).toHaveLength(1);
    await f.emit("session_shutdown", { reason: "reload" });
    stopped = true;
    resumed = fixture(f.manager);
    await resumed.emit("session_start", { reason: "resume" });
    expect(resumed.sent).toEqual([]);
    await resumed.emit("session_compact", event);
    expect(resumed.sent).toEqual([]);
    await resumed.compact();
    expect(resumed.sent).toHaveLength(1);
    expect(f.attempts).toEqual({ credentials: 0, userMessages: 0 });
    expect(resumed.attempts).toEqual({ credentials: 0, userMessages: 0 });
  } finally {
    if (!stopped) await f.emit("session_shutdown", { reason: "quit" });
    if (resumed) await resumed.emit("session_shutdown", { reason: "quit" });
  }
});

it("refuses the host send if admission closes while projecting the compaction", async () => {
  const f = fixture();
  try {
    await f.emit("session_start", { reason: "startup" });
    const id = f.manager.appendCompaction("Synthetic summary", null, 20);
    const event = { compactionEntry: f.manager.getEntry(id), reason: "manual", willRetry: false, fromExtension: false };
    const project = f.manager.buildSessionProjection.bind(f.manager);
    const projection = vi.spyOn(f.manager, "buildSessionProjection").mockImplementation(() => {
      const result = project();
      admission.kind = "blocked";
      return result;
    });
    try {
      await f.emit("session_compact", event);
      expect(projection).toHaveBeenCalledOnce();
      expect(admission.kind).toBe("blocked");
      expect(f.sent).toEqual([]);
    } finally { projection.mockRestore(); }
    admission.kind = "ordinary";
    await f.emit("session_compact", event);
    expect(f.sent).toHaveLength(1);
    expect(f.attempts).toEqual({ credentials: 0, userMessages: 0 });
  } finally { admission.kind = "ordinary"; await f.emit("session_shutdown", { reason: "quit" }); }
});
