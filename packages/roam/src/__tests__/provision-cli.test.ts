import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, copyFileSync, existsSync, mkdirSync, lstatSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { RELEASE_ENTRIES, releaseRequestDigest, type ReleaseArguments } from "../release-request";
import { beginRelease, finishRelease, inspectRelease } from "../release-receipt";
import { openDb } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { main } from "../cli";
import * as transportModule from "../transport";
import * as hubModule from "../production-hub";
import * as provisionModule from "../provision";
import { DEFAULT_LIMITS } from "../contracts";
import { openJournal } from "../journal";
import { confirmProvision, pinProvisionRelease, runProvisionCli, stageProvisionRelease, type ProvisionCliRequest } from "../provision-cli";
import { healthyInventory, inventoryEnvelope } from "./bootstrap-fixture";
import { BOOTSTRAP_HOME_SCRIPT, BOOTSTRAP_AGENT_DIRECTORY_SCRIPT, BOOTSTRAP_IDENTITY_SCRIPT, BOOTSTRAP_LEGACY_PAIR_SCRIPT, BOOTSTRAP_SCRIPT, BOOTSTRAP_SETTINGS_SCRIPT } from "../bootstrap-script";
import { getProvisionRemoteScript, UnsupportedProvisioningNodeError } from "../provision-remote-script";
import { openPeerReservations, type EnrollmentReservation } from "../peer-reservations";
import { readLocalIdentity } from "../runtime";
import { readV0Routes } from "../relocate/intercom-routes";
import { revokeMachine } from "../revocation";
import { HerdrError } from "@spider/herdr/client/parse";
import * as registry from "@spider/herdr/sessions/registry";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as coreClient from "../../../herdr/src/client/hc";
import * as liveness from "../../../herdr/src/client/liveness";
const HUB = "00000000-0000-4000-8000-000000000001";
const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
function fixture() {
  const f = createReplica("global", HUB); fixtures.push(f);
  const journal = openJournal(join(f.root, "roam", "journal.db")), release = join(f.root, "release.tgz"); writeFileSync(release, "release-one", { mode: 0o600 });
  const request = { operationId: "provision-1", target: "box-1.invalid", machineId: "00000000-0000-4000-8000-000000000002", hubMachineId: HUB,
    files: [{ path: "auth.json", size: 12, mode: 0o600 }], releaseHash: "a".repeat(64) };
  return { ...f, journal, release, request };
}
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
}, 5000);
it("requires consent for every provider in selected credential files", async () => {
  const f = fixture(), request = { ...f.request, providers: ["github-copilot", "demo"] };
  const base = { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 123, ask: async () => "" };
  expect(await confirmProvision(f.journal, request, base)).toBe(false);
  expect(f.journal.read(request.operationId).filter(row => row.action === "human-consent")).toEqual([]);
  expect(await confirmProvision(f.journal, request, { ...base, consentedProviders: ["demo"] })).toBe(true);
  expect(f.journal.read(request.operationId).find(row => row.action === "human-consent")?.result.providers).toEqual(["demo", "github-copilot"]);
  await expect(confirmProvision(f.journal, { ...request, providers: ["github-copilot", "other"] }, base)).rejects.toThrow("different arguments");
}, 5000);

it("does not reuse human consent for a different box settings snapshot", async () => {
  const f = fixture(), request = { ...f.request, settingsFingerprint: "a".repeat(64), settingsKeys: ["theme"] };
  const ports = { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 123, ask: async () => "" };
  expect(await confirmProvision(f.journal, request, ports)).toBe(true);
  expect(await confirmProvision(f.journal, request, ports)).toBe(true);
  await expect(confirmProvision(f.journal, { ...request, settingsFingerprint: "b".repeat(64) }, ports)).rejects.toThrow("settings-preview-changed");
  expect(f.journal.read(request.operationId).filter(row => row.action === "human-consent")).toHaveLength(1);
  expect(f.journal.read(request.operationId).find(row => row.action === "human-consent")?.result)
    .toMatchObject({ settingsFingerprint: "a".repeat(64), settingsKeys: ["theme"] });
}, 5000);

