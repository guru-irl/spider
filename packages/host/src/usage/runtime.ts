import { releaseUsageProcessLeases } from "./lease.js";
import { randomUUID } from "node:crypto";
import { calibrationFallback } from "./calibration.js";
import { Worker, type WorkerOptions } from "node:worker_threads";
import type { UsageRoots } from "./discovery.js";
import { PANEL_USAGE_INTERVAL_MS, type WorkerPanelUsage, type SourceErrorDiagnostics, type UsageRuntimeSnapshot, type UsageWorkerCommand, type UsageWorkerEvent } from "./protocol.js";

type PanelRead = {
  sessionId: string; budget: number | undefined; at: number; startedAt: number; month: number; mode: 'auto' | 'off'; epoch: number | undefined;
  period?: WorkerPanelUsage['pace']['period']; promise: Promise<WorkerPanelUsage | null>; settled: boolean; subscribers: number;
};

export const USAGE_WORKER_RESOURCE_LIMITS: Readonly<NonNullable<WorkerOptions["resourceLimits"]>> = Object.freeze({ maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });
export type UsageWorker = Pick<Worker, "on" | "off" | "postMessage" | "terminate" | "unref">;
export type UsageRuntimeOptions = {
  /** Pass loadedBundle.url, which is native import.meta.url even behind pi's shim. */
  bundleUrl: string | URL;
  roots: UsageRoots;
  child: boolean;
  dashboardMode?: boolean;
  sessionId?: string | null;
  workerFactory?: (entry: URL, options: WorkerOptions) => UsageWorker;
  onSnapshot?: (snapshot: UsageRuntimeSnapshot) => void;
  supportsWorkers?: () => boolean;
  admitted?: () => boolean;
};

/** Capability, not binary names/install locations, mirrors the embedding adapter. */
export function supportsUsageWorkers(): boolean {
  let sea = false;
  try { sea = process.getBuiltinModule?.("node:sea")?.isSea?.() ?? false; } catch { /* optional runtime module */ }
  return !process.versions.bun && !sea && typeof Worker === "function";
}
const failureCode = (error: unknown): string => (error as { code?: string })?.code === "ERR_WORKER_OUT_OF_MEMORY" ? "usage-worker-oom" : "usage-worker-failed";
const wireErrors = new Set(["usage-worker-failed", "usage-worker-oom", "usage-worker-unavailable", "usage-ledger-unavailable", "usage-upgrade-required", "usage-ingest-failed", "usage-ingest-lease-lost", "usage-ingest-lease-busy"]);

/** Published metadata can be replayed from older or malformed ledger JSON. */
function validSourceDiagnostics(value: unknown): value is SourceErrorDiagnostics {
  if (!value || typeof value !== "object") return false;
  const diagnostics = value as Partial<SourceErrorDiagnostics>;
  return Array.isArray(diagnostics.rows) && diagnostics.rows.length <= 20 && typeof diagnostics.truncated === "boolean" &&
    diagnostics.rows.every(row => row !== null && typeof row === "object" &&
      typeof row.sourceLabel === "string" && typeof row.projectLabel === "string" && typeof row.code === "string" &&
      typeof row.count === "number" && Number.isFinite(row.count) &&
      typeof row.lastCheckedAt === "number" && Number.isFinite(row.lastCheckedAt));
}

/** History, credentials and polling stay in the worker. Only the dashboard
 * parent may clean up a terminated worker; pi never opens the ledger here. */
export class UsageRuntime {
  private worker: UsageWorker | undefined;
  private workerOwner: string | undefined;
  private gracefulStop = false;
  private startup: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;
  private poll = false;
  private calibrationMode: "auto" | "off" | undefined;
  private refreshPending = false;
  private workerFailed = false;
  private terminationFailed = false;
  private stopping: Promise<void> | undefined;
  private stoppedAck: (() => void) | undefined;
  private nextReadRequest = 0;
  private panelRead: PanelRead | undefined;
  private readonly panelRequests = new Map<number, { reading: PanelRead; settle(value: WorkerPanelUsage | null): void }>();
  private current: UsageRuntimeSnapshot = { health: null, counter: null, backfill: "pending", reconciliation: null, errorCode: null };
  constructor(private readonly options: UsageRuntimeOptions) {}

