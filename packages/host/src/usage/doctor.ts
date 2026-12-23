import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { modelName } from "../model-name.js";
import type { UsageConfig } from "./config.js";
import type { UsageRuntime } from "./runtime.js";
import { COPILOT_RATE_VERSIONS } from "./rates.js";
import { calibrationFallback } from "./calibration.js";
import { toAicDisplay } from "./aic-display.js";
import { safeTimestamp } from "./dashboard-selection.js";
import type { SourceErrorRow } from "./dashboard-contract.js";
import { sourceErrorCode, sourceErrorLabel } from "./source-error-diagnostics.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadDashboardAssets, DashboardAssetsError } from "./dashboard-assets.js";
import { USAGE_UPGRADE_MESSAGE } from "./web/upgrade-instructions.js";
export async function dashboardAssetsStatus(bundleUrl: string | URL): Promise<"ready" | "usage-dashboard-missing" | "usage-dashboard-invalid"> {
  try {
    const url = bundleUrl instanceof URL ? bundleUrl : /^[a-z][a-z\d+.-]*:/i.test(bundleUrl) ? new URL(bundleUrl) : pathToFileURL(bundleUrl);
    await loadDashboardAssets(fileURLToPath(new URL("./dashboard/", url)));
    return "ready";
  } catch (error) { return error instanceof DashboardAssetsError ? error.code : "usage-dashboard-invalid"; }
}

// Never show arbitrary error messages, source payloads, paths, account identities or raw JSON.
const codes = new Set([
  "usage-worker-failed", "usage-worker-oom", "usage-worker-unavailable", "usage-ledger-unavailable",
  "usage-ingest-failed", "usage-ingest-lease-lost", "usage-ingest-lease-busy", "credential-unavailable",
  "credential-read-failed", "missing-credit-counter", "invalid-payload", "payload-too-large", "fetch-failed",
  "request-timeout", "save-failed", "lease-busy", "lease-lost", "lease-stale", "release-failed", "stop-timeout",
  "missing-auth", "missing-counter", "http-error", "malformed-json", "payload-limit", "lease-storage",
  "clock-skew", "clock-jump", "lease-row-corrupt", "schedule-corrupt", "corrupt-owner", "network", "timeout", "internal",
]);
function safeCode(value: string | null | undefined): string {
  if (!value) return "none";
  return codes.has(value) || /^http-[1-5][0-9]{2}$/.test(value) ? value : "unknown-error (redacted)";
}
const label = (value: string) => stripTerminalSequences(value).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120);
const number = (value: number | null | undefined): string => typeof value === "number" && Number.isFinite(value) ? String(value) : "unavailable";

