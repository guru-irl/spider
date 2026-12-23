import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseLedger } from "@spider/ledger";
import { existsSync } from "node:fs";
import { assertLedgerConversionComplete, LedgerConversionUnfinished, SCHEMA_VERSION, type Db, type ProjectInfo } from "@spider/db-core";
import { notificationAuthor } from "../notifications/presentation";
import { upsertSession } from "../hooks";
import type { UsageSinkFactory } from "@spider/models";
import { controlConfig } from "../control";
import type { SpiderArgs } from "../dispatch";
import { ordinaryWorkAllowed } from "../roam/activation";
import type { AdmissionGate } from "../roam/admission";
import { cwdOf, sessionIdOf } from "../session-context";
import { openSessionHistoryDb, openSessionRunDb, preparedForBackgroundWrites } from "../session-run-db";
import { createLedgerAuthority, type LedgerGrant, type LedgerHostSession } from "./authority";
import { emptyStatus, startsReport } from "./status-action";
import { createReportRuntime, type ReportRuntime, type ReportRuntimeOptions } from "./report-runtime";
import { createReportPreferences, type ReportPreferenceStore } from "./report-preferences";
import { createLedgerRunRuntime, type LedgerRunRuntime } from "./run-runtime";

interface Stores { db: Db; project: ProjectInfo }
interface Activation extends Stores {
  ctx: ExtensionContext;
  sessionId: string;
  cwd: string;
  lifetime: AbortController;
  reports?: ReportRuntime;
  preferences?: ReportPreferenceStore;
  owner?: LedgerGrant["owner"];
}
export interface ParentLedgerPorts {
  open?(cwd: string, sessionId: string): Stores | undefined;
  schedule?(task: () => void): void;
  usage?(sessionId: string): UsageSinkFactory;
  appendEntry?: ExtensionAPI["appendEntry"];
  getSessionName?: ExtensionAPI["getSessionName"];
  share?: ReportRuntimeOptions["share"];
}

export interface ParentLedger {
  current(): LedgerGrant | undefined;
  readonly runs: LedgerRunRuntime;
  readonly project: ProjectInfo | undefined;
  readonly reportTable: boolean;
  statusRefresh: ReportRuntime["refreshFor"];
  matches(ctx: unknown): boolean;
  empty(ctx: unknown): boolean;
  prepare(ctx: unknown, args: SpiderArgs, toolCallId: string): Promise<void>;
  status(ctx: unknown, args: SpiderArgs, toolCallId: string): ReturnType<ReportRuntime["status"]> | undefined;
  refresh(): Promise<void>;
  recover(): void | Promise<void>;
  pause(): void | Promise<void>;
  resume(reason?: string): Promise<void>;
  dispose(): void | Promise<void>;
}

function openStores(cwd: string, sessionId: string): Stores {
  return openSessionRunDb(cwd, sessionId, undefined, "deferred");
}

