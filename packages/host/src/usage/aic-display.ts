import type { AicDisplay, CalibrationResult } from "./dashboard-contract.js";

/** Compact credit formatting shared by usage displays. */
export function formatAic(count: number): string {
  const rounded = Math.round(count);
  if (rounded >= 1000000) {
    const millions = Math.round(rounded / 100000) / 10;
    return millions < 10 ? `${millions.toFixed(1)}M` : `${Math.round(rounded / 1000000)}M`;
  }
  if (rounded >= 1000) {
    const thousands = rounded < 10000 ? Math.round(rounded / 100) / 10 : Math.round(rounded / 1000);
    if (thousands >= 1000) return "1.0M";
    return thousands < 10 ? `${thousands.toFixed(1)}k` : `${Math.round(rounded / 1000)}k`;
  }
  const tenths = Math.round(count * 10 + 1e-9) / 10;
  if (tenths < 10) {
    return count > 0 && tenths === 0 ? "<0.1" : tenths.toFixed(1);
  }
  return String(rounded);
}

/** Unpriced evidence remains on the measure/caller; scaling never fills missing prices. */
export function toAicDisplay(publishedAic: number | null, _unpricedCalls: number, calibration: CalibrationResult): AicDisplay {
  const calibrated = calibration.status === "calibrated" && calibration.factor !== null;
  return { publishedAic, primaryAic: publishedAic === null ? null : calibrated ? publishedAic * calibration.factor! : publishedAic,
    basis: calibrated ? "calibrated" : "published" };
}
