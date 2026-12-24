import { expect, it, vi } from "vitest";
import { chmodSync, copyFileSync, existsSync, mkdirSync, lstatSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { RELEASE_ENTRIES, releaseRequestDigest, type ReleaseArguments } from "../release-request";
import { beginRelease, finishRelease, inspectRelease } from "../release-receipt";
import { openDb } from "@spider/db-core";
import { main } from "../cli";
import { safeControlOutcome } from "../commands";
import * as transportModule from "../transport";
import * as hubModule from "../production-hub";
import * as provisionModule from "../provision";
import { DEFAULT_LIMITS } from "../contracts";
import { confirmProvision, pinProvisionRelease, stageProvisionRelease, type ProvisionCliRequest } from "../provision-cli";
import { withProvisionConfiguration } from "../provision-config";
import { runLocalDoctor } from "../local-diagnostics";
import { healthyInventory, inventoryEnvelope } from "./bootstrap-fixture";
import { BOOTSTRAP_AGENT_DIRECTORY_SCRIPT, BOOTSTRAP_HOME_SCRIPT, BOOTSTRAP_IDENTITY_SCRIPT, BOOTSTRAP_SCRIPT, BOOTSTRAP_SETTINGS_SCRIPT } from "../bootstrap-script";
import { getProvisionRemoteScript, UnsupportedProvisioningNodeError } from "../provision-remote-script";
import { readLocalIdentity } from "../runtime";
import { readV0Routes } from "../relocate/intercom-routes";
import * as registry from "@spider/herdr/sessions/registry";
import { HerdrError } from "@spider/herdr/client/parse";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as coreClient from "../../../herdr/src/client/hc";
import * as liveness from "../../../herdr/src/client/liveness";
import { enrollmentFixture, HUB, provisionFixture as fixture } from "./fixtures/enrollment";
import { writeReleaseArchive } from "./fixtures/release-archive";
import manifest from "../../../../package.json";

const piPackage = "@earendil-works/pi-coding-agent";

it("sends the root pi pin in the release request for an enrolled box", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  expect(await f.run()).toMatchObject({ code: 0 });
  const requests = vi.mocked(bytesClient.invokeBytes).mock.calls.flatMap(([, argv, , options]) =>
    argv.includes(getProvisionRemoteScript()) && options.stdin ? [JSON.parse(options.stdin.toString("utf8"))] : []);
  const prepare = requests.find(request => request.action === "release-prepare");
  const pin = manifest.devDependencies[piPackage];
  expect(prepare).toMatchObject({ piVersion: pin });
  const preview = f.out.join("");
  expect(preview).toContain(`This upgrade replaces pi 1.2.0 with ${pin} in place.`);
});

it("does not warn about in-place replacement when pi already matches the pin", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  f.remote.piVersion = manifest.devDependencies[piPackage];
  expect(await f.run()).toMatchObject({ code: 0 });
  expect(f.out.join("")).not.toContain("in place");
});

it.each([[undefined, "release-archive-pi-pin-missing"], ["0.0.0", "release-archive-pi-pin-mismatch"]] as const)(
  "refuses a staged release override with pin %j", async (pin, reason) => {
    const f = enrollmentFixture(true);
    f.seedLegacyPeer();
    writeReleaseArchive(f.root, f.release, pin);
    expect(await f.run()).toMatchObject({ code: 1, reason });
    expect(f.err.join("")).toMatch(/roam bundle|running build/);
    expect(f.remote.actions).toEqual([]);
    writeFileSync(f.release, f.releaseBytes);
    expect(await f.run()).toMatchObject({ code: 0 });
  },
);

it("reports the fleet deploy instruction on first refusal and replay", async () => {
  const f = enrollmentFixture(true);
  const saved = f.seedLegacyPeer(), alias = "release.fixture.invalid", peer = { ...f.peer, alias };
  const remote = f.addTarget(alias, "remote-core", f.paths, peer.machineId);
  f.writeLegacy({ ...saved, alias }); f.writePeers([peer]); f.writeRoutes({ version: 1, sendTo: [peer], acceptFrom: [] });
  const request = { ...f.request, target: alias };
  remote.provisionError = { action: "release-observe", reply: { value: { state: "failed", reason: "release-differs" } } };
  expect(await f.run(request)).toMatchObject({ code: 1, reason: "release-differs" });
  expect(f.err.join("")).toMatch(/fleet deploy.*spider roam deploy/i);
  f.err.length = 0;
  expect(await f.run(request)).toMatchObject({ code: 1, reason: "release-differs" });
  expect(f.err.join("")).toMatch(/fleet deploy.*spider roam deploy/i);
});

it("reports a verified pi refusal and starts a fresh upgrade after the box is idle", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  f.remote.provisionError = { action: "release-observe", reply: { value: { state: "failed", reason: "pi-in-use",
    piUsage: { roamingEnabled: true, running: 2, skipped: 3 } } } };
  expect(await f.run()).toMatchObject({ code: 1, reason: "pi-in-use" });
  expect(f.out.join("")).toMatch(/roaming is enabled.*2.*3 processes skipped/);
  expect(f.err.join("")).toMatch(/From a terminal on build-box, run the box's disable command.*close its pi sessions.*rerun/i);
  // A disable from the hub leaves the box's supervisor running, and it can still start pi.
  expect(f.err.join("")).not.toMatch(/with spider roam disable/);
  expect(f.journal.lookupOperation("first-op")?.state).toBe("done");
  f.remote.provisionError = undefined;
  expect(await f.run({ ...f.request, operationId: "fresh-upgrade" })).toMatchObject({ code: 0 });
});

it("reports the skipped-process count even when the pi replacement scan finds none", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  f.remote.piUsage = { running: 0, roamingEnabled: false, skipped: 0 };
  expect(await f.run()).toMatchObject({ code: 0 });
  expect(f.out.join("")).toMatch(/roaming is disabled.*0 enrollment processes found.*0 processes skipped/);
});

it("reports an installed pi and unswitched Spider release when a later file step fails", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  const original = provisionModule.provision;
  vi.spyOn(provisionModule, "provision").mockImplementation((request, ports) => {
    ports.transfer.installFiles = async () => { throw new Error("file step unavailable"); };
    return original(request, ports);
  });
  expect(await f.run()).toMatchObject({ code: 3 });
  expect([...f.out, ...f.err].join("")).toContain(`pi ${manifest.devDependencies[piPackage]} installed; the Spider release was not switched`);
  expect(f.remote.actions).not.toContain("switchover");
});

it("does not report an unswitched release when a later step fails after switchover", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  const original = provisionModule.provision;
  vi.spyOn(provisionModule, "provision").mockImplementation((request, ports) => {
    ports.persistPeer = async () => { throw new Error("publication failed"); };
    return original(request, ports);
  });
  expect(await f.run()).toMatchObject({ code: 3 });
  const output = [...f.out, ...f.err].join("");
  expect(output).toContain(`pi ${manifest.devDependencies[piPackage]} installed; the Spider release was switched, but the upgrade did not finish`);
  expect(output).not.toContain("was not switched");
});

it("fences an override change when retrying an in-flight upgrade", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  f.remote.releaseReply = "lost";
  const request = { ...f.request, allowRunningPi: true as const };
  expect(await f.run(request)).toMatchObject({ code: 3 });
  const requests = vi.mocked(bytesClient.invokeBytes).mock.calls.flatMap(([, argv, , options]) =>
    argv.includes(getProvisionRemoteScript()) && options.stdin ? [JSON.parse(options.stdin.toString("utf8"))] : []);
  expect(requests.find(request => request.action === "release-prepare")).toMatchObject({ allowRunningPi: true });
  expect(await f.run(f.request)).toMatchObject({ code: 1, reason: "provision-operation-arguments-changed" });
});

it("rejects a range before producing a roam build configuration", () => {
  const { root } = fixture();
  copyFileSync("vite.roam.config.mjs", join(root, "vite.roam.config.mjs"));
  symlinkSync(join(process.cwd(), "scripts"), join(root, "scripts"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { [piPackage]: "^1.6.0" } }));
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", 'import config from "./vite.roam.config.mjs"; config({ mode: "cli-main" });'],
    { cwd: root, encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("The roaming build requires an exact pi pin");
});

it("rejects a roam bundle with a pin that differs from its manifest", () => {
  const { root } = fixture(), directory = join(root, "dist/roam");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  const entries = Object.keys(JSON.parse(readFileSync("scripts/roam-entries.json", "utf8")));
  const writeEntries = (pin: string) => {
    for (const entry of entries) writeFileSync(join(directory, `${entry}.mjs`), "#!/usr/bin/env node\n" +
      (entry === "cli" ? 'import("./cli-main.mjs"); import("./intercom-helper.mjs");' :
        entry === "cli-main" ? `const runningPi = ${JSON.stringify(`spider-box-pi-pin:${pin}`)}.slice(18);` : ""));
  };
  const check = () => spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { assertRoamBundle } from "./scripts/check-roam-bundle.mjs"; assertRoamBundle(process.argv[1], { requireHelper: true });', root], { encoding: "utf8" });
  writeEntries("0.0.0");
  const bad = check();
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("Roam bundle pi pin must match");
  writeEntries(manifest.devDependencies[piPackage]);
  expect(check().status).toBe(0);
  const cli = join(directory, "cli-main.mjs");
  writeFileSync(cli, `${readFileSync(cli, "utf8")}\nconst second = "spider-box-pi-pin:2.3.4";\n`);
  expect(check().status).toBe(1);
});

it.each([undefined, 123, "latest", "^1.6.0", "1.6.0-beta.1", "1.6.0\n"])("refuses an invalid root pi pin %j before connecting", async pin => {
  const f = enrollmentFixture(true);
  const deps: Record<string, unknown> = manifest.devDependencies;
  const previous = deps[piPackage];
  if (pin === undefined) delete deps[piPackage]; else deps[piPackage] = pin;
  try {
    expect(await f.run()).toMatchObject({ code: 1, reason: "release-pi-pin-invalid" });
    expect(bytesClient.invokeBytes).not.toHaveBeenCalled();
    expect(coreClient.invokeCli).not.toHaveBeenCalled();
  } finally { deps[piPackage] = previous; }
});

it.each([
  [true, "y", false, null, true], [true, "n", false, null, false],
  [false, "", false, null, false], [false, "", true, null, false], [false, "", true, "copilot-auth", true],
] as const)("consent tty=%s answer=%s yes=%s named=%s", async (tty, answer, yes, consent, expected) => {
  const f = fixture(); let prompts = 0;
  const approved = await confirmProvision(f.journal, f.request, { tty, yes, consent, actor: "fixture-user", now: () => 123,
    async ask(text) { prompts++; expect(text).toContain("box-1.invalid"); expect(text).toContain("copilot-auth"); return answer; } });
  expect(approved).toBe(expected); expect(prompts).toBe(tty ? 1 : 0);
  const rows = f.journal.read("provision-1").filter(row => row.action === "human-consent");
  expect(rows).toHaveLength(expected ? 1 : 0);
  if (expected) expect(rows[0].result).toMatchObject({ actor: "fixture-user", at: 123, operationId: "provision-1", releaseHash: "a".repeat(64), files: f.request.files });
});
it("requires consent for every provider in selected credential files", async () => {
  const f = fixture(), request = { ...f.request, providers: ["github-copilot", "demo"] };
  const base = { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 123, ask: async () => "" };
  expect(await confirmProvision(f.journal, request, base)).toBe(false);
  expect(f.journal.read(request.operationId).filter(row => row.action === "human-consent")).toEqual([]);
  expect(await confirmProvision(f.journal, request, { ...base, consentedProviders: ["demo"] })).toBe(true);
  expect(f.journal.read(request.operationId).find(row => row.action === "human-consent")?.result.providers).toEqual(["demo", "github-copilot"]);
  await expect(confirmProvision(f.journal, { ...request, providers: ["github-copilot", "other"] }, base)).rejects.toThrow("different arguments");
});

