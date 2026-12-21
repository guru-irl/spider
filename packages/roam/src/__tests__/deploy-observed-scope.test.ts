import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { observedScope } from "../deploy-compose";

const fixture = vi.hoisted(() => ({ label: "Hub-Mac" }));
vi.mock("../../../herdr/src/machine-label", () => ({ localMachineLabel: () => fixture.label }));
vi.mock("../transport", async original => ({
  ...await original<typeof import("../transport")>(),
  observeProvisionRoute: async (_options: unknown, alias: string) => ({ local: "hub-core", remote: `core-${alias}` }),
}));

const hub = "00000000-0000-4000-8000-000000000001";
function site(options: { alias?: string; machineRow?: boolean; collision?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "observed-scope-")));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  mkdirSync(join(root, "herdr"), { mode: 0o700 });
  const peers = Array.from({ length: 7 }, (_, i) => ({
    machineId: `00000000-0000-4000-8000-${String(i + 2).padStart(12, "0")}`,
    alias: options.collision && i === 2 ? "Box-2" : `Box-${i}`,
    globalRoot: `/box-${i}`, agentDir: `/agent-${i}`, node: "/bin/node", pi: "/bin/pi", cli: "/entry", core: "/bin/hc",
  }));
  const config = { enabled: true, role: "hub", machineId: hub, hubMachineId: hub, coreUnit: "fixture.service", peers,
    ...(options.alias === undefined ? {} : { intercom: { machineAlias: options.alias } }) };
  const row = { name: "inventory-hub.invalid", globalRoot: root, runtime: { directory: "/agent", commands: {} } };
  writeFileSync(join(root, "roam/config.json"), JSON.stringify(config), { mode: 0o600 });
  writeFileSync(join(root, "roam/machine.json"), JSON.stringify({ machineId: hub }), { mode: 0o600 });
  writeFileSync(join(root, "herdr/config.json"), JSON.stringify({ mode: "core-only", core: { binary: "/bin/hc", config: "/core" },
    globalRoot: root, agentDirectory: "/agent", shellRc: "/shell", machines: options.machineRow ? [row] : [] }), { mode: 0o600 });
  return root;
}

test("uses the local label when the hub has neither an intercom alias nor an inventory row", async ({ onTestFinished }) => {
  fixture.label = "Hub-Mac";
  const root = site(); onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const before = readFileSync(join(root, "roam/config.json"), "utf8");
  const scope = await observedScope(root, "/fixture.sock");
  expect(scope.enrollment[0]).toEqual({ id: hub, alias: "Hub-Mac", core: "hub-core", root, agentDir: "/agent" });
  expect(scope.cohort).toEqual(["Box-0", "Box-1", "Box-2", "Box-3", "Box-4", "Box-5", "Box-6", "Hub-Mac"]);
  expect(readFileSync(join(root, "roam/config.json"), "utf8")).toBe(before);
});

test("sanitizes and bounds the fallback like self-move", async ({ onTestFinished }) => {
  fixture.label = `Hub\u0001\u2028${"x".repeat(130)}`;
  const root = site(); onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const scope = await observedScope(root, "/fixture.sock");
  expect(scope.enrollment[0].alias).toBe(`Hub??${"x".repeat(123)}`);
});

test.for([
  { options: { machineRow: true }, expected: "inventory-hub.invalid" },
  { options: { machineRow: true, alias: "Intercom-Hub" }, expected: "Intercom-Hub" },
])("prefers configured aliases over the local label: $expected", async ({ options, expected }, { onTestFinished }) => {
  fixture.label = "Hub-Mac";
  const root = site(options); onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const scope = await observedScope(root, "/fixture.sock");
  expect(scope.enrollment[0].alias).toBe(expected);
});

test("refuses an empty fallback label", async ({ onTestFinished }) => {
  fixture.label = "";
  const root = site(); onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  await expect(observedScope(root, "/fixture.sock")).rejects.toThrow(hub);
});

test("names a case-insensitive collision with a peer alias", async ({ onTestFinished }) => {
  fixture.label = "bOX-2";
  const root = site({ collision: true }); onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  await expect(observedScope(root, "/fixture.sock")).rejects.toThrow("bOX-2");
});
