import { installFixtureWarningFooter, loggedWarnings } from '../__tests__/fixtures/warning-log.js';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type CustomMessageEntry, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext, type SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { openDbAt, paths } from "@spider/db-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createHostSessionFixture } from "../__tests__/fixtures/pi-events";
import { windowedHistory } from "../__tests__/fixtures/windowed-session.js";
import { installCompactionDelivery } from "../compaction/delivery.js";
import { DECISION_MESSAGE_TYPE, installDecisionDelivery, makeDecisionMessage, type DecisionMessageDetails } from "./delivery";
import { registerDecisionSessions, type DecisionSession } from "./session";
import { openDecisionStore } from "./store";
import type { AnswerDraft, DecisionFields, DecisionId } from "./types";

const fields: DecisionFields = {
  title: "Cache strategy", why: "The cache choice changes the write path and what clients see.", question: "Which strategy?",
  options: [{ label: "Write-through", effect: "Update the cache on each write." }, { label: "No cache", effect: "Read the current value on every request." }],
  multiSelect: false, waiting: false,
};
const modelAnswer = "User decision D1: Cache strategy\nQuestion: Which strategy?\nAnswer: Write-through\nNote: Keep counts fresh.";
function draft(id: DecisionId): AnswerDraft {
  return { id, revision: 1, answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function receipts(manager: SessionManager) {
  return manager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "spider.decision")
    .map(entry => (entry as CustomMessageEntry<DecisionMessageDetails>).details!);
}

describe("decision delivery", () => {
  let cwd: string;
  const cleanup: (() => void | Promise<void>)[] = [];
  const openDb = () => openDbAt(join(cwd, "project.db"), "worktree");
  const fromDisk = (manager: SessionManager) => SessionManager.open(manager.getSessionFile()!);
  function persisted() {
    const manager = SessionManager.create(cwd, join(cwd, "sessions"));
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "Plan the cache." }], timestamp: 1 });
    manager.appendMessage(fauxAssistantMessage("Existing reply."));
    expect(manager.getSessionFile()).toBeTruthy();
    return manager;
  }
  function useReceiptClock() {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-10-04T12:00:00Z"));
  }
  function oldReceipt(manager: SessionManager) {
    return manager.appendCustomMessageEntry(DECISION_MESSAGE_TYPE, "Earlier answer", true, {
      sessionId: manager.getSessionId(), id: "D1", answerSeq: 1, title: "Earlier question",
      answer: { kind: "custom", text: "Earlier answer" },
    });
  }
  function wire(pi: ExtensionAPI, admitted = () => true) {
    const sessions = registerDecisionSessions(pi, admitted, {
      openStore(_cwd, sessionId) {
        const db = openDb();
        return { store: openDecisionStore(db, sessionId), close: () => db.close() };
      },
    }, () => delivery.wake());
    const gate = installCompactionDelivery(pi, admitted, () => delivery.steered());
    pi.on("session_shutdown", gate.retireSession);
    const delivery = installDecisionDelivery(gate.pi, sessions.active, gate.blocked);
    cleanup.push(() => delivery.dispose());
    return Object.assign(() => sessions.active()!, { gate });
  }
  async function scripted(manager: SessionManager, capture: FauxResponseFactory, hooks: {
    beforeDelivery?(pi: ExtensionAPI): void; afterDelivery?(pi: ExtensionAPI): void;
  } = {}) {
    const faux = fauxProvider({ models: [{ id: "decisions-test" }], tokensPerSecond: 100000 });
    faux.setResponses([capture, capture, capture, capture]);
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    let active!: () => DecisionSession;
    const notices: string[] = [];
    const ui = { notify: (message: string) => notices.push(message), custom: async () => undefined } as unknown as ExtensionUIContext;
    const customStarts: string[] = [];
    const errors: string[] = [];
    const agentDir = join(cwd, "agent");
    mkdirSync(agentDir, { recursive: true });
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager: settings, noExtensions: true, noSkills: true,
      noContextFiles: true, noThemes: true, noPromptTemplates: true, systemPromptOverride: () => "Test decision delivery.",
      extensionFactories: [pi => {
        hooks.beforeDelivery?.(pi);
        active = wire(pi);
        hooks.afterDelivery?.(pi);
        pi.on("before_agent_start", event => {
          if (event.messageType === "custom") customStarts.push(event.message.customType);
        });
      }],
    });
    await loader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, modelRuntime: runtime,
      model: faux.getModel(), settingsManager: settings, sessionManager: manager, noTools: "all" });
    cleanSession(session);
    await session.bindExtensions({ mode: "tui", uiContext: ui, onError: error => errors.push(error.error) });
    return { session, active, customStarts, errors, notices };
  }
  function cleanSession(session: AgentSession) {
    cleanup.push(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    });
  }
  function controlled(manager: SessionManager, mode = "tui", persist = true, throws = false) {
    const notices: string[] = [];
    const fixture = createHostSessionFixture({ cwd, sessionId: manager.getSessionId(), sessionManager: manager, hasUI: mode !== "print", notify: message => notices.push(message) });
    const ctx = { ...fixture.ctx, mode, ui: { ...fixture.ctx.ui, custom: async () => undefined } } as unknown as ExtensionContext;
    if (mode === "tui") installFixtureWarningFooter(ctx);
    fixture.setPersistMessages(persist);
    const send = fixture.pi.sendMessage;
    if (throws) fixture.pi.sendMessage = message => { send(message); throw new Error("fixture send fails"); };
    const active = wire(fixture.pi as unknown as ExtensionAPI);
    function emit(type: string, reason?: SessionStartEvent["reason"] | "quit") {
      for (const handler of fixture.hooks.get(type) ?? []) handler({ type, reason }, ctx);
    }
    cleanup.push(() => emit("session_shutdown", "quit"));
    function startPrompt() {
      const event = { type: 'before_agent_start', messageType: 'user', prompt: 'continue' };
      return (fixture.hooks.get('before_agent_start') ?? []).map(handler => handler(event, ctx));
    }
    return { ctx, active, emit, startPrompt, sent: fixture.sent as Array<{ customType: string; details: DecisionMessageDetails }>, notices, manager: ctx.sessionManager };
  }
  beforeEach(() => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "");
    cwd = mkdtempSync(join(paths.globalRoot, "decisions-delivery-"));
  });
  afterEach(async () => {
    for (const finish of cleanup.splice(0).reverse()) await finish();
    vi.unstubAllEnvs();
    rmSync(cwd, { force: true, recursive: true });
  });

  it("uses a busy steer and starts an idle custom turn", async () => {
    const busyManager = persisted();
    const entered = deferred();
    const release = deferred();
    const requests: Parameters<FauxResponseFactory>[0][] = [];
    const busy = await scripted(busyManager, async context => {
      requests.push(structuredClone(context));
      if (requests.length === 1) { entered.resolve(); await release.promise; }
      return fauxAssistantMessage("OK");
    });
    busy.active().store.post(fields);
    const running = busy.session.prompt("First step");
    try {
      await entered.promise;
      expect(busy.session.isIdle).toBe(false);
      busy.active().submit(draft("D1"));
      await nextTick();
      expect(busy.active().store.pendingAnswers()[0].deliveredAt).toBeNull();
    } finally { release.resolve(); await running; }
    expect(requests[1]?.messages ?? []).toContainEqual(expect.objectContaining({ role: "user", content: [{ type: "text", text: modelAnswer }] }));
    expect(busy.customStarts).toEqual([]);
    expect(busy.errors).toEqual([]);
    expect(busy.active().store.pendingAnswers()).toEqual([]);
    expect(receipts(fromDisk(busyManager)).map(r => r.id)).toEqual(["D1"]);

    const idleManager = persisted();
    const idleRequests: Parameters<FauxResponseFactory>[0][] = [];
    const idle = await scripted(idleManager, context => { idleRequests.push(structuredClone(context)); return fauxAssistantMessage("OK"); });
    idle.active().store.post(fields);
    expect(idle.session.isIdle).toBe(true);
    idle.active().submit(draft("D1"));
    await nextTick();
    await idle.session.waitForIdle();
    expect(idle.customStarts).toEqual(["spider.decision"]);
    expect(idleRequests[0]?.messages ?? []).toContainEqual(expect.objectContaining({ role: "user", content: [{ type: "text", text: modelAnswer }] }));
    expect(idle.errors).toEqual([]);
    expect(idle.active().store.pendingAnswers()).toEqual([]);
    expect(receipts(fromDisk(idleManager)).map(r => r.id)).toEqual(["D1"]);
  });

  it.each<[string, "normal" | "holdWake" | "escapeAgain"]>([
    ["carries an answer discarded by Escape into the next prompt before later answers", "normal"],
    ["steers later answers even if the resumed prompt settles before a deferred wake", "holdWake"],
    ["carries a later answer into another prompt if Escape discards its steer too", "escapeAgain"],
  ])("%s", async (_title, schedule) => {
    const manager = persisted();
    const laterAnswers = schedule === "holdWake" ? ["D3", "D2"] as const : ["D2"] as const;
    const entered = deferred();
    const release = deferred();
    const requests: Parameters<FauxResponseFactory>[0][] = [];
    let interruptResumed: (() => void) | undefined;
    const { session, active, customStarts, errors } = await scripted(manager, async context => {
      requests.push(structuredClone(context));
      if (requests.length === 1) { entered.resolve(); await release.promise; }
      if (requests.length === 2) interruptResumed?.();
      return fauxAssistantMessage("OK");
    });
    active().store.post(fields);
    for (const _id of laterAnswers) active().store.post(fields);
    const running = session.prompt("First step");
    let aborting: Promise<void> | undefined;
    try {
      await entered.promise;
      active().submit(draft("D1"));
      await nextTick();
      expect(session.agent.hasQueuedMessages()).toBe(true);
      // The interactive Escape handler clears the steering queue before aborting.
      session.clearQueue();
      aborting = session.abort();
    } finally { release.resolve(); await running; await aborting; }

    for (const id of laterAnswers) active().submit(draft(id));
    await nextTick();
    expect(requests).toHaveLength(1);
    expect(receipts(fromDisk(manager))).toEqual([]);
    let abortingResumed: Promise<void> | undefined;
    if (schedule === "escapeAgain") interruptResumed = () => {
      session.clearQueue();
      abortingResumed = session.abort();
    };
    // Let Pi settle the resumed run before Spider's deferred wake can run.
    const holdWake = schedule !== "normal";
    if (holdWake) vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    try {
      await session.prompt("Continue the cache plan");
      if (abortingResumed) await abortingResumed;
      if (holdWake) vi.runOnlyPendingTimers();
    } finally { if (holdWake) vi.useRealTimers(); }
    await nextTick();
    await session.waitForIdle();
    if (schedule === "escapeAgain") {
      expect(receipts(fromDisk(manager)).map(receipt => receipt.id)).toEqual(["D1"]);
      expect(customStarts).toEqual([]);
      await session.prompt("Finish the cache plan");
    }
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "user", content: [{ type: "text", text: modelAnswer }] }));
    expect(customStarts).toEqual([]);
    expect(receipts(fromDisk(manager)).map(receipt => receipt.id)).toEqual(["D1", ...laterAnswers]);
    expect(active().store.pendingAnswers()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it.each(["completed", "aborted", "later hook still running"])("starts the answer turn after manual compaction (%s)", async outcome => {
    const manager = persisted();
    // Leave enough history to compact with Pi's default keep-recent budget.
    for (let i = 0; i < 12; i++) {
      manager.appendMessage({ role: "user", content: [{ type: "text", text: `Step ${i} ` + "lorem ipsum dolor sit amet ".repeat(1500) }], timestamp: 2 + i });
      manager.appendMessage(fauxAssistantMessage(`Reply ${i} ` + "consectetur adipiscing elit ".repeat(1500)));
    }
    const entered = deferred();
    const release = deferred();
    const requests: Parameters<FauxResponseFactory>[0][] = [];
    const hookEntered = deferred();
    const hookRelease = deferred();
    const { session, active, customStarts, errors } = await scripted(manager, async context => {
      requests.push(structuredClone(context));
      if (requests.length !== 1) return fauxAssistantMessage("OK");
      entered.resolve();
      await release.promise;
      return fauxAssistantMessage("Summary of the work.");
    }, {
      afterDelivery(pi) {
        if (outcome === "later hook still running") pi.on("session_compact", () => { hookEntered.resolve(); return hookRelease.promise; });
      },
    });
    active().store.post(fields);
    const compacting = session.compact();
    let duringCompaction: ReturnType<typeof receipts>;
    try {
      await entered.promise;
      expect(session.isIdle).toBe(false);
      expect(session.isStreaming).toBe(false);
      active().submit(draft("D1"));
      await nextTick();
      duringCompaction = receipts(manager);
      if (outcome === "aborted") session.abortCompaction();
    } finally {
      release.resolve();
      if (outcome === "aborted") await expect(compacting).rejects.toThrow();
      else if (outcome === "later hook still running") {
        await hookEntered.promise;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          await nextTick();
          expect(session.isIdle).toBe(false);
          expect(receipts(manager)).toEqual([]);
        } finally {
          hookRelease.resolve();
          try { await compacting; vi.runOnlyPendingTimers(); }
          finally { vi.useRealTimers(); }
        }
      } else await compacting;
    }
    expect(duringCompaction).toEqual([]);
    await nextTick();
    await session.waitForIdle();
    expect(customStarts).toEqual(["spider.decision"]);
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "user", content: [{ type: "text", text: modelAnswer }] }));
    expect(receipts(fromDisk(manager)).map(receipt => receipt.id)).toEqual(["D1"]);
    expect(active().store.pendingAnswers()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("queues a decision before a later completion while the summary is pending", async () => {
    const f = controlled(persisted());
    f.emit("session_start", "startup");
    const finish = f.active.gate.beginManaged();
    f.ctx.isIdle = () => false;
    f.active().store.post(fields);
    f.active().submit(draft("D1"));
    await nextTick();
    f.active.gate.pi.sendMessage({ customType: "spider.job_done", content: "job", display: true }, { triggerTurn: true });
    expect(f.sent).toEqual([]);
    finish();
    expect(f.sent.map(message => message.customType)).toEqual(["spider.decision", "spider.job_done"]);
  });

  it("does not judge a deferred send at the previous run's settle", async () => {
    const manager = persisted();
    const settling = deferred();
    const release = deferred();
    const { session, active, customStarts, notices, errors } = await scripted(manager, () => fauxAssistantMessage("OK"), {
      beforeDelivery(pi) {
        pi.on("agent_settled", () => { settling.resolve(); return release.promise; });
      },
    });
    active().store.post(fields);
    active().store.post(fields);
    const running = session.prompt("First step");
    try {
      await settling.promise;
      expect(session.isIdle).toBe(true);
      active().submit(draft("D1"));
      await nextTick();
      active().submit(draft("D2"));
      expect(receipts(manager)).toEqual([]);
    } finally { release.resolve(); await running; }
    await nextTick();
    await session.waitForIdle();
    expect(notices).toEqual([]);
    expect(errors).toEqual([]);
    expect(customStarts).toContain("spider.decision");
    expect(receipts(fromDisk(manager)).map(receipt => receipt.id)).toEqual(["D1", "D2"]);
    expect(active().store.pendingAnswers()).toEqual([]);
  });

  it("recovers an idle send whose Pi preflight failed before the agent started", async () => {
    const manager = persisted();
    const entered = deferred();
    const release = deferred();
    const requests: Parameters<FauxResponseFactory>[0][] = [];
    const { session, active, errors, notices } = await scripted(manager, async context => {
      requests.push(structuredClone(context));
      if (requests.length === 1) { entered.resolve(); await release.promise; }
      return fauxAssistantMessage("OK");
    });
    const runner = session.extensionRunner;
    const prepare = runner.emitBeforeAgentStart.bind(runner);
    // Fail in Pi's preparation, after the trigger is identified but before any
    // agent_start or agent_settled can fire. The void extension API only logs it.
    vi.spyOn(runner, "emitBeforeAgentStart").mockImplementationOnce(async (...args) => {
      await prepare(...args);
      throw new Error("Test preflight failed");
    });
    active().store.post(fields);
    active().store.post(fields);
    active().submit(draft("D1"));
    await nextTick();
    await session.waitForIdle();
    expect(errors).toEqual(["Test preflight failed"]);
    expect(receipts(manager)).toEqual([]);
    active().submit(draft("D2"));
    await nextTick();
    expect(requests).toEqual([]);

    const running = session.prompt("Continue with a valid model");
    try {
      await entered.promise;
      await nextTick();
      expect(session.agent.hasQueuedMessages()).toBe(true);
    } finally { release.resolve(); await running; }
    await nextTick();
    await session.waitForIdle();
    expect(receipts(fromDisk(manager)).map(receipt => receipt.id)).toEqual(["D1", "D2"]);
    expect(active().store.pendingAnswers()).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('recovers a queued answer steered into a run that aborted before consumption', async () => {
    const f = controlled(persisted(), 'tui', false);
    f.emit('session_start', 'startup');
    f.active().store.post(fields);
    const release = f.active.gate.beginManaged();
    f.active().submit(draft('D1'));
    await nextTick();
    expect(f.sent).toHaveLength(0);
    f.ctx.isIdle = () => false;
    f.startPrompt();
    f.emit('agent_start');
    release();
    expect(f.sent).toHaveLength(1);
    f.ctx.isIdle = () => true;
    f.emit('agent_settled');
    expect(f.startPrompt()).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ content: modelAnswer }) }));
    expect(f.sent).toHaveLength(1);
  });

  it("records only Pi entries as receipts", async () => {
    const manager = persisted();
    const first = controlled(manager, "tui", false, true);
    first.emit("session_start", "startup");
    first.active().store.post(fields);
    const saved = first.active().submit(draft("D1"));
    expect(saved.deliveredAt).toBeNull();
    expect(first.active().store.pendingAnswers()).toMatchObject([{ id: "D1", deliveredAt: null }]);
    expect(first.sent).toEqual([]); // The answer is committed before the deferred send.
    await nextTick();
    expect(first.sent.map(message => message.details.id)).toEqual(["D1"]);
    expect(first.notices).toEqual([]);
    expect(loggedWarnings(manager.getSessionId(), "decisions")).toEqual([expect.stringMatching(/saved.*not delivered/i)]);
    expect(first.active().store.pendingAnswers()).toMatchObject([{ id: "D1", deliveredAt: null }]);
    first.emit("session_shutdown", "reload");

    const pending = controlled(fromDisk(manager), "tui", false);
    pending.emit("session_start", "reload");
    await nextTick();
    pending.emit("message_end"); // Pi has not yet appended the receipt entry.
    pending.emit("agent_settled");
    await nextTick();
    expect(pending.sent.map(message => message.details.id)).toEqual(["D1"]);
    expect(pending.notices).toEqual([]); // The prior run's settle says nothing about this send.
    expect(pending.active().store.pendingAnswers()[0].deliveredAt).toBeNull();
    pending.emit("session_shutdown", "reload");

    // Precisely simulate the window after Pi appended and before our SQLite acknowledgement.
    const crashed = fromDisk(manager);
    const message = makeDecisionMessage(saved);
    expect(message).toMatchObject({ customType: DECISION_MESSAGE_TYPE, content: modelAnswer, display: true });
    crashed.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
    const recovered = controlled(fromDisk(manager), "print");
    recovered.emit("session_start", "reload");
    await nextTick();
    expect(recovered.active().store.pendingAnswers()).toEqual([]);
    expect(recovered.sent).toEqual([]);
    for (const reason of ["reload", "resume"] as const) {
      const reloaded = controlled(fromDisk(manager));
      reloaded.emit("session_start", reason);
      await nextTick();
      expect(reloaded.sent).toEqual([]);
      expect(receipts(fromDisk(manager))).toHaveLength(1);
    }
  });

  it.each(["active", "abandoned"])("delivers a reused D1 once across restart (%s branch)", async branch => {
    useReceiptClock();
    const manager = persisted();
    oldReceipt(manager);
    const fork = manager.getLeafId()!;
    const live = controlled(fromDisk(manager));
    live.emit("session_start", "resume");
    vi.setSystemTime(new Date("2026-10-04T12:10:00Z"));
    expect(live.active().store.post(fields).id).toBe("D1");
    expect(live.active().submit(draft("D1")).answerSeq).toBe(1);
    if (branch === "abandoned") vi.setSystemTime(new Date("2026-10-04T12:09:15Z"));
    await nextTick();
    expect(live.sent.map(message => message.details.answer)).toEqual([{ kind: "options", labels: ["Write-through"] }]);
    expect(live.active().store.pendingAnswers()).toHaveLength(1); // Restart before acknowledgement.
    live.emit("session_shutdown", "quit");

    const reopened = fromDisk(manager);
    if (branch === "abandoned") {
      reopened.branch(fork);
      reopened.appendCustomEntry("other-branch", {});
      Object.assign(reopened, windowedHistory(() => reopened.getEntries(), () => reopened.getLeafId()));
    }
    const restarted = controlled(reopened);
    restarted.emit("session_start", "reload");
    await nextTick();
    expect(restarted.sent).toEqual([]);
    expect(restarted.active().store.pendingAnswers()).toEqual([]);
    expect(receipts(fromDisk(manager))).toMatchObject([
      { id: "D1", answerSeq: 1, title: "Earlier question" },
      { id: "D1", answerSeq: 1, title: "Cache strategy" },
    ]);
  });

  it("delivers a reused D6 on return to a store that has D1 through D5", async () => {
    useReceiptClock();
    const manager = persisted();
    for (const [file, count] of [["project.db", 5], ["away.db", 7]] as const) {
      const db = openDbAt(join(cwd, file), "worktree");
      try {
        const store = openDecisionStore(db, manager.getSessionId());
        for (let i = 0; i < count; i++) {
          const { id } = store.post({ ...fields, title: file === "away.db" ? "Away question" : "Home question" });
          const { customType, content, display, details } = makeDecisionMessage(store.answer(draft(id)));
          manager.appendCustomMessageEntry(customType, content, display, details);
          store.markDelivered(id);
        }
      } finally { db.close(); }
      vi.setSystemTime(Date.now() + 10 * 60_000);
    }

    const home = controlled(fromDisk(manager));
    home.emit("session_start", "resume");
    expect(home.active().store.post(fields).id).toBe("D6");
    expect(home.active().submit(draft("D6")).answerSeq).toBe(6);
    await nextTick();
    expect(home.sent.map(message => message.details)).toMatchObject([{ id: "D6", title: "Cache strategy" }]);
    home.emit("agent_settled");
    await nextTick();
    expect(home.active().store.pendingAnswers()).toEqual([]);
    expect(receipts(fromDisk(manager)).filter(receipt => receipt.id === "D6").map(receipt => receipt.title))
      .toEqual(["Away question", "Cache strategy"]);
  });

  it.each([
    ["quick move", "2026-10-04T12:00:50Z"],
    ["destination clock behind", "2026-10-04T11:58:00Z"],
  ])("delivers a different answer after a %s", async (_case, at) => {
    useReceiptClock();
    const manager = persisted();
    oldReceipt(manager);
    vi.setSystemTime(new Date(at));
    const live = controlled(fromDisk(manager));
    live.emit("session_start", "resume");
    live.active().store.post(fields);
    live.active().submit(draft("D1"));
    await nextTick();
    expect(live.sent.map(message => message.details.answer)).toEqual([{ kind: "options", labels: ["Write-through"] }]);
    live.emit("agent_settled");
    expect(live.active().store.pendingAnswers()).toEqual([]);
  });

  it.each(["title", "answer", "note"] as const)("distinguishes a recent receipt by its %s", async changed => {
    useReceiptClock();
    const manager = persisted();
    manager.appendCustomMessageEntry(DECISION_MESSAGE_TYPE, "Earlier answer", true, {
      sessionId: manager.getSessionId(), id: "D1", answerSeq: 1,
      title: changed === "title" ? "Earlier question" : fields.title,
      answer: changed === "answer" ? { kind: "custom", text: "Earlier answer" } : { kind: "options", labels: ["Write-through"] },
      note: changed === "note" ? "Earlier note" : "Keep counts fresh.",
    });
    vi.setSystemTime(new Date("2026-10-04T12:00:50Z"));
    const live = controlled(fromDisk(manager));
    live.emit("session_start", "resume");
    live.active().store.post(fields);
    live.active().submit(draft("D1"));
    await nextTick();
    expect(live.sent.map(message => message.details.title)).toEqual(["Cache strategy"]);
    live.emit("agent_settled");
    expect(live.active().store.pendingAnswers()).toEqual([]);
  });

  it("delivers when an otherwise identical receipt predates the skew window", async () => {
    useReceiptClock();
    const manager = persisted();
    manager.appendCustomMessageEntry(DECISION_MESSAGE_TYPE, "Earlier answer", true, {
      sessionId: manager.getSessionId(), id: "D1", answerSeq: 1, title: "Cache strategy",
      answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh.",
    });
    vi.setSystemTime(new Date("2026-10-04T12:01:01Z"));
    const live = controlled(fromDisk(manager));
    live.emit("session_start", "resume");
    live.active().store.post(fields);
    live.active().submit(draft("D1"));
    await nextTick();
    expect(live.sent.map(message => message.details.id)).toEqual(["D1"]);
    live.emit("agent_settled");
    expect(live.active().store.pendingAnswers()).toEqual([]);
  });

  it("recognizes a previous release receipt when answer keys are reordered", async () => {
    useReceiptClock();
    const manager = persisted();
    const db = openDb();
    try {
      const store = openDecisionStore(db, manager.getSessionId());
      store.post(fields);
      store.answer(draft("D1"));
    } finally { db.close(); }
    // These are the exact details written by the previous release, without a question field.
    manager.appendCustomMessageEntry(DECISION_MESSAGE_TYPE, modelAnswer, true, {
      sessionId: manager.getSessionId(), id: "D1", answerSeq: 1, title: "Cache strategy",
      answer: { labels: ["Write-through"], kind: "options" }, note: "Keep counts fresh.",
    });
    const live = controlled(fromDisk(manager));
    live.emit("session_start", "reload");
    await nextTick();
    expect(live.sent).toEqual([]);
    expect(live.active().store.pendingAnswers()).toEqual([]);
  });

  it.each([
    ["the same", "Use a small cache", false],
    ["a different", "Use no cache", true],
  ])("matches %s custom answer with no note", async (_case, oldAnswer, shouldSend) => {
    useReceiptClock();
    const manager = persisted();
    manager.appendCustomMessageEntry(DECISION_MESSAGE_TYPE, "Earlier answer", true, {
      sessionId: manager.getSessionId(), id: "D1", answerSeq: 1, title: "Cache strategy",
      answer: { text: oldAnswer, kind: "custom" },
    });
    vi.setSystemTime(new Date("2026-10-04T12:00:50Z"));
    const live = controlled(fromDisk(manager));
    live.emit("session_start", "resume");
    live.active().store.post(fields);
    live.active().submit({ id: "D1", revision: 1, answer: { kind: "custom", text: "Use a small cache" } });
    await nextTick();
    expect(live.sent.map(message => message.details.answer)).toEqual(shouldSend ? [{ kind: "custom", text: "Use a small cache" }] : []);
    if (shouldSend) live.emit("agent_settled");
    expect(live.active().store.pendingAnswers()).toEqual([]);
  });

  it("does not repeat an answer when the saved question text changes", async () => {
    useReceiptClock();
    const manager = persisted();
    const db = openDb();
    try {
      const store = openDecisionStore(db, manager.getSessionId());
      store.post(fields);
      const saved = store.answer(draft("D1"));
      const message = makeDecisionMessage(saved);
      manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
      // Simulate a later change to question text without changing the saved answer.
      db.prepare("UPDATE decisions SET question = ? WHERE session_id = ? AND number = 1")
        .run("Which strategy now?", manager.getSessionId());
    } finally { db.close(); }
    const live = controlled(fromDisk(manager));
    live.emit("session_start", "reload");
    await nextTick();
    expect(live.sent).toEqual([]);
    expect(live.active().store.pendingAnswers()).toEqual([]);
  });

  it.each([undefined, "not a date"])("delivers despite an earlier receipt with timestamp %s", async timestamp => {
    useReceiptClock();
    const manager = persisted();
    const id = oldReceipt(manager);
    const file = manager.getSessionFile()!;
    const contents = readFileSync(file, "utf8").split("\n").map(line => {
      if (!line) return line;
      const entry = JSON.parse(line);
      return entry.id === id ? JSON.stringify({ ...entry, timestamp }) : line;
    }).join("\n");
    writeFileSync(`${file}.new`, contents);
    renameSync(`${file}.new`, file);

    const live = controlled(fromDisk(manager));
    live.emit("session_start", "resume");
    expect(live.active().store.post(fields).id).toBe("D1");
    live.active().submit(draft("D1"));
    await nextTick();
    expect(live.sent.map(message => message.details.title)).toEqual(["Cache strategy"]);
    live.emit("agent_settled");
    await nextTick();
    expect(live.active().store.pendingAnswers()).toEqual([]);
  });

  it.each(["stock", "windowed", "unreadable"])("does not redeliver an off-branch answer (%s)", async mode => {
    const manager = persisted();
    const fork = manager.getLeafId()!;
    const db = openDb();
    let saved: ReturnType<ReturnType<typeof openDecisionStore>["answer"]>;
    try {
      const store = openDecisionStore(db, manager.getSessionId());
      store.post(fields);
      saved = store.answer(draft("D1"));
    } finally { db.close(); }
    const { customType, content, display, details } = makeDecisionMessage(saved);
    const receipt = manager.appendCustomMessageEntry(customType, content, display, details);
    manager.branch(fork);
    manager.appendCustomEntry("other-branch", {});

    const live = controlled(manager), body = vi.fn((row: { id: string }) => {
      if (mode === "unreadable" && row.id === receipt) throw Error("Cold answer unreadable");
    });
    const full = vi.spyOn(live.manager, "getEntries");
    if (mode !== "stock") Object.assign(live.manager, windowedHistory(() => manager.getEntries(), () => manager.getLeafId(), { readBody: body }));
    live.emit("session_start", "reload");
    await nextTick();
    expect(live.sent).toEqual([]);
    expect(live.active().store.pendingAnswers().map(row => row.id)).toEqual(mode === "unreadable" ? ["D1"] : []);
    expect(full).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
    if (mode !== "stock") expect(body.mock.calls.map(([row]) => row.id)).toEqual([receipt]);
    if (mode === "unreadable") expect(loggedWarnings(manager.getSessionId(), "decisions")).toEqual([expect.stringMatching(/Could not read saved decision answers/)]);
  });

  it("does not send a pending answer in an RPC activation with dialog UI", async () => {
    const manager = persisted();
    const db = openDb();
    try {
      const store = openDecisionStore(db, manager.getSessionId());
      store.post(fields);
      store.answer(draft("D1"));
    } finally { db.close(); }
    const rpc = controlled(manager, "rpc");
    rpc.emit("session_start", "startup");
    await nextTick();
    expect(rpc.sent).toEqual([]);
    expect(rpc.active().store.pendingAnswers().map(answer => answer.id)).toEqual(["D1"]);
  });

  it("does not send a later answer after a throw until the failed head can be replayed", async () => {
    const manager = persisted();
    const failed = controlled(manager, "tui", false, true);
    failed.emit("session_start", "startup");
    failed.active().store.post(fields);
    failed.active().store.post(fields);
    failed.active().submit(draft("D1"));
    await nextTick();
    failed.active().submit(draft("D2"));
    failed.emit("context");
    failed.emit("agent_settled");
    await nextTick();
    expect(failed.sent.map(message => message.details.id)).toEqual(["D1"]);
    expect(failed.active().store.pendingAnswers().map(answer => answer.id)).toEqual(["D1", "D2"]);
    expect(failed.notices).toEqual([]);
    expect(loggedWarnings(manager.getSessionId(), "decisions")).toEqual([expect.stringMatching(/Answer D1 was saved but not delivered/)]);
    failed.emit("session_shutdown", "resume");

    const recovered = controlled(fromDisk(manager));
    recovered.emit("session_start", "resume");
    await nextTick();
    expect(recovered.sent.map(message => message.details.id)).toEqual(["D1"]);
    recovered.emit("context");
    await nextTick();
    recovered.emit("agent_settled");
    await nextTick();
    expect(recovered.sent.map(message => message.details.id)).toEqual(["D1", "D2"]);
    expect(receipts(fromDisk(manager)).map(receipt => receipt.id)).toEqual(["D1", "D2"]);
    expect(recovered.active().store.pendingAnswers()).toEqual([]);
  });

  it("replays the head once in order and ignores inherited receipts", async () => {
    const manager = persisted();
    const headless = controlled(manager, "print");
    headless.emit("session_start", "startup");
    expect(headless.active().store.post(fields).id).toBe("D1");
    headless.active().store.post(fields);
    headless.active().store.post(fields);
    headless.active().submit(draft("D3"));
    headless.active().submit(draft("D2"));
    await nextTick();
    expect(headless.sent).toEqual([]);
    expect(headless.active().store.pendingAnswers().map(row => row.id)).toEqual(["D3", "D2"]);
    headless.emit("session_shutdown", "resume");

    const reopened = fromDisk(manager);
    const replay = controlled(reopened);
    replay.emit("session_start", "resume");
    await nextTick();
    expect(replay.sent.map(message => message.details.id)).toEqual(["D3"]);
    replay.emit("context");
    await nextTick();
    expect(replay.sent.map(message => message.details.id)).toEqual(["D3", "D2"]);
    replay.emit("agent_settled");
    await nextTick();
    expect(replay.active().store.pendingAnswers()).toEqual([]);
    expect(receipts(fromDisk(manager)).map(receipt => receipt.id)).toEqual(["D3", "D2"]);

    const parent = persisted();
    const source = controlled(parent);
    source.emit("session_start", "startup");
    source.active().store.post(fields);
    source.active().submit(draft("D1"));
    await nextTick();
    source.emit("agent_settled");
    const fork = SessionManager.forkFrom(parent.getSessionFile()!, cwd, join(cwd, "forks"));
    expect(receipts(fork)).toMatchObject([{ id: "D1", answerSeq: 1, sessionId: parent.getSessionId() }]);
    const forked = controlled(fork);
    forked.emit("session_start", "fork");
    expect(forked.active().store.list()).toEqual([]);
    expect(forked.active().store.post(fields).id).toBe("D1");
    forked.active().submit(draft("D1"));
    await nextTick();
    forked.emit("agent_settled");
    expect(receipts(fork).filter(r => r.sessionId === fork.getSessionId())).toHaveLength(1);
    expect(forked.active().store.pendingAnswers()).toEqual([]);

    const fresh = controlled(persisted());
    fresh.emit("session_start", "new");
    await nextTick();
    expect(fresh.sent).toEqual([]);
    expect(fresh.active().store.list()).toEqual([]);
  });
});