it("names the target and all credential providers in interactive consent", async () => {
  const f = fixture(), request = { ...f.request, providers: ["github-copilot", "demo"] }; let prompt = "";
  expect(await confirmProvision(f.journal, request, { tty: true, yes: false, consent: null, actor: "fixture-user", now: () => 123,
    async ask(text) { prompt = text; return "y"; } })).toBe(true);
  expect(prompt).toContain("box-1.invalid"); expect(prompt).toContain("copilot-auth"); expect(prompt).toContain("demo");
  expect(prompt).toMatch(/roaming participation/i); expect(prompt).toMatch(/hub is enabled/i);
}, 5000);

it("stages a regular release override privately with a stable retry path", async () => {
  const f = fixture();
  chmodSync(f.release, 0o644);
  const first = await stageProvisionRelease({ root: f.root, operationId: "stable-op", release: f.release, maximum: 1024 });
  expect(lstatSync(first.file).mode & 0o777).toBe(0o600);
  expect(lstatSync(f.release).mode & 0o777).toBe(0o644);
  expect(readFileSync(first.file, "utf8")).toBe("release-one");
  expect(await stageProvisionRelease({ root: f.root, operationId: "stable-op", release: f.release, maximum: 1024 })).toEqual(first);
  writeFileSync(f.release, "different");
  await expect(stageProvisionRelease({ root: f.root, operationId: "stable-op", release: f.release, maximum: 1024 })).rejects.toThrow("release-arguments-changed");
}, 5000);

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
}, 5000);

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
}, 5000);

it.each(["missing feature", "private error"] as const)("reports %s safely through the provisioning CLI", async kind => {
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
      throw new Error("private path /home/secret/credentials");
    },
  };
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue(remote as never);
  let errors = "";
  const code = await main(["roam", "provision", f.request.target, "--release", f.release, "--no-settings", "--yes", "--use-destination-auth", "--operation-id", "node-feature"],
    { out() {}, err(text) { errors += text; } });
  expect(code).toBe(3);
  expect(errors).toBe(kind === "missing feature"
    ? "provision-failed (Node's stripTypeScriptTypes feature is unavailable; provisioning needs a Node version that provides it.)\n"
    : "provision-failed\n");
});