it("does not reuse human consent for a different box settings snapshot", async () => {
  const f = fixture(), request = { ...f.request, settingsFingerprint: "a".repeat(64), settingsKeys: ["theme"] };
  const ports = { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 123, ask: async () => "" };
  expect(await confirmProvision(f.journal, request, ports)).toBe(true);
  expect(await confirmProvision(f.journal, request, ports)).toBe(true);
  await expect(confirmProvision(f.journal, { ...request, settingsFingerprint: "b".repeat(64) }, ports)).rejects.toThrow("settings-preview-changed");
  expect(f.journal.read(request.operationId).filter(row => row.action === "human-consent")).toHaveLength(1);
  expect(f.journal.read(request.operationId).find(row => row.action === "human-consent")?.result)
    .toMatchObject({ settingsFingerprint: "a".repeat(64), settingsKeys: ["theme"] });
});

it("names the target and all credential providers in interactive consent", async () => {
  const f = fixture(), request = { ...f.request, providers: ["github-copilot", "demo"] }; let prompt = "";
  expect(await confirmProvision(f.journal, request, { tty: true, yes: false, consent: null, actor: "fixture-user", now: () => 123,
    async ask(text) { prompt = text; return "y"; } })).toBe(true);
  expect(prompt).toContain("box-1.invalid"); expect(prompt).toContain("copilot-auth"); expect(prompt).toContain("demo");
  expect(prompt).toMatch(/roaming participation/i); expect(prompt).toMatch(/hub is enabled/i);
});

it("stages a regular release override privately with a stable retry path", async () => {
  const f = fixture();
  chmodSync(f.release, 0o644);
  const first = await stageProvisionRelease({ root: f.root, operationId: "stable-op", release: f.release, maximum: 1024 });
  expect(lstatSync(first.file).mode & 0o777).toBe(0o600);
  expect(lstatSync(f.release).mode & 0o777).toBe(0o644);
  expect(readFileSync(first.file)).toEqual(f.releaseBytes);
  expect(await stageProvisionRelease({ root: f.root, operationId: "stable-op", release: f.release, maximum: 1024 })).toEqual(first);
  writeFileSync(f.release, "different");
  await expect(stageProvisionRelease({ root: f.root, operationId: "stable-op", release: f.release, maximum: 1024 })).rejects.toThrow("release-arguments-changed");
});

it("packages the running installed release offline without lifecycle scripts and reuses its snapshot", async () => {
  const f = fixture(), installed = join(f.root, "installed"); mkdirSync(installed, { mode: 0o700 });
  writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "0.0.0", files: ["dist", "scripts"],
    scripts: { prepare: "node -e \"require('node:fs').writeFileSync('prepared','bad')\"" } }));
  for (const entry of RELEASE_ENTRIES) {
    mkdirSync(dirname(join(installed, entry)), { recursive: true });
    writeFileSync(join(installed, entry), "// SPIDER_BUILD_ID=unknown@2026-11-13T00:00:00.000Z v0.0.0\n");
  }
  const input = { root: f.root, operationId: "installed-release", maximum: 4 * 1024 * 1024, bundleUrl: new URL(`file://${installed}/dist/roam/cli.mjs`) };
  const staged = await stageProvisionRelease(input), inode = statSync(staged.file).ino;
  const entries = execFileSync("tar", ["-tzf", staged.file], { encoding: "utf8", timeout: 1000 });
  for (const entry of RELEASE_ENTRIES) expect(entries).toContain(`package/${entry}`);
  expect(existsSync(join(installed, "prepared"))).toBe(false);
  expect(staged.sha256).toBe(createHash("sha256").update(readFileSync(staged.file)).digest("hex"));
  expect(await stageProvisionRelease(input)).toEqual(staged);
  expect(statSync(staged.file).ino).toBe(inode);
});

it.each(["auth", "build"])("missing %s refuses before transport", async missing => {
  const f = fixture(), agent = join(f.root, "agent"), installed = join(f.root, "installed");
  mkdirSync(agent, { mode: 0o700 }); mkdirSync(installed, { mode: 0o700 });
  writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "@guru-irl/spider" }));
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], discoveryRoots: [], coreUnit: "fixture.service", limits: DEFAULT_LIMITS }), { mode: 0o600 });
  if (missing === "build") writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", refresh: "fixture", access: "fixture", expires: 1 } }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  const remote = vi.spyOn(transportModule, "createProvisionTransport").mockImplementation(() => { throw new Error("must not construct transport"); });
  let errors = "";
  expect(await main(["roam", "provision", f.request.target, "--yes", "--consent", "copilot-auth", "--operation-id", "missing-input"],
    { out() {}, err(text) { errors += text; } }, { bundleUrl: new URL(`file://${installed}/dist/roam/cli.mjs`) })).toBe(1);
  expect(errors).toContain(missing === "auth" ? "copilot-auth-unavailable" : "installed-build-unavailable");
  expect(remote).not.toHaveBeenCalled();
});

it.each([
  ["missing feature", "provision-failed (Node's stripTypeScriptTypes feature is unavailable; provisioning needs a Node version that provides it.)"],
  ["private error", "provision-failed (enrollment)"],
  ["destination errno", "provision-failed (enrollment: ENOENT)"],
  ["destination error name", "provision-failed (enrollment: TypeError)"],
] as const)("reports %s safely through the provisioning CLI", async (kind, reason) => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  const remote = {
    transport: { async resolve(peer: unknown) { return peer; }, async bootstrapProbe() { return { ...healthyInventory(), legacyPairs: "legacy-upgrade-ready" }; } },
    async probeAgentDirectory() { return { status: "default", core: { local: "local-core", remote: "remote-core" } }; },
    async previewSettings() { return { fingerprint: "a".repeat(64), changedKeys: [] }; },
    async claimIdentity() { return { machineId: f.request.machineId, coreId: "remote-core" }; },
    async executeProvision() {
      if (kind === "missing feature") throw new UnsupportedProvisioningNodeError();
      const message = "private path /home/fixture/credentials";
      if (kind === "destination errno") throw new HerdrError("provision-failed", message, { action: "release-prepare", cause: { errno: "ENOENT" } });
      if (kind === "destination error name") throw new HerdrError("provision-failed", message, { cause: { name: "TypeError" } });
      throw new Error(message);
    },
  };
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue(remote as never);
  let errors = "";
  const code = await main(["roam", "provision", f.request.target, "--release", f.release, "--no-settings", "--yes", "--use-destination-auth", "--operation-id", "node-feature"],
    { out() {}, err(text) { errors += text; } });
  expect(code).toBe(3);
  expect(errors).toBe(`${reason}\n`);
});

it.each([
  ["unknown legacy code", { error: "unknown-from-old-release" }, "invalid-provision-reply"],
  ["bare legacy failure", { error: "provision-failed" }, "provision-failed (release-observe)"],
  ["validated destination cause", { error: "provision-failed", cause: { errno: "ENOENT" } }, "provision-failed (release-observe: ENOENT)"],
] as const)("reports %s in the enrollment JSON without changing the pending outcome", async (_label, reply, reason) => {
  const f = enrollmentFixture();
  f.remote.provisionError = { action: "release-observe", reply };
  const outcome = await f.enroll(f.remote, "failed-reply");
  expect(outcome.code).toBe(3);
  expect(outcome.envelope).toEqual({ code: 3, reason, operationId: "failed-reply", home: null, epoch: null, repairCommand: null, value: null });
  expect(JSON.stringify(outcome)).not.toContain("unknown-from-old-release");
  expect(JSON.stringify(f.journal.read("failed-reply-install"))).not.toContain("unknown-from-old-release");
});

it.each([
  [{ error: "sqlite-shim-pin-required" }, "The target release cannot keep live Spider release pins. Choose a pin-aware release."],
  [{ error: "sqlite-shim-guard-required" }, "sqlite-shim-guard-required: the target release predates the SQLite guard; switch to a guarded release"],
  [{ error: "target-setup-load-failed", cause: { name: "SyntaxError" } }, "Could not load the target release's setup code (SyntaxError)."],
  [{ error: "target-setup-load-failed", cause: { errno: "EACCES" } }, "Could not load the target release's setup code (EACCES)."],
] as const)("prints the switchover refusal for %j", async (reply, message) => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  f.remote.provisionError = { action: "switchover", reply };
  expect(await f.run()).toMatchObject({ code: 3 });
  expect(f.err.join("").split("\n")).toContain(message);
  expect(f.remote.actions).toContain("switchover");
});

it.each([
  ["trailing newline", "provision-failed (release-observe: ENOENT)\n"],
  ["lowercase errno", "provision-failed (release-observe: enoent)"],
  ["33-character errno", `provision-failed (release-observe: E${"A".repeat(32)})`],
  ["worker action", "provision-failed (release: ENOENT)"],
  ["trailing text", "provision-failed (release-observe: ENOENT) x"],
  ["unknown error name", "provision-failed (release-observe: CustomError)"],
])("replaces a provisioning JSON reason with %s", (_label, reason) => {
  expect(safeControlOutcome({ code: 3, reason, operationId: "failed-reply", home: null,
    epoch: null, repairCommand: null, value: null }, "enrollment").reason).toBe("control-failed");
});

it("previews and records the fixed selection and exact selected Copilot auth bytes", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  const copilot = { type: "oauth", access: "selected-fixture", refresh: "refresh-fixture" };
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": copilot, other: { key: "other-fixture".repeat(20) } }), { mode: 0o600 });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ theme: "fixture", defaultModel: "model" }), { mode: 0o600 });
  writeFileSync(join(agent, "models.json"), '{"providers":{}}', { mode: 0o600 });
  writeFileSync(join(agent, "keybindings.json"), "{}", { mode: 0o600 });
  writeFileSync(join(agent, "AGENTS.md"), "fixture instructions\n", { mode: 0o600 });
  for (const dir of ["themes", "skills/fixture", "skills/unselected", "extensions"]) mkdirSync(join(agent, dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(agent, "themes/fixture.json"), '{"name":"ignore-this-theme"}', { mode: 0o600 });
  writeFileSync(join(agent, "skills/fixture/SKILL.md"), "fixture skill\n", { mode: 0o600 });
  writeFileSync(join(agent, "extensions/fixture.ts"), "fixture extension\n", { mode: 0o600 });
  writeFileSync(join(agent, "extensions/unselected.ts"), "not selected\n", { mode: 0o600 });
  writeFileSync(join(agent, "skills/unselected/SKILL.md"), "not selected\n", { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  let expectedByTransfer: number | undefined, selectedByTransfer: readonly string[] = [], expectedFiles: unknown, look: unknown;
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    expectedByTransfer = request.expectedAuthBytes; selectedByTransfer = request.selected; expectedFiles = request.expectedFiles; look = request.look;
    await ports.present({ target: request.peer.alias, machineId: request.peer.machineId, inventory: healthyInventory(),
      destinations: { ...ports.destination, globalRoot: request.peer.globalRoot, pi: request.peer.pi },
      selectedFiles: [], settingsKeys: ["defaultModel"], settingsFingerprint: "a".repeat(64), providers: request.confirmedProviders, warnings: [] });
    await ports.confirm(request.peer.alias, request.confirmedProviders);
    return { code: 0, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: 0 } };
  });
  let output = "", errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release,
    "--yes", "--consent", "copilot-auth", "--operation-id", "preview-1"], { out(text) { output += text; }, err(text) { errors += text; } })).toBe(0);
  const size = Buffer.byteLength(JSON.stringify({ "github-copilot": copilot }) + "\n");
  expect(output).toContain("without changing the box's roaming service");
  expect(output).toContain(`Selected auth.json: ${size} bytes, mode 600.`);
  expect(output).not.toContain("selected-fixture"); expect(output).not.toContain("other-fixture");
  expect(output).not.toContain("fixture instructions"); expect(output).not.toContain("ignore-this-theme");
  expect(output).toMatch(/matching name/); expect(errors).toBe("");
  const metadata = [
    { path: "AGENTS.md", size: Buffer.byteLength("fixture instructions\n"), mode: 0o600 },
    { path: "keybindings.json", size: 2, mode: 0o600 },
    { path: "models.json", size: Buffer.byteLength('{"providers":{}}'), mode: 0o600 },
    { path: "settings.json", size: Buffer.byteLength('{\n  "defaultModel": "model"\n}\n'), mode: 0o600 },
  ];
  for (const file of metadata) {
    expect(output).toContain(`Selected ${file.path}: ${file.size} bytes, mode 600.`);
    expect(output).toContain(`/home/fixture/.pi/agent/${file.path}`);
  }
  expect(output).toContain("Settings keys changing: defaultModel"); expect(output).not.toContain("defaultProvider");
  expect(output).not.toContain("compaction.modelOverrides.*.reserveTokens"); expect(output).not.toContain("retry.provider.maxRetryDelayMs");
  expect(output).not.toContain("skills/fixture"); expect(output).not.toContain("extensions/fixture");
  expect(expectedByTransfer).toBe(size);
  expect(selectedByTransfer).toEqual(["settings.json", "models.json", "keybindings.json", "AGENTS.md"]);
  expect(expectedFiles).toEqual(metadata);
  expect(look).toEqual({});
  const consentFiles = f.journal.read("preview-1").find(row => row.action === "human-consent")?.result.files;
  expect(consentFiles).toEqual([{ path: "auth.json", size, mode: 0o600 }, ...metadata]);
  output = ""; errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release,
    "--yes", "--consent", "copilot-auth", "--operation-id", "preview-json", "--json"], { out(text) { output += text; }, err(text) { errors += text; } })).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ code: 0, reason: "installed", operationId: "preview-json-install", home: null, epoch: null, value: { hostingReady: true } });
  expect(output).not.toContain("selected-fixture"); expect(errors).not.toContain("selected-fixture");
});

