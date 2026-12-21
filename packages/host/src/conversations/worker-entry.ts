import { catchUpFile, membership, sweepRepository } from "@spider/context";
import { randomUUID } from "node:crypto";
import type { MessagePort } from "node:worker_threads";
import type { ConversationEvent, ConversationJob, ConversationTarget } from "./protocol.js";

export interface ConversationWorkerDeps { resolveTarget(cwd: string, job: ConversationJob["type"]): ConversationTarget | undefined }

type Warning = Extract<ConversationEvent, { type: "warning" }>;

function warningFor(error: unknown): Warning {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (typeof code === "string") {
    if (code.startsWith("SQLITE_READONLY")) return { type: "warning", reason: "database is read-only", stop: true };
    if (code === "SQLITE_FULL" || code === "ENOSPC") return { type: "warning", reason: "disk is full", stop: true };
    if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) return { type: "warning", reason: "database is busy" };
  }
  return { type: "warning", reason: "unexpected error" };
}

export function bootConversationWorker(port: MessagePort, deps: ConversationWorkerDeps): void {
  const owner = randomUUID();
  const queued = new Map<string, ConversationJob>();
  let running = false;
  let received = 0;
  const post = (event: ConversationEvent) => port.postMessage(event);

  async function run(job: ConversationJob): Promise<void> {
    const target = deps.resolveTarget(job.cwd, job.type);
    if (!target) return;
    const db = target.open();
    try {
      if (job.type === "catch-up") {
        const result = await catchUpFile(db, job.file, { isMember: membership(target.directories) });
        if (result.reason === "unreadable") post({ type: "warning", reason: "unreadable session file" });
        if (result.reason === "busy") post({ type: "warning", reason: "database is busy" });
      } else {
        await sweepRepository(db, { directories: target.directories, sessions: job }, { owner });
      }
    } finally {
      db.close();
    }
  }

  async function drain(): Promise<void> {
    running = true;
    for (const [key, job] of queued) {
      // Remove the running job so one later copy can be queued behind it.
      queued.delete(key);
      try { await run(job); } catch (error) { post(warningFor(error)); }
    }
    running = false;
    post({ type: "idle", received });
  }

  port.on("message", (job: ConversationJob) => {
    received++;
    const key = JSON.stringify([job.type, job.cwd, job.type === "catch-up" ? job.file : null]);
    if (queued.has(key)) return;
    queued.set(key, job);
    if (!running) void drain();
  });
}
