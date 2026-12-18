import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SCHEMA_VERSION, openGlobal, type Db, type ProjectInfo } from "@spider/db-core";
import { upsertSession } from "../hooks";
import type { UsageSinkFactory } from "@spider/models";
import { controlConfig } from "../control";
import type { SpiderArgs } from "../dispatch";
import { ordinaryWorkAllowed } from "../roam/activation";
import type { AdmissionGate } from "../roam/admission";
import { cwdOf, sessionIdOf } from "../session-context";
import { openSessionHistoryDb, openSessionRunDb } from "../session-run-db";
import { createLedgerAuthority, type LedgerGrant, type LedgerHostSession } from "./authority";
import { createReportRuntime, type ReportRuntime } from "./report-runtime";
import { createLedgerRunRuntime, type LedgerRunRuntime } from "./run-runtime";

interface Stores { db: Db; globalDb: Db; project: ProjectInfo }
interface Activation extends Stores {
  ctx: ExtensionContext;
  sessionId: string;
  cwd: string;
  lifetime: AbortController;
  reports?: ReportRuntime;
  owner?: LedgerGrant["owner"];
}
export interface ParentLedgerPorts {
  open?(cwd: string, sessionId: string): Stores | undefined;
  schedule?(task: () => void): void;
  usage?(sessionId: string): UsageSinkFactory;
}

export interface ParentLedger {
  current(): LedgerGrant | undefined;
  readonly runs: LedgerRunRuntime;
  readonly project: ProjectInfo | undefined;
  matches(ctx: unknown): boolean;
  status(ctx: unknown, args: SpiderArgs, toolCallId: string): ReturnType<ReportRuntime["status"]> | undefined;
  refresh(): Promise<void>;
  recover(): void | Promise<void>;
  pause(): void | Promise<void>;
  resume(reason?: string): Promise<void>;
  dispose(): void | Promise<void>;
}

function openStores(cwd: string, sessionId: string): Stores {
  const globalDb = openGlobal();
  try { return { ...openSessionRunDb(cwd, sessionId), globalDb }; }
  catch (error) { globalDb.close(); throw error; }
}

function close(stores: Stores | undefined) {
  try { stores?.db.close(); } catch { /* already retired */ }
  try { stores?.globalDb.close(); } catch { /* borrowed registry */ }
}

// A missing history destination must leave intents pending, not disable the
// milestone binding or redirect notices to another store.
function historyPath(cwd: string, sessionId: string): string {
  try {
    const history = openSessionHistoryDb(cwd, sessionId);
    try { return history.dbPath; } finally { history.db.close(); }
  } catch { return ""; }
}

/** One parent activation. Neither a target cwd nor a tool's session filter
 * participates in selecting this pair. The run insert has its own connection. */
export function createParentLedger(
  context: () => ExtensionContext | undefined, gate: Pick<AdmissionGate, "inspect">, ports: ParentLedgerPorts = {},
  onBindingChange?: () => void,
): ParentLedger {
  let active: Activation | undefined;
  let paused = true, disposed = false;
  let startReason: string | null = null;
  let generation = 0;
  let draining: Promise<void> | undefined;

  function matches(ctx: unknown): boolean {
    try {
      return !!active && active.ctx === context() && active.sessionId === sessionIdOf(ctx) && active.cwd === cwdOf(ctx);
    } catch { return false; } // Pi can retire a tool context during replacement.
  }
  function liveLedgerSession(): LedgerHostSession | undefined {
    const admission = gate.inspect();
    if (!active || active.lifetime.signal.aborted || !ordinaryWorkAllowed(admission) || !matches(active.ctx)) return;
    const { ctx, db, globalDb } = active;
    return { kind: "parent", ctx, admission, db, globalDb };
  }
  const resolve = createLedgerAuthority(liveLedgerSession);
  // The resolver can issue a new owner after a transient failure. Never let
  // writes resume on a pair whose milestone binding was already revoked.
  function current(): LedgerGrant | undefined {
    const pair = active;
    const grant = resolve();
    if (!pair) return;
    if (!grant || (pair.owner && pair.owner !== grant.owner)) {
      pair.lifetime.abort();
      return;
    }
    pair.owner = grant.owner;
    return { ...grant, assertCanWrite() {
      try { grant.assertCanWrite(); }
      catch (error) { pair.lifetime.abort(); throw error; }
    } };
  }
  const runs = createLedgerRunRuntime(liveLedgerSession, ports.schedule);

  function retire() {
    generation++;
    const previous = active;
    active = undefined;
    current();
    runs.recover(); // Drop pending pages and invalidate deferred binders before close.
    if (previous?.reports) {
      // Abort unbinds milestones synchronously. Concurrent pause and dispose
      // calls join the drain even after active has been cleared.
      previous.lifetime.abort();
      draining = previous.reports.drain().finally(() => close(previous));
    } else close(previous);
    return draining;
  }
  async function refresh() {
    const pending = retire();
    const turn = generation;
    if (pending) await pending;
    if (turn !== generation) return;
    const ctx = context();
    if (disposed || paused || !ctx || !ordinaryWorkAllowed(gate.inspect())) return;
    let stores: Stores | undefined;
    try {
      const sessionId = sessionIdOf(ctx), cwd = cwdOf(ctx);
      if (!sessionId || !cwd) return;
      stores = (ports.open ?? openStores)(cwd, sessionId);
      if (!stores || Number(stores.db.pragma("user_version")) !== SCHEMA_VERSION) return;
      upsertSession(stores.db, sessionId, ctx, startReason);
      active = { ...stores, ctx, sessionId, cwd, lifetime: new AbortController() };
      stores = undefined;
      if (!current()) { retire(); return; }
      const { project, lifetime } = active;
      active.reports = createReportRuntime(current, {
        historyDbPath: historyPath(cwd, sessionId), signal: lifetime.signal,
        registry: () => ctx.modelRegistry, config: () => controlConfig("get", project),
        usage: ports.usage?.(sessionId), maxTurns: 64, timeoutMs: 120_000,
      });
      if (!active.reports) { retire(); return; }
      runs.recover();
      if (onBindingChange) {
        lifetime.signal.addEventListener("abort", onBindingChange, { once: true });
        onBindingChange();
      }
    } catch { await retire(); } // Unavailable storage must not stop ordinary work.
    finally { close(stores); }
  }
  function recover() {
    if (!current()) return refresh();
    runs.recover();
  }
  return {
    current, runs, matches, refresh, recover,
    status(ctx, args, toolCallId) {
      if (!active || !matches(ctx)) return;
      return active.reports?.status(args, { sessionId: active.sessionId, toolCallId });
    },
    get project() { return active?.project; },
    pause() { paused = true; return retire(); },
    resume(reason) { if (reason !== undefined) startReason = reason; paused = false; return refresh(); },
    dispose() { disposed = true; const pending = retire(); runs.dispose(); return pending; },
  };
}