it("omits settings from the preview and transfer when requested", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  writeFileSync(join(agent, "settings.json"), '{"theme":"fixture"}', { mode: 0o600 });
  writeFileSync(join(agent, "AGENTS.md"), "instructions", { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  let requested: readonly string[] = [];
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    requested = request.selected; await ports.confirm(request.peer.alias, request.confirmedProviders);
    return { code: 0, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: 0 } };
  });
  let output = "", errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--no-settings",
    "--yes", "--consent", "copilot-auth", "--operation-id", "no-settings"], { out(text) { output += text; }, err(text) { errors += text; } })).toBe(0);
  expect(requested).toEqual(["AGENTS.md"]);
  expect(output).not.toContain("Selected settings.json");
  expect(f.journal.read("no-settings").find(row => row.action === "human-consent")?.result.files)
    .toEqual([{ path: "auth.json", size: expect.any(Number), mode: 0o600 }, { path: "AGENTS.md", size: 12, mode: 0o600 }]);
  expect(errors).toBe("");
});

it("retains private-mode repair evidence in initial and completed CLI JSON", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  writeFileSync(join(agent, "settings.json"), "{}", { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: { async resolve(peer: unknown) { return peer; },
    async bootstrapProbe() { return { ...healthyInventory(), legacyPairs: "legacy-upgrade-ready" }; } } } as never);
  const privateModeRepairs = [{ path: "/home/fixture/.pi/agent/settings.json", uid: 1000, before: 0o664, after: 0o600 as const }];
  const install = vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    await ports.confirm(request.peer.alias, request.confirmedProviders); await ports.persistPeer(request.peer);
    const result = { code: 0 as const, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null,
      value: { hostingReady: true, permissionTightenings: 0, privateModeRepairs } };
    ports.journal.begin({ ...request.operation, args: { fixture: true } }); ports.journal.record(request.operation.id, "done", result as never);
    return result;
  });
  const args = ["roam", "provision", f.request.target, "--yes", "--consent", "copilot-auth", "--operation-id", "private-mode-json", "--json"];
  let output = ""; const io = { out(text: string) { output += text; }, err(_text: string) {} };
  expect(await main([...args.slice(0, -1), "--release", f.release, "--json"], io)).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ code: 0, value: { hostingReady: true, privateModeRepairs } });
  output = ""; expect(await main(args, io)).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ code: 0, value: { hostingReady: true, privateModeRepairs } });
  expect(install).toHaveBeenCalledTimes(1);
});

it("prunes the completed source snapshot and safely replays without repacking", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  writeFileSync(join(agent, "settings.json"), '{"theme":"dark"}', { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  const remoteFlag = vi.fn(), resolvePeer = vi.fn(async (peer: unknown) => peer);
  const transport = vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: { resolve: resolvePeer,
    async bootstrapProbe() { return { ...healthyInventory(), legacyPairs: "legacy-upgrade-ready" }; } }, executeProvision: remoteFlag } as never);
  const install = vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    await ports.confirm(request.peer.alias, request.confirmedProviders);
    await ports.persistPeer(request.peer);
    const outcome = { code: 0 as const, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: 0 } };
    ports.journal.begin({ ...request.operation, args: { fixture: true } });
    ports.journal.record(request.operation.id, "done", outcome as never);
    return outcome;
  });
  const args = ["roam", "provision", f.request.target, "--yes", "--consent", "copilot-auth", "--operation-id", "prune-done"];
  let output = "", errors = ""; const io = { out(text: string) { output += text; }, err(text: string) { errors += text; } };
  expect(await main([...args, "--release", f.release], io)).toBe(0);
  expect(f.journal.read("prune-done-install").at(-1)?.action).toBe("done");
  expect(existsSync(join(f.root, "roam", "provision-source", "prune-done"))).toBe(false);
  expect(output).toContain("Run spider roam enable locally on box-1.invalid");
  output = "";
  expect(await main(args, io)).toBe(0);
  expect(output).toContain("Run spider roam enable locally on box-1.invalid");
  expect(install).toHaveBeenCalledTimes(1); expect(transport).toHaveBeenCalledTimes(2);
  expect(resolvePeer).not.toHaveBeenCalled(); expect(remoteFlag).not.toHaveBeenCalled();
  expect(output).toContain("installed"); expect(errors).toBe("");
  const editedSettings = join(agent, "settings.new");
  writeFileSync(editedSettings, '{"theme":"light"}', { mode: 0o600 });
  renameSync(editedSettings, join(agent, "settings.json"));
  expect(await main(args, io)).toBe(0); expect(errors).toBe("");
  expect(install).toHaveBeenCalledTimes(1);
  expect(await main([...args, "--no-settings"], io)).toBe(1);
  expect(errors).toContain("provision-operation-arguments-changed");
  writeFileSync(f.release, "another-release"); errors = "";
  expect(await main([...args, "--release", f.release], io)).toBe(1);
  expect(errors).toContain("release-arguments-changed"); expect(install).toHaveBeenCalledTimes(1);
  const base = join(f.root, "roam", "provision-source"), unrelated = join(f.root, "unrelated");
  mkdirSync(join(unrelated, "prune-done"), { recursive: true, mode: 0o700 });
  writeFileSync(join(unrelated, "prune-done", "keep"), "unrelated", { mode: 0o600 });
  renameSync(base, `${base}-old`); symlinkSync(unrelated, base); errors = "";
  expect(await main(args, io)).toBe(1);
  expect(readFileSync(join(unrelated, "prune-done", "keep"), "utf8")).toBe("unrelated");
  expect(install).toHaveBeenCalledTimes(1);
});

it.each(["success", "failed"] as const)("replays a saved %s enrollment without probing a disabled hub", async releaseReply => {
  const f = enrollmentFixture(); f.remote.releaseReply = releaseReply;
  const first = await f.run();
  expect(first).toMatchObject({ code: releaseReply === "success" ? 0 : 1, operationId: "first-op" });
  const config = JSON.parse(readFileSync(f.configFile, "utf8"));
  writeFileSync(f.configFile, JSON.stringify({ ...config, enabled: false }));
  f.remote.connected = false;
  const before = f.journal.read("first-op"), actions = [...f.remote.actions];
  const probes = vi.mocked(coreClient.invokeCli).mock.calls.length;
  expect(await f.run({ ...f.request, yes: false, release: undefined, operationId: undefined })).toEqual(first);
  expect(f.journal.read("first-op")).toEqual(before);
  await expect(f.run({ ...f.request, enroll: { ...f.paths, node: "/home/demo/wrong-node" } }))
    .resolves.toMatchObject({ code: 1, reason: "provision-enrollment-conflict" });
  writeFileSync(f.release, "changed-release");
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "release-arguments-changed" });
  f.forget(f.reservations.get(f.remote.alias)!.machineId);
  await expect(f.run({ ...f.request, release: undefined })).resolves.toMatchObject({ code: 1, reason: "machine-revoked" });
  expect(vi.mocked(coreClient.invokeCli).mock.calls).toHaveLength(probes);
  expect(f.remote.actions).toEqual(actions);
});

it("replays fleet deploy guidance for an enrollment on a disabled hub", async () => {
  const f = enrollmentFixture(), alias = "release.fixture.invalid", remote = f.addTarget(alias, "remote-core");
  const request = { ...f.request, target: alias };
  remote.provisionError = { action: "release-observe", reply: { value: { state: "failed", reason: "release-differs" } } };
  expect(await f.run(request)).toMatchObject({ code: 1, reason: "release-differs" });
  const config = JSON.parse(readFileSync(f.configFile, "utf8"));
  writeFileSync(f.configFile, JSON.stringify({ ...config, enabled: false }));
  remote.connected = false; f.err.length = 0;
  expect(await f.run({ ...request, yes: false, release: undefined, operationId: undefined })).toMatchObject({ code: 1, reason: "release-differs" });
  expect(f.err.join("")).toMatch(/fleet deploy.*spider roam deploy/i);
});

it("does not start a new enrollment on a disabled hub", async () => {
  const f = enrollmentFixture(), config = JSON.parse(readFileSync(f.configFile, "utf8"));
  writeFileSync(f.configFile, JSON.stringify({ ...config, enabled: false }));
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "provision-enroll-requires-enabled-hub" });
  expect(f.reservations.get(f.remote.alias)).toBeNull();
  expect(vi.mocked(coreClient.invokeCli).mock.calls).toEqual([]);
});

it("a completed provisioning replay refuses newly observed pair state", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/bin/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  const inventory = { ...healthyInventory(), legacyPairs: "legacy-upgrade-blocked" };
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: { async bootstrapProbe() { return inventory; } } } as never);
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    await ports.confirm(request.peer.alias, request.confirmedProviders); await ports.persistPeer(request.peer);
    const outcome = { code: 0 as const, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null,
      value: { hostingReady: true, permissionTightenings: 0 } };
    ports.journal.begin({ ...request.operation, args: { fixture: true } }); ports.journal.record(request.operation.id, "done", outcome as never);
    return outcome;
  });
  const args = ["roam", "provision", f.request.target, "--yes", "--use-destination-auth", "--operation-id", "pair-replay"];
  let out = "", err = ""; const io = { out(text: string) { out += text; }, err(text: string) { err += text; } };
  expect(await main([...args, "--release", f.release], io)).toBe(0);
  out = ""; err = "";
  expect(await main([...args, "--json"], io)).toBe(1);
  expect(JSON.parse(out)).toMatchObject({ code: 1, reason: "legacy-pair-present" });
  expect(err).toContain("docs/guide/roaming-upgrade.md#retire-old-pair-connections-before-choosing-the-release");
  for (const [status, reason] of [
    ["legacy-upgrade-unverified-store-size-limit-256-mib", "legacy-pair-unverified-store-size-limit-256-mib"],
    ["legacy-upgrade-unverified-catalog-entry-limit-1024", "legacy-pair-unverified-catalog-entry-limit-1024"],
    ["legacy-upgrade-unverified-mapped-repository-unavailable", "legacy-pair-unverified-mapped-repository-unavailable"],
  ]) {
    inventory.legacyPairs = status; out = ""; err = "";
    expect(await main([...args, "--json"], io)).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ code: 1, reason });
    expect(err).toContain(reason);
    expect(err).toMatch(/no legacy pair was confirmed/i);
    expect(err).toMatch(/retry the upgrade/i);
    expect(err).not.toContain("docs/guide/roaming-upgrade.md");
  }
});

