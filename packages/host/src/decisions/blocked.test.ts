import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { openDbAt, paths } from "@spider/db-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { trackReloadActivity } from "../reload-activity";
import { createHostSessionFixture } from "../__tests__/fixtures/pi-events";
import { executeDecisionAction } from "./actions";
import { registerDecisionSessions } from "./session";
import { installDecisionBlocked } from "./blocked";
import { openDecisionStore } from "./store";
import type { DecisionId } from "./types";

const waiting = { state: "blocked", kind: "question", message: "Waiting for your decision" };
const auth = { state: "blocked", kind: "auth", message: "Sign in" };
const row = { title: "Cache strategy", why: "The cache choice changes the write path and what clients see.", question: "Which strategy?",
  options: [{ label: "Write-through", effect: "Update the cache on every write." }, { label: "No cache", effect: "Read the current value on every request." }] };
let cwd: string;
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  cwd = mkdtempSync(join(paths.globalRoot, "decisions-blocked-"));
});
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.unstubAllEnvs();
  rmSync(cwd, { force: true, recursive: true });
});

// Model Pi's source-scoped status and its microtask between the factory and onHandle.
function fixture(options: { mode?: string; piVersion?: string; supported?: boolean } = { piVersion: "1.5.2" }) {
  const h = createHostSessionFixture({ cwd, sessionId: "cache-session" });
  const sources = new Map<symbol, object>();
  const editor = {};
  let focus = editor, resting = "done", idle = true;
  const custom: ExtensionUIContext["custom"] = (factory, opts) => new Promise(resolve => {
    const source = Symbol();
    let closed = false;
    const done: Parameters<typeof factory>[3] = value => {
      closed = true; sources.delete(source); resolve(value);
    };
    void Promise.resolve(factory({} as never, {} as never, {} as never, done)).then(component => {
      if (closed) return;
      expect(opts?.overlay).toBe(true);
      expect(opts?.overlayOptions).toMatchObject({ nonCapturing: true });
      const config = typeof opts?.overlayOptions === "function" ? opts.overlayOptions() : opts?.overlayOptions;
      expect(config?.visible?.(80, 24)).toBe(false);
      if (!config?.nonCapturing) focus = component;
      if (opts?.blocked) sources.set(source, { state: "blocked", ...opts.blocked });
      opts?.onHandle?.({} as never);
    });
  });
  const ctx = { ...h.ctx, mode: options.mode ?? "tui", isIdle: () => idle, ui: { ...h.ctx.ui, custom } } as unknown as ExtensionContext;
  const activity = trackReloadActivity(h.pi as unknown as ExtensionAPI);
  const sessions = registerDecisionSessions(activity.pi, () => true, {
    openStore(_cwd, id, history) {
      const db = openDbAt(join(cwd, "project.db"), "worktree");
      return { store: openDecisionStore(db, id, history), close: () => db.close() };
    },
  });
  const eventLog: unknown[] = [];
  h.pi.events.on("herdr:blocked", value => eventLog.push(value));
  const dispose = installDecisionBlocked(activity.pi, {
    active: sessions.active, passiveUi: () => options.supported === false || ctx.mode !== "tui" ? undefined : ctx.ui,
    piVersion: options.piVersion,
  });
  function emit(type: string, reason?: string) {
    if (type === "agent_start") { idle = false; resting = "working"; }
    if (type === "agent_settled") { idle = true; resting = "done"; }
    for (const handler of h.hooks.get(type) ?? []) handler({ type, reason }, ctx);
  }
  cleanup.push(() => { emit("session_shutdown", "quit"); dispose(); });
  const tool = (args: Parameters<typeof executeDecisionAction>[0]) => {
    const s = sessions.active()!;
    return executeDecisionAction(args, { store: s.store, canPost: true, onChange: change => s.notify(change) });
  };
  return {
    emit, eventLog, activity, active: sessions.active, editor, focus: () => focus,
    status: () => [...sources.values()].at(-1) ?? { state: resting },
    auth: () => { const dialog = Symbol(); sources.set(dialog, auth); focus = dialog; return dialog; },
    post: (wanted: boolean) => tool({ action: "ask", op: "post", ...row, waiting: wanted }),
    withdraw: (id: DecisionId) => tool({ action: "ask", op: "withdraw", id, reason: "No longer needed." }),
    stopWaiting: (id: DecisionId) => tool({ action: "ask", op: "update", id, waiting: false }),
    answer: (id: DecisionId) => sessions.active()!.submit({ id, revision: 1, answer: { kind: "options", labels: ["No cache"] } }),
  };
}

it("reports question only once when an agent settles and clears it on resolution", async () => {
  const pi = fixture();
  pi.emit("session_start", "startup");
  pi.emit("agent_start");
  pi.post(false);
  pi.emit("agent_end"); pi.emit("agent_settled"); await Promise.resolve();
  expect(pi.status()).toEqual({ state: "done" });
  pi.emit("agent_start");
  pi.post(true); pi.post(true);
  pi.emit("agent_end"); await Promise.resolve();
  expect(pi.status()).not.toMatchObject({ state: "blocked" });
  pi.emit("agent_start");
  expect(pi.status()).not.toMatchObject({ state: "blocked" });
  pi.emit("agent_end"); pi.emit("agent_settled"); await Promise.resolve();
  expect(pi.status()).toEqual(waiting);
  expect(pi.eventLog).toEqual([{ sessionId: "cache-session", kind: "question", message: "Waiting for your decision" }]);
  expect(pi.activity.overlayActive()).toBe(false);
  expect(pi.focus()).toBe(pi.editor);

  pi.answer("D2");
  expect(pi.status()).toEqual(waiting);
  expect(pi.eventLog).toHaveLength(1);
  pi.emit("session_shutdown", "reload");
  expect(pi.status()).toEqual({ state: "done" });
  pi.emit("session_start", "reload"); await Promise.resolve();
  expect(pi.status()).toEqual(waiting);
  expect(pi.eventLog).toHaveLength(2);
  pi.withdraw("D3");
  expect(pi.status()).toEqual({ state: "done" });
});

it("removing decision status preserves a native auth dialog", async () => {
  const pi = fixture();
  pi.emit("session_start", "startup"); pi.post(true); await Promise.resolve();
  expect(pi.status()).toEqual(waiting);
  const focus = pi.auth();
  pi.stopWaiting("D1");
  expect(pi.status()).toEqual(auth);
  expect(pi.focus()).toBe(focus);
});

it("does not resurrect a resolved decision between the custom factory and handle", async () => {
  const pi = fixture();
  pi.emit("session_start", "startup");
  pi.post(true);
  pi.answer("D1");
  await Promise.resolve();
  expect(pi.status()).toEqual({ state: "done" });
  expect(pi.eventLog).toEqual([]);
});

it.each([{ mode: "print", piVersion: "1.5.2" }, { piVersion: "1.4.9" }, {}, { supported: false, piVersion: "1.5.2" }])(
  "does not block an unsupported activation (%j)", async options => {
    const pi = fixture(options);
    pi.emit("session_start", "startup"); pi.post(true); await Promise.resolve();
    expect(pi.status()).toEqual({ state: "done" });
    expect(pi.eventLog).toEqual([]);
  },
);

it("does not open a question source for a child", async () => {
  const pi = fixture();
  pi.emit("session_start", "startup");
  pi.post(true);
  pi.emit("session_shutdown", "reload");
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  pi.emit("session_start", "reload"); await Promise.resolve();
  expect(pi.active()).toBeUndefined();
  expect(pi.status()).toEqual({ state: "done" });
  expect(pi.eventLog).toEqual([]);
});
