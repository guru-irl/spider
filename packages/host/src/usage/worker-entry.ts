import { dirname } from "node:path";
import { readUsagePolicy, type UsagePeer } from "./usage-policy.js";
import { createLiveEntryRecorder } from "./account-evidence.js";
import { statSync } from "node:fs";
import { createTerminalObserver } from "./terminal-binding.js";
import { createPanelUsageReader } from "./panel-usage.js";
import { openDashboardReader } from "./dashboard-reader.js";
import type { DashboardReader } from "./dashboard-contract.js";
import { billingPeriod } from "./billing-pace.js";
import { readCorrectedTotal } from "./query-redesign-shared.js";
import { calibrationFallback } from "./calibration.js";
import type { MessagePort } from "node:worker_threads";
import { discoverUsageSources } from "./discovery.js";
import { ingestOnce } from "./ingest.js";
import { backfillSessionMetadata, METADATA_BACKFILL_BYTES_PER_PASS } from "./session-backfill.js";
import { backfillResponseMetadata, RESPONSE_METADATA_BYTES_PER_PASS } from "./response-backfill.js";
import { openUsageLedger, openUsageLedgerReadOnly, type UsageLedger, type ImportBatch } from "./ledger.js";
import { UsageUpgradeRequiredError } from "./migrate.js";
import { acquireUsageLease, UsageLeaseError, type Lease } from "./lease.js";
import { CounterPoller } from "./counter.js";
import { selectFixtureCounterTransport } from "./fixture-counter-transport.js";
import type { BackfillState, ReconciliationView, UsageWorkerCommand, UsageWorkerEvent } from "./protocol.js";

export type UsageWorkerDependencies = {
  discover?: typeof discoverUsageSources;
  ingest?: (...args: Parameters<typeof ingestOnce>) => ReturnType<typeof ingestOnce>;
  now?: () => number;
  monotonicNow?: () => number;
  fetch?: typeof globalThis.fetch;
  repriceBatchSize?: number;
  usagePeers?: () => readonly UsagePeer[];
};
const TTL_MS = 120000;
export const CYCLE_MS = 60000;
const BATCH_SOURCES = 8;
const BATCH_BYTES = 4 * 1024 * 1024;
export const SNAPSHOT_MS = 3000;
export const DASHBOARD_BACKOFF_MS = 10000;