it.each(["core-pin-changed", "core-pin-in-use"])("explains how to replace a %s pin safely", async reason => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/bin/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  vi.spyOn(provisionModule, "provision").mockImplementation(async request => ({ code: 3, reason,
    operationId: request.operation.id, home: null, epoch: null, value: null,
    repairCommand: reason === "core-pin-changed" ? "spider roam provision box-1.invalid --replace-core-pin" : null }));
  let errors = "";
  const args = ["roam", "provision", f.request.target, "--yes", "--use-destination-auth", "--release", f.release];
  expect(await main(reason === "core-pin-in-use" ? [...args, "--replace-core-pin"] : args,
    { out() {}, err(text) { errors += text; } })).toBe(3);
  expect(errors).toMatch(/finish or undo.*move.*move homes off.*spider roam disable.*hub.*locally on.*box.*legacy.*old-release.*docs\/guide\/roaming-upgrade\.md#stop-an-owned-legacy-supervisor.*--replace-core-pin.*same authentication options.*spider roam enable locally on box-1\.invalid/is);
  expect(errors).toContain("spider roam upgrade box-1.invalid --replace-core-pin");
  expect(errors).not.toContain("spider roam provision");

  const upgrade = ["roam", "upgrade", ...args.slice(2), ...(reason === "core-pin-in-use" ? ["--replace-core-pin"] : []), "--json"];
  let output = "";
  expect(await main(upgrade, { out(text) { output += text; }, err() {} })).toBe(3);
  expect(JSON.parse(output)).toMatchObject({ code: 3, reason,
    repairCommand: reason === "core-pin-changed" ? "spider roam upgrade box-1.invalid --replace-core-pin" : null,
  });
});

it("directs an unreadable hub pin check to doctor", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/bin/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  vi.spyOn(provisionModule, "provision").mockImplementation(async request => ({ code: 3, reason: "core-pin-check-unavailable",
    operationId: request.operation.id, home: null, epoch: null, value: null, repairCommand: null }));
  let errors = "";
  expect(await main(["roam", "provision", f.request.target, "--yes", "--use-destination-auth", "--release", f.release, "--replace-core-pin"],
    { out() {}, err(text) { errors += text; } })).toBe(3);
  expect(errors).toMatch(/hub.*store.*spider roam doctor/is);
  expect(errors).not.toContain("core-pin-in-use");
});

it("retains the source snapshot while provisioning is pending", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  vi.spyOn(provisionModule, "provision").mockImplementation(async request => ({ code: 3, reason: "release-pending",
    operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: null }));
  let error = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--yes", "--consent", "copilot-auth", "--operation-id", "keep-pending"],
    { out() {}, err(text) { error += text; } })).toBe(3);
  expect(error).toContain("Installation is still finishing on box-1.invalid");
  expect(error).toContain("spider roam upgrade box-1.invalid --operation-id keep-pending");
  expect(error).toContain("same options");
  expect(readFileSync(join(f.root, "roam", "provision-source", "keep-pending", "release.tgz"))).toEqual(f.releaseBytes);
  let output = ""; error = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--yes", "--consent", "copilot-auth", "--operation-id", "keep-pending", "--json"],
    { out(text) { output += text; }, err(text) { error += text; } })).toBe(3);
  expect(JSON.parse(output)).toMatchObject({ code: 3, reason: "release-pending", operationId: "keep-pending-install",
    repairCommand: "spider roam upgrade box-1.invalid --operation-id keep-pending" });
  expect(error).toContain("still finishing on box-1.invalid");
});

it("names the missing adjacent npm path and how to retry", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/example/bin/node", pi: "/home/example/.local/bin/pi", cli: "/home/example/cli", core: "/home/example/hc", globalRoot: "/home/example/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  vi.spyOn(provisionModule, "provision").mockImplementation(async request => ({ code: 3, reason: "npm-not-found",
    operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: null }));
  let output = "", errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--yes", "--use-destination-auth", "--operation-id", "missing-npm", "--json"],
    { out(text) { output += text; }, err(text) { errors += text; } })).toBe(3);
  expect(JSON.parse(output)).toMatchObject({ code: 3, reason: "npm-not-found" });
  expect(errors).toContain("/home/example/bin/npm");
  expect(errors).toMatch(/install.*npm/i);
  expect(errors).toMatch(/new operation/i);
});

it("names the private npm diagnostic receipt after an installation failure", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/example/bin/node", pi: "/home/example/.local/bin/pi", cli: "/home/example/cli", core: "/home/example/hc", globalRoot: "/home/example/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  vi.spyOn(provisionModule, "provision").mockImplementation(async request => ({ code: 3, reason: "npm-install-failed",
    operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: null }));
  let output = "", errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--yes", "--use-destination-auth", "--operation-id", "npm-failed", "--json"],
    { out(text) { output += text; }, err(text) { errors += text; } })).toBe(3);
  expect(JSON.parse(output)).toMatchObject({ code: 3, reason: "npm-install-failed" });
  expect(errors).toContain("/home/example/.pi/agent/spider/roam/provision/npm-failed-install/release-receipt.json");
  expect(errors).toMatch(/structured/i);
  expect(errors).toMatch(/new operation/i);
});

it("reports shared-parent preview permissions before mutation through the CLI", async () => {
  const previous = process.umask(0o002);
  try {
    const f = fixture(), sourceAgent = join(f.root, "source-agent"), home = join(f.root, "remote-home");
    const socket = join(process.env.SPIDER_GLOBAL_ROOT!, "provision-cli.sock");
    const agent = join(home, ".pi", "agent"), globalRoot = join(agent, "spider"), extensions = join(agent, "extensions");
    mkdirSync(sourceAgent, { mode: 0o700 }); mkdirSync(join(globalRoot, "roam"), { recursive: true, mode: 0o700 });
    mkdirSync(extensions, { mode: 0o700 }); const sharedParent = join(home, ".pi"); chmodSync(sharedParent, 0o775);
    writeFileSync(join(agent, "auth.json"), "{}", { mode: 0o600 });
    writeFileSync(join(globalRoot, "roam", "machine.json"), JSON.stringify({ machineId: f.request.machineId }), { mode: 0o600 });
    const sha = createHash("sha256").update(readFileSync(f.release)).digest("hex");
    const release = join(home, ".local", "spider-releases", sha, "node_modules", "@guru-irl", "spider");
    mkdirSync(join(release, "scripts"), { recursive: true, mode: 0o700 });
    mkdirSync(join(release, "dist", "intercom"), { recursive: true, mode: 0o700 });
    mkdirSync(join(release, "dist", "roam"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, ".local", "bin"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".local", "bin", "pi"), `#!${process.execPath}\nconsole.log('1.2.0');\n`, { mode: 0o700 });
    writeFileSync(join(release, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "0.1.0" }), { mode: 0o600 });
    writeFileSync(join(release, "dist", "roam", "cli.mjs"), "fixture", { mode: 0o600 });
    writeFileSync(join(release, "dist", "roam", "supervisor.mjs"), "fixture", { mode: 0o600 });
    copyFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), join(release, "scripts", "intercom-switchover.mjs"));
    copyFileSync(join(process.cwd(), "scripts", "extension-shim.mjs"), join(release, "scripts", "extension-shim.mjs"));
    writeFileSync(join(release, "dist", "extension.js"), "export default () => {};", { mode: 0o600 });
    writeFileSync(join(release, "dist", "intercom", "broker.mjs"), "broker", { mode: 0o600 });
    writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
    writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
      peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/bin/node", pi: "/home/fixture/.local/bin/pi",
        cli: "/home/fixture/.local/lib/spider/dist/roam/cli.mjs", core: "/home/fixture/bin/hc", globalRoot: "/home/fixture/.pi/agent/spider" }],
      coreUnit: "fixture.service", limits: DEFAULT_LIMITS }), { mode: 0o600 });
    vi.stubEnv("PI_CODING_AGENT_DIR", sourceAgent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
    vi.stubEnv("HC_SOCKET", socket); vi.stubEnv("HC_SESSION", "fixture");
    vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/home/fixture/bin/hc" } } as never);
    vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
    vi.spyOn(coreClient, "invokeCli").mockImplementation(async (_binary, argv) => argv[0] === "server"
      ? { core: { id: "local-core" }, version: "0.1.16" }
      : { machines: [{ name: f.request.target, id: "remote-core" }] });
    const mutations: string[] = [];
    vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, options) => {
      if (argv.includes("cat")) return Buffer.from(JSON.stringify({ machineId: f.request.machineId }));
      if (argv.includes(BOOTSTRAP_AGENT_DIRECTORY_SCRIPT)) return Buffer.from(JSON.stringify({ version: 1, kind: "agent-directory", value: "default" }));
      if (argv.includes(BOOTSTRAP_SETTINGS_SCRIPT)) {
        const request = JSON.parse(options.stdin!.toString("utf8"));
        const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", BOOTSTRAP_SETTINGS_SCRIPT], {
          input: JSON.stringify({ ...request, home, agentDir: agent }), encoding: "utf8", env: { ...process.env, HOME: home, NODE_NO_WARNINGS: "1" }, timeout: 4000,
        });
        expect(child.status).toBe(0); expect(child.stderr).toBe("");
        const reply = JSON.parse(child.stdout) as { path?: string };
        if (reply.path) reply.path = reply.path.replace(home, "/home/fixture");
        return Buffer.from(JSON.stringify(reply));
      }
      if (argv.includes(BOOTSTRAP_SCRIPT)) return Buffer.from(JSON.stringify(inventoryEnvelope({ ...healthyInventory(),
        roaming: { rootExists: true, rootSafe: true, identityExists: true, machineId: f.request.machineId },
        spider: { installed: true, version: "0.1.0", nativeModuleReady: false }, core: { ...healthyInventory().core, unit: "fixture.service" } })));
      if (argv.includes(BOOTSTRAP_IDENTITY_SCRIPT)) return Buffer.from(JSON.stringify({ version: 1, kind: "identity", coreId: "remote-core", machineId: f.request.machineId }));
      expect(argv).toContain(getProvisionRemoteScript());
      const request = JSON.parse(options.stdin!.toString("utf8")) as Record<string, string>;
      mutations.push(request.action);
      if (request.action === "enrollment") return Buffer.from(JSON.stringify({ version: 1, kind: "provision", value: "enrolled" }));
      if (request.action === "clear-secrets") return Buffer.from(JSON.stringify({ version: 1, kind: "provision", value: true }));
      if (request.action === "release-observe") {
        const directory = join(globalRoot, "roam", "provision", request.operationId); mkdirSync(directory, { recursive: true, mode: 0o700 });
        const key = { directory, operationId: request.operationId, digest: releaseRequestDigest(request as unknown as ReleaseArguments) };
        const input = { ...key, owner: { pid: process.pid, bootId: "fixture", start: "1" } }, claim = beginRelease(input);
        if (claim.kind === "acquired") finishRelease(input, claim.token, { state: "finished", value: { pi: request.pi, cli: request.cli, supervisor: request.supervisor } });
        return Buffer.from(JSON.stringify({ version: 1, kind: "provision", value: inspectRelease(key, () => "absent") }));
      }
      expect(request.action).toBe("switchover");
      for (const key of ["home", "globalRoot", "agentDir", "npmPrefix", "node", "pi", "cli", "core", "supervisor"]) {
        if (typeof request[key] === "string") request[key] = request[key].replace(/^\/home\/fixture(?=\/|$)/, home);
      }
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", getProvisionRemoteScript()], {
        input: JSON.stringify(request), encoding: "utf8", env: { ...process.env, HOME: home, NODE_NO_WARNINGS: "1" }, timeout: 4000,
      });
      expect(child.status).toBe(0); expect(child.stderr).toBe("");
      const reply = JSON.parse(child.stdout) as { path?: string };
      if (reply.path) reply.path = reply.path.replace(home, "/home/fixture");
      return Buffer.from(JSON.stringify(reply));
    });
    const base = ["roam", "provision", f.request.target, "--release", f.release, "--yes", "--use-destination-auth"];
    const repair = "chmod go-w '/home/fixture/.pi'";
    let output = "", errors = "";
    const io = { out(text: string) { output += text; }, err(text: string) { errors += text; } };
    expect(await main([...base, "--operation-id", "permissions-text"], io)).toBe(1);
    expect(errors).toContain("destination-permissions-unsafe"); expect(errors).toContain(repair);
    expect(lstatSync(sharedParent).mode & 0o777).toBe(0o775);
    expect(lstatSync(extensions).mode & 0o777).toBe(0o700);
    expect(existsSync(join(extensions, "spider.ts"))).toBe(false);
    expect(existsSync(join(globalRoot, "roam", "provision", "permissions-text-install", "release-receipt.json"))).toBe(false);
    expect(mutations).toEqual([]);
    output = ""; errors = "";
    expect(await main([...base, "--operation-id", "permissions-json", "--json"], io)).toBe(1);
    expect(JSON.parse(output)).toMatchObject({ code: 1, reason: "destination-permissions-unsafe", repairCommand: repair });
    expect(errors).toContain(repair); expect(mutations).toEqual([]);
  } finally { process.umask(previous); }
}, 10_000);

