import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { testTmpDir } from "@spider/intercom/test-support";
import { loadConfig } from "../config";
import { readLocalRoamIdentity } from "../local-identity";

it("warns once when either config reader sees the retired limit", () => {
  const root = mkdtempSync(join(realpathSync(testTmpDir()), "local-identity-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const roam = join(root, "roam"), config = join(roam, "config.json");
  const machineId = "11111111-1111-4111-8111-111111111111";
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(config, JSON.stringify({ role: "hub", machineId, hubMachineId: machineId, coreUnit: "fixture", limits: { workspaceBytes: 1234 } }), { mode: 0o600 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  const warn = vi.spyOn(console, "warn");
  onTestFinished(() => warn.mockRestore());
  expect(readLocalRoamIdentity(root).machineId).toBe(machineId);
  expect(loadConfig(config).machineId).toBe(machineId);
  readLocalRoamIdentity(root);
  expect(warn.mock.calls.filter(([message]) => String(message).includes("limits.workspaceBytes"))).toHaveLength(1);
});
