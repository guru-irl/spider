import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { readLocalIdentity } from "../runtime";
import { main } from "../cli";
import { parseProvisionOptions, parsePublicControl } from "../commands";
import { withProvisionConfiguration } from "../provision-config";
import { enrollmentFixture } from "./fixtures/enrollment";

const target = "build-box";
const enrollmentFlags = ["--node", "/home/demo/bin/node", "--hc", "/home/demo/bin/hc", "--box-root", "/home/demo/spider",
  "--npm-prefix", "/home/demo/runtime", "--agent-dir", "/home/demo/agent", "--use-destination-auth"];
const enrollment = { node: "/home/demo/bin/node", core: "/home/demo/bin/hc", globalRoot: "/home/demo/spider",
  npmPrefix: "/home/demo/runtime", agentDir: "/home/demo/agent" };
const defaults = { target, release: undefined, operationId: undefined, yes: false, consent: null, skills: [], consentedProviders: [],
  noSettings: false, useDestinationAuth: false, replaceCorePin: false };

async function runJson(args: readonly string[]) {
  let output = "", errors = "";
  const code = await main([...args, "--json"], { out: text => output += text, err: text => errors += text });
  return { code, result: JSON.parse(output), errors };
}

it.each([
  { name: "required paths", flags: enrollmentFlags, expected: { ...defaults, useDestinationAuth: true, enroll: enrollment } },
  { name: "release, operation, confirmation and core unit", flags: [...enrollmentFlags, "--release", "/release/spider.tgz", "--operation-id", "op-a", "--yes", "--core-unit", "herdr-core.service"],
    expected: { ...defaults, release: "/release/spider.tgz", operationId: "op-a", yes: true, useDestinationAuth: true, enroll: { ...enrollment, coreUnit: "herdr-core.service" } } },
  { name: "abandon", flags: ["--abandon"], expected: { ...defaults, abandon: true } },
])("enroll maps $name to the old enrollment form", async ({ flags, expected }) => {
  const old = ["roam", "provision", target, "--enroll", ...flags];
  const current = ["roam", "enroll", target, ...flags];
  const control = { kind: "provision", machine: target, options: ["--enroll", ...flags] };
  expect(parsePublicControl(old)).toEqual(control);
  expect(parsePublicControl(current)).toEqual(control);
  expect(parsePublicControl([...current, "--json"])).toEqual(control);
  expect(parseProvisionOptions(target, control.options)).toEqual(expected);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", join(process.env.SPIDER_GLOBAL_ROOT!, "missing-hub"));
  const before = await runJson(old), after = await runJson(current);
  expect(before).toMatchObject({ code: 1, result: { code: 1, reason: "roaming-config-unavailable" } });
  expect(after).toEqual(before);
});

it.each([
  { name: "default options", flags: [], expected: defaults },
  { name: "node and core unit", flags: ["--node", "/home/demo/new/node", "--core-unit", "new-core.service"],
    expected: { ...defaults, node: "/home/demo/new/node", coreUnit: "new-core.service" } },
  { name: "copy selection and consent", flags: ["--release", "/release/spider.tgz", "--operation-id", "op-b", "--yes", "--consent", "copilot-auth", "--consent-provider", "extra", "--skill", "first", "--skill", "second", "--no-settings"],
    expected: { ...defaults, release: "/release/spider.tgz", operationId: "op-b", yes: true, consent: "copilot-auth", skills: ["first", "second"], consentedProviders: ["extra"], noSettings: true } },
  { name: "destination sign-in and core pin", flags: ["--use-destination-auth", "--yes", "--replace-core-pin"],
    expected: { ...defaults, yes: true, useDestinationAuth: true, replaceCorePin: true } },
])("upgrade maps $name to the old upgrade form", async ({ flags, expected }) => {
  const old = ["roam", "provision", target, ...flags];
  const current = ["roam", "upgrade", target, ...flags];
  const control = { kind: "provision", machine: target, options: flags };
  expect(parsePublicControl(old)).toEqual(control);
  expect(parsePublicControl(current)).toEqual(control);
  expect(parsePublicControl([...current, "--json"])).toEqual(control);
  expect(parseProvisionOptions(target, flags)).toEqual(expected);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", join(process.env.SPIDER_GLOBAL_ROOT!, "missing-hub"));
  const before = await runJson(old), after = await runJson(current);
  expect(before).toMatchObject({ code: 1, result: { code: 1, reason: "roaming-config-unavailable" } });
  expect(after).toEqual(before);
});

