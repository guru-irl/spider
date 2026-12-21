import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseLedger } from "@spider/ledger";
import { existsSync } from "node:fs";
import { SCHEMA_VERSION, openGlobal, type Db, type ProjectInfo } from "@spider/db-core";
import { upgradeDiagnostic } from "@spider/db-core/roam/upgrade-diagnostic";
import { LedgerUpgradeHold, type UpgradeHold } from "@spider/db-core/roam/upgrade-state";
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
import { createReportRuntime, type ReportRuntime } from "./report-runtime";
import { createReportPreferences, type ReportPreferenceStore } from "./report-preferences";
import { createLedgerRunRuntime, type LedgerRunRuntime } from "./run-runtime";

interface Stores { db: Db; globalDb: Db; project: ProjectInfo }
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
}

export interface ParentLedger {
  current(): LedgerGrant | undefined;
  readonly runs: LedgerRunRuntime;
  readonly project: ProjectInfo | undefined;
  readonly reportTable: boolean;
  matches(ctx: unknown): boolean;
  empty(ctx: unknown): boolean;
  prepare(ctx: unknown, args: SpiderArgs, toolCallId: string): Promise<void>;
  hold(ctx: unknown): string | undefined;
  status(ctx: unknown, args: SpiderArgs, toolCallId: string): ReturnType<ReportRuntime["status"]> | undefined;
  refresh(): Promise<void>;
  recover(): void | Promise<void>;
  pause(): void | Promise<void>;
  resume(reason?: string): Promise<void>;
  dispose(): void | Promise<void>;
}

function openStores(cwd: string, sessionId: string): Stores {
  const globalDb = openGlobal();
  try { return { ...openSessionRunDb(cwd, sessionId, undefined, "deferred"), globalDb }; }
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
  // An absent native store is not a grant. Keep its selection only until
  // the first write; activation still has to pass every authority check.
  let missing: Pick<Activation, "ctx" | "sessionId" | "cwd" | "project"> | undefined;
  let paused = true, disposed = false;
  let startReason: string | null = null;
  let generation = 0;
  let draining: Promise<void> | undefined;
  let bindingHold: UpgradeHold | undefined;
  let held: { session: string; cwd: string; message: string; warned: boolean } | undefined;

  function recordHold(ctx: ExtensionContext, source: UpgradeHold, db?: Db) {
    const session = sessionIdOf(ctx), cwd = cwdOf(ctx);
    if (!session || !cwd) return;
    let detail: UpgradeHold | undefined;
    try { detail = db && upgradeDiagnostic(db, session)[0]; } catch { /* Explain the unavailable evidence below. */ }
    const safe = (value: string) => /^[a-z0-9_.:-]{1,256}$/i.test(value) ? value : "unknown";
    const machine = safe(detail?.machine ?? source.machine), store = safe(detail?.store ?? source.store);
    // Only the diagnostic's fixed descriptions are displayable; an arbitrary
    // error or database record can contain a path or private work text.
    const needs = detail?.needs ?? "Verify the local upgrade proof and required receipts.";
    const message = `Ledger held for parent on ${machine} (${store}). ${needs} Run spider roam doctor.`;
    const warned = held?.session === session && held.cwd === cwd && held.warned;
    held = { session, cwd, message, warned };
    if (ctx.hasUI && !warned) {
      try { ctx.ui.notify(message, "warning"); held.warned = true; } catch { /* Retry when a UI is available. */ }
    }
  }
  function hold(ctx: unknown): string | undefined {
    try {
      const live = context();
      return held && live && sessionIdOf(ctx) === held.session && cwdOf(ctx) === held.cwd &&
        sessionIdOf(live) === held.session && cwdOf(live) === held.cwd ? held.message : undefined;
    } catch { return; }
  }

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
    const { ctx, db, globalDb } = active;
    return { kind: "parent", ctx, admission, db, globalDb };
  }
  const resolve = createLedgerAuthority(liveLedgerSession, value => { bindingHold = value; });
  // The resolver can issue a new owner after a transient failure. Never let
  // writes resume on a pair whose milestone binding was already revoked.
  function current(): LedgerGrant | undefined {
    const pair = active;
    bindingHold = undefined;
    const grant = resolve();
    if (!pair) return;
    if (!grant || (pair.owner && pair.owner !== grant.owner)) {
      if (bindingHold) recordHold(pair.ctx, bindingHold, pair.db);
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
      if (!stores) return;
      if (stores.db.raw.memory) {
        if (!gate.inspect().home && !stores.project.catalogUnavailable && stores.project.storage === "native" && !stores.project.storeKeys) {
          missing = { ctx, sessionId, cwd, project: stores.project };
        }
        return;
      }
      if (Number(stores.db.pragma("user_version")) !== SCHEMA_VERSION) return;
      if (preparedForBackgroundWrites(stores.project)) {
        upsertSession(stores.db, sessionId, ctx, startReason);
      } else if (!stores.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) {
        if (!gate.inspect().home && !stores.project.catalogUnavailable && stores.project.storage === "native" && !stores.project.storeKeys) {
          missing = { ctx, sessionId, cwd, project: stores.project };
        }
        return;
      }
      active = { ...stores, ctx, sessionId, cwd, lifetime: new AbortController() };
      stores = undefined;
      if (!current()) { retire(); return; }
      held = undefined;
      const { project, lifetime } = active;
      if (ports.appendEntry) active.preferences = createReportPreferences({ appendEntry: ports.appendEntry }, ctx);
      active.reports = createReportRuntime(current, {
        preferences: active.preferences,
        warnInstructionsOmitted() {
          if (ctx.hasUI && !lifetime.signal.aborted && matches(ctx)) {
            ctx.ui.notify("Part of this report had no room for your writing instructions. All required facts were kept.", "warning");
          }
        },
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
    } catch (error) {
      if (error instanceof LedgerUpgradeHold) recordHold(ctx, error.hold, stores?.db);
      await retire(); // Unavailable storage must not stop ordinary work.
    }
    finally { close(stores); }
  }
  function recover() {
    if (!current()) return refresh();
    runs.recover();
  }
  return {
    current, runs, matches, empty, prepare, hold, refresh, recover,
    status(ctx, args, toolCallId) {
      if (missing && empty(ctx)) return emptyStatus(args,
        ports.appendEntry && createReportPreferences({ appendEntry: ports.appendEntry }, missing.ctx));
      if (!active || !matches(ctx)) return;
      return active.reports?.status(args, { sessionId: active.sessionId, toolCallId });
    },
    get project() { return active?.project; },
    get reportTable() { return active?.preferences?.read().table ?? false; },
    pause() { paused = true; return retire(); },
    resume(reason) { if (reason !== undefined) startReason = reason; paused = false; return refresh(); },
    dispose() { disposed = true; held = undefined; const pending = retire(); runs.dispose(); return pending; },
  };
}
