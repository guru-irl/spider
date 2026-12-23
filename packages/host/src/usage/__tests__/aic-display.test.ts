import { expect, it } from "vitest";
import { toAicDisplay } from "../aic-display.js";
import { calibrationFallback } from "../calibration.js";
import type { CalibrationResult } from "../dashboard-contract.js";

it("uses calibrated credits only for an accepted fit", () => {
  const calibrated: CalibrationResult = { ...calibrationFallback(), status: "calibrated", factor: 0.56 };
  expect(toAicDisplay(1000, 1, calibrated)).toEqual({ primaryAic: 560, publishedAic: 1000, basis: "calibrated" });
  for (const status of ["uncalibrated", "implausible", "off"] as const)
    expect(toAicDisplay(1000, 1, { ...calibrated, status })).toEqual({ primaryAic: 1000, publishedAic: 1000, basis: "published" });
  expect(toAicDisplay(null, 0, calibrated)).toEqual({ primaryAic: null, publishedAic: null, basis: "calibrated" });
  expect(toAicDisplay(0, 0, calibrated).primaryAic).toBe(0);
});
