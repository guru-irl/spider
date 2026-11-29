import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openDbReadOnly } from "@spider/db-core";
// @ts-expect-error The shim is an executable JavaScript build helper.
import { extensionShim } from "../../../../scripts/extension-shim.mjs";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import * as hc from "@spider/herdr/client/hc";
import type { CoreIdentity } from "@spider/herdr/contracts";
import { main } from "../cli";
import { parsePublicControl } from "../commands";
import { installBoxEnrollment } from "../enrollment";
import * as intercom from "../intercom-readiness";
import * as pairUpgrade from "../legacy-pair-upgrade";
import * as provision from "../provision-cli";
import * as transport from "../transport";

const HUB = "00000000-0000-4000-8000-000000000001", BOX = "00000000-0000-4000-8000-000000000002";
const ANOTHER = "00000000-0000-4000-8000-000000000003";
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  // A clean box has no old pair services; the probe itself is covered by legacy-upgrade tests.
  vi.spyOn(pairUpgrade, "inspectLegacyPairServices").mockReturnValue("legacy-upgrade-ready");
  const scratch = resolve(".spider/scratch"); mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, "sc-")), root = join(home, "roaming"), agentDir = join(home, "agent");
  const binary = join(home, "hc"), configHome = join(home, "config"), file = (name: string) => join(root, name);
  roots.push(home);
  vi.stubEnv("HOME", home); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("XDG_CONFIG_HOME", configHome);
  return { home, root, agentDir, binary, configHome, file };
}
function save(file: string, value: unknown) { writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); }
function load(file: string) { return JSON.parse(readFileSync(file, "utf8")); }
async function invoke(args: readonly string[], options?: Parameters<typeof main>[2]) {
  const out: string[] = [], err: string[] = [];
  const code = await main(args, { out: chunk => out.push(chunk), err: chunk => err.push(chunk) }, options);
  return { code, out, err };
}
function oneJson(out: string[]) {
  expect(out).toHaveLength(1);
  expect(Buffer.byteLength(out[0])).toBeLessThan(16 * 1024);
  return JSON.parse(out[0]);
}

it("runs public setup with the selected hc but no service writer", async () => {
  const f = fixture(), launchctl = vi.fn(async () => {}), plistDir = join(f.home, "launch-agents");
  const options = { v0: { lifecycle: { launchd: { plistDir, launchctl } } } };
  const result = await invoke(["roam", "setup", "--hc", f.binary, "--json"], options);
  expect(result.code, result.err.join("")).toBe(0);
  const { machineId } = load(f.file("roam/machine.json"));
  expect(oneJson(result.out)).toEqual({ code: 0, reason: "setup-complete", operationId: "", home: null, epoch: null,
    repairCommand: null, value: { machineId } });
  expect(load(f.file("roam/config.json"))).toEqual({ role: "hub", enabled: false, peers: [], coreUnit: "launchd", machineId, hubMachineId: machineId });
  expect(load(f.file("herdr/config.json"))).toMatchObject({ globalRoot: f.root, agentDirectory: f.agentDir, core: { binary: f.binary } });
  const db = openDbReadOnly(f.file("spider.db"))!;
  try { expect(db.pragma("user_version")).toBe(14); }
  finally { db.close(); }
  expect(launchctl).not.toHaveBeenCalled();
  expect(existsSync(plistDir)).toBe(false);
  expect(existsSync(f.file("roam/journal.db"))).toBe(false);
  expect(existsSync(f.file("roam/relocate.sock"))).toBe(false);
  expect(await invoke(["roam", "setup", "--json"], options)).toEqual(result);
});

it("prints a fixed next step when setup needs an hc path", async () => {
  const f = fixture();
  const result = await invoke(["roam", "setup"]);
  expect(result.code).toBe(1);
  expect(result.out).toEqual([]);
  expect(result.err.join("")).toMatch(/^setup-hc-required\. .*--hc[^\n]*\n$/);
  expect(result.err.join("")).not.toContain(f.root);
  const structured = await invoke(["roam", "setup", "--json"]);
  expect(structured.code).toBe(1);
  expect(oneJson(structured.out)).toMatchObject({ reason: "setup-hc-required", value: null });
});

it("documents that --json must come last for setup", async () => {
  const f = fixture();
  expect((await invoke(["roam", "--help"])).out.join("")).toMatch(/--json must come last/);
  expect((await invoke(["roam", "setup", "--json", "--hc", f.binary])).code).toBe(2);
  expect(existsSync(f.root)).toBe(false);
});

it.each([["--hc"], ["--hc", "relative"], ["--hc", "/bin/hc", "--hc", "/bin/hc"], ["extra"], ["--json"]])(
  "refuses malformed public setup without touching the root: %j", async (...args) => {
    const f = fixture();
    const { code, out } = await invoke(["roam", "setup", ...args, "--json"]);
    expect(code).toBe(2);
    expect(oneJson(out)).toMatchObject({ code: 2, value: null });
    expect(existsSync(f.root)).toBe(false);
  });

