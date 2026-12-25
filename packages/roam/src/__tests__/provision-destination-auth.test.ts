import { afterEach, expect, it, vi } from "vitest";
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import childProcess, { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createReplica } from "@spider/db-core/testutil";
import * as processIdentity from "../../../subagents/src/process-identity";
import { openJournal } from "../journal";
import { main } from "../cli";
import { runProvisionCli } from "../provision-cli";
import { createHcProvisionAdapter } from "../provision-adapter";
import { DEFAULT_LIMITS, type Peer } from "../contracts";
import * as transportModule from "../transport";
import * as hubModule from "../production-hub";
import * as provisionModule from "../provision";
import * as selectedModule from "../selected-files";
import { healthyInventory } from "./bootstrap-fixture";
import { getProvisionRemoteScript } from "../provision-remote-script";

import manifest from "../../../../package.json";
import { writeReleaseArchive } from "./fixtures/release-archive";

const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); for (const f of fixtures.splice(0)) f.close(); vi.unstubAllEnvs(); });
function fixture(explicit = true) {
  const hub = "00000000-0000-4000-8000-000000000001", f = createReplica("global", hub); fixtures.push(f);
  const agent = join(f.root, "source"), release = join(f.root, "release.tgz"); mkdirSync(agent, { mode: 0o700 });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ [["github", "copilot"].join("-")]: { type: "oauth", access: ["private", "credential"].join("-") } }), { mode: 0o600 });
  writeReleaseArchive(f.root, release, manifest.devDependencies["@earendil-works/pi-coding-agent"]);
  mkdirSync(join(f.root, "roam"), { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: hub }), { mode: 0o600 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: hub, hubMachineId: hub,
    peers: [{ machineId: "00000000-0000-4000-8000-000000000002", alias: "box-1.invalid", node: "/home/fixture/node",
      pi: "/home/fixture/install/prefix/bin/pi", cli: "/home/fixture/cli", core: "/home/fixture/hc", globalRoot: "/home/fixture/state",
      ...(explicit ? { agentDir: "/home/fixture/install/agent" } : {}) }], coreUnit: "fixture.service" }), { mode: 0o600 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  vi.spyOn(hubModule, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createProvisionTransport").mockReturnValue({ transport: { async bootstrapProbe() {
    return { ...healthyInventory(), legacyPairs: "legacy-upgrade-ready" };
  } }, probeHome: async () => "/home/fixture" } as never);
  const reads = vi.spyOn(selectedModule, "readPrivateBytes");
  let output = "", errors = "";
  const io = { out(text: string) { output += text; }, err(text: string) { errors += text; } };
  return { ...f, agent, release, reads, io, output: () => output, errors: () => errors };
}
it("uses destination sign-in without opening hub auth and retains explicit paths", async () => {
  const f = fixture();
  const install = vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    expect(request).toMatchObject({ includeAuth: false, requireDestinationAuth: true, confirmedProviders: [] });
    expect(ports.source.piProviders).toEqual([]);
    expect(ports.destination).toMatchObject({ home: "/home/fixture", agentDir: "/home/fixture/install/agent", npmPrefix: "/home/fixture/install/prefix" });
    expect(await ports.confirm(request.peer.alias, request.confirmedProviders)).toBe(true);
    return { code: 0, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: 0 } };
  });
  expect(await main(["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--release", f.release], f.io), f.errors()).toBe(0);
  expect(install).toHaveBeenCalledOnce();
  expect(f.reads.mock.calls.filter(([, name]) => name === "auth.json")).toEqual([]);
  expect(f.output()).not.toContain("Selected auth.json"); expect(f.errors()).toBe("");
});
it.each([0, 17, 1_000_000])("shows a path-free permission count %i in provision text and JSON", async count => {
  const f = fixture();
  vi.spyOn(provisionModule, "provision").mockImplementation(async request => ({ code: 0, reason: "installed", operationId: request.operation.id,
    home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: count } }));
  let out = "", err = ""; const io = { out(text: string) { out += text; }, err(text: string) { err += text; } };
  const args = ["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--release", f.release];
  expect(await main([...args, "--operation-id", `count-text-${count}`], io)).toBe(0);
  const message = `Installer permission tightenings: ${count === 1_000_000 ? "at least " : ""}${count} entries.`;
  expect(out).toContain(message);
  expect(out).not.toContain("permission-tightening.json");
  out = ""; err = "";
  expect(await main([...args, "--operation-id", `count-json-${count}`, "--json"], io)).toBe(0);
  expect(JSON.parse(out)).toMatchObject({ value: { hostingReady: true, permissionTightenings: count } });
  expect(out).not.toContain("permission-tightening.json");
  expect(err).toContain(message);
});