it("selects only explicitly named skills and includes their supporting files", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  for (const name of ["selected/references", "other"]) mkdirSync(join(agent, "skills", name), { recursive: true, mode: 0o700 });
  writeFileSync(join(agent, "skills/selected/SKILL.md"), "private skill body", { mode: 0o600 });
  writeFileSync(join(agent, "skills/selected/references/guide.md"), "private supporting body", { mode: 0o600 });
  writeFileSync(join(agent, "skills/other/SKILL.md"), "unselected body", { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  let requested: readonly string[] = [], metadata: unknown;
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    requested = request.selected; metadata = request.expectedFiles; await ports.confirm(request.peer.alias, request.confirmedProviders);
    return { code: 0, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: 0 } };
  });
  let output = "", errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--skill", "selected",
    "--yes", "--consent", "copilot-auth", "--operation-id", "selected-skill"], { out(text) { output += text; }, err(text) { errors += text; } })).toBe(0);
  expect(requested).toEqual(["skills/selected"]);
  expect(metadata).toEqual([
    { path: "skills/selected/SKILL.md", size: Buffer.byteLength("private skill body"), mode: 0o600 },
    { path: "skills/selected/references/guide.md", size: Buffer.byteLength("private supporting body"), mode: 0o600 },
  ]);
  expect(output).toContain("/home/fixture/.pi/agent/skills/selected/references/guide.md");
  expect(output).not.toContain("skills/other"); expect(output).not.toContain("private skill body"); expect(output).not.toContain("private supporting body");
  expect(errors).toBe("");
});

it("requires a separate noninteractive provider consent for credential-bearing models", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { demo: { apiKey: "fixture-secret" } } }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  const remote = vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: {} } as never);
  let requested: readonly string[] = [];
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    requested = request.confirmedProviders;
    if (!await ports.confirm(request.peer.alias, request.confirmedProviders)) return { code: 1, reason: "consent-refused", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: null };
    return { code: 0, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: 0 } };
  });
  let output = "", errors = "";
  const args = ["roam", "provision", f.request.target, "--release", f.release, "--yes", "--consent", "copilot-auth", "--operation-id", "provider-consent"];
  expect(await main(args, { out(text) { output += text; }, err(text) { errors += text; } })).toBe(1);
  expect(errors).toContain("provision-provider-consent-required"); expect(remote).not.toHaveBeenCalled();
  errors = "";
  expect(await main([...args, "--consent-provider", "demo"], { out(text) { output += text; }, err(text) { errors += text; } })).toBe(0);
  expect(requested).toEqual(["demo", "github-copilot"]);
  expect(f.journal.read("provider-consent").find(row => row.action === "human-consent")?.result.providers).toEqual(["demo", "github-copilot"]);
  expect(output).not.toContain("fixture-secret"); expect(errors).toBe("");
});

it("names the auth file when its selected provider contains a credential command", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "api_key", key: "!private-command" } }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  const remote = vi.spyOn(transportModule, "createProvisionTransport").mockImplementation(() => { throw new Error("must not construct transport"); });
  let errors = "";
  expect(await main(["roam", "provision", f.request.target, "--yes", "--consent", "copilot-auth"], { out() {}, err(text) { errors += text; } })).toBe(1);
  expect(errors).toContain("unsupported-credential-command"); expect(errors).toContain("auth.json");
  expect(errors).not.toContain("private-command"); expect(remote).not.toHaveBeenCalled();
});

it.each(["path", "command"])("reports affected files for a %s refusal before transport", async kind => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  const foreign = ["", "Users", "example", "private"].join("/");
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { demo: kind === "path" ? { baseUrl: foreign } : { apiKey: "!private-command" } } }), { mode: 0o600 });
  if (kind === "path") writeFileSync(join(agent, "AGENTS.md"), foreign, { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  const remote = vi.spyOn(transportModule, "createProvisionTransport").mockImplementation(() => { throw new Error("must not construct transport"); });
  let errors = "";
  expect(await main(["roam", "provision", f.request.target, "--yes", "--consent", "copilot-auth"], { out() {}, err(text) { errors += text; } })).toBe(1);
  expect(errors).toContain(kind === "path" ? "unsupported-path" : "unsupported-credential-command");
  expect(errors).toContain("models.json");
  if (kind === "path") expect(errors).toContain("AGENTS.md");
  expect(errors).not.toContain(foreign); expect(errors).not.toContain("private-command"); expect(remote).not.toHaveBeenCalled();
});

it("rejects extra selected-file arguments before contacting a box", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture" } }), { mode: 0o600 });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { other: { apiKey: "fixture-secret" } } }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [{ machineId: f.request.machineId, alias: f.request.target, node: "/home/fixture/node", pi: "/home/fixture/.local/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/.pi/agent/spider" }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  const remote = vi.spyOn(transportModule, "createProvisionTransport").mockImplementation(() => { throw new Error("must not construct transport"); });
  let errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--select", "models.json", "--yes", "--consent", "copilot-auth"], { out() {}, err(text) { errors += text; } })).toBe(2);
  expect(errors).toContain("Invalid box operation arguments"); expect(errors).not.toContain("fixture-secret");
  expect(remote).not.toHaveBeenCalled();
});

it("pins the release hash across retry and refuses a symlink override", async () => {
  const f = fixture();
  const first = await pinProvisionRelease(f.release, 1024);
  await confirmProvision(f.journal, { ...f.request, releaseHash: first.sha256 }, { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 1, ask: async () => "" });
  writeFileSync(f.release, "release-two"); const second = await pinProvisionRelease(f.release, 1024);
  await expect(confirmProvision(f.journal, { ...f.request, releaseHash: second.sha256 }, { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 2, ask: async () => "" })).rejects.toThrow("different arguments");
  const link = join(f.root, "linked.tgz"); symlinkSync(f.release, link);
  await expect(pinProvisionRelease(link, 1024)).rejects.toThrow("release");
});

it.each([false, true])("closes the outer and child after successful provision (ordinary=%s)", async ordinary => {
  const f = enrollmentFixture(ordinary);
  const request = { ...f.request, operationId: "trial" };
  const result = await f.run(request);
  expect(result, f.err.join("")).toMatchObject({ code: 0, operationId: ordinary ? "trial-install" : "trial" });
  expect(f.journal.lookupOperation("trial")?.state).toBe("done");
  expect(f.journal.read("trial").at(-1)).toEqual({ action: "done", result: {
    code: 0, reason: result.reason, operationId: "trial", installOperationId: "trial-install",
    releaseHash: createHash("sha256").update(f.releaseBytes).digest("hex"), contextDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  } });
  expect(f.journal.lookupOperation("trial-install")?.state).toBe("done");
  expect(f.journal.read("trial-install").at(-1)).toMatchObject({ action: "done", result: {
    code: 0, operationId: "trial-install", value: { hostingReady: expect.any(Boolean) },
  } });
  expect(Object.keys(result)).not.toContain("disposition");
});

it.each([false, true])("closes a declined operation without letting a later yes restart it (ordinary=%s)", async ordinary => {
  const f = enrollmentFixture(ordinary), request = { ...f.request, operationId: "trial" };
  await expect(f.run(request, { tty: true, ask: async () => "no" })).resolves
    .toMatchObject({ code: 1, reason: "consent-refused" });
  expect(f.journal.lookupOperation("trial")?.state).toBe("done");
  expect(f.journal.read("trial").at(-1)?.result).toEqual({ code: 1, reason: "consent-refused",
    operationId: "trial", installOperationId: "trial-install" });
  expect(f.journal.lookupOperation("trial-install")?.state).toBe("done");
  const before = f.journal.read("trial"), ask = vi.fn(async () => "yes");
  expect(existsSync(join(f.root, "roam", "provision-source", "trial"))).toBe(false);
  await expect(f.run({ ...request, release: undefined }, { tty: true, ask })).resolves
    .toMatchObject({ code: 1, reason: "consent-refused" });
  expect(ask).not.toHaveBeenCalled();
  expect(f.remote.actions).toEqual([]);
  expect(f.journal.read("trial")).toEqual(before);
});

it.each([false, true])("prints a usable next step after declined provision (ordinary=%s)", async ordinary => {
  const f = enrollmentFixture(ordinary), request = { ...f.request, operationId: "trial" };
  const decline = { code: 1, reason: "consent-refused", repairCommand: null };
  const abandonCommand = `spider roam enroll ${request.target} --abandon`;
  const checkHint = (output: string) => {
    expect(output).toContain("without --operation-id");
    expect(output).not.toContain("--operation-id trial");
    if (ordinary) expect(output).not.toContain(abandonCommand);
    else expect(output).toContain(abandonCommand);
  };
  await expect(f.run(request, { tty: true, ask: async () => "no" })).resolves.toMatchObject(decline);
  checkHint(f.err.join(""));
  const old = f.journal.read("trial"), previousMessages = f.err.length;
  await expect(f.run({ ...request, release: undefined })).resolves.toMatchObject(decline);
  checkHint(f.err.slice(previousMessages).join(""));
  expect(f.remote.actions).toEqual([]);
  const saved = ordinary ? null : f.reservations.get(f.request.target);
  if (!ordinary) {
    expect(saved).toMatchObject({ alias: request.target, operationId: "trial" });
    await expect(f.abandon()).resolves.toBe(0);
    expect(f.reservations.get(f.request.target)).toBeNull();
  }
  const next = await f.run({ ...request, operationId: undefined });
  expect(next, f.err.join("")).toMatchObject({ code: 0, operationId: expect.any(String) });
  expect(next.operationId).not.toBe(ordinary ? "trial-install" : "trial");
  expect(f.journal.read("trial")).toEqual(old);
  expect(f.remote.installs).toBe(1);
  if (!ordinary) {
    expect(next.value).toMatchObject({ installedCli: f.installedCli });
    expect(readLocalIdentity(f.root).peers).toMatchObject([{ alias: request.target, machineId: f.remote.claimed }]);
    expect(f.remote.claimed).not.toBe(saved?.machineId);
    expect(f.remote.enabled).toBe(false);
  }
});

it("finishes a known preflight refusal without creating a child operation", async () => {
  const f = enrollmentFixture(), request = { ...f.request, operationId: "trial" };
  f.remote.legacyPairs = "legacy-upgrade-blocked";
  await expect(f.run(request)).resolves.toMatchObject({ code: 1, reason: "legacy-pair-present" });
  expect(f.journal.lookupOperation("trial")?.state).toBe("done");
  expect(f.journal.lookupOperation("trial-install")).toBeNull();
  expect(f.remote.actions).toEqual([]);
});

it("closes both provision rows only after a validated failed release receipt", async () => {
  const f = enrollmentFixture(), request = { ...f.request, operationId: "trial" };
  f.remote.releaseReply = "failed";
  await expect(f.run(request)).resolves.toMatchObject({ code: 1, reason: "npm-install-failed", operationId: "trial" });
  expect(f.journal.read("trial").at(-1)?.result).toEqual({ code: 1, reason: "npm-install-failed",
    operationId: "trial", installOperationId: "trial-install" });
  expect(f.journal.lookupOperation("trial")?.state).toBe("done");
  const child = f.journal.read("trial-install");
  expect(child.at(-1)).toMatchObject({ action: "done", result: { code: 1, reason: "npm-install-failed", operationId: "trial-install" } });
  expect(f.remote.claimed).not.toBeNull();
  expect(readLocalIdentity(f.root).peers).toEqual([]);
  expect(f.remote.actions).not.toContain("roaming-enabled");
  expect(existsSync(join(f.root, "roam", "provision-source", "trial"))).toBe(false);
  const calls = [...f.remote.actions];
  await expect(f.run({ ...request, release: undefined })).resolves.toMatchObject({ code: 1, reason: "npm-install-failed" });
  expect(f.remote.actions).toEqual(calls);
  expect(f.journal.read("trial-install")).toEqual(child);
});

