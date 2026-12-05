import { afterEach, expect, it, vi } from "vitest";
import fs, { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createReplica } from "@spider/db-core/testutil";
import { main } from "../cli";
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
}, 5000);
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
}, 5000);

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
  expect(err).toContain("Installer permission tightenings: unavailable for this saved operation.");
  expect(out).not.toContain("permission-tightening.json");
}, 5000);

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
}, 5000);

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
}, 5000);

it("requires an explicit agent directory for a nonstandard prefix", async () => {
  const f = fixture(false), install = vi.spyOn(provisionModule, "provision");
  expect(await main(["roam", "provision", "box-1.invalid", "--use-destination-auth", "--yes", "--release", f.release], f.io), f.errors()).toBe(1);
  expect(f.errors()).toContain("provision-agent-directory-required"); expect(install).not.toHaveBeenCalled();
  expect(f.reads.mock.calls.filter(([, name]) => name === "auth.json")).toEqual([]);
}, 5000);
it("upgrades with only the look and refuses a replay with changed look data", async () => {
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
  writeFileSync(destSettings, '{"theme":"dark","defaultModel":"local"}', { mode: 0o600 });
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
  let lookWrites = 0;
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
          privateModes: true, bundledIntercom: true, intercomUnique: true, legacyDrained: true, federation: true,
          intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-private-agent", federation: "federation-v1", otherExtensions: [] } };
        if (["enrollment", "clear-secrets"].includes(String(request.action))) return true;
        if (request.action !== "install-look") throw new Error(`unexpected effect: ${request.action}`);
        lookWrites++;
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
  const args = ["roam", "upgrade", "box-1.invalid", "--use-destination-auth", "--yes", "--no-settings",
    "--skill", "fixture", "--release", f.release, "--operation-id", "look-upgrade"];
  expect(await main(args, f.io), f.errors()).toBe(0);
  expect(JSON.parse(readFileSync(destSettings, "utf8"))).toEqual({ theme: "glass", defaultModel: "local" });
  expect(JSON.parse(readFileSync(destConfig, "utf8"))).toEqual({ "ui.icons": "nerd", "ui.spiderGlyphs": true, keep: true });
  expect(readFileSync(join(agent, "themes", "glass.json"), "utf8")).toBe(themeFile);
  expect(readFileSync(destAuth, "utf8")).toBe("unchanged sign-in");
  expect(lookWrites).toBeGreaterThan(0);

  const applied = lookWrites;
  expect(await main(args, f.io), f.errors()).toBe(0);
  const replace = (path: string, text: string) => {
    const temporary = join(f.root, "look-edit.json");
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, path);
  };
  const refuseChangedLook = async () => {
    const before = f.errors().length;
    expect(await main(args, f.io)).toBe(1);
    expect(f.errors().slice(before)).toContain("provision-operation-arguments-changed");
  };
  replace(theme, '{"name":"glass","colors":{"text":"new"}}');
  await refuseChangedLook();
  replace(theme, themeFile);
  replace(config, '{"ui.icons":"fallback","ui.spiderGlyphs":true}');
  await refuseChangedLook();
  expect(lookWrites).toBe(applied);
  expect(forbidden).toEqual([]);
  expect(f.output() + f.errors()).not.toContain("fixture-only");
}, 5000);