it("previews and records the fixed selection and exact selected Copilot auth bytes", async () => {
  const f = fixture(), agent = join(f.root, "agent"); mkdirSync(agent, { mode: 0o700 });
  const copilot = { type: "oauth", access: "selected-fixture", refresh: "refresh-fixture" };
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ "github-copilot": copilot, other: { key: "other-fixture".repeat(20) } }), { mode: 0o600 });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ theme: "fixture" }), { mode: 0o600 });
  writeFileSync(join(agent, "models.json"), '{"providers":{}}', { mode: 0o600 });
  writeFileSync(join(agent, "keybindings.json"), "{}", { mode: 0o600 });
  writeFileSync(join(agent, "AGENTS.md"), "fixture instructions\n", { mode: 0o600 });
  for (const dir of ["themes", "skills/fixture", "skills/unselected", "extensions"]) mkdirSync(join(agent, dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(agent, "themes/fixture.css"), "fixture theme\n", { mode: 0o600 });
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
  let expectedByTransfer: number | undefined, selectedByTransfer: readonly string[] = [], expectedFiles: unknown;
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    const details = request as typeof request & { expectedAuthBytes?: number; expectedFiles?: unknown };
    expectedByTransfer = details.expectedAuthBytes; selectedByTransfer = request.selected; expectedFiles = details.expectedFiles;
    await ports.present({ target: request.peer.alias, machineId: request.peer.machineId, inventory: healthyInventory(),
      destinations: { ...ports.destination, globalRoot: request.peer.globalRoot, pi: request.peer.pi },
      selectedFiles: [], settingsKeys: ["theme"], settingsFingerprint: "a".repeat(64), providers: request.confirmedProviders, warnings: [] });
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
  expect(output).not.toContain("fixture instructions"); expect(output).not.toContain("fixture theme"); expect(errors).toBe("");
  const metadata = [
    { path: "AGENTS.md", size: Buffer.byteLength("fixture instructions\n"), mode: 0o600 },
    { path: "keybindings.json", size: 2, mode: 0o600 },
    { path: "models.json", size: Buffer.byteLength('{"providers":{}}'), mode: 0o600 },
    { path: "settings.json", size: Buffer.byteLength('{\n  "theme": "fixture"\n}\n'), mode: 0o600 },
    { path: "themes/fixture.css", size: Buffer.byteLength("fixture theme\n"), mode: 0o600 },
  ];
  for (const file of metadata) {
    expect(output).toContain(`Selected ${file.path}: ${file.size} bytes, mode 600.`);
    expect(output).toContain(`/home/fixture/.pi/agent/${file.path}`);
  }
  expect(output).toContain("Settings keys changing: theme"); expect(output).not.toContain("defaultProvider");
  expect(output).not.toContain("compaction.modelOverrides.*.reserveTokens"); expect(output).not.toContain("retry.provider.maxRetryDelayMs");
  expect(output).not.toContain("skills/fixture"); expect(output).not.toContain("extensions/fixture");
  expect(expectedByTransfer).toBe(size);
  expect(selectedByTransfer).toEqual(["settings.json", "models.json", "keybindings.json", "themes", "AGENTS.md"]);
  expect(expectedFiles).toEqual(metadata);
  const consentFiles = f.journal.read("preview-1").find(row => row.action === "human-consent")?.result.files;
  expect(consentFiles).toEqual([{ path: "auth.json", size, mode: 0o600 }, ...metadata]);
  output = ""; errors = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release,
    "--yes", "--consent", "copilot-auth", "--operation-id", "preview-json", "--json"], { out(text) { output += text; }, err(text) { errors += text; } })).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ code: 0, reason: "installed", operationId: "preview-json-install", home: null, epoch: null, value: { hostingReady: true } });
  expect(output).not.toContain("selected-fixture"); expect(errors).not.toContain("selected-fixture");
}, 5000);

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
}, 5000);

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
}, 5000);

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
  writeFileSync(join(agent, "settings.json"), '{"theme":"lite"}', { mode: 0o600 });
  expect(await main(args, io)).toBe(1); expect(errors).toContain("provision-operation-arguments-changed");
  expect(install).toHaveBeenCalledTimes(1);
  writeFileSync(join(agent, "settings.json"), '{"theme":"dark"}', { mode: 0o600 });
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
}, 5000);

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
    expect(err).toContain("docs/guide/roaming-upgrade.md");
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
  expect(error).toContain("spider roam provision box-1.invalid --operation-id keep-pending");
  expect(error).toContain("same options");
  expect(readFileSync(join(f.root, "roam", "provision-source", "keep-pending", "release.tgz"), "utf8")).toBe("release-one");
  let output = ""; error = "";
  expect(await main(["roam", "provision", f.request.target, "--release", f.release, "--yes", "--consent", "copilot-auth", "--operation-id", "keep-pending", "--json"],
    { out(text) { output += text; }, err(text) { error += text; } })).toBe(3);
  expect(JSON.parse(output)).toMatchObject({ code: 3, reason: "release-pending", operationId: "keep-pending-install",
    repairCommand: "spider roam provision box-1.invalid --operation-id keep-pending" });
  expect(error).toContain("still finishing on box-1.invalid");
}, 5000);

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
}, 5000);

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
}, 5000);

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
}, 5000);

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
}, 5000);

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
}, 5000);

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
}, 5000);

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
  expect(errors).toContain("Invalid provisioning arguments"); expect(errors).not.toContain("fixture-secret");
  expect(remote).not.toHaveBeenCalled();
}, 5000);

it("pins the release hash across retry and refuses a symlink override", async () => {
  const f = fixture();
  const first = await pinProvisionRelease(f.release, 1024);
  await confirmProvision(f.journal, { ...f.request, releaseHash: first.sha256 }, { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 1, ask: async () => "" });
  writeFileSync(f.release, "release-two"); const second = await pinProvisionRelease(f.release, 1024);
  await expect(confirmProvision(f.journal, { ...f.request, releaseHash: second.sha256 }, { tty: false, yes: true, consent: "copilot-auth", actor: "fixture-user", now: () => 2, ask: async () => "" })).rejects.toThrow("different arguments");
  const link = join(f.root, "linked.tgz"); symlinkSync(f.release, link);
  await expect(pinProvisionRelease(link, 1024)).rejects.toThrow("release");
}, 5000);

