import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("collects an explicitly named R20 story for the named-file workflow", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, SPIDER_HERDR_E2E_DIRECT_SCENARIOS: "1" };
  delete env.SPIDER_HERDR_E2E_RUN_ROOT;
  delete env.SPIDER_HERDR_E2E_OPTIONS;
  const result = spawnSync(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), "list",
    "--config", "packages/herdr/e2e/vitest.config.ts", "packages/herdr/e2e/scenarios/roam-session-stop.test.ts"],
    { cwd: process.cwd(), env, encoding: "utf8", timeout: 20_000 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("R20 packaged CLI stops, starts, and reconciles after reconnect");
});