function boxFixture() {
  const f = fixture(), release = join(f.home, "runtime/spider-releases", "a".repeat(64), "node_modules/@guru-irl/spider");
  const bundle = join(release, "dist", "roam", "cli-main.mjs");
  const pin = { binary: f.binary, coreId: "box-core", socket: join(f.home, "hc.sock"), sessionNamespace: "setup-box",
    stateHome: join(f.home, "state"), configHome: f.configHome };
  claimMachineIdentity(f.root, BOX);
  installBoxEnrollment(f.root, BOX, HUB, "herdr-core.service", { corePin: pin });
  mkdirSync(dirname(bundle), { recursive: true, mode: 0o700 }); writeFileSync(bundle, "", { mode: 0o600 });
  save(f.file("roam/active-release.json"), release);
  mkdirSync(join(f.agentDir, "extensions"), { recursive: true, mode: 0o700 });
  writeFileSync(join(f.agentDir, "extensions/spider.ts"), extensionShim(join(release, "dist", "extension.js")), { mode: 0o600 });
  const observe = vi.spyOn(hc, "observeCoreIdentity").mockResolvedValue({ coreId: pin.coreId, socket: pin.socket,
    sessionNamespace: pin.sessionNamespace } as CoreIdentity);
  const input = { version: 1, machineId: BOX, hubMachineId: HUB, coreId: pin.coreId, agentDir: f.agentDir };
  const privateArgs = ["--global-root", f.root, "roam", "agent", "--v0", "setup"];
  return { ...f, input, observe, privateArgs, call: (value: unknown) => invoke(privateArgs,
    { bundleUrl: pathToFileURL(bundle), stdin: Buffer.from(JSON.stringify(value)) }) };
}

it("refuses an oversized, malformed or implicit-root private setup before probing or writing", async () => {
  const f = boxFixture(), before = readdirSync(f.file("roam")).sort();
  for (const stdin of [Buffer.alloc(16 * 1024 + 1, 0x20), Buffer.from([0xff]), Buffer.from('{"version":1')]) {
    expect((await invoke(f.privateArgs, { stdin })).code).toBe(2);
  }
  expect((await f.call({ ...f.input, extra: true })).code).toBe(2);
  expect((await invoke(f.privateArgs.slice(2), { stdin: Buffer.from(JSON.stringify(f.input)) })).code).toBe(2);
  expect((await invoke([...f.privateArgs, "extra"], { stdin: Buffer.from(JSON.stringify(f.input)) })).code).toBe(2);
  expect(readdirSync(f.file("roam")).sort()).toEqual(before);
  expect(f.observe).not.toHaveBeenCalled();
  expect(existsSync(f.file("spider.db"))).toBe(false);
});

it("checks the enrolled machine, hub and core before the installed CLI issues an exact setup receipt", async () => {
  const f = boxFixture(), config = readFileSync(f.file("roam/config.json"));
  for (const bad of [{ machineId: ANOTHER }, { hubMachineId: ANOTHER }, { coreId: "wrong-core" }]) {
    const failure = await f.call({ ...f.input, ...bad });
    expect(failure.code).toBe(1);
    expect(failure.out.join("")).not.toContain('"kind":"v0-setup"');
  }
  expect(f.observe).not.toHaveBeenCalled();
  expect(existsSync(f.file("spider.db"))).toBe(false);
  const good = await f.call(f.input);
  expect(good.code, good.err.join("")).toBe(0);
  expect(oneJson(good.out)).toEqual({ version: 1, kind: "v0-setup", machineId: BOX, hubMachineId: HUB, coreId: "box-core" });
  expect(f.observe).toHaveBeenCalledTimes(1);
  expect(readFileSync(f.file("roam/config.json"))).toEqual(config);
  expect(load(f.file("roam/intercom-v0.json"))).toEqual({ version: 1, sendTo: [], acceptFrom: [{ alias: "mac", machineId: HUB }] });
});

it("only public doctor accepts drained-offline evidence for an enabled v0 box", async () => {
  const f = boxFixture();
  expect((await f.call(f.input)).code).toBe(0);
  const config = f.file("roam/config.json");
  save(config, { ...load(config), enabled: true });
  vi.spyOn(intercom, "inspectIntercomReadiness").mockResolvedValue({ intercomUnique: true, legacyDrained: false, federation: false,
    intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-offline", federation: "intercom-broker-unavailable", otherExtensions: [] } });
  const ready = oneJson((await invoke(["roam", "doctor", "--json"])).out).value.diagnostics;
  expect(ready).toContainEqual(expect.objectContaining({ severity: "warning", reason: expect.stringMatching(/^intercom-broker-offline:/) }));
  expect(ready).not.toContainEqual(expect.objectContaining({ severity: "block", reason: expect.stringMatching(/^intercom-legacy-drained:/) }));
  const legacy = oneJson((await invoke(["--global-root", f.root, "roam", "observe", "doctor"])).out).value.diagnostics;
  expect(legacy).toContainEqual(expect.objectContaining({ severity: "block", reason: expect.stringMatching(/^intercom-legacy-drained:/) }));
  expect(legacy).not.toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^intercom-broker-offline:/) }));
});