it("guides a terminal enrollment failure through abandon to enrollment with fresh roots", async () => {
  const f = enrollmentFixture();
  f.remote.releaseReply = "failed";
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "npm-install-failed", operationId: "first-op" });
  const initialHint = f.err.splice(0).join("");
  const claimed = f.remote.claimed;
  expect(claimed).not.toBeNull();
  const actions = [...f.remote.actions];
  await expect(f.run({ ...f.request, release: undefined })).resolves
    .toMatchObject({ code: 1, reason: "npm-install-failed", operationId: "first-op" });
  const replayHint = f.err.splice(0).join("");

  await expect(f.abandon()).resolves.toBe(0);
  expect(f.reservations.get(f.remote.alias)).toBeNull();
  await expect(f.run({ ...f.request, operationId: "old-roots" })).resolves
    .toMatchObject({ code: 1, reason: "machine-mismatch", operationId: "old-roots" });
  const oldRootsHint = f.err.splice(0).join("");
  expect(f.remote.actions).toEqual(actions);
  await expect(f.abandon()).resolves.toBe(0);

  const fresh = f.addTarget(f.remote.alias, f.remote.coreId, { ...f.paths, globalRoot: "/home/demo/new-spider",
    npmPrefix: "/home/demo/new-runtime", agentDir: "/home/demo/new-agent" });
  expect((await f.enroll(fresh, "fresh-roots")).envelope)
    .toMatchObject({ code: 0, operationId: "fresh-roots", value: { installedCli: fresh.installedCli } });
  expect(fresh.claimed).not.toBe(claimed);
  expect(readLocalIdentity(f.root).peers).toMatchObject([{ alias: fresh.alias, machineId: fresh.claimed, globalRoot: fresh.paths.globalRoot }]);
  for (const hint of [initialHint, replayHint, oldRootsHint]) {
    expect(hint).toContain(`spider roam enroll ${f.remote.alias} --abandon`);
    expect(hint).toContain("fresh paths for --box-root, --npm-prefix, and --agent-dir");
  }
  expect(initialHint).not.toContain("Fix the installation error, then retry with a new operation ID.");
});

it("keeps ordinary provision pending when its install lock is busy", async () => {
  const f = enrollmentFixture(true), request = { ...f.request, operationId: "trial" };
  const lock = registry.withProcessLock;
  vi.spyOn(registry, "withProcessLock").mockImplementation(async (directory, key, work, options) => {
    if (key === `provision:${f.peer.machineId}`) throw Object.assign(new Error("fixture busy"), { code: "lock-timeout" });
    return lock(directory, key, work, options);
  });
  await expect(f.run(request)).resolves.toMatchObject({ code: 3, reason: "provision-lock-unavailable" });
  expect(f.journal.lookupOperation("trial")?.state).toBe("pending");
  expect(f.journal.lookupOperation("trial-install")).toBeNull();
  expect(f.remote.actions).toEqual([]);
});

it("keeps ordinary provision pending if an identity claim reply is lost", async () => {
  const f = enrollmentFixture(true), request = { ...f.request, operationId: "trial" };
  f.remote.loseClaim = true;
  await expect(f.run(request)).resolves.toMatchObject({ code: 3, reason: "cli-timeout", operationId: "trial-install" });
  expect(f.remote.actions).toEqual(["claim"]);
  expect(f.journal.lookupOperation("trial")?.state).toBe("pending");
  expect(f.journal.lookupOperation("trial-install")?.state).toBe("pending");
});

it("leaves a lost installer reply pending and does not finish it for changed arguments", async () => {
  const f = enrollmentFixture(true), request = { ...f.request, operationId: "trial" };
  f.remote.releaseReply = "lost";
  await expect(f.run(request)).resolves.toMatchObject({ code: 3, reason: "cli-timeout", operationId: "trial-install" });
  const outer = f.journal.read("trial"), child = f.journal.read("trial-install"), calls = [...f.remote.actions];
  expect(f.journal.lookupOperation("trial")?.state).toBe("pending");
  expect(f.journal.lookupOperation("trial-install")?.state).toBe("pending");
  const staged = join(f.root, "roam", "provision-source", "trial", "release.tgz");
  expect(readFileSync(staged)).toEqual(f.releaseBytes);
  writeFileSync(f.release, "another-release");
  await expect(f.run(request)).resolves.toMatchObject({ code: 1, reason: "release-arguments-changed" });
  expect(f.journal.read("trial")).toEqual(outer);
  expect(f.journal.read("trial-install")).toEqual(child);
  expect(f.remote.actions).toEqual(calls);
  expect(readFileSync(staged)).toEqual(f.releaseBytes);
  f.remote.releaseReply = "success";
  await expect(f.run({ ...request, release: undefined })).resolves.toMatchObject({ code: 0, operationId: "trial-install" });
  expect(f.journal.lookupOperation("trial")?.state).toBe("done");
  expect(f.journal.lookupOperation("trial-install")?.state).toBe("done");
  expect(f.remote.installs).toBe(1);
});

it("enrollment consent refusal never claims or installs", async () => {
  const f = enrollmentFixture();
  const prompts: string[] = [];
  await expect(f.run(f.request, { tty: true, async ask(text) { prompts.push(text); return "no"; } }))
    .resolves.toMatchObject({ code: 1, reason: "consent-refused", operationId: "first-op" });
  expect(prompts[0]).toMatch(/enable.*separate|enable.*locally/i);
  expect(f.remote.actions).toEqual([]);
  expect(readLocalIdentity(f.root).peers).toEqual([]);
  expect(f.reservations.get(f.request.target)).toMatchObject({ alias: "build-box", operationId: "first-op" });
});

it.each(["lost receipt", "wrong receipt", "late conflicting route", "failed route write", "failed config write"] as const)(
  "reconciles enrollment after a %s without another install or participation write", async failure => {
  const f = enrollmentFixture();
  const other = { ...f.peer, machineId: "00000000-0000-4000-8000-000000000003" };
  let conflict: Buffer | undefined;
  if (failure === "lost receipt") f.remote.loseSetup = true;
  if (failure === "wrong receipt") f.remote.invalidSetup = true;
  if (failure === "late conflicting route") f.remote.afterSetup = () => {
    f.writeRoutes({ version: 1, sendTo: [other], acceptFrom: [] });
    conflict = readFileSync(f.routeFile);
  };
  const write = registry.writePrivateJson;
  const writer = vi.spyOn(registry, "writePrivateJson").mockImplementation(async (file, ...args) => {
    if (failure === "failed route write" && file === f.routeFile || failure === "failed config write" && file === f.configFile)
      throw new Error("fixture write failed");
    return write(file, ...args);
  });
  const before = readFileSync(f.routeFile);
  await expect(f.run()).resolves.toMatchObject({ code: 3, operationId: "first-op", repairCommand: null });
  writer.mockRestore();
  const halfPublished = readLocalIdentity(f.root);
  expect(halfPublished.peers).toEqual([]);
  if (failure === "failed config write") {
    expect(JSON.parse(readFileSync(f.routeFile, "utf8")).sendTo).toEqual([{ ...f.peer, machineId: f.remote.claimed }]);
    expect(readV0Routes(f.root, halfPublished).sendTo).toEqual([]);
  } else {
    expect(readFileSync(f.routeFile)).toEqual(conflict ?? before);
    expect(readV0Routes(f.root, halfPublished).sendTo).toEqual([]);
  }
  expect(f.remote.actions).toContain("box-setup");
  const reserved = f.reservations.get(f.request.target);
  expect(reserved?.machineId).toBe(f.remote.claimed);
  expect(f.remote.installs).toBe(1);
  expect(f.err.join("")).not.toContain("private remote diagnostics");
  f.remote.loseSetup = false;
  f.remote.invalidSetup = false;
  if (failure === "late conflicting route") { f.remote.afterSetup = () => {}; f.writeRoutes(); }
  const result = await f.run({ ...f.request, operationId: undefined, release: undefined });
  expect(result).toMatchObject({ code: 0, operationId: "first-op", value: { installedCli: f.installedCli } });
  const config = readLocalIdentity(f.root);
  expect(config).toMatchObject({ enabled: true, peers: [{ ...f.peer, machineId: reserved!.machineId }] });
  expect(readV0Routes(f.root, config)).toMatchObject({ version: 1, sendTo: config.peers, acceptFrom: [] });
  const snapshot = [...f.remote.actions];
  expect(f.remote.enabled).toBe(false);
  expect(snapshot).not.toContain("roaming-enabled"); expect(snapshot).not.toContain("pair-unit-repair");
  f.remote.enabled = true; // An explicit local enable after successful install.
  const replay = await f.run({ ...f.request, operationId: undefined, release: undefined });
  expect(replay).toEqual(result);
  expect(f.remote.enabled).toBe(true);
  expect(f.remote.actions).toEqual(snapshot);
  expect(f.remote.installs).toBe(1);
  await expect(f.run({ ...f.request, enroll: { ...f.paths, node: "/home/demo/another-node" } })).resolves.toMatchObject({ code: 1 });
  f.writeRoutes();
  await expect(f.run()).resolves.toMatchObject({ code: 3, reason: "provision-peer-publication-unconfirmed" });
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([]);
  f.forget(reserved!.machineId);
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "machine-revoked" });
  expect(f.remote.actions).toEqual(snapshot);
});

it("abandons only the named unconsented reservation while another alias can enroll", async () => {
  const f = enrollmentFixture(), wrongPaths = { ...f.paths, node: "/home/demo/wrong-node" };
  await expect(f.run({ ...f.request, enroll: wrongPaths }, { tty: true, async ask() { return "no"; } }))
    .resolves.toMatchObject({ code: 1, reason: "consent-refused" });
  const original = JSON.stringify(f.reservations.get(f.request.target));
  expect(JSON.parse(original)).toMatchObject({ paths: wrongPaths });
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "provision-enrollment-conflict" });
  expect(f.err.join("")).toContain("Reserved box: build-box");
  expect(f.err.join("")).toContain("/home/demo/wrong-node");
  expect(f.err.join("")).toContain("Box identity claim: not started");
  await expect(f.abandon("other-box")).resolves.toBe(1);
  const other = f.addTarget("other-box", "other-core");
  expect((await f.enroll(other, "other-op")).envelope).toMatchObject({ code: 0, operationId: "other-op" });
  expect(JSON.stringify(f.reservations.get(f.request.target))).toBe(original);
  await expect(f.abandon()).resolves.toBe(0);
  expect(f.reservations.get(f.request.target)).toBeNull();
  expect(f.remote.actions).toEqual([]);
  await expect(f.run({ ...f.request, operationId: "corrected-op" })).resolves.toMatchObject({ code: 0 });
  expect(readLocalIdentity(f.root).peers.map(p => p.alias)).toEqual([other.alias, f.request.target]);
});

it("closes both journal rows and clears staging when abandon wins at the consent prompt", async () => {
  const f = enrollmentFixture(), ids = ["first-op", "first-op-install"], staged = join(f.root, "roam", "provision-source", "first-op");
  let afterAbandon: unknown;
  const result = await f.run(f.request, { tty: true, async ask() {
    expect(ids.map(id => f.journal.lookupOperation(id)?.state)).toEqual(["pending", "pending"]);
    expect(existsSync(join(staged, "release.tgz"))).toBe(true);
    expect(existsSync(join(staged, "look.json"))).toBe(true);
    expect(await f.abandon()).toBe(0);
    afterAbandon = { states: ids.map(id => f.journal.lookupOperation(id)?.state), staged: existsSync(staged) };
    return "yes";
  } });
  expect(afterAbandon).toEqual({ states: ["done", "done"], staged: false });
  expect(result).toMatchObject({ code: 1, reason: "provision-enrollment-conflict" });
  expect(f.reservations.get(f.request.target)).toBeNull();
  expect(f.remote.actions).toEqual([]);
  expect(existsSync(f.reservationFile)).toBe(false);
  expect(existsSync(staged)).toBe(false);
  for (const id of ids) {
    expect(f.journal.read(id)).toEqual([
      ...(id === ids[0] ? [{ action: "provision-look-pinned", result: { digest: expect.stringMatching(/^[a-f0-9]{64}$/), noSettings: false } }] : []),
      { action: "done", result: expect.objectContaining({ code: 1, reason: "provision-reservation-abandoned", operationId: id }) },
    ]);
  }
});