it("reports an unavailable permission count without implying a fresh operation was saved", async () => {
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  // The message does not depend on archive packing; keep its two tar replies in process.
  vi.spyOn(childProcess, "execFileSync").mockImplementation(((command: string, args: readonly string[]) => {
    if (command !== "tar" || args[0] !== "-czf" || typeof args[1] !== "string") throw new Error("unexpected process");
    writeFileSync(args[1], "fixture archive", { mode: 0o600 });
    return Buffer.alloc(0);
  }) as never);
  vi.spyOn(childProcess, "spawnSync").mockImplementation(((command: string, args: readonly string[], options: { input: Buffer }) => {
    if (command !== "tar" || args.join(" ") !== "-xOzf - package/dist/roam/cli-main.mjs" ||
        options.input.toString() !== "fixture archive") throw new Error("unexpected process");
    const stdout = JSON.stringify(`spider-box-pi-pin:${manifest.devDependencies["@earendil-works/pi-coding-agent"]}`);
    return { pid: 123, output: [null, stdout, ""], stdout, stderr: "", status: 0, signal: null };
  }) as never);
  syncBuiltinESMExports();
  const f = fixture();
  vi.spyOn(provisionModule, "provision").mockImplementation(async request => ({ code: 0, reason: "installed", operationId: request.operation.id,
    home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: null } }));
  const args = ["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--release", f.release];
  expect(await main(args, f.io), f.errors()).toBe(0);
  expect(f.output()).toContain("Installer permission tightenings: unavailable.\n");
  expect(f.output()).not.toContain("saved operation");
});

it("replays a historical completed operation with an unavailable permission count", async () => {
  const f = fixture(), configFile = join(f.root, "roam", "config.json"), config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.enabled = true; writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    await ports.confirm(request.peer.alias, request.confirmedProviders);
    await ports.persistPeer(request.peer);
    const result = { code: 0 as const, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null };
    ports.journal.begin({ ...request.operation, args: { fixture: true } });
    ports.journal.record(request.operation.id, "done", { ...result, value: { hostingReady: true } });
    return { ...result, value: { hostingReady: true, permissionTightenings: null } };
  });
  let out = "", err = ""; const io = { out(text: string) { out += text; }, err(text: string) { err += text; } };
  const args = ["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--operation-id", "historical-count"];
  expect(await main([...args, "--release", f.release], io)).toBe(0);
  out = ""; err = "";
  expect(await main([...args, "--json"], io)).toBe(0);
  expect(JSON.parse(out)).toMatchObject({ value: { hostingReady: true, permissionTightenings: null } });
  expect(err).toContain("Installer permission tightenings: unavailable.\n");
  expect(out).not.toContain("permission-tightening.json");
});