const base = ["roam", "provision", "build-box.invalid"];
const paths = ["--node", "/home/demo/bin/node", "--hc", "/home/demo/bin/hc", "--box-root", "/home/demo/roaming",
  "--npm-prefix", "/home/demo/runtime", "--agent-dir", "/home/demo/agent"];
const enroll = [...base, "--enroll", ...paths, "--use-destination-auth", "--operation-id", "first-op", "--core-unit", "herdr-core.service", "--yes"];
it.each([
  [...base, "--enroll", ...paths.slice(0, -2), "--use-destination-auth"],
  [...base, "--enroll", ...paths],
  [...base, ...paths, "--use-destination-auth"],
  [...enroll, "--enroll"],
  [...enroll, "--node", "/other/node"],
  [...enroll, "--consent", "copilot-auth"],
  [...enroll, "--consent-provider", "fixture"],
  [...enroll, "--skill", "fixture"],
  [...enroll, "--no-settings"],
  [...enroll, "--replace-core-pin"],
  [...base, "--enroll", ...paths, "--use-destination-auth", "--core-unit", "herdr-core@.service"],
  [...enroll, "--release", "relative.tgz"],
  [...base, "--enroll", "--node", "relative", ...paths.slice(2), "--use-destination-auth"],
  [...base, "--enroll", ...paths, "--use-destination-auth", "--operation-id", "bad:operation"],
].map(args => ({ args })))('rejects invalid first provision without files or probes: $args', async ({ args }) => {
  const f = fixture(), run = vi.spyOn(provision, "runProvisionCli"), observe = vi.spyOn(transport, "observeProvisionRoute");
  expect(parsePublicControl(args)).toBeNull();
  const { code, out } = await invoke([...args, "--json"]);
  expect(code).toBe(2);
  expect(oneJson(out)).toMatchObject({ code: 2, value: null });
  expect(run).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled();
  expect(existsSync(f.root)).toBe(false);
});

it("reports the first provision's installed CLI in JSON and gives a box command in text mode", async () => {
  const f = fixture();
  mkdirSync(f.file("roam"), { recursive: true, mode: 0o700 });
  save(f.file("roam/machine.json"), { machineId: HUB });
  save(f.file("roam/config.json"), { role: "hub", enabled: true, peers: [], coreUnit: "launchd", machineId: HUB, hubMachineId: HUB });
  const installedCli = join("/home/demo/runtime/spider-releases", "a".repeat(64), "node_modules/@guru-irl/spider", "dist", "roam", "cli.mjs");
  let response = installedCli;
  const run = vi.spyOn(provision, "runProvisionCli").mockImplementation(async (_request, io) => {
    io.out("Provision preview\n");
    return { code: 0, reason: "installed-hosting-disabled", operationId: "first-op", home: null, epoch: null,
      repairCommand: null, value: { hostingReady: false, permissionTightenings: 0, installedCli: response, remoteDiagnostics: "private trace" } };
  });
  expect(parsePublicControl(enroll)).toEqual({ kind: "provision", machine: "build-box.invalid", options: enroll.slice(3) });
  const good = await invoke([...enroll, "--json"]);
  expect(good.code).toBe(0);
  expect(oneJson(good.out)).toMatchObject({ operationId: "first-op", value: { hostingReady: false, installedCli } });
  expect(oneJson(good.out).value).toEqual({ hostingReady: false, permissionTightenings: 0, installedCli });
  expect(good.out.join("")).not.toContain("private trace");
  const text = await invoke(enroll);
  expect(text.code).toBe(0);
  expect(text.out.join("").split("\n")).toContain(`Installed CLI: ${installedCli}`);
  expect(text.out.join("").split("\n")).toContain(`SPIDER_GLOBAL_ROOT=/home/demo/roaming SPIDER_ROAM_PI=/home/demo/runtime/bin/pi /home/demo/bin/node ${installedCli} roam enable`);
  expect(text.out.join("")).toMatch(/from a terminal of the box's enrolled Herdr core/);
  expect(text.out.join("")).not.toContain("private trace");
  expect(run.mock.calls[0][0]).toMatchObject({ root: f.root, target: "build-box.invalid", operationId: "first-op", useDestinationAuth: true, yes: true,
    enroll: { node: "/home/demo/bin/node", core: "/home/demo/bin/hc", globalRoot: "/home/demo/roaming", npmPrefix: "/home/demo/runtime",
      agentDir: "/home/demo/agent", coreUnit: "herdr-core.service" } });
  for (const unsafe of ["relative/cli.mjs", "/home/demo/cli.mjs\nprivate", `/${"x".repeat(4096)}`]) {
    response = unsafe;
    expect(oneJson((await invoke([...enroll, "--json"])).out).value).not.toHaveProperty("installedCli");
  }
  response = installedCli;
  expect(oneJson((await invoke([...base, "--yes", "--use-destination-auth", "--operation-id", "legacy:op", "--json"])).out).value)
    .not.toHaveProperty("installedCli");
  expect(run.mock.lastCall?.[0]).toMatchObject({ operationId: "legacy:op", useDestinationAuth: true });
});