it.each([
  ["outer", BOOTSTRAP_HOME_SCRIPT], ["install", BOOTSTRAP_SCRIPT], ["install with removed staging", BOOTSTRAP_AGENT_DIRECTORY_SCRIPT],
] as const)("does not begin the %s row after abandon wins an earlier observation", async (row, probe) => {
    const f = enrollmentFixture(), invoke = vi.mocked(bytesClient.invokeBytes).getMockImplementation()!;
    let abandoned = false;
    vi.mocked(bytesClient.invokeBytes).mockImplementation(async (...args) => {
      if (!abandoned && args[1].includes(probe)) {
        expect(await f.abandon()).toBe(0);
        abandoned = true;
      }
      return invoke(...args);
    });
    const result = await f.run();
    expect(abandoned).toBe(true);
    expect(f.journal.lookupOperation("first-op-install")).toBeNull();
    if (row === "outer") expect(f.journal.lookupOperation("first-op")).toBeNull();
    else expect(f.journal.lookupOperation("first-op")?.state).toBe("done");
    expect(result).toMatchObject({ code: 1, reason: "provision-enrollment-conflict" });
    expect(existsSync(join(f.root, "roam", "provision-source", "first-op"))).toBe(false);
    expect(f.remote.actions).toEqual([]);
  });

it("refuses to abandon a claimed reservation even before the peer is published", async () => {
  const f = enrollmentFixture();
  f.remote.loseSetup = true;
  await expect(f.run()).resolves.toMatchObject({ code: 3 });
  expect(f.remote.claimed).not.toBeNull();
  expect(readLocalIdentity(f.root).peers).toEqual([]);
  const before = f.reservations.get(f.request.target);
  expect(before?.machineId).toBe(f.remote.claimed);
  await expect(f.abandon()).resolves.toBe(1);
  expect(f.reservations.get(f.request.target)).toEqual(before);
  expect(f.err.join("")).toContain("Box identity claim: confirmed");
  expect(f.err.join("")).toMatch(/remove the claimed roaming root on the box/i);
  expect(f.err.join("")).not.toContain(f.remote.claimed);
});

it("refuses a changed enrollment core without advising an impossible retry", async () => {
  const f = enrollmentFixture();
  await expect(f.run(f.request, { tty: true, async ask() { f.remote.coreId = "replacement-core"; return "yes"; } }))
    .resolves.toMatchObject({ code: 1, reason: "provision-core-changed", operationId: "first-op" });
  const saved = f.reservations.get(f.request.target);
  expect(saved?.core.remote).toBe("remote-core");
  expect(f.remote.actions).toEqual([]);
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "provision-core-changed", operationId: "first-op" });
  expect(f.err.join("")).toContain("Reserved box: build-box");
  expect(f.err.join("")).toContain("Box identity claim: unconfirmed");
  expect(f.err.join("")).not.toContain("Repeat spider roam enroll");
  await expect(f.abandon()).resolves.toBe(1);
  expect(f.reservations.get(f.request.target)).toEqual(saved);
});

it("imports a config-first interrupted legacy install and checks setup again before restoring its route", async () => {
  const f = enrollmentFixture();
  const write = registry.writePrivateJson;
  const writer = vi.spyOn(registry, "writePrivateJson").mockImplementation(async (file, ...args) => {
    if (file === f.routeFile) throw new Error("fixture old writer interrupted");
    return write(file, ...args);
  });
  await expect(f.run()).resolves.toMatchObject({ code: 3 });
  writer.mockRestore();
  const saved = f.reservations.get(f.request.target);
  expect(saved?.machineId).toBe(f.remote.claimed);
  f.writeLegacy(saved!);
  f.writePeers([{ ...f.peer, machineId: saved!.machineId }]);
  // Model the old writer's durable prefix. It had consent, a claim, and
  // the config write, but neither a publication intent nor SQLite reservation.
  const db = openDb(join(f.root, "roam", "journal.db"));
  try {
    db.prepare("DELETE FROM roam_operation_actions WHERE operation_id='first-op' AND action='peer-publish-intent'").run();
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='roam_peer_reservations'").get()) {
      db.exec("DELETE FROM roam_peer_reservations; DELETE FROM roam_peer_reservation_import; DELETE FROM roam_provision_attempts");
    }
  } finally { db.close(); }
  const legacyBytes = readFileSync(f.reservationFile), oldConfig = readFileSync(f.configFile);
  expect(f.journal.lookupOperation("first-op")?.state).toBe("pending");
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([]);
  f.remote.invalidSetup = true;
  await expect(f.run({ ...f.request, operationId: undefined, release: undefined })).resolves.toMatchObject({ code: 3 });
  expect(f.reservations.get(f.request.target)).toEqual(saved);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([]);
  expect(f.journal.lookupOperation("first-op")?.state).toBe("pending");
  f.remote.invalidSetup = false;
  await expect(f.run({ ...f.request, operationId: undefined, release: undefined })).resolves.toMatchObject({ code: 0, operationId: "first-op" });
  expect(readFileSync(f.reservationFile)).toEqual(legacyBytes);
  expect(readFileSync(f.configFile)).toEqual(oldConfig);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual(readLocalIdentity(f.root).peers);
  expect(f.remote.installs).toBe(1);
  expect(f.remote.actions.filter(action => action === "box-setup")).toHaveLength(3);
  expect(f.remote.enabled).toBe(false);
});

it("refuses an enrollment replay when old pair state appears on the box", async () => {
  const f = enrollmentFixture();
  const db = openDb(join(f.root, "roam", "journal.db"));
  try {
    db.exec(`CREATE TRIGGER stop_outer_finish BEFORE INSERT ON roam_operation_actions
      WHEN NEW.operation_id = 'first-op' AND NEW.action = 'done' BEGIN
        SELECT RAISE(ABORT, 'fixture stop during completion');
      END`);
    await expect(f.run()).resolves.toMatchObject({ code: 3 });
    db.exec("DROP TRIGGER stop_outer_finish");
  } finally { db.close(); }
  // The install finished without a completion record, so the next run is a first-box replay.
  expect(f.journal.read("first-op-install").some(row => row.action === "done")).toBe(true);
  expect(f.journal.read("first-op").some(row => row.action === "provision-completed")).toBe(false);
  f.remote.legacyPairs = "legacy-upgrade-blocked";
  const before = f.remote.actions.length;
  await expect(f.run({ ...f.request, operationId: undefined, release: undefined }))
    .resolves.toMatchObject({ code: 1, reason: "legacy-pair-present" });
  expect(f.journal.read("first-op").some(row => row.action === "provision-completed")).toBe(false);
  expect(f.journal.lookupOperation("first-op")?.state).toBe("pending");
  expect(f.remote.installs).toBe(1);
  expect(f.remote.actions.slice(before)).not.toContain("box-setup");
  expect(f.remote.actions.slice(before)).not.toContain("roaming-enabled");
  expect(f.remote.enabled).toBe(false);
});

it("keeps enrollment pending when it cannot verify the core", async () => {
  const f = enrollmentFixture();
  await expect(f.run(f.request, { tty: true, async ask() { f.remote.connected = false; return "yes"; } }))
    .resolves.toMatchObject({ code: 3, reason: "provision-core-unverified" });
  expect(f.reservations.get(f.request.target)).toMatchObject({ operationId: "first-op" });
  expect(existsSync(f.reservationFile)).toBe(false);
  expect(f.remote.actions).toEqual([]);
  expect(f.err.join("")).toContain("Repeat spider roam enroll build-box with the original options and --operation-id first-op.");
});

it("does not claim an ordinary peer forgotten while the user is deciding", async () => {
  const f = enrollmentFixture(true);
  await expect(f.run(f.request, { tty: true, async ask() {
    f.forget(f.peer.machineId);
    return "yes";
  } })).resolves.toMatchObject({ code: 1, reason: "machine-revoked" });
  expect(f.remote.actions).toEqual([]);
  expect(f.journal.read("first-op").map(row => row.action)).not.toContain("human-consent");
  expect(f.journal.lookupOperation("first-op")?.state).toBe("pending");
  expect(readLocalIdentity(f.root).peers).toEqual([f.peer]);
});

it("doctor names an enrolled alias whose direct route was withheld after a config edit", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  await withProvisionConfiguration(f.root, () => f.reservations.importLegacy());
  f.writePeers([{ ...f.peer, coreUnit: "changed-core.service" }]);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([]);
  const report = await runLocalDoctor({ root: f.root, hubLaunchd: { plistDir: join(f.root, "launchd") },
    hubService: async () => ({ running: true, socketAvailable: true, lastExitCode: 0 }) });
  expect(report.diagnostics).toContainEqual(expect.objectContaining({ severity: "warning", reason: `managed-route-withheld:${f.peer.alias}` }));
});

it("ordinary upgrade repairs an enrolled route with explicit node and core unit choices", async () => {
  const f = enrollmentFixture(true), saved = f.seedLegacyPeer();
  await withProvisionConfiguration(f.root, () => f.reservations.importLegacy());
  const updated = { ...f.peer, node: "/home/demo/new-bin/node", coreUnit: "changed-core.service" };
  f.writePeers([{ ...f.peer, node: "/home/demo/edited-bin/node", coreUnit: "edited-core.service" }]);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([]);
  f.addTarget(saved.alias, saved.core.remote, { ...f.paths, node: updated.node, coreUnit: updated.coreUnit }, saved.machineId);
  const request = { ...f.request, node: updated.node, coreUnit: updated.coreUnit };
  const result = await f.run(request);
  expect(result, f.err.join("")).toMatchObject({ code: 0, operationId: "first-op-install" });
  const config = readLocalIdentity(f.root);
  expect(config.peers).toEqual([updated]);
  expect(readV0Routes(f.root, config).sendTo).toEqual([updated]);
  expect(JSON.parse(readFileSync(f.routeFile, "utf8")).sendTo).toEqual([updated]);
  expect(f.reservations.get(f.peer.alias)).toEqual(saved);
});

it.each([
  ["--node", "node", "/home/demo/new-bin/node"],
  ["--core-unit", "coreUnit", "new-core.service"],
] as const)("ordinary upgrade accepts %s through argv and repairs the route", async (flag, field, value) => {
  const f = enrollmentFixture(true), saved = f.seedLegacyPeer();
  await withProvisionConfiguration(f.root, () => f.reservations.importLegacy());
  const updated = { ...f.peer, [field]: value };
  f.addTarget(saved.alias, saved.core.remote, { ...f.paths, [field]: value }, saved.machineId);
  let output = "", errors = "";
  const code = await main(["roam", "provision", saved.alias, flag, value, "--yes", "--use-destination-auth",
    "--release", f.release, "--operation-id", "argv-upgrade", "--json"],
    { out: text => output += text, err: text => errors += text });
  expect(code, errors).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ code: 0, reason: "installed" });
  const config = readLocalIdentity(f.root);
  expect(config.peers).toEqual([updated]);
  expect(readV0Routes(f.root, config).sendTo).toEqual([updated]);
  expect(f.reservations.get(saved.alias)).toEqual(saved);
});

it.each([["--node", "/home/demo/bin/node"], ["--core-unit", "herdr-core.service"]] as const)(
  "refuses %s on an abandon request", async (flag, value) => {
    const f = enrollmentFixture(), saved = f.seedLegacyPeer();
    const before = [f.configFile, f.routeFile, f.reservationFile].map(file => readFileSync(file));
    let output = "";
    const code = await main(["roam", "provision", saved.alias, "--enroll", "--abandon", flag, value, "--json"],
      { out: text => output += text, err() {} });
    expect(code).toBe(2);
    expect(JSON.parse(output)).toMatchObject({ code: 2, reason: "invalid-arguments" });
    expect([f.configFile, f.routeFile, f.reservationFile].map(file => readFileSync(file))).toEqual(before);
  });

