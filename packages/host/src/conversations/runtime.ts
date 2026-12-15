import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChild } from "@spider/subagents";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { controlConfig } from "../control.js";
import type { PausableProducer } from "../roam/producers.js";
import { backgroundWarning } from "../warnings/index.js";
import type { ConversationEvent, ConversationJob } from "./protocol.js";

type WarningContext = Parameters<typeof backgroundWarning>[0];
export type ConversationWorker = Pick<Worker, "on" | "postMessage" | "terminate" | "unref">;
export interface ConversationRuntimeOptions {
  bundleUrl: string | URL;
  admitted(): boolean;
  machineRole(): "hub" | "box" | "neither";
  enabled?(): boolean;
  workerFactory?(url: URL, options: WorkerOptions): ConversationWorker;
  warn?(ctx: WarningContext, text: string): void;
  sweepDelayMs?: number;
  idleMs?: number;
  pauseLimitMs?: number;
}

// Keep warnings and stop decisions for the session across extension reloads.
const stopped = new Set<string>();
const warnings = new Map<string, Set<string>>();

interface ConversationRuntime extends PausableProducer {
  catchUp(ctx: ExtensionContext): void;
}

export function registerConversations(pi: ExtensionAPI, options: ConversationRuntimeOptions): ConversationRuntime | false {
  if (isSubagentChild()) return false;
  let entry: URL;
  try {
    if (options.machineRole() === "box") return false;
    entry = new URL(options.bundleUrl);
    if (entry.protocol !== "file:" || !/\.m?js$/.test(entry.pathname)) return false;
  } catch { return false; }
  let worker: ConversationWorker | undefined;
  let posted = 0;
  let paused = false;
  const terminating = new Set<Promise<void>>();
  let sweepTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let current: ExtensionContext | undefined;
  const id = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  const allowed = (ctx: ExtensionContext) => !paused && !stopped.has(id(ctx)) && options.admitted() &&
    (options.enabled?.() ?? (controlConfig("get", ctx.cwd, "conversations.enabled") !== false));
  function warn(ctx: ExtensionContext, reason: string): void {
    const sessionId = id(ctx), seen = warnings.get(sessionId) ?? new Set<string>();
    if (seen.has(reason)) return;
    seen.add(reason); warnings.set(sessionId, seen);
    try { (options.warn ?? ((c, text) => backgroundWarning(c, text, "conversations")))(ctx, `Conversation index: ${reason}`); } catch { /* warnings must not interrupt pi */ }
  }
  function clearIdle(): void { if (idleTimer) clearTimeout(idleTimer); idleTimer = undefined; }
  function clearSweep(): void { if (sweepTimer) clearTimeout(sweepTimer); sweepTimer = undefined; }
  async function waitForExit(previous: ConversationWorker): Promise<void> {
    try { await previous.terminate(); } catch { /* already stopped */ }
  }
  function terminate(): void {
    clearIdle();
    const previous = worker; worker = undefined;
    if (!previous) return;
    // A roaming pause must also wait for workers that an earlier idle timeout stopped.
    const done = waitForExit(previous);
    terminating.add(done);
    void done.then(() => terminating.delete(done));
  }
  function post(ctx: ExtensionContext, job: ConversationJob): void {
    if (!allowed(ctx)) return;
    current = ctx; clearIdle();
    try {
      if (!worker) {
        const env = { ...process.env }; delete env.NODE_OPTIONS;
        const created = (options.workerFactory ?? ((url, opts) => new Worker(url, opts)))(entry, {
          workerData: { spiderConversationWorker: 1 }, execArgv: [], env,
          resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
        });
        worker = created;
        posted = 0;
        created.on("message", (event: ConversationEvent) => {
          if (worker !== created || !current) return;
          if (event.type === "warning") {
            if (event.stop) stopped.add(id(current));
            warn(current, event.reason);
          } else if (event.type === "idle" && event.received === posted) {
            clearIdle(); idleTimer = setTimeout(terminate, options.idleMs ?? 60_000); idleTimer.unref?.();
          }
        });
        created.on("error", () => { if (worker === created) { const ctx = current; terminate(); if (ctx) warn(ctx, "worker failed"); } });
        created.on("exit", () => { if (worker === created) { worker = undefined; clearIdle(); } });
        created.unref();
      }
      worker.postMessage(job);
      posted++;
    } catch { terminate(); warn(ctx, "worker failed"); }
  }
  function catchUp(ctx: ExtensionContext): void {
    if (!allowed(ctx)) return;
    const file = ctx.sessionManager.getSessionFile();
    if (file) post(ctx, { type: "catch-up", cwd: ctx.cwd, file });
  }
  pi.on("session_compact", (_event, ctx) => catchUp(ctx));
  pi.on("session_start", (event, ctx) => {
    if (!allowed(ctx)) return;
    current = ctx;
    if (event.reason === "reload") return;
    clearSweep();
    sweepTimer = setTimeout(() => {
      sweepTimer = undefined;
      post(ctx, { type: "sweep", cwd: ctx.cwd, sessionDirectory: ctx.sessionManager.getSessionDir?.() });
    }, options.sweepDelayMs ?? 5_000);
    sweepTimer.unref?.();
  });
  pi.on("session_shutdown", () => {
    clearSweep(); terminate(); current = undefined;
  });
  return {
    catchUp,
    async pause() {
      paused = true;
      clearSweep();
      terminate();
      // A move waits for this with no deadline of its own. A worker inside a
      // SQLite busy wait can't stop until that call returns, so give up loudly
      // and let the move back out instead of holding it.
      let limit: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.all(terminating), new Promise<never>((_, reject) => {
          limit = setTimeout(() => reject(new Error("conversation indexer did not stop")), options.pauseLimitMs ?? 10_000);
        })]);
      } finally { clearTimeout(limit); }
    },
    resume() { paused = false; },
  };
}