it("carries destination-managed auth from the CLI through the real remote metadata verifier", async () => {
  const f = fixture(), home = join(f.root, "box-home"), agent = join(home, "install", "agent"), globalRoot = join(home, "state");
  mkdirSync(agent, { recursive: true, mode: 0o700 }); mkdirSync(join(globalRoot, "roam"), { recursive: true, mode: 0o700 });
  writeFileSync(join(globalRoot, "roam", "machine.json"), JSON.stringify({ machineId: "00000000-0000-4000-8000-000000000002" }), { mode: 0o600 });
  const auth = join(agent, "auth.json"), audit = join(home, "auth-read"), hook = join(home, "guard.mjs");
  writeFileSync(auth, "metadata is sufficient", { mode: 0o600 });
  writeFileSync(hook, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
for(const key of ['openSync','readFileSync']){const original=fs[key];fs[key]=function(file,...args){if(file===${JSON.stringify(auth)}){fs.writeFileSync(${JSON.stringify(audit)},'read');throw new Error('auth-read-forbidden');}return original(file,...args);};}syncBuiltinESMExports();`);
  const verified: Record<string, unknown>[] = [];
  vi.mocked(transportModule.createProvisionTransport).mockImplementation(({ enrolled }) => {
    const peer = enrolled[0];
    const inventory = { ...healthyInventory(), legacyPairs: "legacy-upgrade-ready" as const }; inventory.core.unit = "fixture.service"; inventory.pi = peer.pi;
    return { transport: { resolve: async () => peer, bootstrapProbe: async () => structuredClone(inventory) },
      probeHome: async () => "/home/fixture", probeAgentDirectory: async () => ({ status: "default", core: { local: "local-core", remote: "remote-core" } }),
      previewSettings: async () => ({ fingerprint: "a".repeat(64), changedKeys: [] }),
      claimIdentity: async () => ({ machineId: peer.machineId, coreId: "remote-core" }),
      async executeProvision(_peer: unknown, request: Record<string, unknown>) {
        if (request.action === "release-observe") return { state: "finished", value: { pi: request.pi, cli: request.cli, supervisor: request.supervisor } };
        if (request.action === "roaming-enabled") return { enabled: request.enabled };
        if (request.action === "permission-summary") return { changed: 0 };
        if (request.action === "switchover") return { status: "applied" };
        if (["enrollment", "clear-secrets"].includes(String(request.action))) return true;
        if (request.action !== "verify") throw new Error(`unexpected-effect:${request.action}`);
        const mapped = Object.fromEntries(Object.entries(request).map(([key, value]) => [key, typeof value === "string" && value.startsWith("/home/fixture") ? home + value.slice("/home/fixture".length) : value]));
        const child = spawnSync(process.execPath, ["--import", hook, "--input-type=module", "-e", getProvisionRemoteScript()], {
          input: JSON.stringify(mapped), cwd: home, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agent }, encoding: "utf8", timeout: 3000,
        });
        expect(child.status, child.stderr).toBe(0);
        const reply = JSON.parse(child.stdout); verified.push({ providers: request.providers, files: request.files, value: reply.value });
        return reply.value;
      },
    } as never;
  });
  expect(await main(["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--release", f.release], f.io), f.errors()).toBe(0);
  expect(verified).toEqual([{ providers: [], files: [], value: expect.objectContaining({ piSignedIn: true, privateModes: true }) }]);
  expect(existsSync(audit)).toBe(false);
  expect(f.reads.mock.calls.filter(([root]) => root === f.agent)).toEqual([]);
});

it.each(["hc-serve-0a1b2c3d.service", undefined])("provisions with the peer unit %s rather than the hub unit", async coreUnit => {
  const f = fixture(), unit = "hc-serve-0a1b2c3d.service";
  const file = join(f.root, "roam", "config.json"), config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.coreUnit = "hub-core.service";
  if (coreUnit) config.peers[0].coreUnit = coreUnit;
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const probes: unknown[] = [], enrollments: unknown[] = [], serviceRequests: unknown[] = [];
  vi.mocked(transportModule.createProvisionTransport).mockImplementation(({ enrolled }) => {
    const peer = enrolled[0], inventory = { ...healthyInventory(), legacyPairs: "legacy-upgrade-ready" as const }; inventory.core.unit = unit; inventory.pi = peer.pi;
    return { transport: { resolve: async () => peer, bootstrapProbe: async (_peer: unknown, _kind: unknown, options: unknown) => {
      probes.push(options); return structuredClone(inventory);
    } }, probeHome: async () => "/home/fixture",
      previewSettings: async () => ({ fingerprint: "a".repeat(64), changedKeys: [] }),
      probeAgentDirectory: async () => ({ status: "default", core: { local: "local-core", remote: "remote-core" } }),
      claimIdentity: async () => ({ machineId: peer.machineId, coreId: "remote-core" }),
      async executeProvision(_peer: unknown, request: Record<string, unknown>) {
        if (request.action === "enrollment") enrollments.push(request.coreUnit);
        if (["unit-write", "systemctl"].includes(String(request.action))) serviceRequests.push(request.action);
        if (request.action === "release-observe") return { state: "finished", value: { pi: request.pi, cli: request.cli, supervisor: request.supervisor } };
        if (request.action === "roaming-enabled") return { enabled: request.enabled };
        if (request.action === "permission-summary") return { changed: 0 };
        if (request.action === "switchover") return { status: "applied" };
        if (request.action === "verify") return { providers: [], piSignedIn: true, selectedFiles: true, nativeModuleReady: true, extensionReady: true, cliReady: true, privateModes: true, releasePaths: true, sessionModes: true, launcherNofile: 65_536 };
        return true;
      },
    } as never;
  });
  expect(await main(["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--no-settings", "--release", f.release], f.io), f.errors()).toBe(0);
  expect(probes.length).toBeGreaterThan(0);
  for (const probe of probes) expect((probe as { coreUnit?: string }).coreUnit).toBe(coreUnit);
  expect(enrollments).toEqual([unit]);
  expect(serviceRequests).toEqual([]);
});

it("requires an explicit agent directory for a nonstandard prefix", async () => {
  const f = fixture(false), install = vi.spyOn(provisionModule, "provision");
  expect(await main(["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--release", f.release], f.io), f.errors()).toBe(1);
  expect(f.errors()).toContain("provision-agent-directory-required"); expect(install).not.toHaveBeenCalled();
  expect(f.reads.mock.calls.filter(([, name]) => name === "auth.json")).toEqual([]);
});
function lookUpgradeFixture({ applyLook }: { applyLook: boolean }) {
  const f = fixture(), home = join(f.root, "box-home"), agent = join(home, "install", "agent"), globalRoot = join(home, "state");
  const config = join(f.root, "config.json"), theme = join(f.agent, "themes", "glass.json"), themeFile = '{"name":"glass","colors":{}}';
  mkdirSync(join(f.agent, "themes"), { mode: 0o700 });
  mkdirSync(join(f.agent, "skills", "fixture"), { recursive: true, mode: 0o700 });
  for (const name of ["models.json", "keybindings.json", "AGENTS.md", "themes/other.json", "skills/fixture/SKILL.md"]) {
    writeFileSync(join(f.agent, name), "fixture-only", { mode: 0o600 });
  }
  writeFileSync(join(f.agent, "settings.json"), '{"theme":"glass","authSetting":"fixture-only"}', { mode: 0o600 });
  writeFileSync(theme, themeFile, { mode: 0o600 });
  writeFileSync(config, '{"ui.icons":"nerd","ui.spiderGlyphs":true,"unrelated":"fixture-only"}', { mode: 0o600 });
  mkdirSync(agent, { recursive: true, mode: 0o700 });
  mkdirSync(join(globalRoot, "roam"), { recursive: true, mode: 0o700 });
  writeFileSync(join(globalRoot, "roam", "machine.json"), '{"machineId":"00000000-0000-4000-8000-000000000002"}', { mode: 0o600 });
  const destSettings = join(agent, "settings.json"), destConfig = join(globalRoot, "config.json"), destAuth = join(agent, "auth.json");
  const originalSettings = Buffer.from('{ "theme": "dark", "defaultModel": "local" }\n');
  writeFileSync(destSettings, originalSettings, { mode: 0o600 });
  writeFileSync(destConfig, '{"ui.icons":"fallback","keep":true}', { mode: 0o600 });
  writeFileSync(destAuth, "unchanged sign-in", { mode: 0o600 });

  const forbidden: string[] = [];
  const allowed = new Set(["settings.json", "themes", "themes/glass.json"]);
  for (const key of ["lstatSync", "openSync", "readFileSync", "readdirSync"] as const) {
    const original = fs[key];
    vi.spyOn(fs, key).mockImplementation(((path: unknown, ...args: unknown[]) => {
      if (typeof path === "string" && (path === config || path.startsWith(`${f.agent}/`))) {
        const name = path === config ? "config.json" : path.slice(f.agent.length + 1);
        if (key === "readdirSync" || key === "readFileSync" && name !== "themes/glass.json" || name !== "config.json" && !allowed.has(name)) {
          forbidden.push(`${key}:${name}`);
          throw new Error("unexpected hub file read");
        }
      }
      return Reflect.apply(original, fs, [path, ...args]);
    }) as never);
  }
  syncBuiltinESMExports();
  const lookRequests: unknown[] = [];
  let interrupt = false;
  vi.mocked(transportModule.createProvisionTransport).mockImplementation(({ enrolled }) => {
    const peer = enrolled[0];
    const inventory = { ...healthyInventory(), legacyPairs: "legacy-upgrade-ready" as const };
    inventory.core.unit = "fixture.service"; inventory.pi = peer.pi;
    return { transport: { resolve: async () => peer, bootstrapProbe: async () => structuredClone(inventory) },
      probeHome: async () => "/home/fixture", probeAgentDirectory: async () => ({ status: "default", core: { local: "local-core", remote: "remote-core" } }),
      previewSettings: async () => ({ fingerprint: "a".repeat(64), changedKeys: [] }),
      claimIdentity: async () => ({ machineId: peer.machineId, coreId: "remote-core" }),
      async executeProvision(_peer: unknown, request: Record<string, unknown>) {
        if (request.action === "release-observe") return { state: "finished", value: { pi: request.pi, cli: request.cli, supervisor: request.supervisor } };
        if (request.action === "roaming-enabled") return { enabled: request.enabled };
        if (request.action === "permission-summary") return { changed: 0 };
        if (request.action === "switchover") return { status: "applied" };
        if (request.action === "verify") return { corePin: "ready", piSignedIn: true, nativeSqlite: true, extensionLoaded: true, exactSession: true,
          privateModes: true, bundledIntercom: true, intercomUnique: true, legacyDrained: true, intercomLink: true,
          intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-private-agent", intercomLink: "intercom-link-v1", otherExtensions: [] } };
        if (["enrollment", "clear-secrets"].includes(String(request.action))) return true;
        if (request.action !== "install-look") throw new Error(`unexpected effect: ${request.action}`);
        lookRequests.push(request.look);
        if (interrupt) throw Object.assign(new Error("unconfirmed look write"), { code: "provision-failed" });
        // Replay tests exercise the real CLI and journal, not the remote file writer.
        if (!applyLook) return true;
        const mapped = Object.fromEntries(Object.entries(request).map(([key, value]) => [key, typeof value === "string" && value.startsWith("/home/fixture") ? home + value.slice("/home/fixture".length) : value]));
        const child = spawnSync(process.execPath, ["--input-type=module", "-e", getProvisionRemoteScript()], {
          input: JSON.stringify(mapped), cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 3000,
        });
        expect(child.status, child.stderr).toBe(0);
        const reply = JSON.parse(child.stdout);
        if (reply.error) throw Object.assign(new Error("provisioning refused"), { code: reply.error });
        return reply.value;
      },
    } as never;
  });
  const args = ["roam", "upgrade", "box-1.invalid", "--use-destination-auth", "--yes", "--skill", "fixture", "--operation-id", "look-upgrade"];
  return { ...f, agent, config, theme, themeFile, args, destSettings, destConfig, destAuth, originalSettings, forbidden, lookRequests, interrupt(value: boolean) { interrupt = value; },
    pinnedLook: join(f.root, "roam", "provision-source", "look-upgrade", "look.json") };
}

it.each([false, true])("upgrades with only the look (--no-settings: %s)", async noSettings => {
  const f = lookUpgradeFixture({ applyLook: true });
  const args = [...f.args, "--release", f.release, ...(noSettings ? ["--no-settings"] : [])];
  expect(await main(args, f.io), f.errors()).toBe(0);
  if (noSettings) expect(readFileSync(f.destSettings)).toEqual(f.originalSettings);
  else expect(JSON.parse(readFileSync(f.destSettings, "utf8"))).toEqual({ theme: "glass", defaultModel: "local" });
  expect(JSON.parse(readFileSync(f.destConfig, "utf8"))).toEqual({ "ui.icons": "nerd", "ui.spiderGlyphs": true, keep: true });
  expect(readFileSync(join(f.agent, "themes", "glass.json"), "utf8")).toBe(f.themeFile);
  expect(readFileSync(f.destAuth, "utf8")).toBe("unchanged sign-in");
  expect(f.lookRequests.length).toBeGreaterThan(0);
  expect(f.forbidden).toEqual([]);
  expect(f.output() + f.errors()).not.toContain("fixture-only");
});


function editHubLook(f: ReturnType<typeof lookUpgradeFixture>) {
  const replace = (path: string, text: string) => {
    const temporary = join(f.root, "look-edit.json");
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, path);
  };
  replace(f.theme, '{"name":"glass","colors":{"text":"new"}}');
  replace(f.config, '{"ui.icons":"fallback","ui.spiderGlyphs":true}');
}

it("replays a completed upgrade after hub edits without writing the box", async () => {
  const f = lookUpgradeFixture({ applyLook: false });
  const args = [...f.args, "--no-settings"];
  expect(await main([...args, "--release", f.release], f.io), f.errors()).toBe(0);
  const applied = f.lookRequests.length;
  expect(applied).toBeGreaterThan(0);
  expect(existsSync(f.pinnedLook)).toBe(false);
  editHubLook(f);
  expect(await main(args, f.io), f.errors()).toBe(0);
  expect(f.lookRequests).toHaveLength(applied);
  expect(f.forbidden).toEqual([]);
  expect(f.output() + f.errors()).not.toContain("fixture-only");
});

it.each([false, true])("refuses the opposite settings flag on replay (completed: %s)", async completed => {
  const f = lookUpgradeFixture({ applyLook: false });
  f.interrupt(!completed);
  expect(await main([...f.args, "--no-settings", "--release", f.release], f.io), f.errors()).toBe(completed ? 0 : 3);
  const applied = f.lookRequests.length;
  expect(await main(f.args, f.io)).toBe(1);
  expect(f.errors()).toContain("provision-operation-arguments-changed");
  expect(f.lookRequests).toHaveLength(applied);
});

it("retries an interrupted upgrade with the pinned theme file and UI values", async () => {
  const f = lookUpgradeFixture({ applyLook: false }), args = [...f.args, "--no-settings"];
  f.interrupt(true);
  expect(await main([...args, "--release", f.release], f.io), f.errors()).toBe(3);
  expect(lstatSync(f.pinnedLook).mode & 0o7777).toBe(0o600);
  editHubLook(f);
  f.lookRequests.length = 0;
  f.interrupt(false);
  expect(await main(args, f.io), f.errors()).toBe(0);
  expect(f.lookRequests).toEqual([
    { kind: "theme-file", name: "glass", file: f.themeFile },
    { kind: "ui", values: { "ui.icons": "nerd", "ui.spiderGlyphs": true } },
  ]);
  expect(existsSync(f.pinnedLook)).toBe(false);
});

it.each(["missing", "changed"])("refuses a pending retry when the pinned look is %s", async damage => {
  const f = lookUpgradeFixture({ applyLook: false });
  f.interrupt(true);
  expect(await main([...f.args, "--release", f.release], f.io), f.errors()).toBe(3);
  if (damage === "missing") {
    if (existsSync(f.pinnedLook)) unlinkSync(f.pinnedLook);
  } else {
    const temporary = f.pinnedLook + ".new";
    writeFileSync(temporary, '{}', { mode: 0o600 }); renameSync(temporary, f.pinnedLook);
  }
  const applied = f.lookRequests.length;
  expect(await main(f.args, f.io)).toBe(1);
  expect(f.errors()).toContain(`provision-pinned-look-${damage}`);
  expect(f.errors()).toContain("Restore");
  expect(f.lookRequests).toHaveLength(applied);
});

it.each([false, true])("shows names and sizes, not values, before consent (destination auth: %s)", async useDestinationAuth => {
  const f = fixture();
  mkdirSync(join(f.agent, "themes"), { mode: 0o700 });
  const file = '{"name":"glass","colors":{"accent":"fixture-color"}}';
  writeFileSync(join(f.agent, "themes", "glass.json"), file, { mode: 0o600 });
  writeFileSync(join(f.agent, "settings.json"), '{"theme":"glass"}', { mode: 0o600 });
  writeFileSync(join(f.root, "config.json"), '{"ui.icons":"fixture-icons"}', { mode: 0o600 });
  vi.spyOn(provisionModule, "provision").mockImplementation(async (request, ports) => {
    await ports.confirm(request.peer.alias, request.confirmedProviders);
    return { code: 0, reason: "installed", operationId: request.operation.id, home: null, epoch: null, repairCommand: null, value: { hostingReady: true, permissionTightenings: 0 } };
  });
  const atPrompt: string[] = [];
  const ask = vi.fn(async () => { atPrompt.push(f.output()); return "yes"; });
  const result = await runProvisionCli({ root: f.root, target: "box-1.invalid", release: f.release, yes: false,
    consent: null, useDestinationAuth, noSettings: useDestinationAuth }, f.io, { tty: true, ask });
  expect(ask).toHaveBeenCalledOnce();
  expect(result.code, f.errors()).toBe(0);
  const [preview] = atPrompt;
  expect(preview).toContain(`theme file ${Buffer.byteLength(file)} bytes -> /home/fixture/install/agent/themes/glass.json`);
  expect(preview).toContain(useDestinationAuth ? "theme key left unchanged" : "theme key -> /home/fixture/install/agent/settings.json");
  expect(preview).toContain("Spider ui keys: ui.icons -> /home/fixture/state/config.json");
  expect(preview).not.toMatch(/fixture-color|fixture-icons/);
});

it("does not ask the adapter to set a pair when a theme file was refused", async () => {
  const home = "/home/fixture", agentDir = home + "/agent", globalRoot = home + "/state", npmPrefix = home + "/npm";
  const peer: Peer = { machineId: "00000000-0000-4000-8000-000000000002", alias: "box-1.invalid", globalRoot,
    node: home + "/node", pi: npmPrefix + "/bin/pi", cli: home + "/cli", core: home + "/hc" };
  const writes: unknown[] = [];
  const adapter = createHcProvisionAdapter({ peer, operationId: "look-attempt", destination: { home, agentDir, npmPrefix, supervisor: home + "/supervisor" },
    limits: DEFAULT_LIMITS, piProviders: [], transport: { transport: { async resolve() { return peer; } },
      async executeProvision(_target: Peer, request: Record<string, unknown>) {
        expect(request.action).toBe("install-look");
        writes.push(request.look);
        if ((request.look as { kind: string; name: string }).name === "night") {
          throw Object.assign(new Error("nonretryable look refusal"), { code: "unsafe-look-target" });
        }
        return true;
      },
    } as never });
  const files = { day: '{"name":"day"}', night: '{"name":"night"}' };
  const warnings = await adapter.installLook(peer, { theme: { name: "day/night", files } });
  expect(warnings).toContain("Destination pi theme left unchanged because its theme file could not be written.");
  expect(writes).toEqual([
    { kind: "theme-file", name: "day", file: files.day },
    { kind: "theme-file", name: "night", file: files.night },
  ]);
});

it("propagates look-settings-lock-held from the adapter so provisioning can retry", async () => {
  const home = "/home/fixture", agentDir = home + "/agent", globalRoot = home + "/state", npmPrefix = home + "/npm";
  const peer: Peer = { machineId: "00000000-0000-4000-8000-000000000002", alias: "box-1.invalid", globalRoot,
    node: home + "/node", pi: npmPrefix + "/bin/pi", cli: home + "/cli", core: home + "/hc" };
  const adapter = createHcProvisionAdapter({ peer, operationId: "look-lock", destination: { home, agentDir, npmPrefix, supervisor: home + "/supervisor" },
    limits: DEFAULT_LIMITS, piProviders: [], transport: { transport: { async resolve() { return peer; } },
      async executeProvision(_target: Peer, request: Record<string, unknown>) {
        if ((request.look as { kind: string }).kind === "theme-setting") {
          throw Object.assign(new Error("Provision request refused"), { code: "look-settings-lock-held" });
        }
        return true;
      },
    } as never });
  await expect(adapter.installLook(peer, { theme: { name: "dark" } })).rejects.toMatchObject({ code: "look-settings-lock-held" });
});

it("returns exit 3 with a retry hint naming the operation ID and no done journal row when settings.json.lock is held", async () => {
  const f = lookUpgradeFixture({ applyLook: true });
  const lock = f.destSettings + ".lock";
  mkdirSync(lock, { mode: 0o700 });
  expect(await main([...f.args, "--release", f.release], f.io)).toBe(3);
  expect(f.errors()).toContain("look-settings-lock-held");
  expect(f.output() + f.errors()).toContain("--operation-id look-upgrade");
  expect(openJournal(join(f.root, "roam", "journal.db")).read("look-upgrade-install").some(row => row.action === "done")).toBe(false);
  expect(JSON.parse(readFileSync(f.destSettings, "utf8"))).toEqual({ theme: "dark", defaultModel: "local" });
  expect(existsSync(f.pinnedLook)).toBe(true);
  // Once the lock clears, rerunning with the same operation ID finishes cleanly.
  rmSync(lock, { recursive: true });
  expect(await main(f.args, f.io), f.errors()).toBe(0);
  expect(JSON.parse(readFileSync(f.destSettings, "utf8"))).toEqual({ theme: "glass", defaultModel: "local" });
});
