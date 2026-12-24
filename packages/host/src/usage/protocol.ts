import type { UsageRoots } from "./discovery.js";
import type { LedgerHealth } from "./ledger.js";
import type { CounterState } from "./counter.js";
import type { CalibrationResult, SourceErrorRow, Period } from "./dashboard-contract.js";
import type { Pace } from "./dashboard-v4-contract.js";

export const PANEL_USAGE_INTERVAL_MS = 30000;

/** In-process only. Never sent to a worker or serialized into a feed. */
export const PANEL_USAGE_BINDING: unique symbol = Symbol.for("spider.usage.panel.binding");
export type PanelBinding = { epoch: number; current(): number | undefined };
export type PanelUsage = { monthCost: { credits: number | null; label: string }; pace: Pace; updatedAt: number | null; sampledAt?: number; [PANEL_USAGE_BINDING]?: PanelBinding };
/** The worker tags each panel reply with the binding used to produce it. */
export type WorkerPanelUsage = PanelUsage & { terminalEpoch: number };
/** Published snapshots from older workers can lack these process-local fields. */
export type WorkerCounterState = CounterState & { terminalEpoch?: number; budgetBound?: boolean };

export type UsageWorkerCommand =
  | { type: "start"; roots: UsageRoots; owner: string; child: boolean; poll: boolean; calibration?: "auto" | "off"; metadataBackfillBytesPerPass?: number; responseMetadataBytesPerPass?: number; dashboardMode?: boolean; sessionId?: string | null }
  | { type: "panel-usage"; requestId: number; now: number; sessionId: string; budget?: number }
  | { type: "live-entry"; entryId: string }
  | { type: "refresh" }
  | { type: "configure"; poll: boolean; calibration?: "auto" | "off" }
  | { type: "stop" };
export type BackfillState = "pending" | "running" | "complete" | "failed";
export type ReconciliationView = {
  windowStart: number; windowEnd: number; computedAIC: number;
  counterAIC: number | null; gap: number | null; ratio: number | null;
  unpricedCalls: number; estimated: boolean;
};
export type UsageCollector = { kind: "pi" | "dashboard"; sessionId: string | null; owner: string };
export type UsageProgress = { sourcesCompleted: number; sourcesTotal: number; sourcesUnavailable?: number };
/** At most 20 redacted D9 rows. Older workers may omit this field. */
export type SourceErrorDiagnostics = { rows: readonly SourceErrorRow[]; truncated: boolean };
export type UsageWorkerEvent =
  | { type: "panel-usage"; requestId: number; data: WorkerPanelUsage | null }
  | { type: "snapshot"; responseMetadataBackfill?: BackfillState; responseMetadataProgress?: UsageProgress; metadataBackfill?: BackfillState; metadataProgress?: UsageProgress; monthUsed?: number | null; monthPeriod?: Period; collector?: UsageCollector; sourceErrorDiagnostics?: SourceErrorDiagnostics; calibration?: CalibrationResult; health: LedgerHealth; counter: WorkerCounterState; backfill: BackfillState; reconciliation: ReconciliationView; progress?: UsageProgress; ingestRole?: "owner" | "follower" | "standby" }
  | { type: "error"; code: string }
  | { type: "standby" }
  | { type: "stopped"; released?: boolean };
export type UsageRuntimeSnapshot = {
  responseMetadataBackfill?: BackfillState; responseMetadataProgress?: UsageProgress;
  metadataBackfill?: BackfillState; metadataProgress?: UsageProgress;
  monthUsed?: number | null; monthPeriod?: Period;
  collector?: UsageCollector;
  sourceErrorDiagnostics?: SourceErrorDiagnostics;
  calibration?: CalibrationResult; health: LedgerHealth | null; counter: WorkerCounterState | null; backfill: BackfillState;
  reconciliation: ReconciliationView | null; progress?: UsageProgress; ingestRole?: "owner" | "follower" | "standby"; errorCode: string | null;
};