it.each([["--help"], ["roam", "--help"]])("help %j shows the public names but not the old alias", async (...args) => {
  let output = "", errors = "";
  expect(await main(args, { out: text => output += text, err: text => errors += text })).toBe(0);
  expect(output).toContain("spider roam enroll <alias>");
  expect(output).toContain("spider roam upgrade <machine>");
  expect(output).not.toMatch(/\bprovision\b/);
  expect(output).not.toContain("--enroll");
  expect(errors).toBe("");
});

it.each([
  ["enroll", ["--enroll", ...enrollmentFlags]],
  ["upgrade", ["--enroll", ...enrollmentFlags]],
  ["upgrade", ["--abandon"]],
])("rejects %s with incompatible flags", async (command, flags) => {
  const args = ["roam", command, target, ...flags];
  expect(parsePublicControl(args)).toBeNull();
  const result = await runJson(args);
  expect(result).toMatchObject({ code: 2, result: { code: 2, reason: "invalid-arguments" } });
  let errors = "";
  expect(await main(args, { out() {}, err: text => errors += text })).toBe(2);
  expect(errors).toMatch(/invalid/i);
});

it("completes enrollment and replays the same result through the old name", async () => {
  const f = enrollmentFixture();
  const flags = ["--node", f.paths.node, "--hc", f.paths.core, "--box-root", f.paths.globalRoot,
    "--npm-prefix", f.paths.npmPrefix, "--agent-dir", f.paths.agentDir, "--core-unit", f.paths.coreUnit,
    "--use-destination-auth", "--yes", "--release", f.release, "--operation-id", "first-op"];
  const first = await runJson(["roam", "enroll", f.remote.alias, ...flags]);
  expect(first, first.errors).toMatchObject({ code: 0, result: { code: 0, operationId: "first-op", value: { installedCli: f.installedCli } } });
  expect(f.remote.actions).toContain("box-setup");
  const actions = [...f.remote.actions];
  const replay = await runJson(["roam", "provision", f.remote.alias, "--enroll", ...flags]);
  expect(replay.code).toBe(first.code);
  expect(replay.result).toEqual(first.result);
  expect(f.remote.actions).toEqual(actions);
}, 20_000);

it.each(["enroll", "provision"])("%s abandons an unclaimed reservation with the same result", async command => {
  const f = enrollmentFixture();
  await expect(f.run({ ...f.request, yes: false }, { tty: true, ask: async () => "no" })).resolves
    .toMatchObject({ code: 1, reason: "consent-refused" });
  expect(f.reservations.get(f.remote.alias)).not.toBeNull();
  const flags = command === "provision" ? ["--enroll", "--abandon"] : ["--abandon"];
  const result = await runJson(["roam", command, f.remote.alias, ...flags]);
  expect(result.code).toBe(0);
  expect(result.result).toEqual({ code: 0, reason: "provision-reservation-abandoned", operationId: "first-op",
    home: null, epoch: null, repairCommand: null, value: null });
  expect(f.reservations.get(f.remote.alias)).toBeNull();
  expect(f.remote.actions).toEqual([]);
}, 20_000);

it("upgrades an enrolled box with node and core-unit overrides and replays through the old name", async () => {
  const f = enrollmentFixture(true), saved = f.seedLegacyPeer();
  await withProvisionConfiguration(f.root, () => f.reservations.importLegacy());
  const updated = { ...f.peer, node: "/home/demo/new-bin/node", coreUnit: "changed-core.service" };
  const remote = f.addTarget(saved.alias, saved.core.remote, { ...f.paths, node: updated.node, coreUnit: updated.coreUnit }, saved.machineId);
  const flags = ["--node", updated.node, "--core-unit", updated.coreUnit, "--yes", "--use-destination-auth",
    "--release", f.release, "--operation-id", "argv-upgrade"];
  const first = await runJson(["roam", "upgrade", saved.alias, ...flags]);
  expect(first, first.errors).toMatchObject({ code: 0, result: { code: 0, reason: "installed" } });
  expect(readLocalIdentity(f.root).peers).toEqual([updated]);
  expect(remote.actions).toContain("install-release");
  const actions = [...remote.actions];
  const replay = await runJson(["roam", "provision", saved.alias, ...flags]);
  expect(replay.code).toBe(first.code);
  expect(replay.result).toEqual(first.result);
  expect(remote.actions).toEqual(actions);
}, 20_000);
