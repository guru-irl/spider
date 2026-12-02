import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChild } from "@spider/subagents";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { controlConfig } from "../control.js";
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
}

export function registerConversations(pi: ExtensionAPI, options: ConversationRuntimeOptions): boolean {
  if (isSubagentChild()) return false;
  try { if (options.machineRole() === "box") return false; } catch { return false; }
  let worker: ConversationWorker | undefined;
  let sweepTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let current: ExtensionContext | undefined;
  const stopped = new Set<string>();
  const warnings = new Map<string, Set<string>>();
  const id = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  const allowed = (ctx: ExtensionContext) => !stopped.has(id(ctx)) && options.admitted() &&
    (options.enabled?.() ?? (controlConfig("get", process.cwd(), "conversations.enabled") !== false));
  function warn(ctx: ExtensionContext, reason: string): void {
    const sessionId = id(ctx), seen = warnings.get(sessionId) ?? new Set<string>();
    if (seen.has(reason)) return;
    seen.add(reason); warnings.set(sessionId, seen);
    try { (options.warn ?? ((c, text) => backgroundWarning(c, text, "conversations")))(ctx, `Conversation index: ${reason}`); } catch { /* warnings must not interrupt pi */ }
  }
  function clearIdle(): void { if (idleTimer) clearTimeout(idleTimer); idleTimer = undefined; }
  function terminate(): void {
    clearIdle();
    const previous = worker; worker = undefined;
    if (previous) { try { void previous.terminate().catch(() => {}); } catch { /* already stopped */ } }
  }
  function post(ctx: ExtensionContext, job: ConversationJob): void {
    if (!allowed(ctx)) return;
    current = ctx; clearIdle();
    try {
      if (!worker) {
        const env = { ...process.env }; delete env.NODE_OPTIONS;
        const created = (options.workerFactory ?? ((url, opts) => new Worker(url, opts)))(new URL(options.bundleUrl), {
          workerData: { spiderConversationWorker: 1 }, execArgv: [], env,
        });
        worker = created;
        created.on("message", (event: ConversationEvent) => {
          if (worker !== created || !current) return;
          if (event.type === "warning") {
            warn(current, event.reason);
            if (event.stop) stopped.add(id(current));
          } else if (event.type === "idle") {
            clearIdle(); idleTimer = setTimeout(terminate, options.idleMs ?? 60_000); idleTimer.unref?.();
          }
        });
        created.on("error", () => { if (worker === created) { const ctx = current; worker = undefined; clearIdle(); if (ctx) warn(ctx, "worker failed"); } });
        created.on("exit", () => { if (worker === created) { worker = undefined; clearIdle(); } });
        created.unref();
      }
      worker.postMessage(job);
    } catch { terminate(); warn(ctx, "worker failed"); }
  }
  pi.on("session_compact", (_event, ctx) => {
    if (!allowed(ctx)) return;
    const file = ctx.sessionManager.getSessionFile();
    if (file) post(ctx, { type: "catch-up", cwd: ctx.cwd, file });
  });
  pi.on("session_start", (event, ctx) => {
    if (!allowed(ctx)) return;
    current = ctx;
    if (event.reason === "reload") return;
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = setTimeout(() => {
      sweepTimer = undefined;
      post(ctx, { type: "sweep", cwd: ctx.cwd, sessionDirectory: ctx.sessionManager.getSessionDir?.() });
    }, options.sweepDelayMs ?? 5_000);
    sweepTimer.unref?.();
  });
  pi.on("session_shutdown", () => {
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = undefined; terminate(); current = undefined;
  });
  return true;
}
