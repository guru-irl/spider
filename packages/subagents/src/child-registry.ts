// Process-wide child registry that lets running subagents outlive a /reload.
//
// Why globalThis: a rebuilt bundle is a different module instance, so a module-level Map
// dies with the old build. The OS process (and with it every ChildProcess and its pipes)
// survives, so the live handles are parked on globalThis under a VERSIONED Symbol.for key.
//
// The v1 contract is entries, tailCursors, and disposeSession. Same-version builds may
// replace implementation slots without moving the data or invalidating older readers. Slot call
// signatures are fixed for v1; changing one requires a new version and key. Anything that
// changes existing field meanings MUST bump CHILD_REGISTRY_VERSION (new key). New lifetime
// states must remain ignored by older exit and expiry hooks. A build never
// reads a version it does not implement; foreign versions are only ever cleaned up through
// their own `disposeSession` (see disposeSessionRegistries) and their own build's TTL sweeper.
//
// Session scope: the registry is process-wide but every operation names ONE session (park on
// reload, adopt, dispose on quit/new/resume/fork, the TTL). A reload or quit of session A never
// touches session B's children. Wait observers and timers created before the slots existed
// cannot be rebound. They still use the same entries and the current activation's sink.
import { appendRunEvent, commandEnv, openDbReadOnlyAt, openGlobalReadOnly, openProjectReadOnly, type Db } from "@spider/db-core";
import { openRoutedRunWriter, routedProject } from "./routed-project";
import { finalizeExistingRunRow } from "./legacy-finalize";
import { isLocalRun } from "./roam-origin";
import { execFileSync } from "node:child_process";
import type { SteerAck } from "./rpc-child";
import { PERSISTED_EVENT_TYPES } from "./run-events";
import { deliverCompletion } from "./completion-delivery";
import { recordRunUsage, warnUsage } from "./usage";
import { isTerminalRunStatus, RunStore } from "./run-store";
import { emitStatus } from "./run-events";
import { decideOutcome, summarizeCompletionEvents } from "./completion-output";
import { shutdownReason } from "./shutdown-reason";
import { checkProcessIdentity } from "./process-identity";
import { HERDR_NOTICES } from '@spider/herdr/notices';

export const CHAIN_STEPS_QUERY = "SELECT payload FROM run_events WHERE run_id=? AND type='chain_steps' ORDER BY id DESC LIMIT 1";
export const CHAIN_WARNINGS_QUERY = "SELECT payload FROM run_events WHERE run_id=? AND type='warning'";


export const CHILD_REGISTRY_VERSION = 1;
const KEY_PREFIX = "spider.childRegistry.v";
export const CHILD_REGISTRY_KEY: symbol = Symbol.for(`${KEY_PREFIX}${CHILD_REGISTRY_VERSION}`);

/** A detached child that nobody adopts within this window is killed and its run cancelled. */
export const DEFAULT_DETACH_TTL_MS = 60_000;
const DEFAULT_GRACE_MS = 250;

export interface ExitInfo { exitCode: number; result?: string }

/** Structural subset of the runner's ChildHandle that must survive across builds. */
export interface SharedHandle {
  durable?: boolean;
  isAttached?(): boolean;
  release?(): void;
  pid?: number;
  startTime?: string | null;
  wait(): Promise<ExitInfo>;
  kill(reason?: string): void;
  killAsync?(graceMs?: number, reason?: string): Promise<void>;
  steer?(message: string): Promise<SteerAck>;
  /** Route RPC events to `sink` and flush anything buffered while unbound. */
  bindEvents?(sink: (event: Record<string, any>) => void): void;
  /** Start buffering RPC events instead of calling the (dead) previous sink. */
  unbindEvents?(): void;
}

export type CompletionSink = (entry: SharedChildEntry, exit: ExitInfo) => unknown;

export interface SharedChildEntry {
  runId: string;
  sessionId: string;
  dbPath: string;
  mode: "rpc" | "print";
  intercomSession?: string;
  pid?: number;
  startTime?: string | null;
  handle: SharedHandle;
  /** False for chain steps: their continuation lives in the activation, so reload kills them. */
  survivable: boolean;
  /** Old v1 exit hooks reap only detached entries. Independent runs must never use that state. */
  state: "attached" | "detached" | "independent";
  detachedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  /** How the timer was armed, retained for v1 readers that re-arm after failed adoption. */
  detachOpts?: DetachOpts;
  /** Set once, by the registry's single wait() observer. */
  exit?: ExitInfo;
  /** True once the completion was handed to a sink. Never reset: that is the exactly-once guard. */
  claimed: boolean;
  sink?: CompletionSink;
}

