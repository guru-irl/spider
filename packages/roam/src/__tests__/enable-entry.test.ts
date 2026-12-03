import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { migrate, openDb } from "@spider/db-core";
import { main } from "../cli";
import { configureV0Service, enableRoaming } from "../production-controls";
import * as diagnostics from "../diagnostics";
import * as pairUpgrade from "../legacy-pair-upgrade";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(role: "hub" | "box") {
  vi.spyOn(pairUpgrade, "inspectLegacyPairServices").mockReturnValue("legacy-upgrade-ready");
  const root = mkdtempSync(join(resolve(".spider/scratch"), "enab-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const hub = "00000000-0000-4000-8000-000000000001", box = "00000000-0000-4000-8000-000000000002";
  const machineId = role === "hub" ? hub : box;
  writeFileSync(join(root, "roam/machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(join(root, "roam/config.json"), JSON.stringify({ enabled: false, role, machineId, hubMachineId: hub, peers: [], discoveryRoots: [], coreUnit: "fixture.service" }), { mode: 0o600 });
  const global = openDb(join(root, "spider.db"));
  try { migrate(global, "global", { machineId, globalRoot: root }); } finally { global.close(); }
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  return root;
}

it.each([
  { role: "box" as const, reason: "enable-unavailable" },
  { role: "hub" as const, reason: "enable-unavailable" },
])("enable returns a structured $reason with an unavailable installed entry", async ({ role, reason }) => {
  const root = fixture(role), config = join(root, "roam/config.json"), before = readFileSync(config, "utf8");
  const out: string[] = [], err: string[] = [], diagnostics: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text),
    diagnostic: (message: string) => diagnostics.push(message) };
  await expect(main(["roam", "enable", "--json"], io,
    { bundleUrl: new URL("file:///home/fixture/missing-package/dist/roam/cli-main.mjs") })).resolves.toBe(1);
  expect(JSON.parse(out.join(""))).toMatchObject({ code: 1, reason,
    message: expect.stringContaining("installed-cli-entry-unavailable") });
  expect(err.join("")).toBe("");
  expect(diagnostics).toEqual([expect.stringContaining("installed-cli-entry-unavailable")]);
  expect(readFileSync(config, "utf8")).toBe(before);
});

it("box enable refuses retained local pair state before changing its configuration", async () => {
  const root = fixture("box"), config = join(root, "roam/config.json"), before = readFileSync(config, "utf8");
  const directory = join(root, "roam", "intercom", "pairs", "pair-1");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "key"), "retained pair material", { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "enable", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
  expect(JSON.parse(out.join(""))).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked" });
  expect(readFileSync(config, "utf8")).toBe(before);
});

it.each(["unit", "authorized-key"] as const)("box enable refuses an orphaned pair %s", async artifact => {
  const root = fixture("box"), config = join(root, "roam/config.json"), before = readFileSync(config, "utf8");
  const directory = artifact === "unit" ? join(root, ".config/systemd/user") : join(root, ".ssh");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, artifact === "unit" ? "spider-pair-pair-1-host.service" : "authorized_keys");
  const contents = artifact === "unit" ? "[Unit]\nDescription=old pair\n" : "ssh-ed25519 fixture-key spider-intercom:pair-1\n";
  writeFileSync(file, contents, { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "enable", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
  expect(JSON.parse(out.join(""))).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked" });
  expect(readFileSync(config, "utf8")).toBe(before);
  expect(readFileSync(file, "utf8")).toBe(contents);
});

it("box enable refuses a still-loaded pair service when its unit file is gone", async () => {
  const root = fixture("box"), cli = join(root, "cli.mjs"), supervisor = join(root, "supervisor.mjs");
  writeFileSync(cli, "", { mode: 0o700 }); writeFileSync(supervisor, "", { mode: 0o600 });
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  vi.spyOn(diagnostics, "assertCompatibleConsumers").mockResolvedValue(undefined);
  const calls: string[][] = [], options = { resolveCli: () => cli,
    systemd: { unitDir: join(root, "units"), async run(argv: readonly string[]) { calls.push([...argv]); } },
    async inspectLegacyPairServices() { return "legacy-upgrade-blocked" as const; } };
  const before = readFileSync(join(root, "roam/config.json"), "utf8");
  const result = await configureV0Service(root, true, options);
  expect(result, result.message).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked" });
  expect(readFileSync(join(root, "roam/config.json"), "utf8")).toBe(before);
  expect(calls).toEqual([]);
});

it("box enable proceeds when the pair service inventory is clear", async () => {
  const root = fixture("box"), cli = join(root, "cli.mjs"), supervisor = join(root, "supervisor.mjs");
  writeFileSync(cli, "", { mode: 0o700 }); writeFileSync(supervisor, "", { mode: 0o600 });
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  vi.spyOn(diagnostics, "assertCompatibleConsumers").mockResolvedValue(undefined);
  const calls: string[][] = [], options = { resolveCli: () => cli,
    systemd: { unitDir: join(root, "units"), async run(argv: readonly string[]) { calls.push([...argv]); } },
    async inspectLegacyPairServices() { return "legacy-upgrade-ready" as const; } };
  const result = await configureV0Service(root, true, options);
  expect(result, result.message).toMatchObject({ code: 0, reason: "roaming-enabled" });
  expect(calls).toContainEqual(["--user", "enable", "--now", "spider-roam-supervisor-v0.service"]);
});

it("retained legacy enable checks its role before resolving an installed entry", async () => {
  const root = fixture("box");
  const resolveEntry = vi.fn(() => { throw new Error("installed-cli-entry-unavailable"); });
  expect(await enableRoaming(root, resolveEntry)).toMatchObject({ code: 1, reason: "mac-hub-required", message: "Run this command on the Mac hub." });
  expect(resolveEntry).not.toHaveBeenCalled();
});

it("text enable on a box explains how to recover from an unavailable entry", async () => {
  fixture("box"); const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "enable"], { out: text => out.push(text), err: text => err.push(text) },
    { bundleUrl: new URL("file:///home/fixture/missing-package/dist/roam/cli-main.mjs") })).toBe(1);
  expect(out.join("")).toBe("");
  expect(err.join("")).toContain("installed-cli-entry-unavailable");
  expect(err.join("")).toContain("retry spider roam enable");
});