/** Boot only from the marked worker seam, never from extension registration. */
export async function bootUsageWorker(
  port: MessagePort, command: Extract<UsageWorkerCommand, { type: "start" }>, dependencies: UsageWorkerDependencies = {},
): Promise<void> {
  const post = (event: UsageWorkerEvent) => { try { port.postMessage(event); } catch { /* parent gone */ } };
  if (command.child) { post({ type: "stopped" }); port.close(); return; }
  const now = dependencies.now ?? Date.now;
  const witnesses = createLiveEntryRecorder(command.roots.ledgerFile);
  const monotonicNow = dependencies.monotonicNow ?? (() => performance.now());
  const discover = dependencies.discover ?? discoverUsageSources;
  const ingest = dependencies.ingest ?? ingestOnce;
  let ledger: UsageLedger | undefined, lease: Lease | undefined, poller: CounterPoller | undefined;
  let monthReader: DashboardReader | undefined;
  const observer = createTerminalObserver();
  const panelReader = createPanelUsageReader(command.roots.ledgerFile, observer);
  let stopped = false, pending = false, task: Promise<void> | undefined, stopping: Promise<void> | undefined;
  let poll = !command.dashboardMode && command.poll;
  let calibrationMode = command.calibration ?? "auto";
  let reopen = false, leaseBusy = false;
  let opened = false, openFailures = 0, retryOpenAt = 0;
  function failedFirstOpen(failure: unknown): void {
    if (opened) return;
    const permanent = failure instanceof UsageUpgradeRequiredError || failure instanceof Error && /^Unsupported (?:future )?usage schema /.test(failure.message);
    const delay = permanent ? CYCLE_MS : Math.min(CYCLE_MS, SNAPSHOT_MS * 2 ** Math.min(openFailures++, 5));
    retryOpenAt = monotonicNow() + delay;
  }
  let dashboardPass = false, standbyUntil = 0, nextPassAt = 0;
  let dashboardLease: Lease | undefined;
  let pendingRelease: { lease: Lease; ledger: UsageLedger } | undefined;
  let backfill: BackfillState = "pending";
  let metadataBackfill: BackfillState = "pending", monthDirty = true;
  let responseMetadataBackfill: BackfillState = "pending";
  let responseMetadataProgress = { sourcesCompleted: 0, sourcesUnavailable: 0, sourcesTotal: 0 };
  const historyPage = 256;
  let historyIncomplete = false, repriceIncomplete = false, exportIncomplete = false;
  let captureEnabled: boolean | undefined;
  const passDelay = () => backfill === "running" || metadataBackfill === "running" || responseMetadataBackfill === "running" || repriceIncomplete || historyIncomplete || exportIncomplete ? SNAPSHOT_MS : CYCLE_MS;
  let progress = { sourcesCompleted: 0, sourcesUnavailable: 0, sourcesTotal: 0 };
  let metadataProgress = { sourcesCompleted: 0, sourcesUnavailable: 0, sourcesTotal: 0 };
  let monthCounterKey: string | undefined;
  let cachedSnapshot: Extract<UsageWorkerEvent, { type: "snapshot" }> | undefined;
  let version = -1, lastPublish = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let controller = new AbortController();
  const error = (failure: unknown, code = "usage-ingest-failed") => post({ type: "error", code: failure instanceof UsageUpgradeRequiredError ? "usage-upgrade-required" : code });
  function follow(code: "usage-ingest-lease-lost" | "usage-ingest-lease-busy"): void {
    controller.abort();
    // Contention is not revocation. Keep the token and connection so renewal can
    // retry; discarding them would make us follow our own live row until TTL.
    leaseBusy = code === "usage-ingest-lease-busy" && !!lease;
    if (!leaseBusy) { lease = undefined; reopen = true; }
    // Reopen only after the current ingest settles, never underneath its I/O.
    post({ type: "error", code });
    if (leaseBusy && !task) schedule();
  }
  const guard = () => !stopped && !controller.signal.aborted && !!lease?.isCurrent(now);
  const stateBatch = (state: BackfillState): ImportBatch => ({ calls: [], runs: [], states: [], resetSources: [], sourceErrors: [], detailedRunIds: [], restoreAggregateRunIds: [], at: now(), commitGuard: guard, backfillState: state });
  function counter(): void {
    backfill = ledger!.getBackfillState();
    poller = new CounterPoller({ ledger: ledger!, authPath: command.roots.authPath, enabled: poll, isChild: false, readOnly: !lease, now,
      fetch: selectFixtureCounterTransport(command.roots.authPath, dependencies.fetch ?? globalThis.fetch),
      onSaved: () => { try { publish(); } catch { /* The save committed. Retry publication on the next cycle. */ } },
    });
    poller.start();
    opened = true;
  }
  // Detach before a fallible close/stop/open, so the next cycle can retry.
  function closeLedger(): void {
    const month = monthReader, previous = ledger;
    monthReader = undefined; ledger = undefined; captureEnabled = undefined;
    let failure: { error: unknown } | undefined;
    try { panelReader.close(); } catch (error) { failure = { error }; }
    try { month?.close(); } catch (error) { failure ??= { error }; }
    try { previous?.close(); } catch (error) { failure ??= { error }; }
    if (failure) throw failure.error;
  }
  async function stopCounter(): Promise<void> {
    const previous = poller; poller = undefined;
    await previous?.stop();
  }
  function retryRelease(): void {
    const previous = pendingRelease;
    if (!previous) return;
    try { previous.lease.release(); }
    catch (failure) {
      error(failure, failure instanceof UsageLeaseError && failure.code === "lease-busy"
        ? "usage-ingest-lease-busy" : "usage-ingest-failed");
      return;
    }
    pendingRelease = undefined;
    previous.ledger.close();
  }
  function open(): void {
    // SQLite data_version is connection-local, not a ledger-wide revision.
    version = -1; cachedSnapshot = undefined; monthDirty = true;
    // A live owner means followers never even use the writable opener/migrations.
    ledger = openUsageLedgerReadOnly(command.roots.ledgerFile);
    if (command.dashboardMode && monotonicNow() < nextPassAt) {
      if (!ledger) throw new Error("ledger unavailable");
      counter(); return;
    }
    if (ledger && ledger.leases.inspect("ingest", now(), command.owner).role === "follower") { counter(); return; }
    closeLedger(); ledger = openUsageLedger(command.roots.ledgerFile);
    try { lease = acquireUsageLease(ledger, "ingest", command.owner, now, TTL_MS); }
    catch (failure) { if (!(failure instanceof UsageLeaseError && failure.code === "lease-busy")) throw failure; }
    if (!lease) { closeLedger(); ledger = openUsageLedgerReadOnly(command.roots.ledgerFile); }
    if (!ledger) throw new Error("ledger unavailable");
    counter();
  }
  function compare(summary: Pick<ReconciliationView, "windowStart" | "windowEnd" | "computedAIC" | "unpricedCalls">,
    credits: number | null): ReconciliationView {
    return { ...summary, counterAIC: credits, gap: credits === null ? null : credits - summary.computedAIC,
      ratio: !credits ? null : summary.computedAIC / credits, estimated: true };
  }
  function reconciliation(start: number, end: number, credits: number | null): ReconciliationView {
    const summary = ledger!.summarize(start, end);
    return compare({ windowStart: start, windowEnd: end, computedAIC: summary.aic, unpricedCalls: summary.unpricedCalls }, credits);
  }
  function publish(full = true): void {
    if (stopped || !ledger || !poller) return;
    const state = poller.state(), at = now();
    const binding = ledger.terminalBinding(at);
    const display = binding.latest;
    const active = state.availability === "available" || state.availability === "disabled" ? display : undefined;
    const { terminalEpoch, budgetBound } = observer.observe(binding);
    const counterState = { ...state, terminalEpoch, budgetBound: !!display && budgetBound,
      availability: !display && state.availability === "available" ? "unavailable" as const : state.availability,
      latest: display ? { ts: display.ts, creditsUsed: display.creditsUsed, entitlement: display.entitlement,
        remaining: display.remaining, resetDate: display.resetDate, raw: {} } : null };
    const monthPeriod = billingPeriod(at, active);
    const eligible = binding.price.eligible;
    const fallback = !!active && binding.kind === "active" && eligible || binding.kind === "local";
    const counterKey = eligible || active || fallback ? binding.revision : binding.key;
    const changed = counterKey !== monthCounterKey;
    if (changed) {
      monthDirty = true; monthCounterKey = counterKey;
      monthReader?.close(); monthReader = undefined;
    }
    if (!lease) {
      const currentVersion = ledger.dataVersion();
      if (changed || version !== currentVersion) {
        cachedSnapshot = ledger.getPublishedSnapshot(counterKey);
        version = currentVersion;
      }
      const snapshot = cachedSnapshot ?? { type: "snapshot" as const, calibration: calibrationFallback(), health: { schemaVersion: 1, ...ledger.getProgress(), aggregateCalls: 0 }, backfill, reconciliation: { windowStart: 0, windowEnd: 0, computedAIC: 0, counterAIC: null, gap: null, ratio: null, unpricedCalls: 0, estimated: true } };
      // Only the local binding supplies a counter. A missing or stale witness
      // has no comparison window, even if its timestamp matched the new poll.
      const summary = snapshot.reconciliation;
      const comparison = compare(summary, active && binding.budgetBound && active.ts === summary.windowEnd
        && monthPeriod.start === summary.windowStart ? active.creditsUsed : null);
      const calibration = !eligible || calibrationMode === "off" ? calibrationFallback(calibrationMode)
        : snapshot.calibration?.status === "off" ? calibrationFallback() : snapshot.calibration ?? calibrationFallback();
      const ingestRole = command.dashboardMode && ledger.leases.inspect("ingest", at, command.owner).role !== "follower"
        ? "standby" : "follower";
      const monthUsed = fallback && cachedSnapshot?.monthPeriod?.start === monthPeriod.start && cachedSnapshot.monthPeriod.end === monthPeriod.end
        ? cachedSnapshot.monthUsed ?? null : null;
      post({ ...snapshot, monthUsed, monthPeriod, calibration, ingestRole, counter: counterState, reconciliation: comparison });
      return;
    }
    const health = full || changed || !cachedSnapshot ? ledger.health(at, monthPeriod) : { ...cachedSnapshot.health, ...ledger.getProgress() };
    const comparable = binding.budgetBound ? active : undefined;
    const sameMonth = cachedSnapshot?.monthPeriod?.start === monthPeriod.start && cachedSnapshot.monthPeriod.end === monthPeriod.end;
    const comparison = full || changed || !sameMonth || !cachedSnapshot
      ? reconciliation(monthPeriod.start, comparable?.ts ?? at, comparable?.creditsUsed ?? null) : cachedSnapshot.reconciliation;
    let monthUsed = sameMonth && fallback ? cachedSnapshot?.monthUsed ?? null : null;
    if (fallback && (monthDirty || !sameMonth)) {
      try {
        monthReader ??= openDashboardReader(command.roots.ledgerFile, { instanceId: "usage-footer", serverBuild: "worker", now,
          calibrationMode: () => calibrationMode });
        monthUsed = monthReader?.snapshot(ctx => readCorrectedTotal(ctx, { start: monthPeriod.start, end: at })) ?? null;
      } catch { monthUsed = null; /* Footer data must never fail ingestion. */ }
      monthDirty = false;
    }
    const snapshot: Extract<UsageWorkerEvent, { type: "snapshot" }> = {
      type: "snapshot", responseMetadataBackfill, responseMetadataProgress: { ...responseMetadataProgress },
      metadataBackfill, metadataProgress: { ...metadataProgress }, monthUsed, monthPeriod,
      collector: { kind: command.dashboardMode ? "dashboard" : "pi", sessionId: command.dashboardMode ? null : command.sessionId ?? null, owner: command.owner },
      sourceErrorDiagnostics: ledger.getSourceErrorDiagnostics(20),
      calibration: eligible ? ledger.getCalibration(calibrationMode, binding.revision) : calibrationFallback(calibrationMode),
      ingestRole: "owner", health, counter: counterState, backfill, reconciliation: comparison, progress: { ...progress },
    };
    // The shared row carries ingest progress, never a reusable endpoint body.
    // Recheck under the write fence in case a separate poll owner just saved.
    const publishedSnapshot = { ...snapshot, counter: { ...state, latest: null }, reconciliation: compare(comparison, null) };
    if (!ledger.apply({ ...stateBatch(backfill), publishedSnapshot, terminalRevision: counterKey,
      commitGuard: () => guard() && ledger!.terminalBinding(at).revision === binding.revision })) return;
    cachedSnapshot = snapshot; lastPublish = performance.now(); post(snapshot);
  }
  async function standby(): Promise<void> {
    const completedAt = monotonicNow();
    const delay = passDelay();
    standbyUntil = completedAt + Math.min(DASHBOARD_BACKOFF_MS, delay);
    nextPassAt = completedAt + delay;
    controller.abort(); reopen = true;
    await stopCounter();
    const release = lease ?? dashboardLease;
    lease = dashboardLease = undefined; leaseBusy = false;
    if (release && ledger) {
      monthReader?.close(); monthReader = undefined;
      pendingRelease = { lease: release, ledger }; ledger = undefined;
      retryRelease();
    } else closeLedger();
    if (stopped) return;
    controller = new AbortController(); reopen = false;
    version = -1; cachedSnapshot = undefined; monthDirty = true;
    ledger = openUsageLedgerReadOnly(command.roots.ledgerFile);
    if (!ledger) throw new Error("ledger unavailable");
    counter(); post({ type: "standby" });
  }
  async function cycle(): Promise<void> {
    dashboardPass = !!command.dashboardMode && !!lease;
    dashboardLease = dashboardPass ? lease : undefined;
    retryRelease();
    if (stopped || !opened && monotonicNow() < retryOpenAt || command.dashboardMode && monotonicNow() < standbyUntil) return;
    if (reopen) {
      await stopCounter(); closeLedger();
      controller = new AbortController(); reopen = false;
    } else if (leaseBusy) controller = new AbortController();
    if (!ledger) open();
    witnesses.flush();
    // Capture a recovery acquisition before its first fallible renewal.
    if (command.dashboardMode && lease) { dashboardPass = true; dashboardLease = lease; }
    if (lease && !lease.renew(now)) {
      controller.abort(); lease = undefined;
      await stopCounter(); closeLedger();
      controller = new AbortController(); open();
    }
    leaseBusy = false;
    if (command.dashboardMode && !lease) {
      const owner = ledger!.leases.inspect("ingest", now(), command.owner);
      // Once another participant owns the lease, its departure is takeover,
      // not a second unattended pass. Dead-PID/host/TTL rules stay in the store.
      if (owner.owner !== null && owner.owner !== command.owner) nextPassAt = 0;
      if (monotonicNow() < nextPassAt) { publish(); return; }
    }
    if (!lease && ledger!.leases.inspect("ingest", now(), command.owner).role !== "follower") {
      await stopCounter(); closeLedger(); open();
    }
    if (!lease) { backfill = ledger!.getBackfillState(); publish(); return; }
    dashboardPass = !!command.dashboardMode;
    if (dashboardPass) dashboardLease = lease;
    const first = ledger!.getBackfillState() !== "complete";
    if (first) { ledger!.apply(stateBatch("running")); backfill = "running"; publish(); }
    const discovery = await discover(command.roots);
    if (!guard()) return;
    // Stat filtering precedes any transcript open. Discovery stays complete for
    // fork and report attribution, but unchanged files pay no per-batch work.
    const changed: string[] = [];
    const persistedContexts = new Set(ledger!.getSourceHeaders().map(source => source.path));
    for (const source of discovery.sources) {
      const state = ledger!.getImportState(source.path);
      let info;
      try { info = statSync(source.path); } catch { changed.push(source.path); continue; }
      if (!(state && persistedContexts.has(source.path) && state.inode === `${info.dev}:${info.ino}` && state.size === info.size
        && state.mtimeMs === info.mtimeMs && state.offset === info.size)) changed.push(source.path);
    }
    progress = { sourcesCompleted: discovery.sources.length - changed.length, sourcesUnavailable: 0, sourcesTotal: discovery.sources.length };
    if (changed.length) { backfill = "running"; ledger!.apply(stateBatch(backfill)); }
    let firstCall = true;
    if (!changed.length) { await ingest(ledger!, discovery, now(), controller.signal, { sourcePaths: [], skipHealth: true, commitGuard: guard, onCallsAdded: () => { monthDirty = true; } }); firstCall = false; }
    for (let i = 0; i < changed.length && guard(); i += BATCH_SOURCES) {
      let remaining = changed.slice(i, i + BATCH_SOURCES);
      while (remaining.length && guard()) {
        const previous = new Map(remaining.map(path => [path, ledger!.getImportState(path)]));
        await ingest(ledger!, discovery, now(), controller.signal, { sourcePaths: remaining, maxBytes: BATCH_BYTES, commitGuard: guard, skipHealth: true, skipShared: !firstCall, onCallsAdded: () => { monthDirty = true; } });
        firstCall = false;
        remaining = remaining.filter(path => {
          const state = ledger!.getImportState(path), before = previous.get(path);
          return state && state.offset < state.size && state.offset > (state.generation === before?.generation ? before.offset : 0);
        });
        if (guard() && performance.now() - lastPublish >= SNAPSHOT_MS) publish(false);
        // Stop, heartbeat and counter timers also run between slices of one file.
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      for (const path of changed.slice(i, i + BATCH_SOURCES)) {
        let info;
        try { info = statSync(path); } catch { progress.sourcesUnavailable++; continue; }
        const state = ledger!.getImportState(path);
        if (state && state.inode === `${info.dev}:${info.ino}` && state.size === info.size
          && state.mtimeMs === info.mtimeMs && state.offset === info.size) progress.sourcesCompleted++;
      }
      if (guard() && (performance.now() - lastPublish >= SNAPSHOT_MS || first && progress.sourcesCompleted % 32 === 0)) publish(false);
    }
    if (!guard()) return;
    // Billing freshness must not wait for the separate metadata backfill. Once the
    // backfill is complete the metadata step is a no-op, so the final publish suffices.
    backfill = progress.sourcesCompleted + progress.sourcesUnavailable === progress.sourcesTotal ? "complete" : "running";
    if (metadataBackfill !== "complete") publish();
    if (!guard()) return;
    try { historyIncomplete = ledger!.reconcileHistory(guard, historyPage) === historyPage; }
    catch (failure) {
      const code = (failure as { code?: unknown } | null)?.code;
      if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY")) throw failure;
      historyIncomplete = true;
    }
    if (!guard()) return;
    const reprice = ledger!.repriceUnpriced(guard, dependencies.repriceBatchSize);
    repriceIncomplete = reprice.state !== "complete";
    if (reprice.changed) {
      monthDirty = true; cachedSnapshot = undefined;
      if (guard()) publish();
    }
    if (!guard()) return;
    const metadata = await backfillSessionMetadata(ledger!, discovery, now(), controller.signal, guard, command.metadataBackfillBytesPerPass ?? METADATA_BACKFILL_BYTES_PER_PASS);
    if (!guard()) return;
    // A failed source was attempted, not pending work. Keep its diagnostic and
    // retry next pass, but let status reach caught up once every source finished.
    const metadataErrors = new Set(ledger!.getSourceErrors().filter(error =>
      ["metadata-missing-source", "metadata-read-error", "metadata-source-changed"].includes(error.code))
      .map(error => error.path.startsWith("metadata:source:") ? error.path.slice("metadata:source:".length) : error.path));
    metadataProgress = { sourcesTotal: discovery.sources.length, sourcesUnavailable: discovery.sources.filter(source => metadataErrors.has(source.path)).length,
      sourcesCompleted: metadata.complete ? discovery.sources.length
      : discovery.sources.filter(source => {
        const checkpoint = ledger!.getMetadataCheckpoint(source.path), imported = ledger!.getImportState(source.path);
        return metadataErrors.has(source.path) || !!(checkpoint?.complete && imported &&
          checkpoint.generation === imported.generation && checkpoint.size === imported.size);
      }).length };
    metadataBackfill = metadataProgress.sourcesCompleted === metadataProgress.sourcesTotal ? "complete" : "running";
    const response = await backfillResponseMetadata(ledger!, discovery, now(), controller.signal, guard,
      command.responseMetadataBytesPerPass ?? RESPONSE_METADATA_BYTES_PER_PASS);
    if (!guard()) return;
    responseMetadataProgress = { sourcesCompleted: response.sourcesCompleted, sourcesUnavailable: response.sourcesUnavailable,
      sourcesTotal: discovery.sources.length };
    responseMetadataBackfill = response.complete ? "complete" : "running";
    publish();
    if (!guard()) return;
    const complete = backfill === "complete" && !progress.sourcesUnavailable && !discovery.errors.length
      && metadataBackfill === "complete" && !metadataProgress.sourcesUnavailable && response.complete && !response.sourcesUnavailable;
    try {
      const configured = dependencies.usagePeers?.();
      const policy = configured ? undefined : readUsagePolicy(dirname(command.roots.ledgerFile));
      const peers = configured ?? policy!.agents;
      const enabled = configured ? configured.length > 0 : policy!.capture;
      if (enabled || captureEnabled !== false) {
        const collection = { at: now(), complete, enabled };
        const caughtUp = ledger!.maintainExport(guard, 512, collection, peers);
        captureEnabled = enabled || caughtUp ? enabled : undefined;
        exportIncomplete = !caughtUp;
      }
    } catch (failure) {
      // An unavailable export must not turn a successful local pass into a
      // failed collection. Retry contention promptly, other failures next cycle.
      const code = (failure as { code?: unknown } | null)?.code;
      captureEnabled = undefined;
      exportIncomplete = typeof code === "string" && code.startsWith("SQLITE_BUSY");
    }
  }
  function schedule(): void {
    if (stopped) return;
    clearTimeout(timer);
    // New followers observe the initial owner's completion promptly, read-only.
    const at = monotonicNow();
    const delay = !opened ? Math.max(0, retryOpenAt - at) : pendingRelease || leaseBusy ? SNAPSHOT_MS : command.dashboardMode && at < standbyUntil ? standbyUntil - at
      : command.dashboardMode && !lease && nextPassAt > at ? Math.min(SNAPSHOT_MS, nextPassAt - at)
      : !lease ? SNAPSHOT_MS : passDelay();
    timer = setTimeout(request, delay);
    timer.unref?.();
  }
  function request(): void {
    if (stopped) return;
    if (task) { pending = true; return; }
    task = (async () => {
      do {
        pending = false;
        try { await cycle(); }
        catch (failure) {
          failedFirstOpen(failure);
          if (failure instanceof UsageLeaseError && failure.code === "lease-busy") {
            follow("usage-ingest-lease-busy");
            continue;
          }
          backfill = "failed";
          try { if (guard()) ledger!.apply(stateBatch("failed")); } catch { /* next cycle retries */ }
          error(failure, ledger ? "usage-ingest-failed" : "usage-ledger-unavailable");
        } finally {
          if (dashboardPass) {
            try { await standby(); }
            catch (failure) { error(failure, "usage-ledger-unavailable"); }
          }
        }
      } while (pending && !stopped);
    })().finally(() => { task = undefined; if (pending && !stopped) request(); else schedule(); });
  }
  function stop(): Promise<void> {
    if (stopping) return stopping;
    stopped = true; pending = false; controller.abort(); clearTimeout(timer); clearInterval(heartbeat);
    witnesses.flush();
    stopping = (async () => {
      try { await task; await stopCounter(); }
      finally {
        witnesses.flush(250);
        const release = lease ?? dashboardLease; lease = dashboardLease = undefined;
        let released = true;
        try { release?.release(); } catch { released = false; /* parent cleanup or TTL */ }
        try { retryRelease(); } catch { /* released connection close failed */ }
        released = released && !pendingRelease;
        const releasing = pendingRelease; pendingRelease = undefined;
        try { releasing?.ledger.close(); } catch { /* forced parent cleanup or expiry */ }
        try { closeLedger(); } catch { /* no native handle survives port close */ }
        port.off("message", onMessage); post({ type: "stopped", released }); port.close();
      }
    })();
    return stopping;
  }
  function onMessage(message: UsageWorkerCommand): void {
    if (message?.type === "stop") { void stop(); return; }
    if (stopped) return;
    if (message?.type === "live-entry") {
      if (ledger && !command.dashboardMode && command.sessionId && typeof message.entryId === "string") {
        witnesses.record(command.sessionId, message.entryId, now());
      }
      return;
    }
    if (message?.type === "panel-usage") {
      const before = observer.epoch;
      const data = panelReader.read(message.now, message.sessionId, message.budget, calibrationMode);
      if (observer.epoch !== before) {
        // Publish the new generation before a reply from the new binding.
        try { publish(false); } catch { request(); }
      }
      post({ type: "panel-usage", requestId: message.requestId, data });
      return;
    }
    if (message?.type === "refresh") request();
    else if (message?.type === "configure") {
      poll = !command.dashboardMode && message.poll;
      if (message.calibration !== undefined && message.calibration !== calibrationMode) monthDirty = true;
      calibrationMode = message.calibration ?? calibrationMode;
      poller?.setEnabled(poll); request();
    }
  }
  port.on("message", onMessage);
  heartbeat = setInterval(() => {
      try { if (lease && !lease.renew(now)) follow("usage-ingest-lease-lost"); }
      catch (failure) {
        if (failure instanceof UsageLeaseError && failure.code === "lease-busy") follow("usage-ingest-lease-busy");
        else error(failure);
      }
    }, TTL_MS / 3);
  heartbeat.unref?.();
  try { open(); timer = setTimeout(request, 0); timer.unref?.(); }
  catch (failure) { failedFirstOpen(failure); error(failure, "usage-ledger-unavailable"); schedule(); }
}