export { usageServerCrashCodes } from "./server-crash-codes.js";
import { usageServerCrashCodes } from "./server-crash-codes.js";
export type UsageDoctorDiagnostics = {
  sourceErrors: readonly SourceErrorRow[]; truncated: boolean;
  serverFailures: readonly { code: string; mtimeMs: number }[]; now: number;
  dashboardAssets?: "ready" | "usage-dashboard-missing" | "usage-dashboard-invalid";
};
function relativeFailureTime(ageMs: number): string {
  const [size, unit] = ageMs >= 86400000 ? [86400000, "day"] : ageMs >= 3600000 ? [3600000, "hour"]
    : ageMs >= 60000 ? [60000, "minute"] : [1000, "second"];
  const count = Math.floor(Math.max(0, ageMs) / (size as number));
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

/** A pure diagnosis: snapshot is the worker's last published view, not a DB query. */
export function usageDoctorLines(snapshot: ReturnType<UsageRuntime["snapshot"]>, config: UsageConfig, diagnostics?: UsageDoctorDiagnostics,
  registry?: Parameters<typeof modelName>[0]): { ok: boolean; lines: readonly string[] } {
  if (snapshot.errorCode === "usage-upgrade-required") return { ok: false, lines: [`- ${USAGE_UPGRADE_MESSAGE}`] };
  const { health, counter, reconciliation, progress } = snapshot;
  const lines = [`- usage: footer=${config.footer ? "enabled" : "disabled"} poll=${config.counterPoll ? "enabled" : "disabled"}; alerts not implemented`,
    `- usage backfill=${snapshot.backfill}${progress ? ` progress=${progress.sourcesCompleted}/${progress.sourcesTotal} sources${progress.sourcesUnavailable !== undefined ? ` unavailable=${progress.sourcesUnavailable}` : ""}` : " progress=unavailable"}`];
  lines.push(`- usage metadata backfill=${snapshot.metadataBackfill ?? "pending"}${snapshot.metadataProgress ? ` progress=${snapshot.metadataProgress.sourcesCompleted}/${snapshot.metadataProgress.sourcesTotal} sources` : " progress=unavailable"}`);
  const response = snapshot.responseMetadataProgress;
  lines.push(`- usage responseMetadata=${snapshot.responseMetadataBackfill ?? "pending"}${response
    ? ` progress=${response.sourcesCompleted}/${response.sourcesTotal} sources unavailable=${response.sourcesUnavailable ?? 0}` : " progress=unavailable"}`);
  const followerNotice = snapshot.errorCode === "usage-ingest-lease-lost" || snapshot.errorCode === "usage-ingest-lease-busy";
  const role = followerNotice ? "follower" : snapshot.ingestRole;
  lines.push(`- usage ingest: ${role === "follower" ? "follower (another ingest participant owns ingestion)" : role ?? "not published yet"}`);
  if (health) {
    lines.push(`- usage ledger: schema=${health.schemaVersion} calls=${health.calls} sources=${health.sources} parse_errors=${health.parseErrors} source_errors=${health.sourceErrors} aggregate=${health.aggregateCalls} possible_overlaps=${health.possibleOverlaps ?? 0}`);
    if (health.parseErrors) lines.push(`- usage parse errors: ${health.parseErrors} (recorded count)`);
    if (health.sourceErrors) lines.push(`- usage source errors: ${health.sourceErrors} (current errors; includes missing deleted worktrees or projects)`);
    const reprice = health.reprice;
    lines.push(`- usage reprice=${reprice?.state ?? "not published yet"}${reprice?.state === "running" ? ` ${reprice.processed}/${reprice.total} calls` : ""}`);
    const unpriced = health.unpricedBillingPeriod;
    lines.push(`- usage unpriced (this billing period): ${!unpriced ? "not published yet" : !unpriced.models.length && !unpriced.withoutModel ? "none"
      : `${unpriced.models.length} model${unpriced.models.length === 1 ? "" : "s"}, ${unpriced.withoutModel} calls without a model${unpriced.models.length ? `; ${unpriced.models.slice(0, 20).map(ref => label(modelName(registry, ref) ?? ref)).join(", ")}` : ""}`}`);
  } else lines.push("- usage ledger: not published yet; no main-thread open or creation");
  const sourceErrors = diagnostics?.sourceErrors ?? snapshot.sourceErrorDiagnostics?.rows ?? [];
  for (const row of sourceErrors.slice(0, 20)) lines.push(`- usage source diagnostic: code=${sourceErrorCode(row.code)} count=${number(row.count)} source=${label(sourceErrorLabel(stripTerminalSequences(row.sourceLabel), "Unknown source"))} project=${label(sourceErrorLabel(stripTerminalSequences(row.projectLabel), "Unknown project"))}`);
  if (diagnostics?.truncated || snapshot.sourceErrorDiagnostics?.truncated || sourceErrors.length > 20)
    lines.push("- usage source diagnostics: truncated; open /usage for more");
  if (diagnostics) {
    const seen = new Set<string>();
    const status = diagnostics.dashboardAssets;
    lines.push(`- dashboard-assets: ${status === "ready" ? "ready" : status ? `${status}; rebuild or reinstall spider` : "not checked"}`);
    const failures = diagnostics.serverFailures.filter(({ code, mtimeMs }) => usageServerCrashCodes.has(code) &&
      Number.isFinite(mtimeMs) && diagnostics.now - mtimeMs <= 7 * 86400000).slice().reverse().sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { code, mtimeMs } of failures) {
      if (seen.has(code)) continue;
      seen.add(code);
      lines.push(`- Last dashboard server failure: ${code}, ${relativeFailureTime(diagnostics.now - mtimeMs)}`);
      if (seen.size === 3) break;
    }
  }
  if (counter) {
    const reason = counter.errorCode === "missing-auth" ? " (no Copilot login)" : "";
    lines.push(`- usage counter: ${counter.availability}${reason}; lease role=${counter.role}; age_ms=${number(counter.snapshotAgeMs)} stale=${counter.availability === "stale"}`);
    lines.push(`- usage counter: credits_used=${number(counter.latest?.creditsUsed)} last_success=${number(counter.lastSuccessAt)} last_attempt=${number(counter.lastAttemptAt)} next_poll=${number(counter.nextPollAt)} error=${safeCode(counter.errorCode)} notice=${safeCode(counter.notice?.code)}`);
  } else lines.push(`- usage counter: ${config.counterPoll ? "unavailable" : "disabled"}; lease role=inactive`);
  const calibration = config.calibration === "off" ? calibrationFallback("off") : snapshot.calibration ?? calibrationFallback();
  const utc = (ts: number | null) => ts !== null && safeTimestamp(ts) ? new Date(ts).toISOString() : "unavailable";
  lines.push(`- usage calibration: status=${calibration.status} factor=${calibration.status === "implausible" ? `${number(calibration.computedAic > 0 ? calibration.counterDelta / calibration.computedAic : null)} (rejected)` : number(calibration.factor)} window_utc=${utc(calibration.windowStart)}..${utc(calibration.windowEnd)} covered_hours=${Number.isFinite(calibration.coveredHours) ? calibration.coveredHours.toFixed(1) : "unavailable"} computed_aic=${number(calibration.computedAic)} counter_delta=${number(calibration.counterDelta)} unpriced_calls=${number(calibration.unpricedCalls)} method=trailing-7d-ratio${calibration.status === "calibrated" ? " (estimated; account-wide)" : " (published fallback)"}`);
  if (reconciliation) {
    const display = toAicDisplay(reconciliation.computedAIC, reconciliation.unpricedCalls, calibration);
    const primary = display.primaryAic === null ? null : Number(display.primaryAic.toPrecision(12));
    const gap = reconciliation.gap;
    lines.push(`- usage comparison (estimated): computed=${number(reconciliation.computedAIC)} counter=${number(reconciliation.counterAIC)} gap=${typeof gap === "number" && gap > 0 ? "+" : ""}${number(gap)} ratio=${number(reconciliation.ratio)} unpriced_calls=${reconciliation.unpricedCalls} primary=${number(primary)} basis=${display.basis} published_estimate=${number(display.publishedAic)}`);
  } else lines.push("- usage comparison (estimated): unavailable");
  lines.push("- usage comparison: billing accuracy unresolved; account counter includes other clients and machines");
  for (const rate of COPILOT_RATE_VERSIONS) lines.push(`- usage rates (estimated): ${rate.id} effective=${rate.effectiveFrom} source_as_of=${rate.sourceAsOf}; ${rate.source}`);
  if (snapshot.errorCode && !followerNotice) lines.push(`- usage worker: error=${safeCode(snapshot.errorCode)}`);
  const ok = (!snapshot.errorCode || followerNotice) && snapshot.backfill !== "failed";
  return { ok, lines };
}