function enrollmentFixture(ordinary = false) {
  const f = fixture(), agent = join(f.root, "agent"), herdr = join(f.root, "herdr"), routeFile = join(f.root, "roam", "intercom-v0.json");
  mkdirSync(herdr, { mode: 0o700 }); mkdirSync(agent, { mode: 0o700 });
  const paths = { node: "/home/demo/bin/node", core: "/home/demo/bin/hc", globalRoot: "/home/demo/spider",
    agentDir: "/home/demo/agent", npmPrefix: "/home/demo/runtime", coreUnit: "herdr-core.service" };
  const target = "build-box", releaseHash = createHash("sha256").update("release-one").digest("hex");
  const installedCli = `${paths.npmPrefix}/spider-releases/${releaseHash}/node_modules/@guru-irl/spider/dist/roam/cli.mjs`;
  const peer = { machineId: f.request.machineId, alias: target, node: paths.node, core: paths.core, globalRoot: paths.globalRoot,
    agentDir: paths.agentDir, coreUnit: paths.coreUnit, pi: `${paths.npmPrefix}/bin/pi`, cli: installedCli };
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: ordinary ? [peer] : [], coreUnit: "launchd" }), { mode: 0o600 });
  const writeRoutes = (value: unknown = { version: 1, sendTo: [], acceptFrom: [] }) => writeFileSync(routeFile, JSON.stringify(value), { mode: 0o600 });
  writeRoutes();
  writeFileSync(join(herdr, "config.json"), JSON.stringify({ mode: "core-only", enabled: true,
    core: { binary: "/fixture/hc", config: "/fixture/core.toml" }, globalRoot: f.root, agentDirectory: agent, shellRc: "/fixture/.zshrc", machines: [] }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("HC_SOCKET", join(process.env.SPIDER_GLOBAL_ROOT!, "first-box-hc.sock")); vi.stubEnv("HC_SESSION", "first-box");
  const addTarget = (alias: string, coreId: string, destination = paths, claimed: string | null = null) => {
    const installedCli = `${destination.npmPrefix}/spider-releases/${releaseHash}/node_modules/@guru-irl/spider/dist/roam/cli.mjs`;
    const peer = { ...basePeer, alias, node: destination.node, core: destination.core, coreUnit: destination.coreUnit,
      globalRoot: destination.globalRoot, agentDir: destination.agentDir, pi: `${destination.npmPrefix}/bin/pi`, cli: installedCli };
    const remote = { alias, paths: destination, peer, installedCli, claimed, coreId, connected: true, enabled: false,
      prepared: false, installs: 0, loseSetup: false, loseClaim: false, invalidSetup: false, releaseReply: "success" as "success" | "failed" | "lost",
      afterSetup: (_machineId: string): void | Promise<void> => {}, actions: [] as string[],
      legacyPairs: "legacy-upgrade-ready" as string };
    targets.set(alias, remote);
    return remote;
  };
  const basePeer = peer;
  const targets = new Map<string, ReturnType<typeof addTarget>>();
  const remote = addTarget(target, "remote-core", paths, ordinary ? f.request.machineId : null);
  function requestedTarget(argv: readonly string[]) {
    const name = argv[argv.indexOf("--on") + 1], target = targets.get(name);
    if (!target) throw new Error(`Unexpected fixture target: ${name}`);
    return target;
  }
  const envelope = (value: unknown) => Buffer.from(JSON.stringify(value));
  vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
  vi.spyOn(coreClient, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv[0] === "server") return { core: { id: "local-core" }, version: "0.1.16" };
    if (argv[0] === "machine") return { machines: [...targets.values()].map(item => ({ name: item.alias,
      state: item.connected ? "connected" : "disconnected", id: item.coreId })) };
    if (argv[0] === "file") return { ok: true };
    if (argv[0] === "run") {
      const target = requestedTarget(argv);
      target.installs++; target.actions.push("install-release"); return { address: `${target.alias}/t1` };
    }
    throw new Error("unexpected Herdr command");
  });
  vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, options) => {
    const remote = requestedTarget(argv), { paths, peer, installedCli } = remote;
    if (argv.includes("cat")) return envelope({ machineId: remote.claimed });
    if (argv.includes(BOOTSTRAP_HOME_SCRIPT)) return envelope("/home/demo");
    if (argv.includes(BOOTSTRAP_AGENT_DIRECTORY_SCRIPT)) return envelope({ version: 1, kind: "agent-directory", value: "default" });
    if (argv.includes(BOOTSTRAP_SETTINGS_SCRIPT)) return envelope({ version: 1, kind: "settings-preview", value: { fingerprint: "a".repeat(64), digests: [] } });
    if (argv.includes(BOOTSTRAP_SCRIPT)) return envelope(inventoryEnvelope({ ...healthyInventory(), pi: peer.pi,
      roaming: remote.claimed ? { rootExists: true, rootSafe: true, identityExists: true, machineId: remote.claimed } : healthyInventory().roaming }));
    if (argv.includes(BOOTSTRAP_LEGACY_PAIR_SCRIPT)) return envelope({ version: 1, kind: "legacy-pair", value: remote.legacyPairs });
    const request = JSON.parse(options.stdin!.toString("utf8"));
    if (argv.includes(BOOTSTRAP_IDENTITY_SCRIPT)) {
      remote.actions.push("claim"); remote.claimed ??= request.machineId;
      expect(request.machineId).toBe(remote.claimed);
      if (!ordinary) expect(request.fresh).toBe(true);
      if (remote.loseClaim) throw new HerdrError("cli-timeout", "private remote diagnostics");
      return envelope({ version: 1, kind: "identity", machineId: remote.claimed, coreId: remote.coreId });
    }
    if (argv.at(-1) === "setup") {
      remote.actions.push("box-setup");
      expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["/usr/bin/env", `SPIDER_ROAM_PI=${peer.pi}`, `PI_CODING_AGENT_DIR=${paths.agentDir}`,
        paths.node, installedCli, "--global-root", paths.globalRoot, "roam", "agent", "--v0", "setup"]);
      expect(request).toEqual({ version: 1, machineId: remote.claimed, hubMachineId: HUB, coreId: remote.coreId, agentDir: paths.agentDir });
      expect(remote.installs).toBe(1);
      expect(remote.actions.at(-2)).toBe("switchover");
      if (remote.loseSetup) throw new HerdrError("cli-timeout", "private remote diagnostics");
      await remote.afterSetup(request.machineId);
      return envelope({ version: 1, kind: "v0-setup", machineId: remote.invalidSetup ? f.request.machineId : remote.claimed,
        hubMachineId: HUB, coreId: remote.coreId });
    }
    remote.actions.push(request.action);
    let value: unknown;
    switch (request.action) {
      case "enrollment": value = "enrolled"; break;
      case "prepare": case "clear-secrets": case "pair-unit-repair": value = true; break;
      case "release-observe":
        if (remote.installs && remote.releaseReply === "lost") throw new HerdrError("cli-timeout", "private remote diagnostics");
        value = !remote.installs ? { state: "absent", prepared: remote.prepared }
          : remote.releaseReply === "failed" ? { state: "failed", reason: "npm-install-failed" }
          : { state: "finished", value: { pi: peer.pi, cli: installedCli, supervisor: installedCli.replace(/cli\.mjs$/, "supervisor.mjs") } };
        break;
      case "release-prepare": remote.prepared = true; value = true; break;
      case "switchover": value = { status: "migration-pending" }; break;
      case "verify":
        expect(request.inspectPairUnits).toBeUndefined();
        value = { piSignedIn: true, nativeSqlite: true, extensionLoaded: true, exactSession: true, privateModes: true, bundledIntercom: true,
          intercomUnique: true, legacyDrained: true, federation: true, corePin: "ready",
          intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-private-agent", federation: "federation-v1", otherExtensions: [] } }; break;
      case "roaming-enabled": remote.enabled = request.enabled; value = { enabled: remote.enabled }; break;
      case "permission-summary": value = { changed: 0 }; break;
      default: throw new Error(`unexpected provision action: ${request.action}`);
    }
    return envelope({ version: 1, kind: "provision", value });
  });
  const request = { root: f.root, target, yes: true, useDestinationAuth: true, consent: null, operationId: "first-op",
    release: f.release, ...(ordinary ? {} : { enroll: paths }) };
  const out: string[] = [], err: string[] = [], io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  function forget(machineId: string) {
    const journal = openDb(join(f.root, "roam", "journal.db"));
    try { revokeMachine(journal, machineId); } finally { journal.close(); }
  }
  const reservationFile = join(f.root, "roam", "setup-peer.json"), configFile = join(f.root, "roam", "config.json");
  const reservations = openPeerReservations(f.root);
  const writePeers = (peers: readonly unknown[]) => writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), peers }));
  const writeLegacy = (saved: EnrollmentReservation) => writeFileSync(reservationFile, JSON.stringify(saved), { mode: 0o600 });
  function seedLegacyPeer() {
    const saved: EnrollmentReservation = { version: 1, alias: target, machineId: peer.machineId, hubMachineId: HUB,
      paths, core: { local: "local-core", remote: "remote-core" }, operationId: "legacy-op" };
    remote.claimed = peer.machineId;
    writeLegacy(saved);
    writePeers([peer]); writeRoutes({ version: 1, sendTo: [peer], acceptFrom: [] });
    return saved;
  }
  async function enroll(box: ReturnType<typeof addTarget>, operationId?: string) {
    const argv = ["roam", "provision", box.alias, "--enroll", "--use-destination-auth", "--yes", "--release", f.release,
      "--node", box.paths.node, "--hc", box.paths.core, "--box-root", box.paths.globalRoot, "--npm-prefix", box.paths.npmPrefix,
      "--agent-dir", box.paths.agentDir, "--core-unit", box.paths.coreUnit, ...(operationId ? ["--operation-id", operationId] : []), "--json"];
    let output = "", errors = "";
    const code = await main(argv, { out: chunk => output += chunk, err: chunk => errors += chunk });
    return { code, errors, envelope: JSON.parse(output) };
  }
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  return { ...f, paths, installedCli, peer, remote, request, configFile, routeFile, reservationFile, reservations, addTarget,
    writePeers, writeRoutes, writeLegacy, seedLegacyPeer, enroll, out, err, forget,
    abandon: (target = request.target) => main(["roam", "provision", target, "--enroll", "--abandon"], io),
    run: (input: ProvisionCliRequest = request, options: Parameters<typeof runProvisionCli>[2] = { tty: false }) => runProvisionCli(input, io, options) };
}