export interface ChildRegistryV1 {
  version: 1;
  entries: Map<string, SharedChildEntry>;
  /** Last event id a stopped tailer had read, per session, so the next tailer misses nothing. */
  tailCursors: Map<string, number>;
  /** Minimum contract every version must offer: kill what this registry holds for ONE session. */
  disposeSession(sessionId: string, reason: string): Promise<void>;
  /** Optional on a v1 registry created by a build without reload dispatch. */
  deliverCompletion?: typeof deliverCompletion;
  expire?: typeof expire;
}

function isRegistryV1(value: unknown): value is ChildRegistryV1 {
  const v = value as Partial<ChildRegistryV1> | null | undefined;
  return !!v && v.version === CHILD_REGISTRY_VERSION && v.entries instanceof Map
    && v.tailCursors instanceof Map && typeof v.disposeSession === "function";
}

export async function killSharedEntry(entry: SharedChildEntry, reason: string, graceMs?: number): Promise<void> {
  const finished = !!entry.exit;
  if (entry.state !== "attached") finalizeRowByPath(entry, reason, finished);
  if (!finished) await killEntry(entry, reason, graceMs);
}

async function killEntry(entry: SharedChildEntry, reason: string, graceMs = DEFAULT_GRACE_MS, strict = false): Promise<void> {
  try {
    if (entry.handle.killAsync) await entry.handle.killAsync(graceMs, reason);
    else entry.handle.kill(reason);
  } catch (error) {
    if (strict) throw error;
  }
}

function makeRegistry(): ChildRegistryV1 {
  const registry: ChildRegistryV1 = {
    version: 1,
    entries: new Map(),
    tailCursors: new Map(),
    disposeSession: (sessionId, reason) => disposeOwnSession(registry, sessionId, reason),
    deliverCompletion,
    expire,
  };
  return registry;
}

/** The v1 registry, created on first use. A malformed object at our key is replaced, not trusted. */
export function sharedRegistry(): ChildRegistryV1 {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[CHILD_REGISTRY_KEY];
  if (isRegistryV1(existing)) return existing;
  const fresh = makeRegistry();
  g[CHILD_REGISTRY_KEY] = fresh;
  return fresh;
}

export function getShared(runId: string): SharedChildEntry | undefined {
  return sharedRegistry().entries.get(runId);
}

export interface SharedInit {
  runId: string;
  sessionId: string;
  dbPath: string;
  mode: "rpc" | "print";
  intercomSession?: string;
  handle: SharedHandle;
  survivable: boolean;
}

/** Register a live child and attach the ONE exit observer. */
export function registerShared(init: SharedInit): SharedChildEntry {
  const reg = sharedRegistry();
  const entry: SharedChildEntry = {
    ...init, pid: init.handle.pid, startTime: init.handle.startTime, state: "attached", claimed: false,
  };
  reg.entries.set(init.runId, entry);
  const settle = (exit: ExitInfo) => { entry.exit = exit; (typeof reg.deliverCompletion === "function" ? reg.deliverCompletion : deliverCompletion)(entry); };
  let wait: Promise<ExitInfo>;
  try { wait = init.handle.wait(); } catch (error) { wait = Promise.reject(error); }
  wait.then(settle, error => settle({ exitCode: 1, result: `Child wait failed: ${String(error)}` }));
  return entry;
}

/** Install (or replace) the completion sink of an attached entry. */
export function setSink(runId: string, sink: CompletionSink | undefined): void {
  const reg = sharedRegistry();
  const entry = reg.entries.get(runId);
  if (!entry) return;
  entry.sink = sink;
  (typeof reg.deliverCompletion === "function" ? reg.deliverCompletion : deliverCompletion)(entry);
}

export function releaseShared(runId: string): void {
  const reg = sharedRegistry();
  const entry = reg.entries.get(runId);
  if (!entry) return;
  clearTimeout(entry.timer);
  reg.entries.delete(runId);
}

export interface DetachOpts {
  durableOnly?: boolean;
  ttlMs?: number;
  graceMs?: number;
  /** Replaces the default "finalize the run row by DB path" expiry step. Used by tests. */
  onExpire?: (entry: SharedChildEntry) => void | Promise<void>;
}

const TTL_REASON = "Run detached by a reload and never re-adopted by the reloaded extension; child terminated.";