it("names the unconfirmed fields when an ordinary upgrade cannot repair a reserved route", async () => {
  const f = enrollmentFixture(true);
  f.seedLegacyPeer();
  await withProvisionConfiguration(f.root, () => f.reservations.importLegacy());
  f.writePeers([{ ...f.peer, coreUnit: "changed-core.service", globalRoot: "/home/demo/another-root" }]);
  const before = [f.configFile, f.routeFile].map(file => readFileSync(file));
  const request = { ...f.request, coreUnit: "changed-core.service" };
  await expect(f.run(request)).resolves.toMatchObject({ code: 1, reason: "provision-peer-state-conflict" });
  expect(f.err.join("")).toContain("globalRoot");
  expect([f.configFile, f.routeFile].map(file => readFileSync(file))).toEqual(before);
  expect(f.remote.actions).toEqual([]);
});

it.each([["npm-not-found", "--node <path>"], ["peer-core-unit-required", "--core-unit <unit>"]] as const)(
  "points an enrolled peer with %s to the ordinary upgrade flag instead of a config edit", async (reason, flag) => {
    const f = enrollmentFixture(true);
    f.seedLegacyPeer();
    vi.spyOn(provisionModule, "provision").mockResolvedValue({ code: 1, reason,
      operationId: "first-op-install", home: null, epoch: null, repairCommand: null, value: null });
    await expect(f.run()).resolves.toMatchObject({ code: 1, reason });
    expect(f.err.join("")).toContain(`spider roam upgrade ${f.peer.alias} ${flag}`);
    expect(f.err.join("")).not.toContain("peer entry in the hub roaming config");
  });

it("ordinary provision writes participation without pair repair", async () => {
  const f = enrollmentFixture(true);
  const result = await f.run();
  expect(result, f.err.join("")).toMatchObject({ code: 0 });
  expect(f.remote.actions).not.toContain("pair-unit-repair");
  expect(f.remote.actions).toContain("roaming-enabled");
  expect(f.remote.actions).not.toContain("box-setup");
});

it("enrolls three independent aliases in parallel beside the imported box and replays one by name", async () => {
  const f = enrollmentFixture(), legacy = f.seedLegacyPeer();
  const oldBytes = readFileSync(f.reservationFile), configuredA = readLocalIdentity(f.root).peers[0];
  const routeA = readV0Routes(f.root, readLocalIdentity(f.root)).sendTo[0];
  const remotes = ["box-b", "box-c", "box-d"].map(alias => f.addTarget(alias, `core-${alias}`));
  let setupRequests = 0, releaseSetup!: () => void;
  const allAtSetup = new Promise<void>(resolve => { releaseSetup = resolve; });
  for (const remote of remotes) remote.afterSetup = async () => {
    if (++setupRequests === remotes.length) releaseSetup();
    await allAtSetup;
  };
  const results = await Promise.all(remotes.map(remote => f.enroll(remote, `enroll-${remote.alias}`)));
  for (const [i, remote] of remotes.entries()) {
    expect(results[i].code, results[i].errors).toBe(0);
    expect(results[i].envelope).toMatchObject({ operationId: `enroll-${remote.alias}`, value: { installedCli: remote.installedCli } });
    expect(remote.actions.filter(action => action === "box-setup")).toEqual(["box-setup"]);
    expect(remote.actions).not.toContain("roaming-enabled");
    expect(remote.enabled).toBe(false);
    expect(f.reservations.get(remote.alias)).toMatchObject({ machineId: remote.claimed, core: { remote: remote.coreId } });
  }
  const config = readLocalIdentity(f.root), byAlias = (a: { alias: string }, b: { alias: string }) => a.alias.localeCompare(b.alias);
  expect(new Set(config.peers.map(peer => peer.machineId)).size).toBe(4);
  expect(config.peers[0]).toEqual(configuredA);
  expect(readV0Routes(f.root, config).sendTo[0]).toEqual(routeA);
  expect([...readV0Routes(f.root, config).sendTo].sort(byAlias)).toEqual([...config.peers].sort(byAlias));
  expect(f.reservations.get(legacy.alias)).toEqual(legacy);
  expect(readFileSync(f.reservationFile)).toEqual(oldBytes);
  const b = remotes[0], savedB = f.reservations.get(b.alias)!;
  const actions = [...b.actions], before = [readFileSync(f.configFile), readFileSync(f.routeFile)];
  expect((await f.enroll(b)).envelope).toEqual(results[0].envelope);
  expect(b.actions).toEqual(actions);
  expect(b.installs).toBe(1);
  const d = f.addTarget("unused-box", "unused-core");
  expect((await f.enroll(d, "enroll-box-b-install")).envelope).toMatchObject({ code: 1, reason: "provision-operation-arguments-changed" });
  expect(d.actions).toEqual([]);
  expect(existsSync(join(f.root, "roam", "provision-source", "enroll-box-b-install"))).toBe(false);
  expect(f.reservations.get(d.alias)).toBeNull();
  b.connected = false;
  expect((await f.enroll(b)).envelope).toMatchObject({ code: 3, reason: "provision-core-unverified", operationId: savedB.operationId });
  expect(f.reservations.get(b.alias)).toEqual(savedB);
  b.connected = true;
  const oldCore = b.coreId;
  b.coreId = "replacement-core";
  expect((await f.enroll(b)).envelope).toMatchObject({ code: 1, reason: "provision-core-changed" });
  b.coreId = oldCore;
  writeFileSync(f.release, "changed-release");
  expect((await f.enroll(b)).envelope).toMatchObject({ code: 1, reason: "release-arguments-changed" });
  writeFileSync(f.release, f.releaseBytes);
  b.paths = { ...b.paths, agentDir: "/home/demo/new-agent" };
  expect((await f.enroll(b)).envelope).toMatchObject({ code: 1, reason: "provision-enrollment-conflict" });
  b.paths = savedB.paths as typeof b.paths;
  f.forget(savedB.machineId);
  expect((await f.enroll(b)).envelope).toMatchObject({ code: 1, reason: "machine-revoked" });
  expect(b.actions).toEqual(actions);
  expect([readFileSync(f.configFile), readFileSync(f.routeFile)]).toEqual(before);
});

it.each(["MaC", "ALL", HUB])("refuses the reserved enrollment name %s before probing Herdr", async target => {
  const f = enrollmentFixture();
  const probes = vi.mocked(coreClient.invokeCli).mock.calls.length;
  await expect(f.run({ ...f.request, target })).resolves.toMatchObject({ code: 1, reason: "provision-enrollment-conflict" });
  expect(vi.mocked(coreClient.invokeCli).mock.calls).toHaveLength(probes);
  expect(f.reservations.get(target)).toBeNull();
  expect(f.remote.actions).toEqual([]);
});

it("identifies a changed setup file without treating it as another enrollment", async () => {
  const f = enrollmentFixture(); f.seedLegacyPeer();
  await withProvisionConfiguration(f.root, () => f.reservations.importLegacy());
  writeFileSync(f.reservationFile, `${readFileSync(f.reservationFile, "utf8")}\n`);
  const next = f.addTarget("new-box", "new-core");
  const result = await f.enroll(next, "next-op");
  expect(result.envelope).toMatchObject({ code: 1, reason: "provision-reservation-import-conflict" });
  expect(result.errors).toContain("roam/setup-peer.json");
  expect(f.reservations.get(next.alias)).toBeNull();
});

it("enrolls despite a revoked unreserved peer that no longer has a Herdr route", async () => {
  const f = enrollmentFixture(), old = { ...f.peer, alias: "forgotten-box" };
  f.writePeers([old]); f.writeRoutes({ version: 1, sendTo: [old], acceptFrom: [] });
  f.forget(old.machineId);
  await expect(f.run()).resolves.toMatchObject({ code: 0 });
  const config = readLocalIdentity(f.root);
  expect(config.peers.map(peer => peer.alias)).toEqual([old.alias, f.remote.alias]);
  expect(readV0Routes(f.root, config).sendTo.map(peer => peer.alias)).toEqual([f.remote.alias]);
});

it.each([
  ["machine-not-found", 1, "provision-configured-peer-unavailable"],
  ["machine-ambiguous", 1, "provision-configured-peer-unavailable"],
  ["cli-timeout", 3, "provision-core-unverified"],
] as const)("names a configured peer when its core observation fails with %s", async (fault, code, reason) => {
  const f = enrollmentFixture(), old = { ...f.peer, alias: "existing-box" };
  f.writePeers([old]);
  const cli = vi.mocked(coreClient.invokeCli), invoke = cli.getMockImplementation()!;
  let machineLists = 0;
  cli.mockImplementation(async (...args) => {
    if (args[1][0] === "machine" && ++machineLists === 2) {
      if (fault === "cli-timeout") throw new HerdrError(fault, "fixture private error");
      if (fault === "machine-ambiguous") return { machines: [
        { name: old.alias, state: "connected", id: "old-core" }, { name: old.alias, state: "connected", id: "other-core" },
      ] };
      return { machines: [{ name: f.remote.alias, host: "build-box.invalid", target: "build-box.invalid",
        state: "connected", id: f.remote.coreId }] };
    }
    return invoke(...args);
  });
  await expect(f.run()).resolves.toMatchObject({ code, reason });
  const error = f.err.join("");
  expect(error).toContain(old.alias);
  if (code === 1) expect(error).toContain(fault);
  expect(error).not.toContain("fixture private error");
  expect(f.reservations.get(f.remote.alias)).toBeNull();
  expect(f.remote.actions).toEqual([]);
});

it("names the exact removal command when enrollment selects a forgotten alias", async () => {
  const f = enrollmentFixture(), saved = f.seedLegacyPeer();
  f.forget(saved.machineId);
  await expect(f.run({ ...f.request, target: saved.alias.toUpperCase() })).resolves.toMatchObject({ code: 1, reason: "machine-revoked" });
  expect(f.err.join("")).toContain(`spider roam remove ${saved.alias} --from ${saved.machineId}`);
  expect(vi.mocked(coreClient.invokeCli).mock.calls).toEqual([]);
});

it("refuses an occupied alias or an unavailable target before creating a reservation or staging a release", async () => {
  const f = enrollmentFixture();
  f.writeRoutes({ version: 1, sendTo: [f.peer], acceptFrom: [] });
  const previous = readFileSync(f.routeFile);
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "provision-peer-state-conflict" });
  expect(readFileSync(f.routeFile)).toEqual(previous);
  expect(f.reservations.get(f.request.target)).toBeNull();
  expect(f.remote.actions).toEqual([]);
  expect(existsSync(join(f.root, "roam", "provision-source", "first-op"))).toBe(false);
  f.writeRoutes();
  f.remote.connected = false;
  await expect(f.run()).resolves.toMatchObject({ code: 1, reason: "provision-target-unavailable" });
  expect(f.reservations.get(f.request.target)).toBeNull();
  expect(f.remote.actions).toEqual([]);
});

it("upgrades the exact managed route with the configured launcher in ordinary mode", async () => {
  const f = enrollmentFixture(true), saved = f.seedLegacyPeer();
  const old = { ...f.peer, cli: f.peer.cli.replace(/[a-f0-9]{64}/, "b".repeat(64)) };
  f.writePeers([old]); f.writeRoutes({ version: 1, sendTo: [old], acceptFrom: [] });
  const result = await f.run();
  expect(result, f.err.join("")).toMatchObject({ code: 0, operationId: "first-op-install" });
  const config = readLocalIdentity(f.root);
  expect(config.peers).toEqual([f.peer]);
  expect(readV0Routes(f.root, config).sendTo).toEqual([f.peer]);
  expect(f.reservations.get(saved.alias)).toEqual(saved);
  expect(f.remote.actions).not.toContain("box-setup");
});

it("does not publish a now-revoked box even after a valid setup receipt", async () => {
  const f = enrollmentFixture();
  f.remote.afterSetup = f.forget;
  await expect(f.run()).resolves.toMatchObject({ code: 3, operationId: "first-op" });
  const config = readLocalIdentity(f.root);
  expect(config.peers).toEqual([]);
  expect(readV0Routes(f.root, config).sendTo).toEqual([]);
  expect(f.remote.actions).toContain("box-setup");
  expect(f.remote.enabled).toBe(false);
});