it.each([false, true])("closes the outer and child after successful provision (ordinary=%s)", async ordinary => {
  const f = enrollmentFixture(ordinary);
  const request = { ...f.request, operationId: "trial" };
  const result = await f.run(request);
  expect(result, f.err.join("")).toMatchObject({ code: 0, operationId: ordinary ? "trial-install" : "trial" });
  expect(f.journal.lookupOperation("trial")?.state).toBe("done");
  expect(f.journal.read("trial").at(-1)).toEqual({ action: "done", result: {
    code: 0, reason: result.reason, operationId: "trial", installOperationId: "trial-install",
    releaseHash: createHash("sha256").update("release-one").digest("hex"), contextDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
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
  const abandonCommand = `spider roam provision ${request.target} --enroll --abandon`;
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
  expect(readFileSync(staged, "utf8")).toBe("release-one");
  writeFileSync(f.release, "another-release");
  await expect(f.run(request)).resolves.toMatchObject({ code: 1, reason: "release-arguments-changed" });
  expect(f.journal.read("trial")).toEqual(outer);
  expect(f.journal.read("trial-install")).toEqual(child);
  expect(f.remote.actions).toEqual(calls);
  expect(readFileSync(staged, "utf8")).toBe("release-one");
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

it("does not claim after another command abandons its pending consent prompt", async () => {
  const f = enrollmentFixture();
  const result = await f.run(f.request, { tty: true, async ask() {
    expect(await f.abandon()).toBe(0);
    return "yes";
  } });
  expect(result).toMatchObject({ code: 1, reason: "provision-enrollment-conflict" });
  expect(f.reservations.get(f.request.target)).toBeNull();
  expect(f.remote.actions).toEqual([]);
  expect(existsSync(f.reservationFile)).toBe(false);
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
  expect(f.err.join("")).not.toContain("Repeat enrollment with the original");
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
  writeFileSync(f.release, "release-one");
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