/**
 * Finalize a run row from outside its activation, through a fresh connection by path (nothing the
 * old activation owns is touched). `finished` says the child had already exited when we decided:
 * then the row gets its REAL outcome from the exit and its recorded events, never "cancelled".
 * Otherwise it is cancelled with `cancelReason`. Synchronous, so it also works in a process
 * 'exit' hook. No-op when the row is already terminal.
 */
function finalizeRowByPath(entry: SharedChildEntry, cancelReason: string, finished: boolean): void {
  let db: Db | undefined, catalog: Db | undefined;
  try {
    const snapshot = openDbReadOnlyAt(entry.dbPath);
    if (!snapshot) throw new Error("The run's owning database is unavailable");
    try { if (!isLocalRun(snapshot, entry.runId)) return; }
    finally { snapshot.close(); }
    catalog = openGlobalReadOnly();
    if (!routedProject(catalog, entry.dbPath)) {
      finalizeExistingRunRow(entry, finished ? entry.exit : undefined, { cancellationReason: finished ? undefined : cancelReason });
      return;
    }
    db = openRoutedRunWriter(catalog, entry.dbPath, entry.runId);
    const store = new RunStore(db);
    const row = store.get(entry.runId);
    if (!row || !isLocalRun(db, entry.runId)) return;
    const notes = bufferedLossNotes(db, entry);
    if (isTerminalRunStatus(row.status)) return;
    if (finished && entry.exit) {
      const outcome = decideOutcome(db, entry.runId, entry.exit.exitCode, entry.exit.result);
      if (notes.length) outcome.result = [outcome.result, ...notes].filter(Boolean).join("\n\n");
      const runDb = db;
      runDb.transaction(() => {
        // Write first, with the same active-row guard as parent finalization. A sibling
        // may have finished since preflight; only the winning write emits a status.
        if (store.finish(entry.runId, outcome)) {
          emitStatus(runDb, { runId: entry.runId, sessionId: entry.sessionId, status: outcome.status, summary: row.name ?? undefined });
        }
      })();
    } else store.cancel(entry.runId, [cancelReason, ...notes].join("\n\n"));
  } catch (error) {
    try { console.warn(`Could not finalize detached run ${entry.runId}: ${String(error)}`); } catch { /* exiting */ }
    // Leave the original row for the reaper, never recreate a removed worktree's DB.
  }
  finally { try { db?.close(); catalog?.close(); } catch { /* best-effort */ } }
}

/** Never-adopted entries lose their gate on disposal. Drain to counts, not to a dead sink or
 *  event payloads, so the final row records that loss without copying steer or event bodies. */
function bufferedLossNotes(db: Db, entry: SharedChildEntry): string[] {
  let buffered = 0;
  const events: Record<string, any>[] = [];
  try {
    entry.handle.bindEvents?.(event => {
      if (event.spiderDurablePersisted || !PERSISTED_EVENT_TYPES.includes(event.type)) return;
      if (event.type === "spider_usage") {
        try { recordRunUsage(db, entry.runId, { provider: event.provider, model: event.model, usage: event.usage }, event.purpose, event.compactionCount, event.aggregate === true, event.priceAt); }
        catch (error) { warnUsage(db, { id: entry.runId, session_id: entry.sessionId }, error); }
        return;
      }
      if (event.type === "spider_compaction") {
        try {
          appendRunEvent(db, { runId: entry.runId, sessionId: entry.sessionId, ts: Date.now(), type: event.type, summary: "Child compacted.", payload: event });
        } catch (error) { warnUsage(db, { id: entry.runId, session_id: entry.sessionId }, error); }
        return;
      }
      events.push(event);
      if (typeof event.eventsLost !== "number") buffered++;
    });
  } catch { /* diagnostics cannot prevent finalization */ }
  finally { try { entry.handle.unbindEvents?.(); } catch { /* do not retain the replay DB in a live sink */ } }
  const { steerSummary, eventsLost } = summarizeCompletionEvents(db, entry.runId, events);
  const notes: string[] = [];
  if (steerSummary) notes.push(steerSummary);
  if (buffered) notes.push(`${buffered} buffered child event(s) were not recorded because this run was never re-adopted.`);
  if (eventsLost) notes.push(`${eventsLost} child event(s) were lost during reload; this run's recorded history is incomplete.`);
  return notes;
}

