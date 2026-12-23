import { sourcesFor } from "../../account-scope.js";
import { createCalibrationService } from "../../calibration.js";
import type { DashboardQueryContext } from "../../dashboard-contract.js";

/** Projection tests supply a known key for every charge. Cross-route tests
 * exercise the real payer lookup, including copies and unresolved charges. */
export function withChargeFactor(ctx: DashboardQueryContext, factor: (endpoint: number) => number): DashboardQueryContext {
  const sources = sourcesFor(ctx);
  return { ...ctx, legacyTerminal: false, sources: { ...sources, chargeKeys: ids => new Map(ids.map(id =>
    [id, { accountId: "fixture", resetKey: "2026-11-01" }])) },
    chargeFactor: (_key, _id, _ts, _aic, endpoint) => factor(endpoint) };
}

/** Exercise the original day fitter on an unbound context, never on a
 * dashboard account. The scoped reader no longer supplies a global fit. */
export function legacyCalibration(ctx: DashboardQueryContext): DashboardQueryContext {
  const { db, revision, instanceId, now, rates, status, calibrationMode } = ctx;
  return { db, revision, instanceId, now, rates, status, calibrationMode,
    calibration: createCalibrationService(db, { revision: () => revision }) };
}