function close(stores: Stores | undefined) {
  try { stores?.db.close(); } catch { /* already retired */ }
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
  // An absent native store is not a grant. Keep its selection only until
  // the first write; activation still has to pass every authority check.
  let missing: Pick<Activation, "ctx" | "sessionId" | "cwd" | "project"> | undefined;
  let unfinished: { ctx: ExtensionContext; sessionId: string; cwd: string; error: LedgerConversionUnfinished } | undefined;
  let paused = true, disposed = false;
  let startReason: string | null = null;
  let generation = 0;
  let draining: Promise<void> | undefined;
  function matches(ctx: unknown): boolean {
    try {
      return !!active && active.ctx === context() && active.sessionId === sessionIdOf(ctx) && active.cwd === cwdOf(ctx);
    } catch { return false; } // Pi can retire a tool context during replacement.
  }
  function empty(ctx: unknown): boolean {
    return !!missing && missing.ctx === context() && missing.sessionId === sessionIdOf(ctx) &&
      missing.cwd === cwdOf(ctx) && ordinaryWorkAllowed(gate.inspect());
  }
  async function prepare(ctx: unknown, args: SpiderArgs, toolCallId: string) {
    if (unfinished && (args.action === "ledger" || args.action === "status") && unfinished.ctx === context() &&
        unfinished.sessionId === sessionIdOf(ctx) && unfinished.cwd === cwdOf(ctx)) {
      await refresh();
      if (unfinished) throw unfinished.error;
    }
    let write = args.action === "status" && startsReport(args, toolCallId);
    if (args.action === "ledger") {
      try { write = !["list", "view", "steps", "history", "evidence", "field", "search"].includes(parseLedger(args, toolCallId).op); }
      catch { return; }
    }
    if (active && matches(ctx)) {
      if (write) {
        const grant = current();
        if (!grant) return;
        grant.assertCanWrite();
        active.db.openForWrite?.();
      }
      return;
    }
    if (!missing || !empty(ctx)) return;
    const { project, cwd, sessionId } = missing;
    if (write && (args.action !== "ledger" || args.op === "add")) openSessionRunDb(cwd, sessionId, project, "write", ctx).db.close();
    else if (!existsSync(project.dbPath)) return;
    await refresh();
  }
  function liveLedgerSession(): LedgerHostSession | undefined {
    const admission = gate.inspect();
    if (!active || active.lifetime.signal.aborted || !ordinaryWorkAllowed(admission) || !matches(active.ctx)) return;
    const { ctx, db, project } = active;
    return { kind: "parent", ctx, db, project };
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
    missing = undefined;
    unfinished = undefined;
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
    let target: { sessionId: string; cwd: string } | undefined;
    try {
      const sessionId = sessionIdOf(ctx), cwd = cwdOf(ctx);
      if (!sessionId || !cwd) return;
      target = { sessionId, cwd };
      stores = (ports.open ?? openStores)(cwd, sessionId);
      if (!stores) return;
      if (stores.db.raw.memory) {
        missing = { ctx, sessionId, cwd, project: stores.project };
        return;
      }
      if (Number(stores.db.pragma("user_version")) !== SCHEMA_VERSION) return;
      assertLedgerConversionComplete(stores.db);
      if (preparedForBackgroundWrites(stores.project)) {
        upsertSession(stores.db, sessionId, ctx, startReason);
      } else if (!stores.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) {
        missing = { ctx, sessionId, cwd, project: stores.project };
        return;
      }
      active = { ...stores, ctx, sessionId, cwd, lifetime: new AbortController() };
      stores = undefined;
      if (!current()) { retire(); return; }
      const { project, lifetime } = active;
      if (ports.appendEntry) active.preferences = createReportPreferences({ appendEntry: ports.appendEntry }, ctx);
      let warnedShare = false;
      active.reports = createReportRuntime(current, {
        preferences: active.preferences, share: ports.share,
        warnShareFailed() {
          if (!warnedShare && ctx.hasUI && !lifetime.signal.aborted && matches(ctx)) {
            warnedShare = true;
            ctx.ui.notify("Status published in /status. Could not save the Reports copy. Check report delivery, then refresh.", "warning");
          }
        },
        warnInstructionsOmitted() {
          if (ctx.hasUI && !lifetime.signal.aborted && matches(ctx)) {
            ctx.ui.notify("Part of this report had no room for your writing instructions. All required facts were kept.", "warning");
          }
        },
        historyDbPath: historyPath(cwd, sessionId), signal: lifetime.signal,
        noticeAuthor: () => notificationAuthor(ports.getSessionName?.(), cwd),
        registry: () => ctx.modelRegistry, config: () => controlConfig("get", project),
        usage: ports.usage?.(sessionId), maxTurns: 64, timeoutMs: 120_000,
      });
      if (!active.reports) { retire(); return; }
      runs.recover();
      if (onBindingChange) {
        lifetime.signal.addEventListener("abort", onBindingChange, { once: true });
        onBindingChange();
      }
    } catch (error) {
      // Openers may wrap the conversion error to add their own context.
      let cause: unknown = error;
      while (cause instanceof Error && !(cause instanceof LedgerConversionUnfinished) && cause.cause !== cause) cause = cause.cause;
      const pending = retire();
      const failedTurn = generation;
      if (pending) await pending;
      if (cause instanceof LedgerConversionUnfinished && target && generation === failedTurn && context() === ctx && !paused && !disposed) {
        unfinished = { ctx, ...target, error: cause };
      }
    }
    finally { close(stores); }
  }
  function recover() {
    if (!current()) return refresh();
    runs.recover();
  }
  return {
    current, runs, matches, empty, prepare, refresh, recover,
    status(ctx, args, toolCallId) {
      if (missing && empty(ctx)) return emptyStatus(args,
        ports.appendEntry && createReportPreferences({ appendEntry: ports.appendEntry }, missing.ctx));
      if (!active || !matches(ctx)) return;
      return active.reports?.status(args, { sessionId: active.sessionId, toolCallId });
    },
    get project() { return active?.project; },
    get reportTable() { return active?.preferences?.read().table ?? false; },
    statusRefresh(grant) { return active?.reports?.refreshFor(grant); },
    pause() { paused = true; return retire(); },
    resume(reason) { if (reason !== undefined) startReason = reason; paused = false; return refresh(); },
    dispose() { disposed = true; const pending = retire(); runs.dispose(); return pending; },
  };
}