function armTimer(reg: ChildRegistryV1, entry: SharedChildEntry, opts: DetachOpts): void {
  clearTimeout(entry.timer);
  if (entry.handle.durable) { entry.timer = undefined; return; }
  entry.detachOpts = opts;
  entry.timer = setTimeout(() => { void (typeof reg.expire === "function" ? reg.expire : expire)(entry, opts); }, opts.ttlMs ?? DEFAULT_DETACH_TTL_MS);
  entry.timer.unref?.();
}

async function expire(entry: SharedChildEntry, opts: DetachOpts): Promise<void> {
  const reg = sharedRegistry();
  if (reg.entries.get(entry.runId) !== entry || entry.state !== "detached" || entry.claimed) return;
  reg.entries.delete(entry.runId);
  const finished = !!entry.exit;
  if (!finished) await killEntry(entry, "Detached child was not re-adopted after reload.", opts.graceMs);
  try { await (opts.onExpire ? opts.onExpire(entry) : finalizeRowByPath(entry, TTL_REASON, finished)); } catch { /* best-effort */ }
}

function recordChainInterruption(entry: SharedChildEntry, closed: boolean): void {
  let db: Db | undefined, catalog: Db | undefined;
  try {
    catalog = openGlobalReadOnly();
    const project = routedProject(catalog, entry.dbPath);
    if (!project) return;
    db = openProjectReadOnly(project);
    if (!db || !isLocalRun(db, entry.runId)) return;
    const event = db.prepare(CHAIN_STEPS_QUERY).get(entry.runId) as { payload: string } | undefined;
    if (!event) return;
    const remaining = JSON.parse(event.payload).remaining;
    if (!Array.isArray(remaining) || !remaining.length || !remaining.every(step => typeof step === 'string')) return;
    const warnings = db.prepare(CHAIN_WARNINGS_QUERY).all(entry.runId) as Array<{ payload: string }>;
    if (warnings.some(warning => { try { return JSON.parse(warning.payload).chainInterrupted === true; } catch { return false; } })) return;
    const message = (closed ? HERDR_NOTICES.chainClosed : HERDR_NOTICES.chainReloaded).text.replace('<steps>', remaining.join('. '));
    db.close(); db = undefined;
    db = openRoutedRunWriter(catalog, entry.dbPath, entry.runId);
    appendRunEvent(db, { runId: entry.runId, sessionId: entry.sessionId, ts: Date.now(), type: 'warning', summary: message, payload: { reload: true, chainInterrupted: true, message } });
  } catch { /* a diagnostic must not block releasing the child */ }
  finally { db?.close(); catalog?.close(); }
}

function doomedByPark(entry: SharedChildEntry, opts: Pick<DetachOpts, "durableOnly">): boolean {
  return !entry.survivable || (opts.durableOnly === true && !entry.handle.durable);
}

/** Inspect the existing registry without creating, parking, or mutating entries. */
export function hasReloadDoomedChildren(sessionId: string): boolean {
  const reg = (globalThis as Record<symbol, unknown>)[CHILD_REGISTRY_KEY];
  if (!isRegistryV1(reg)) return false;
  for (const entry of reg.entries.values()) {
    if (entry.sessionId === sessionId && doomedByPark(entry, {})) return true;
  }
  return false;
}

/**
 * Reload, step one (synchronous): park this session's survivable children (sink dropped, events
 * unbound, TTL armed). Entries that cannot survive (foreground chain steps) are removed and
 * returned for the caller to kill. Other sessions' entries are never touched, and an entry that is
 * already detached keeps its original TTL.
 */
export function parkSession(sessionId: string, opts: DetachOpts = {}): SharedChildEntry[] {
  const reg = sharedRegistry();
  const doomed: SharedChildEntry[] = [];
  let parked = false;
  for (const entry of [...reg.entries.values()]) {
    if (entry.sessionId !== sessionId) continue;
    if (doomedByPark(entry, opts)) { clearTimeout(entry.timer); doomed.push(entry); reg.entries.delete(entry.runId); continue; }
    if (entry.state !== "attached") {
      if (entry.handle.durable) {
        entry.state = "independent";
        if (opts.durableOnly) entry.handle.release?.();
      }
      continue;
    }
    entry.sink = undefined;
    entry.state = entry.handle.durable ? "independent" : "detached";
    entry.detachedAt = Date.now();
    recordChainInterruption(entry, opts.durableOnly === true);
    try { entry.handle.unbindEvents?.(); } catch { /* best-effort */ }
    if (opts.durableOnly && entry.handle.durable) entry.handle.release?.();
    armTimer(reg, entry, opts);
    parked = true;
  }
  if (parked) installExitHook();
  return doomed;
}

