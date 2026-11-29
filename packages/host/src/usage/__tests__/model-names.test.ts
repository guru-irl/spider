import { readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { paths } from "@spider/db-core";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mountUsage } from "../mount.js";
import type { UsageRuntime } from "../runtime.js";
import { openDashboardReader } from "../dashboard-reader.js";
import { DASHBOARD_ROUTES } from "../api-routes.js";
import { startUsageHttpServer } from "../server.js";
import { mintUsageBootstrap } from "../server-runtime.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_NOW } from "./fixtures/dashboard-ledger.js";
import { createFixtureDashboard, cleanupFixtureDashboards } from "./fixtures/dashboard-assets.js";

const config = { calibration: "off" as const, footer: false, counterPoll: false, alertsSessionCredits: 0, alertsRunCredits: 0 };
const model = "gpt-6.1-sol";
const qualified = `github-copilot/${model}`;
const snapshot = (root: string) => join(root, "usage-model-names.json");
afterEach(() => { vi.unstubAllEnvs(); cleanupFixtureDashboards(); });

it("mounts a parent TUI snapshot, changes it only when the registry changes, and skips children", () => {
  const f = createDashboardFixture(false), previous = paths.globalRoot;
  paths.globalRoot = f.root;
  try {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    let name = "GPT 6.1 Sol";
    const ctx = { mode: "tui", modelRegistry: { getAll: () => [{ provider: "github-copilot", id: model, name }] } } as unknown as ExtensionContext;
    const pi = { on: () => () => {} } as unknown as ExtensionAPI;
    const runtime = { configure() {} } as unknown as UsageRuntime;
    const mounted = mountUsage(pi, ctx, runtime, config);
    expect(JSON.parse(readFileSync(snapshot(f.root), "utf8"))).toEqual({ [qualified]: name });
    const before = statSync(snapshot(f.root)).ino;
    mounted.configure(config);
    expect(statSync(snapshot(f.root)).ino).toBe(before);
    name = "GPT 6.1 Sol Updated";
    mounted.configure(config);
    expect(JSON.parse(readFileSync(snapshot(f.root), "utf8"))[qualified]).toBe(name);
    expect(statSync(snapshot(f.root)).ino).not.toBe(before);
    mounted.dispose();
    unlinkSync(snapshot(f.root));
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    mountUsage(pi, ctx, runtime, config).dispose();
    expect(() => statSync(snapshot(f.root))).toThrow();
  } finally { paths.globalRoot = previous; f.close(); }
});

it("serves names for observed IDs and falls back when the snapshot is missing or corrupt", async () => {
  const f = createDashboardFixture(false);
  let server: Awaited<ReturnType<typeof startUsageHttpServer>> | undefined;
  try {
    f.ledger.apply(dashboardBatch([dashboardCall("call", { ts: DASHBOARD_NOW - 1000, provider: "github-copilot", model })]));
    const instanceId = randomBytes(16).toString("hex"), secret = randomBytes(32).toString("base64url");
    const reader = openDashboardReader(f.file, { instanceId, now: () => DASHBOARD_NOW, serverBuild: "fixture", calibrationMode: () => "off" });
    server = await startUsageHttpServer({ instanceId, secret, serverBuild: "fixture", reader, routes: DASHBOARD_ROUTES, dashboardDir: createFixtureDashboard(), now: () => DASHBOARD_NOW, modelNamesFile: snapshot(f.root) });
    const bootstrap = await mintUsageBootstrap({ version: 1, instanceId, pid: server.pid, port: server.port, secret });
    const boot = await fetch(bootstrap, { redirect: "manual" });
    const cookie = boot.headers.get("set-cookie")!.split(";")[0]!;
    const request = async () => {
      const response = await fetch(new URL("/api/overview", bootstrap), { headers: { Cookie: cookie } });
      expect(response.status).toBe(200);
      return await response.json();
    };
    expect((await request()).modelNames ?? {}).toEqual({});
    writeFileSync(snapshot(f.root), JSON.stringify({ [qualified]: "GPT 6.1 Sol", "github-copilot/gpt-6-luna": "Unused" }));
    const named = await request();
    expect(named.data.models[0].id).toBe(model);
    expect(named.modelNames).toEqual({ [model]: "GPT 6.1 Sol" });
    writeFileSync(snapshot(f.root), "not json");
    expect((await request()).modelNames ?? {}).toEqual({});
    writeFileSync(snapshot(f.root), JSON.stringify({ [qualified]: 123 }));
    expect((await request()).modelNames ?? {}).toEqual({});
    unlinkSync(snapshot(f.root));
    expect((await request()).modelNames ?? {}).toEqual({});
  } finally { await server?.close(); f.close(); }
});
