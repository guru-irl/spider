import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createDashboardFixture, DASHBOARD_NOW, DASHBOARD_MONTH } from "./fixtures/dashboard-ledger.js";
import * as ledgerModule from "../ledger.js";
import { openDb } from "@spider/db-core";
import type { ApiErrorCode, ApiErrorBody } from "../dashboard-contract.js";

let fixture: ReturnType<typeof createDashboardFixture> | undefined;
afterEach(() => { fixture?.close(); fixture = undefined; });

it("wire errors expose all fixed codes and the versioned body", () => {
  expectTypeOf<ApiErrorCode>().toEqualTypeOf<"invalid-query" | "ledger-changed" | "ledger-unavailable" | "unsupported-schema" | "busy" | "not-found"
    | "identity-unavailable" | "unknown-filter-id" | "unauthorized" | "forbidden" | "method-not-allowed" | "response-limit" | "rate-limited" | "internal">();
  expectTypeOf<ApiErrorBody>().toEqualTypeOf<{ apiVersion: 1; error: { code: ApiErrorCode; message: string } }>();
});

it("fixture teardown leaves unrelated caller stubs intact", () => {
  vi.stubEnv("DASHBOARD_CALLER_ENV", "caller-value");
  const local = createDashboardFixture(false);
  local.close();
  try { expect(process.env.DASHBOARD_CALLER_ENV).toBe("caller-value"); } finally { vi.unstubAllEnvs(); }
});

it("replacement wire shapes keep raw token totals and null pricing", async () => {
  fixture = createDashboardFixture(false);
  const { dashboardCall, dashboardBatch } = await import("./fixtures/dashboard-ledger.js");
  fixture.ledger.apply(dashboardBatch([dashboardCall("unpriced-wire", { price: { status: "unpriced", reason: "unknown-model" } })]));
  const { openDashboardReader } = await import("../dashboard-reader.js");
  const { queryOverviewV4 } = await import("../query-overview-v4.js");
  const { customRange } = await import("./fixtures/redesign-range.js");
  const reader = openDashboardReader(fixture.file, { instanceId: "wire", serverBuild: "fixture", now: () => DASHBOARD_NOW, calibrationMode: () => "off" })!;
  try { reader.snapshot(ctx => {
    const data = queryOverviewV4(ctx, customRange(DASHBOARD_MONTH, DASHBOARD_NOW));
    expect(data.total).toEqual({ credits: null, calls: 1, unpricedCalls: 1, tokens: { input: 10, cacheRead: 20, cacheWrite: 30, output: 10, cacheWrite1h: 5, reasoning: 4, prompt: 60, total: 70 } });
    expect(data).not.toHaveProperty("composition"); expect(data.total).not.toHaveProperty("aicDisplay");
  }); } finally { reader.close(); }
});

it("fixture roots follow global root and restore only owned env keys", () => {
  const parent = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "caller-"));
  const previousGlobal = process.env.SPIDER_GLOBAL_ROOT;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", parent);
  vi.stubEnv("DASHBOARD_CALLER_ENV", "caller-value");
  const home = process.env.HOME;
  const local = createDashboardFixture(false);
  try {
    expect(local.root.startsWith(join(parent, "dashboard-"))).toBe(true);
  } finally { local.close(); }
  try {
    expect(process.env.SPIDER_GLOBAL_ROOT).toBe(parent);
    expect(process.env.HOME).toBe(home);
    expect(process.env.DASHBOARD_CALLER_ENV).toBe("caller-value");
  } finally {
    vi.unstubAllEnvs();
    process.env.SPIDER_GLOBAL_ROOT = previousGlobal;
    rmSync(parent, { recursive: true, force: true });
  }
});

it.each(["open", "seed"] as const)("fixture restores owned environment when %s throws", stage => {
  const keys = ["HOME", "SPIDER_GLOBAL_ROOT", "PI_CODING_AGENT_DIR", "TMPDIR"];
  const before = keys.map(key => process.env[key]);
  const error = new Error("synthetic setup failure");
  const original = ledgerModule.openUsageLedger;
  let closed: ReturnType<typeof vi.spyOn> | undefined;
  const opener = vi.spyOn(ledgerModule, "openUsageLedger").mockImplementation(file => {
    if (stage === "open") throw error;
    const ledger = original(file);
    closed = vi.spyOn(ledger, "close");
    vi.spyOn(ledger, "apply").mockImplementationOnce(() => { throw error; });
    return ledger;
  });
  try {
    expect(() => createDashboardFixture()).toThrow(error);
    expect(keys.map(key => process.env[key])).toEqual(before);
    if (closed) expect(closed).toHaveBeenCalledOnce();
  } finally { opener.mockRestore(); closed?.mockRestore(); }
});

// @ts-expect-error calibration mode is required so callers cannot ignore off.
const missingCalibrationMode: import("../dashboard-contract.js").ReaderOptions = { instanceId: "fixture", now: () => 0, serverBuild: "fixture" };
void missingCalibrationMode;