  start(poll: boolean, calibration?: "auto" | "off"): void {
    if (this.started || this.stopped || this.options.child || this.options.admitted?.() === false) return;
    this.started = true; this.poll = !this.options.dashboardMode && poll; this.calibrationMode = calibration;
    // A macrotask, not an awaited session_start hook or a microtask inside it.
    this.startup = setTimeout(() => {
      this.startup = undefined;
      if (this.stopped || this.options.admitted?.() === false) return;
      if (!(this.options.supportsWorkers ?? supportsUsageWorkers)()) { this.fail("usage-worker-unavailable"); return; }
      try {
        const entry = new URL(this.options.bundleUrl);
        if (entry.protocol !== "file:" || !/\.m?js$/.test(entry.pathname)) { this.fail("usage-worker-unavailable"); return; }
        const command: Extract<UsageWorkerCommand, { type: "start" }> = {
          type: "start", roots: this.options.roots, sessionId: this.options.sessionId ?? null, owner: `${process.pid}:${randomUUID()}`, child: false, poll: this.poll,
          ...(this.calibrationMode ? { calibration: this.calibrationMode } : {}),
          ...(this.options.dashboardMode ? { dashboardMode: true } : {}),
        };
        const env = { ...process.env };
        delete env.NODE_OPTIONS;
        this.worker = (this.options.workerFactory ?? ((url, opts) => new Worker(url, opts)))(entry, {
          workerData: { spiderUsageWorker: 1, command },
          resourceLimits: USAGE_WORKER_RESOURCE_LIMITS,
          execArgv: [], // No inherited eval flags, inspector or arbitrary host preloads.
          env,
        });
        this.workerOwner = command.owner;
        this.worker.on("message", this.onMessage);
        this.worker.on("error", this.onError);
        this.worker.on("exit", this.onExit);
        this.worker.unref();
      } catch (error) { this.fail(failureCode(error)); }
    }, 0);
    this.startup.unref?.();
  }
  private copyCurrentPanel(value: WorkerPanelUsage | null): WorkerPanelUsage | null {
    const epoch = this.current.counter?.terminalEpoch;
    return value === null || epoch !== undefined && value.terminalEpoch !== epoch ? null : structuredClone(value);
  }
  readPanel(now: number, sessionId: string, budget?: number): Promise<WorkerPanelUsage | null> {
    if (!this.worker || this.stopped || this.workerFailed) return Promise.resolve(null);
    const date = new Date(now), month = date.getUTCFullYear() * 12 + date.getUTCMonth();
    const previous = this.panelRead, startedAt = Date.now(), epoch = this.current.counter?.terminalEpoch;
    // Shared-ledger writes can invalidate every follower's query caches. Sample
    // display values at the same cadence as the client, including pending reads.
    if (previous && previous.epoch === epoch && previous.sessionId === sessionId && previous.budget === budget && previous.month === month
      && now >= previous.at && now - previous.at < PANEL_USAGE_INTERVAL_MS
      && startedAt >= previous.startedAt && startedAt - previous.startedAt < PANEL_USAGE_INTERVAL_MS
      && (!previous.period || now >= previous.period.start && now < previous.period.end)) {
      if (!previous.settled) {
        if (previous.subscribers >= 8) return Promise.resolve(null);
        previous.subscribers++;
      }
      return previous.promise.then(value => this.copyCurrentPanel(value));
    }
    // A caller timeout does not cancel a synchronous worker read. Keep its
    // slot until the worker replies so later ticks cannot queue the same work.
    const inFlight = [...this.panelRequests.values()].find(({ reading }) => reading.sessionId === sessionId
      && reading.epoch === epoch && reading.budget === budget && reading.month === month && reading.mode === (this.calibrationMode ?? 'auto')
      && now >= reading.at);
    if (inFlight) {
      const reading = inFlight.reading;
      if (reading.settled || reading.subscribers >= 8) return Promise.resolve(null);
      reading.subscribers++;
      return reading.promise.then(value => this.copyCurrentPanel(value));
    }
    if (this.panelRequests.size >= 8) return Promise.resolve(null);
    const requestId = ++this.nextReadRequest;
    let resolve!: (value: WorkerPanelUsage | null) => void;
    const promise = new Promise<WorkerPanelUsage | null>(done => { resolve = done; });
    const reading: PanelRead = { sessionId, budget, at: now, startedAt, month, epoch, mode: this.calibrationMode ?? 'auto', promise, settled: false, subscribers: 1 };
    this.panelRead = reading;
    const timer = setTimeout(() => { reading.settled = true; resolve(null); }, 10000);
    timer.unref?.();
    const settle = (value: WorkerPanelUsage | null) => {
      clearTimeout(timer); this.panelRequests.delete(requestId);
      if (reading.settled) return;
      reading.settled = true;
      if (value) reading.period = value.pace.period;
      resolve(value === null ? null : { ...value, sampledAt: reading.at });
    };
    this.panelRequests.set(requestId, { reading, settle });
    this.send({ type: 'panel-usage', requestId, now, sessionId, budget });
    return promise.then(value => this.copyCurrentPanel(value));
  }
  private clearReadRequests(): void {
    this.panelRead = undefined;
    for (const request of this.panelRequests.values()) request.settle(null);
  }
  liveEntry(sessionId: string, entryId: string): void {
    if (!this.worker || this.stopped || this.options.dashboardMode || this.options.admitted?.() === false
      || sessionId !== this.options.sessionId || !sessionId.trim() || !entryId.trim()) return;
    this.send({ type: "live-entry", entryId });
  }
  refresh(): void {
    if (!this.worker || this.stopped || this.refreshPending) return;
    this.refreshPending = true; this.send({ type: "refresh" });
  }
  configure(poll: boolean, calibration?: "auto" | "off"): void {
    this.poll = !this.options.dashboardMode && poll;
    const modeChanged = calibration !== undefined && calibration !== (this.calibrationMode ?? "auto");
    if (modeChanged) {
      this.panelRead = undefined;
      this.calibrationMode = calibration;
      this.current = { ...this.current, calibration: calibrationFallback(calibration) };
      this.notify();
    }
    if (this.worker && !this.stopped) this.send({ type: "configure", poll: this.poll, ...(modeChanged ? { calibration } : {}) });
  }
  snapshot(): UsageRuntimeSnapshot {
    return structuredClone({ ...this.current, calibration: this.calibrationMode === "off" ? calibrationFallback("off")
      : this.current.calibration ?? calibrationFallback() });
  }
  private notify(): void { try { this.options.onSnapshot?.(this.snapshot()); } catch { /* UI errors do not escape the lifecycle */ } }
  private fail(code: string): void { this.clearReadRequests(); this.refreshPending = false; this.current = { ...this.current, backfill: "failed", errorCode: code }; this.notify(); }
  private send(command: UsageWorkerCommand): void { try { this.worker?.postMessage(command); } catch (error) { if (!this.stopped) this.fail(failureCode(error)); } }
  private readonly onMessage = (event: UsageWorkerEvent): void => {
    if (event?.type === "stopped") { this.gracefulStop = event.released !== false; this.stoppedAck?.(); return; }
    if (this.stopped) return;
    if (event?.type === 'panel-usage') { this.panelRequests.get(event.requestId)?.settle(event.data); return; }
    if (event?.type === "snapshot") {
      // Initial publication is not a switch. Later changes invalidate sharing.
      const previousEpoch = this.current.counter?.terminalEpoch, epoch = event.counter.terminalEpoch;
      if (previousEpoch !== epoch) {
        if (previousEpoch === undefined && epoch !== undefined) {
          for (const { reading } of this.panelRequests.values()) if (reading.epoch === undefined) reading.epoch = epoch;
        }
        if (this.panelRead?.epoch !== epoch) this.panelRead = undefined;
      }
      this.refreshPending = false;
      const diagnostics = validSourceDiagnostics(event.sourceErrorDiagnostics) ? event.sourceErrorDiagnostics : undefined;
      this.current = { ...(diagnostics ? { sourceErrorDiagnostics: { rows: diagnostics.rows.slice(0, 20),
        truncated: diagnostics.truncated } } : {}), responseMetadataBackfill: event.responseMetadataBackfill, responseMetadataProgress: event.responseMetadataProgress, metadataBackfill: event.metadataBackfill, metadataProgress: event.metadataProgress, monthUsed: event.monthUsed, monthPeriod: event.monthPeriod, collector: event.collector, calibration: event.calibration, health: event.health, counter: event.counter, backfill: event.backfill, reconciliation: event.reconciliation, progress: event.progress, ingestRole: event.ingestRole, errorCode: null };
      this.notify();
    } else if (event?.type === "standby") {
      this.refreshPending = false;
      this.current = { ...this.current, ingestRole: "standby" };
      this.notify();
    } else if (event?.type === "error") {
      if (event.code === "usage-ingest-lease-lost" || event.code === "usage-ingest-lease-busy") {
        this.refreshPending = false;
        this.current = { ...this.current, ingestRole: "follower" };
        this.notify();
      } else this.fail(wireErrors.has(event.code) ? event.code : "usage-worker-failed");
    }
  };
  private readonly onError = (error: Error): void => { this.workerFailed = true; if (!this.stopped) this.fail(failureCode(error)); this.stoppedAck?.(); };
  private readonly onExit = (): void => { const failed = this.workerFailed; this.workerFailed = true; if (!this.stopped && !failed && !this.current.errorCode) this.fail("usage-worker-failed"); this.stoppedAck?.(); };
  /** A freeze cannot acknowledge while a worker may still be writing. */
  async quiesce(): Promise<void> {
    await this.stop();
    if (this.terminationFailed) throw new Error("Usage worker termination was not proved");
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true; this.clearReadRequests();
    if (this.startup) clearTimeout(this.startup);
    this.startup = undefined;
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) return this.stopping = Promise.resolve();
    this.stopping = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!this.workerFailed) await new Promise<void>(resolve => {
          this.stoppedAck = resolve;
          timer = setTimeout(resolve, 2000);
          try { worker.postMessage({ type: "stop" }); } catch { resolve(); }
        });
      } finally {
        clearTimeout(timer); this.stoppedAck = undefined;
        worker.off("message", this.onMessage); worker.off("error", this.onError); worker.off("exit", this.onExit);
        // Keep an error sink until termination finishes to avoid unhandled emitter errors.
        const ignore = () => {}; worker.on("error", ignore);
        try { await worker.terminate(); } catch { this.terminationFailed = true; }
        worker.off("error", ignore);
        const owner = this.workerOwner; this.workerOwner = undefined;
        if (this.options.dashboardMode && !this.gracefulStop && owner) releaseUsageProcessLeases(this.options.roots.ledgerFile, owner);
      }
    })();
    return this.stopping;
  }
}
