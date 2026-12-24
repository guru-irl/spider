import { expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { registerUsage } from "../usage/mount";
import { UsageRuntime } from "../usage/runtime";
import { calibrationFallback } from "../usage/calibration";
vi.mock("../control", () => ({ controlConfig: () => ({}) }));
vi.mock("../usage/ledger", () => ({ openUsageLedger: () => { throw new Error("ledger reads forbidden"); } }));
// Run costs have no payer partition. Only diagnostic readers may see the global fit.
it("keeps a changing account fit out of agent costs and clears the snapshot on shutdown", async () => {
  const ceiling = process.env.SPIDER_GLOBAL_ROOT!;
  const cwd = mkdtempSync(join(ceiling, "run-credits-"));
  vi.stubEnv("GIT_CEILING_DIRECTORIES", ceiling);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const callbacks = new Map<string, Function>();
  const start = vi.spyOn(UsageRuntime.prototype, "start").mockImplementation(() => {});
  let factor = 2;
  const snapshot = vi.spyOn(UsageRuntime.prototype, "snapshot").mockImplementation(() => ({
    health: null, counter: null, backfill: factor === 2 ? "pending" : "complete", reconciliation: null, errorCode: null,
    calibration: { ...calibrationFallback(), status: "calibrated", factor },
  }));
  const pi = { on: (name: string, callback: Function) => { callbacks.set(name, callback); } };
  const controller = registerUsage(pi as never, "file:///fixture/worker.mjs");
  const ctx = { mode: "print", cwd, sessionManager: { getSessionId: () => "fixture" } };
  try {
    expect(controller.snapshot?.()).toBeUndefined();
    await callbacks.get("session_start")!({}, ctx);
    expect(controller.snapshot?.()?.backfill).toBe("pending");
    expect(controller.snapshot?.()?.calibration?.factor).toBeNull();
    factor = 3;
    expect(controller.snapshot?.()?.backfill).toBe("complete");
    expect(controller.snapshot?.()?.calibration?.factor).toBeNull();
    await callbacks.get("session_shutdown")!();
    expect(controller.snapshot?.()).toBeUndefined();
  } finally { await callbacks.get("session_shutdown")!(); start.mockRestore(); snapshot.mockRestore(); }
});