/** Reload for one session: park survivable children and kill the rest (see parkSession). */
export async function detachShared(sessionId: string, opts: DetachOpts = {}): Promise<void> {
  const doomed = parkSession(sessionId, opts);
  await Promise.all(doomed.map(e => killEntry(e, shutdownReason("reload"), opts.graceMs)));
}

export interface AdoptResult { adopted: string[]; refused: Array<{ runId: string; reason: string }> }

/**
 * Re-adopt this session's detached children. `claim` receives each adoptable entry (already
 * marked attached) and must install the new sink and rebind events. Entries owned by another
 * session or already attached are refused and left untouched. Adoption is synchronous, so the
 * existing timer can stay armed through `claim`. A refusal keeps its original deadline.
 */
export function adoptShared(sessionId: string, claim: (entry: SharedChildEntry) => void): AdoptResult {
  const reg = sharedRegistry();
  const result: AdoptResult = { adopted: [], refused: [] };
  for (const entry of [...reg.entries.values()]) {
    if (entry.state === "attached") { result.refused.push({ runId: entry.runId, reason: "already attached" }); continue; }
    if (entry.sessionId !== sessionId) { result.refused.push({ runId: entry.runId, reason: "owned by another session" }); continue; }
    const { detachedAt, timer } = entry;
    entry.state = "attached";
    entry.detachedAt = undefined;
    try { claim(entry); } catch (error) {
      entry.state = entry.handle.durable ? "independent" : "detached";
      entry.detachedAt = detachedAt;
      entry.sink = undefined;
      try { entry.handle.unbindEvents?.(); } catch { /* best-effort */ }
      result.refused.push({ runId: entry.runId, reason: `adoption failed: ${String((error as Error)?.message ?? error)}` });
      continue;
    }
    clearTimeout(timer);
    if (entry.timer === timer) entry.timer = undefined;
    result.adopted.push(entry.runId);
    (typeof reg.deliverCompletion === "function" ? reg.deliverCompletion : deliverCompletion)(entry);
  }
  return result;
}

export function adoptableFor(sessionId: string): SharedChildEntry[] {
  return [...sharedRegistry().entries.values()].filter(e => e.state !== "attached" && e.sessionId === sessionId);
}

/** Kill one session's children in this registry and finalize the rows nobody else will. */
async function disposeOwnSession(reg: ChildRegistryV1, sessionId: string, reason: string, exclude?: ReadonlySet<string>, strict = false): Promise<void> {
  const mine = [...reg.entries.values()].filter(e => e.sessionId === sessionId && !exclude?.has(e.runId));
  const finished = new Set(mine.filter(e => e.exit).map(e => e.runId));
  // Independent runs have no attached sink to record the stop before their exit.
  for (const e of mine) if (e.state !== "attached" && !e.handle.durable) finalizeRowByPath(e, reason, finished.has(e.runId));
  await Promise.all(mine.map(e => finished.has(e.runId) ? Promise.resolve() : killEntry(e, reason, DEFAULT_GRACE_MS, strict)));
  for (const e of mine) {
    clearTimeout(e.timer);
    if (reg.entries.get(e.runId) === e) reg.entries.delete(e.runId);
  }
  reg.tailCursors.delete(sessionId);
}

/**
 * Explicitly stop ONE session's children in every registry
 * version found in this process. Our own version is handled directly so `exclude` can skip runs a
 * caller already killed; foreign versions are asked through their minimal `disposeSession`.
 */
export async function disposeSessionRegistries(sessionId: string, reason: string, opts: { exclude?: ReadonlySet<string>; strict?: boolean } = {}): Promise<void> {
  await disposeOwnSession(sharedRegistry(), sessionId, reason, opts.exclude, opts.strict);
  const g = globalThis as Record<symbol, unknown>;
  for (const sym of Object.getOwnPropertySymbols(globalThis)) {
    if (sym === CHILD_REGISTRY_KEY || !sym.description?.startsWith(KEY_PREFIX)) continue;
    const foreign = g[sym] as { disposeSession?: unknown } | undefined;
    if (typeof foreign?.disposeSession !== "function") continue;
    try { await (foreign.disposeSession as (s: string, r: string) => Promise<void>).call(foreign, sessionId, reason); } catch { /* best-effort */ }
  }
}

/** Session ids that currently have entries in our registry (used by the test/teardown-all helper). */
export function sharedSessionIds(): string[] {
  return [...new Set([...sharedRegistry().entries.values()].map(e => e.sessionId))];
}

const EXIT_HOOK = Symbol.for(`${KEY_PREFIX}${CHILD_REGISTRY_VERSION}.exitHook`);

export interface ExitSweepProbes {
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  identity?: (pid: number, startTime: string) => boolean;
}

/**
 * Last resort for a host that exits while children are still detached (the reloaded bundle never
 * loaded, or pi quit before any adoption): terminate their process groups and finalize their rows.
 * Synchronous, so it can run from process 'exit'. A group is only signalled if the recorded start
 * time still matches the pid, so a recycled pid is never hit.
 */
export function sweepDetachedOnExit(probes: ExitSweepProbes = {}): void {
  const kill = probes.kill ?? ((pid, signal) => process.kill(pid, signal));
  const matches = probes.identity ?? ((pid, start) => checkProcessIdentity(pid, start).matches);
  // On POSIX a child pid is also its group id. Never signal the host's group, even if the
  // registry or identity probe is wrong. If the host group cannot be read, fail closed.
  let ownGroup: number | undefined;
  if (process.platform !== "win32") {
    try {
      ownGroup = Number(execFileSync("ps", ["-p", String(process.pid), "-o", "pgid="], {
        encoding: "utf8", timeout: 1000, env: commandEnv(), stdio: ["ignore", "pipe", "ignore"],
      }).trim());
    } catch { /* no safe group signalling without the host's group id */ }
  }
  const reg = sharedRegistry();
  for (const e of [...reg.entries.values()]) {
    if (e.state !== "detached" || e.handle.durable || reg.entries.get(e.runId) !== e) continue;
    // The pre-dispatch exit listener may still run after this one. It scans this
    // same map, so remove entries we take responsibility for before reaping them.
    reg.entries.delete(e.runId);
    clearTimeout(e.timer);
    const finished = !!e.exit;
    if (!finished && e.pid !== undefined && Number.isInteger(e.pid) && e.pid > 1 && e.pid !== process.pid
      && (process.platform === "win32" || (Number.isInteger(ownGroup) && ownGroup! > 0 && e.pid !== ownGroup))
      && e.startTime && matches(e.pid, e.startTime)) {
      try { kill(process.platform === "win32" ? e.pid : -e.pid, "SIGTERM"); }
      catch { try { kill(e.pid, "SIGTERM"); } catch { /* already gone */ } }
    }
    finalizeRowByPath(e, shutdownReason("quit"), finished);
  }
}

/** The sweep call signature is fixed for v1; changing it requires a new version and key. */
interface ExitHookV1 {
  version: 1;
  sweep: typeof sweepDetachedOnExit;
}

function isExitHookV1(value: unknown): value is ExitHookV1 {
  const hook = value as Partial<ExitHookV1> | undefined;
  return hook?.version === CHILD_REGISTRY_VERSION && typeof hook.sweep === "function";
}

function installExitHook(): void {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[EXIT_HOOK];
  if (isExitHookV1(existing)) return;
  const hook: ExitHookV1 = { version: CHILD_REGISTRY_VERSION, sweep: sweepDetachedOnExit };
  g[EXIT_HOOK] = hook;
  const run = () => { try { (typeof hook.sweep === "function" ? hook.sweep : sweepDetachedOnExit)(); } catch { /* exiting */ } };
  // The boolean marker doesn't expose the old listener. Run ahead of it and consume
  // the detached entries so the old listener can stay installed without reaping twice.
  if (existing === true) process.prependOnceListener("exit", run);
  else process.once("exit", run);
}

/** Refresh once per extension activation, not on import or from retained callbacks. */
export function refreshChildRegistryForActivation(): void {
  const globals = globalThis as Record<symbol, unknown>;
  if (globals[CHILD_REGISTRY_KEY] !== undefined) {
    const registry = sharedRegistry();
    registry.disposeSession = (sessionId, reason) => disposeOwnSession(registry, sessionId, reason);
    registry.deliverCompletion = deliverCompletion;
    registry.expire = expire;
  }
  const exitHook = globals[EXIT_HOOK];
  if (isExitHookV1(exitHook)) exitHook.sweep = sweepDetachedOnExit;
  else if (exitHook !== undefined) installExitHook();
}

/** Test helper: drop every timer and entry without killing anything. */
export function resetSharedRegistryForTests(): void {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[CHILD_REGISTRY_KEY];
  if (isRegistryV1(existing)) for (const e of existing.entries.values()) clearTimeout(e.timer);
  delete g[CHILD_REGISTRY_KEY];
}
