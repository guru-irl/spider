import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as coreClient from "../../../herdr/src/client/hc";
import * as liveness from "../../../herdr/src/client/liveness";
import { HerdrError } from "../../../herdr/src/client/parse";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { openPeerReservations, type EnrollmentReservation, type FreshEnrollmentRequest } from "../peer-reservations";
import * as transportModule from "../transport";
import type { ProvisionTransport } from "../transport";
import { BOOTSTRAP_HOME_SCRIPT, BOOTSTRAP_AGENT_DIRECTORY_SCRIPT, BOOTSTRAP_SCRIPT, BOOTSTRAP_SETTINGS_SCRIPT } from "../bootstrap-script";
import { selectedSettingsDigests } from "../selected-files";
import type { Journal, Peer } from "../contracts";
import { bootstrapPeer, inventoryEnvelope } from "./bootstrap-fixture";

type CoreFence = { local: string; remote: string };
const coreFence: CoreFence = { local: "local-core", remote: "remote-core" };
const create = transportModule.createProvisionTransport;
function enrollmentFor(peer: Peer): EnrollmentReservation {
  return { version: 1, hubMachineId: "00000000-0000-4000-8000-000000000002", machineId: peer.machineId, alias: peer.alias,
    paths: { node: peer.node, core: peer.core, globalRoot: peer.globalRoot, npmPrefix: "/home/fixture/install",
      agentDir: peer.agentDir ?? "/home/fixture/agent" }, core: coreFence, operationId: "op" };
}

afterEach(() => { vi.restoreAllMocks(); });

function fixture(peer: Peer = bootstrapPeer) {
  const actions: { action: string; result: Parameters<Journal["record"]>[2] }[] = [];
  const calls: { argv: readonly string[]; stdin?: Buffer }[] = [], controlCalls: (readonly string[])[] = [], events: string[] = [];
  const state = { remoteCore: "remote-core", replaceDuringCall: false,
    reply: { version: 1, kind: "identity", coreId: "remote-core", machineId: bootstrapPeer.machineId } as Record<string, unknown>,
    provisionReply: { version: 1, kind: "provision", value: true } as Record<string, unknown>, provisionError: null as Error | null,
    agentDirectoryReply: { version: 1, kind: "agent-directory", value: "default" } as Record<string, unknown>,
    settingsReply: { version: 1, kind: "settings-preview", value: { fingerprint: "a".repeat(64), digests: ["b".repeat(64)] } } as Record<string, unknown>,
    runError: null as Error | null };
  const journal: Journal = {
    begin() { return { kind: "pending", result: null }; },
    record(_id, action, result) { actions.push({ action, result }); },
    read() { return actions; },
  };
  vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
  vi.spyOn(coreClient, "invokeCli").mockImplementation(async (_binary, argv) => {
    events.push(argv[0]); controlCalls.push(argv);
    if (argv[0] === "run") { if (state.runError) throw state.runError; return { address: "box-1.invalid/t1" }; }
    return argv[0] === "server" ? { core: { id: "local-core" }, version: "0.1.16" }
      : { machines: [{ name: bootstrapPeer.alias, id: state.remoteCore }] };
  });
  vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, options) => {
    calls.push({ argv, stdin: options.stdin && Buffer.from(options.stdin) }); events.push("identity");
    if (argv.includes("cat")) return Buffer.from(JSON.stringify({ machineId: bootstrapPeer.machineId }));
    if (state.replaceDuringCall) state.remoteCore = "replacement-core";
    if (argv.includes(BOOTSTRAP_HOME_SCRIPT)) return Buffer.from(JSON.stringify("/home/fixture"));
    if (argv.includes(BOOTSTRAP_AGENT_DIRECTORY_SCRIPT)) return Buffer.from(JSON.stringify(state.agentDirectoryReply));
    if (argv.includes(BOOTSTRAP_SETTINGS_SCRIPT)) return Buffer.from(JSON.stringify(state.settingsReply));
    if (argv.includes(BOOTSTRAP_SCRIPT)) return Buffer.from(JSON.stringify(inventoryEnvelope()));
    const request = JSON.parse(options.stdin!.toString("utf8")) as { action?: string };
    if (request.action && state.provisionError) throw state.provisionError;
    return Buffer.from(JSON.stringify(request.action ? state.provisionReply : state.reply));
  });
  const fixtureRoot = process.env.SPIDER_GLOBAL_ROOT ?? resolve(".spider/scratch/fx/global");
  mkdirSync(fixtureRoot, { recursive: true, mode: 0o700 });
  const options = { binary: "/fixture/hc", env: { HC_SOCKET: resolve(fixtureRoot, "provision-fixture.sock"), HC_SESSION: "fixture" }, enrolled: [peer] };
  const consent = (peer: Peer = bootstrapPeer) => journal.record("op-1", "provision-consent", { target: peer.alias, machineId: peer.machineId, approved: true, providers: ["github-copilot"] });
  return { actions, calls, controlCalls, events, state, journal, options, consent };
}

it.each(["release", "direct"] as const)("reports missing Node type stripping through %s provisioning", async path => {
  const f = fixture(); f.consent();
  const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const getBuiltin = process.getBuiltinModule.bind(process);
  const withoutStrip = { ...getBuiltin("node:module"), stripTypeScriptTypes: undefined };
  vi.spyOn(process, "getBuiltinModule").mockImplementation(
    ((id: string) => id === "node:module" ? withoutStrip : getBuiltin(id)) as typeof process.getBuiltinModule,
  );
  const before = f.calls.length;
  const operation = path === "release"
    ? port.launchRelease(handle, "op-1", `${bootstrapPeer.globalRoot}/roam/provision/op-1/release-request`)
    : port.executeProvision(handle, { action: "clear-secrets", operationId: "op-1", machineId: bootstrapPeer.machineId,
      globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi });
  await expect(operation).rejects.toMatchObject({
    name: "UnsupportedProvisioningNodeError",
    code: "node-type-stripping-unavailable",
    message: "Node's stripTypeScriptTypes feature is unavailable; provisioning needs a Node version that provides it.",
  });
  expect(f.calls).toHaveLength(before);
  expect(f.controlCalls.some(call => call[0] === "run")).toBe(false);
});

it("accepts only destination-bound private-mode preview plans", async () => {
  const f = fixture(), port = create!(f.options, f.journal), home = "/home/fixture", root = `${home}/.pi/agent`;
  const agentModes = { authPresent: true, repairs: [{ path: `${root}/settings.json`, uid: 1000, before: 0o664, after: 0o600 }] };
  f.state.settingsReply = { version: 1, kind: "settings-preview", value: { fingerprint: "a".repeat(64), digests: [], agentModes } };
  await expect(port.previewSettings(bootstrapPeer, home, [], 1024, coreFence)).resolves.toEqual({ fingerprint: "a".repeat(64), changedKeys: [], agentModes });
  for (const repairs of [
    [{ ...agentModes.repairs[0], path: "/etc/fixture" }], [{ ...agentModes.repairs[0], before: 0o464 }], [{ ...agentModes.repairs[0], uid: -1 }],
    [{ ...agentModes.repairs[0], path: `${root}/spoof\u202e` }], [{ ...agentModes.repairs[0], after: 0o644 }],
  ]) {
    f.state.settingsReply = { version: 1, kind: "settings-preview", value: { fingerprint: "a".repeat(64), digests: [], agentModes: { authPresent: true, repairs } } };
    await expect(port.previewSettings(bootstrapPeer, home, [], 1024, coreFence)).rejects.toMatchObject({ code: "invalid-bootstrap-reply" });
  }
});

it("consent-fences private-mode repair and validates its per-path JSON result", async () => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "agent-private-modes", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, pi: bootstrapPeer.pi, cli: bootstrapPeer.cli, home: "/home/fixture", agentDir: "/home/fixture/.pi/agent" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "consent-required" });
  f.consent(); const repairs = [{ path: `${request.agentDir}/settings.json`, uid: 1000, before: 0o664, after: 0o600 }];
  f.state.provisionReply = { version: 1, kind: "provision", value: repairs };
  await expect(port.executeProvision(handle, request)).resolves.toEqual(repairs);
  f.state.provisionReply = { version: 1, kind: "provision", value: [{ ...repairs[0], path: "/etc/fixture" }] };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
});

it("rejects the retired pair-unit repair action even with consent", async () => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "pair-unit-repair", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, pi: bootstrapPeer.pi, cli: bootstrapPeer.cli, home: "/home/fixture", agentDir: "/home/fixture/.pi/agent" };
  f.consent();
  const before = f.calls.length;
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-request" });
  expect(f.calls).toHaveLength(before);
});

it("preserves validated agent-mode refusals from previews and installer replies", async () => {
  const f = fixture(), port = create!(f.options, f.journal), details = { path: "/home/fixture/.pi/agent/settings.json", mode: 0o664, uid: 1001, problem: "owner" };
  f.state.settingsReply = { version: 1, kind: "settings-preview", error: "unsafe-destination", details };
  await expect(port.previewSettings(bootstrapPeer, "/home/fixture", [], 1024, coreFence)).rejects.toMatchObject({ code: "unsafe-destination", details });
  f.consent(); const handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "agent-private-modes", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, pi: bootstrapPeer.pi, cli: bootstrapPeer.cli, home: "/home/fixture", agentDir: "/home/fixture/.pi/agent" };
  f.state.provisionReply = { version: 1, kind: "provision", error: "unsafe-destination", details };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "unsafe-destination", details });
  f.state.provisionReply = { version: 1, kind: "provision", error: "unsafe-destination", details: { ...details, path: "/etc/fixture" } };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
});

it("preserves destination-bound install refusals and exact repair advice", async () => {
  const f = fixture(), port = create!(f.options, f.journal); f.consent();
  const handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "release-prepare", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, pi: bootstrapPeer.pi, cli: bootstrapPeer.cli, home: "/home/fixture", agentDir: "/home/fixture/.pi/agent", npmPrefix: "/home/fixture/install/prefix" };
  const details = { path: "/home/fixture/install", mode: 0o775, uid: 1000, problem: "writable-parent" };
  f.state.provisionReply = { version: 1, kind: "provision", error: "unsafe-destination", details };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "unsafe-destination", details,
    message: "unsafe-destination (/home/fixture/install; mode 0775; uid 1000; writable-parent). Run chmod go-w '/home/fixture/install', then reprovision." });
  for (const path of ["/etc/fixture", "/home/fixture/unrelated", "/home/fixture/install/spoof\u202e"]) {
    f.state.provisionReply = { version: 1, kind: "provision", error: "unsafe-destination", details: { ...details, path } };
    await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  }
});

it("checks the target agent directory read-only before enrollment and rejects untrusted replies", async () => {
  const f = fixture(), port = create!(f.options, f.journal);
  expect(port.probeAgentDirectory).toBeTypeOf("function");
  expect(await port.probeAgentDirectory(bootstrapPeer, "/home/fixture")).toEqual({ status: "default", core: coreFence });
  const call = f.calls.at(-1)!;
  expect(call.argv).toContain(BOOTSTRAP_AGENT_DIRECTORY_SCRIPT);
  expect(JSON.parse(call.stdin!.toString("utf8"))).toEqual({ home: "/home/fixture" });
  expect(f.events.slice(-5)).toEqual(["server", "machine", "identity", "server", "machine"]);
  f.state.agentDirectoryReply = { version: 1, kind: "agent-directory", value: "custom" };
  expect(await port.probeAgentDirectory(bootstrapPeer, "/home/fixture")).toEqual({ status: "custom", core: coreFence });
  f.state.agentDirectoryReply = { version: 1, kind: "agent-directory", value: "fixture-secret" };
  await expect(port.probeAgentDirectory(bootstrapPeer, "/home/fixture")).rejects.toMatchObject({ code: "invalid-bootstrap-reply" });
  const before = f.calls.length;
  await expect(port.probeAgentDirectory(bootstrapPeer, "relative")).rejects.toMatchObject({ code: "invalid-bootstrap-request" });
  expect(f.calls).toHaveLength(before);
  f.state.agentDirectoryReply = { version: 1, kind: "agent-directory", value: "default" }; f.state.replaceDuringCall = true;
  await expect(port.probeAgentDirectory(bootstrapPeer, "/home/fixture")).rejects.toMatchObject({ code: "core-changed" });
}, 5000);

it("preserves safe configured-root owner refusals", async () => {
  const peer = { ...bootstrapPeer, agentDir: "/home/fixture/custom-agent" }, f = fixture(peer), port = create!(f.options, f.journal);
  const details = { path: peer.agentDir, mode: 0o775, uid: 1001, problem: "owner" };
  f.state.agentDirectoryReply = { version: 1, kind: "agent-directory", error: "unsafe-destination", details };
  await expect(port.probeAgentDirectory(peer, "/home/fixture")).rejects.toMatchObject({ code: "unsafe-destination", details });
  f.state.agentDirectoryReply = { version: 1, kind: "agent-directory", error: "unsafe-destination", details: { ...details, path: "/etc/fixture" } };
  await expect(port.probeAgentDirectory(peer, "/home/fixture")).rejects.toMatchObject({ code: "invalid-bootstrap-reply" });
});

it("validates configured agent-directory permission errors", async () => {
  const peer = { ...bootstrapPeer, agentDir: "/home/fixture/custom-agent" }, f = fixture(peer), port = create!(f.options, f.journal);
  f.state.agentDirectoryReply = { version: 1, kind: "agent-directory", error: "destination-permissions-unsafe", path: "/home/fixture/custom-agent" };
  await expect(port.probeAgentDirectory(peer, "/home/fixture")).rejects.toMatchObject({
    code: "destination-permissions-unsafe", details: { path: "/home/fixture/custom-agent" } });
  f.state.agentDirectoryReply = { version: 1, kind: "agent-directory", error: "destination-permissions-unsafe", path: "/etc/fixture" };
  await expect(port.probeAgentDirectory(peer, "/home/fixture")).rejects.toMatchObject({ code: "invalid-bootstrap-reply" });
}, 5000);

it("does not send source settings value digests to the box before consent", async () => {
  const f = fixture(), port = create!(f.options, f.journal), entries = [{ path: ["theme"], sha256: "c".repeat(64) }];
  f.state.settingsReply = { version: 1, kind: "settings-preview", value: { fingerprint: "a".repeat(64), digests: ["b".repeat(64)] } };
  await port.previewSettings(bootstrapPeer, "/home/fixture", entries, 1024, { local: "local-core", remote: "remote-core" });
  const request = f.calls.find(call => call.argv.includes(BOOTSTRAP_SETTINGS_SCRIPT));
  expect(request).toBeTruthy(); expect(request!.stdin!.toString("utf8")).not.toContain(entries[0].sha256);
}, 5000);

it("runs the actual settings probe through transport without sending source-value hashes", async () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "settings-transport-")), home = join(root, "home"), agent = join(home, ".pi", "agent");
  mkdirSync(agent, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(agent, "settings.json"), '{"theme":"box-value","defaultModel":"shared-value","defaultProjectTrust":"never"}', { mode: 0o600 });
    const entries = selectedSettingsDigests({ path: "settings.json", bytes: Buffer.from('{"theme":"source-value","defaultModel":"shared-value"}'), mode: 0o600 });
    const f = fixture(), port = create!(f.options, f.journal); let request = "";
    vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, options) => {
      expect(argv).toContain(BOOTSTRAP_SETTINGS_SCRIPT); request = options.stdin!.toString("utf8");
      const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", BOOTSTRAP_SETTINGS_SCRIPT],
        { input: options.stdin, env: { ...process.env, HOME: home }, cwd: home, encoding: "utf8", timeout: 3000 });
      expect(child.status).toBe(0); expect(child.stderr).toBe(""); return Buffer.from(child.stdout);
    });
    const preview = await port.previewSettings(bootstrapPeer, home, entries, 1024 * 1024, coreFence);
    expect(preview.changedKeys).toEqual(["theme"]); expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(request).not.toContain("source-value"); for (const entry of entries) expect(request).not.toContain(entry.sha256);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 5000);

it("plans an agent directory repair read-only but refuses a writable shared parent", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "settings-mode-")), home = join(root, "home"), agent = join(home, ".pi", "agent");
  mkdirSync(agent, { recursive: true, mode: 0o700 }); chmodSync(agent, 0o775);
  try {
    const f = fixture(), port = create!(f.options, f.journal);
    vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, options) => {
      expect(argv).toContain(BOOTSTRAP_SETTINGS_SCRIPT);
      const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", BOOTSTRAP_SETTINGS_SCRIPT],
        { input: options.stdin, env: { ...process.env, HOME: home }, cwd: home, encoding: "utf8", timeout: 3000 });
      expect(child.status).toBe(0); expect(child.stderr).toBe(""); return Buffer.from(child.stdout);
    });
    await expect(port.previewSettings(bootstrapPeer, home, [], 1024 * 1024, coreFence))
      .resolves.toMatchObject({ agentModes: { authPresent: false, repairs: [{ path: agent, uid: process.getuid!(), before: 0o775, after: 0o700 }] } });
    expect(lstatSync(agent).mode & 0o777).toBe(0o775);
    chmodSync(agent, 0o755);
    await expect(port.previewSettings(bootstrapPeer, home, [], 1024 * 1024, coreFence))
      .resolves.toMatchObject({ changedKeys: [], agentModes: { repairs: [{ path: agent, uid: process.getuid!(), before: 0o755, after: 0o700 }] } });
    chmodSync(join(home, ".pi"), 0o775);
    await expect(port.previewSettings(bootstrapPeer, home, [], 1024 * 1024, coreFence))
      .rejects.toMatchObject({ code: "destination-permissions-unsafe", details: { path: join(home, ".pi") } });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 5000);

it.each(["extensions", "themes", "skills/sample"])("discovers writable %s in the real read-only preview", async relative => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "preview-parent-")), home = join(root, "home"), agent = join(home, ".pi", "agent");
  const unsafe = join(agent, relative); mkdirSync(unsafe, { recursive: true, mode: 0o700 }); chmodSync(unsafe, 0o775);
  try {
    const f = fixture(), port = create!(f.options, f.journal);
    vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, options) => {
      expect(argv).toContain(BOOTSTRAP_SETTINGS_SCRIPT);
      const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", BOOTSTRAP_SETTINGS_SCRIPT],
        { input: options.stdin, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 3000 });
      expect(child.status).toBe(0); expect(child.stderr).toBe(""); return Buffer.from(child.stdout);
    });
    const selected = relative === "extensions" ? [] : [`${relative}/sample.json`];
    await expect(port.previewSettings(bootstrapPeer, home, [], 1024, coreFence, selected)).resolves.toMatchObject({
      agentModes: { repairs: [{ path: unsafe, uid: process.getuid!(), before: 0o775, after: 0o700 }] } });
    expect(lstatSync(unsafe).mode & 0o777).toBe(0o775);
    expect(f.actions).toEqual([]);
    expect(() => lstatSync(join(agent, "settings.json"))).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each(["\u009b", "\u061c", "\u202e"])("does not report a display-spoofing path from the real preview %j", control => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "preview-display-")), home = join(root, "home"), agent = join(home, ".pi/agent");
  const unsafe = join(agent, `skills/${control}name`); mkdirSync(unsafe, { recursive: true, mode: 0o700 }); chmodSync(unsafe, 0o775);
  try {
    const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", BOOTSTRAP_SETTINGS_SCRIPT], {
      input: JSON.stringify({ home, agentDir: agent, paths: [], maximum: 1024, selectedPaths: [`skills/${control}name/SKILL.md`] }),
      env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 3000,
    });
    expect(child.status).toBe(0); expect(JSON.parse(child.stdout)).toEqual({ version: 1, kind: "settings-preview", error: "unsafe-destination" });
    expect(lstatSync(unsafe).mode & 0o777).toBe(0o775);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("binds permission replies and recursive flags to the action and exact package root", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi,
    home: "/home/fixture", agentDir: "/home/fixture/.pi/agent", npmPrefix: "/home/fixture/prefix" };
  const pi = "/home/fixture/prefix/lib/node_modules/@earendil-works/pi-coding-agent";
  for (const path of [pi, `/home/fixture/prefix/spider-releases/${"a".repeat(64)}`]) {
    f.state.provisionReply = { version: 1, kind: "provision", error: "destination-permissions-unsafe", path, recursive: true };
    await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "destination-permissions-unsafe", details: { path, recursive: true } });
  }
  for (const [action, path, recursive] of [
    ["release-observe", "/home/fixture/.pi/agent", undefined], ["switchover", "/home/fixture/prefix", undefined],
    ["release-observe", "/home/fixture/prefix", true], ["release-observe", `${pi}/child`, true],
    ["switchover", "/home/fixture/.pi/agent/extensions", true], ["release-observe", pi, false],
  ]) {
    f.state.provisionReply = { version: 1, kind: "provision", error: "destination-permissions-unsafe", path, ...(recursive === undefined ? {} : { recursive }) };
    await expect(port.executeProvision(handle, { ...request, action })).rejects.toMatchObject({ code: "invalid-provision-reply" });
  }
});

it("accepts only a bounded, path-free permission-tightening count from the box", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "permission-summary", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  for (const changed of [0, 3, 1_000_000]) {
    f.state.provisionReply = { version: 1, kind: "provision", value: { changed } };
    await expect(port.executeProvision(handle, request)).resolves.toEqual({ changed });
  }
  for (const value of [{ changed: -1 }, { changed: 1.5 }, { changed: 1_000_001 }, { changed: "3" }, { changed: 0, path: "/fixture/private" }, null]) {
    f.state.provisionReply = { version: 1, kind: "provision", value };
    await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  }
}, 5000);

it("validates destination permission paths from provisioning replies", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "switchover", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi,
    home: "/home/fixture", agentDir: "/home/fixture/.pi/agent", npmPrefix: "/home/fixture/.local" };
  f.state.provisionReply = { version: 1, kind: "provision", error: "destination-permissions-unsafe", path: "/home/fixture/.pi/agent/extensions" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "destination-permissions-unsafe",
    details: { path: "/home/fixture/.pi/agent/extensions" } });
  for (const path of ["/etc/fixture", "/home/fixture/.pi/agent-other", "/home/fixture/.pi/agent/../private", "/home/fixture/.pi/agent/unsafe\nname"]) {
    f.state.provisionReply = { version: 1, kind: "provision", error: "destination-permissions-unsafe", path };
    await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  }
  f.state.provisionReply = { version: 1, kind: "provision", error: "destination-permissions-unsafe", path: "/home/fixture/.local/spider-releases/abc" };
  await expect(port.executeProvision(handle, { ...request, action: "release-observe" })).rejects.toMatchObject({
    code: "destination-permissions-unsafe", details: { path: "/home/fixture/.local/spider-releases/abc" } });
}, 5000);

it("core-fences the read-only settings preview and sends only key paths", async () => {
  const f = fixture(), port = create!(f.options, f.journal);
  expect(port.previewSettings).toBeTypeOf("function");
  const entries = selectedSettingsDigests({ path: "settings.json", bytes: Buffer.from('{"theme":"fixture-sensitive-value"}'), mode: 0o600 });
  expect(await port.previewSettings(bootstrapPeer, "/home/fixture", entries, 1024 * 1024, coreFence))
    .toEqual({ fingerprint: "a".repeat(64), changedKeys: ["theme"] });
  const call = f.calls.at(-1)!;
  expect(call.argv).toContain(BOOTSTRAP_SETTINGS_SCRIPT); expect(call.argv).toContain("--stdin");
  expect(JSON.parse(call.stdin!.toString("utf8"))).toEqual({ home: "/home/fixture", agentDir: "/home/fixture/.pi/agent", paths: entries.map(entry => entry.path), maximum: 1024 * 1024 });
  expect(JSON.stringify(call.argv)).not.toContain("fixture-sensitive-value"); expect(call.stdin!.toString("utf8")).not.toContain("fixture-sensitive-value");
  expect(f.events.slice(-5)).toEqual(["server", "machine", "identity", "server", "machine"]);
  f.state.settingsReply = { version: 1, kind: "settings-preview", error: "invalid-destination-settings" };
  await expect(port.previewSettings(bootstrapPeer, "/home/fixture", entries, 1024 * 1024, coreFence)).rejects.toMatchObject({ code: "invalid-destination-settings" });
  f.state.settingsReply = { version: 1, kind: "settings-preview", error: "fixture-secret" };
  await expect(port.previewSettings(bootstrapPeer, "/home/fixture", entries, 1024 * 1024, coreFence)).rejects.toMatchObject({ code: "invalid-bootstrap-reply" });
  f.state.settingsReply = { version: 1, kind: "settings-preview", value: { fingerprint: "a".repeat(64), digests: ["defaultProjectTrust"] } };
  await expect(port.previewSettings(bootstrapPeer, "/home/fixture", entries, 1024 * 1024, coreFence)).rejects.toMatchObject({ code: "invalid-bootstrap-reply" });
  f.state.settingsReply = { version: 1, kind: "settings-preview", value: { fingerprint: "a".repeat(64), digests: [entries[0].sha256] } };
  expect(await port.previewSettings(bootstrapPeer, "/home/fixture", entries, 1024 * 1024, coreFence)).toEqual({ fingerprint: "a".repeat(64), changedKeys: [] });
  f.state.replaceDuringCall = true;
  await expect(port.previewSettings(bootstrapPeer, "/home/fixture", entries, 1024 * 1024, coreFence)).rejects.toMatchObject({ code: "core-changed" });
}, 5000);

it("refuses a core replacement between the directory probe, inventory, and identity claim", async () => {
  const f = fixture(), port = create!(f.options, f.journal), probe = await port.probeAgentDirectory(bootstrapPeer, "/home/fixture");
  expect(probe).toEqual({ status: "default", core: coreFence });
  expect(await port.transport.bootstrapProbe(bootstrapPeer, "inventory", { timeoutMs: 1000, maxBytes: 65536, expectedCore: probe.core })).toEqual(inventoryEnvelope().value);
  f.consent(); f.state.remoteCore = "replacement-core"; const before = f.calls.length;
  await expect(port.claimIdentity(bootstrapPeer, "op-1", probe.core)).rejects.toMatchObject({ code: "core-changed" });
  await expect(port.transport.bootstrapProbe(bootstrapPeer, "inventory", { timeoutMs: 1000, maxBytes: 65536, expectedCore: probe.core })).rejects.toMatchObject({ code: "core-changed" });
  expect(f.calls).toHaveLength(before);
}, 5000);

it("pins an enrolled intercom peer to its observed machine and permanent core", async () => {
  const f = fixture(), port = create!(f.options, f.journal) as ProvisionTransport & { pinIntercomPeer?: (peer: Peer) => Promise<{ handle: Peer; machineId: string; coreId: string }> };
  expect(port.pinIntercomPeer).toBeTypeOf("function");
  const pin = await port.pinIntercomPeer!(bootstrapPeer);
  expect(pin).toMatchObject({ machineId: bootstrapPeer.machineId, coreId: "remote-core" });
  expect(pin.handle).not.toBe(bootstrapPeer);
  f.state.remoteCore = "replacement-core";
  await expect(port.transport.exec(pin.handle, ["roam", "observe", "doctor"], { timeoutMs: 1000, maxBytes: 4096 })).rejects.toMatchObject({ code: "core-changed" });
}, 5000);

it("does not resolve a different core after claiming an identity", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal);
  await port.claimIdentity(bootstrapPeer, "op-1", coreFence);
  f.state.remoteCore = "replacement-core";
  await expect(port.transport.resolve(bootstrapPeer)).rejects.toMatchObject({ code: "core-changed" });
  const before = f.calls.length;
  await expect(port.transport.bootstrapProbe(bootstrapPeer, "inventory")).rejects.toMatchObject({ code: "core-changed" });
  expect(f.calls).toHaveLength(before);
}, 5000);

it("starts provisioning and inventory nodes at idle priority", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "priority-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const executable = (name: string, text: string) => {
    const file = join(root, name); writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o700 }); return file;
  };
  executable("nice", '[ "$1" = -n ] && [ "$2" = 19 ] || exit 4; shift 2; export TEST_NICE=19; exec "$@"');
  executable("ionice", '[ "$1" = -c3 ] || exit 5; shift; export TEST_IO=idle; exec "$@"');
  const node = executable("node-fixture", 'printf "%s %s" "$TEST_NICE" "$TEST_IO"');
  const f = fixture(); f.consent();
  const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  await port.launchRelease(handle, "op-1", `${bootstrapPeer.globalRoot}/roam/provision/op-1/release-request`);
  const launch = f.controlCalls.find(call => call[0] === "run")!;
  await port.executeProvision(handle, { action: "clear-secrets", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi });
  const exec = f.calls.at(-1)!.argv;
  await port.transport.bootstrapProbe(bootstrapPeer, "inventory");
  const inventory = f.calls.at(-1)!.argv;
  for (const call of [launch, exec, inventory]) {
    const command = call.slice(call.indexOf("--") + 1).map(arg => arg === bootstrapPeer.node ? node : arg);
    const result = spawnSync(command[0], command.slice(1), { encoding: "utf8", env: { ...process.env, PATH: `${root}:/usr/bin:/bin` } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("19 idle");
  }
});

it.each(["nice-only", "neither"] as const)("keeps enrollment available with %s priority tools", async mode => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "priority-fallback-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (mode === "nice-only") writeFileSync(join(root, "nice"), '#!/bin/sh\n[ "$1" = -n ] && [ "$2" = 19 ] || exit 4; shift 2; export TEST_NICE=19; exec "$@"\n', { mode: 0o700 });
  const node = join(root, "node-fixture");
  writeFileSync(node, '#!/bin/sh\nprintf "%s" "${TEST_NICE:-default}"\n', { mode: 0o700 });
  const f = fixture(); f.consent();
  const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  await port.executeProvision(handle, { action: "clear-secrets", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi });
  const args = f.calls.at(-1)!.argv;
  const command = args.slice(args.indexOf("--") + 1).map(arg => arg === bootstrapPeer.node ? node : arg);
  const result = spawnSync(command[0], command.slice(1), { encoding: "utf8", env: { ...process.env, PATH: root, TEST_NICE: "" } });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(mode === "nice-only" ? "19" : "default");
});

it("launches both provisioning paths as JavaScript modules", async () => {
  const f = fixture(); f.consent();
  const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const requestFile = `${bootstrapPeer.globalRoot}/roam/provision/op-1/release-request`;
  await port.launchRelease(handle, "op-1", requestFile);
  const launch = f.controlCalls.find(call => call[0] === "run")!;
  expect(launch.slice(launch.indexOf("--") + 1)).toEqual([
    "/bin/sh", "-c", expect.any(String), "sh", bootstrapPeer.node, "--input-type=module", "-e", expect.any(String), requestFile,
  ]);

  await port.executeProvision(handle, { action: "clear-secrets", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi });
  const exec = f.calls.at(-1)!.argv;
  expect(exec.slice(exec.indexOf("--") + 1)).toEqual([
    "/bin/sh", "-c", expect.any(String), "sh", bootstrapPeer.node, "--input-type=module", "-e", expect.any(String),
  ]);
});

it("launches only a consented release in a labelled outliving background terminal", async () => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = `${bootstrapPeer.globalRoot}/roam/provision/op-1/release-request`;
  await expect(port.launchRelease(handle, "op-1", request)).rejects.toMatchObject({ code: "consent-required" });
  f.consent(); expect(await port.launchRelease(handle, "op-1", request)).toEqual({ terminal: "box-1.invalid/t1" });
  const argv = f.controlCalls.find(call => call[0] === "run")!;
  expect(argv).toEqual(expect.arrayContaining(["--bg", "--no-notify", "--outlive-parent", "--no-parent", "--label", "spider.operation=op-1", `spider.machine=${bootstrapPeer.machineId}`]));
  expect(argv.at(-1)).toBe(request);
  expect(f.events.slice(-5)).toEqual(["server", "machine", "run", "server", "machine"]);
  await expect(port.launchRelease(handle, "op-1", `${request}-other`)).rejects.toMatchObject({ code: "invalid-provision-request" });
  await expect(port.executeProvision(handle, { action: "release", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi })).rejects.toMatchObject({ code: "invalid-provision-request" });
}, 5000);

it("reconciles an uncertain launch using a validated core-fenced receipt", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.state.runError = Object.assign(new Error("fixture launch response lost"), { name: "UnsupportedProvisioningNodeError" });
  const requestFile = `${bootstrapPeer.globalRoot}/roam/provision/op-1/release-request`;
  await expect(port.launchRelease(handle, "op-1", requestFile)).rejects.toMatchObject({ code: "release-launch-uncertain" });
  const value = { pi: bootstrapPeer.pi, cli: bootstrapPeer.cli, supervisor: "/home/fixture/.local/supervisor.mjs" };
  f.state.provisionReply = { version: 1, kind: "provision", value: { state: "finished", value } };
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, supervisor: value.supervisor };
  expect(await port.executeProvision(handle, request)).toEqual({ state: "finished", value });
  expect(f.controlCalls.filter(call => call[0] === "run")).toHaveLength(1);
  expect(f.events.slice(-5)).toEqual(["server", "machine", "identity", "server", "machine"]);
  f.state.provisionReply = { version: 1, kind: "provision", value: { state: "finished", value: { ...value, cli: "/different" } } };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
}, 5000);

it.each(["core-pin-required", "core-pin-invalid", "core-pin-conflict", "core-pin-changed", "core-pin-in-use", "core-pin-busy"])("reports %s without invalidating the resolved peer", async reason => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "enrollment", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  f.state.provisionReply = { version: 1, kind: "provision", error: reason };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: reason });
  f.state.provisionReply = { version: 1, kind: "provision", value: "already-enrolled" };
  expect(await port.executeProvision(handle, request)).toBe("already-enrolled");
});

it("reports unfiltered release evidence from the destination", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  f.state.provisionReply = { version: 1, kind: "provision", error: "release-evidence-unfiltered" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "release-evidence-unfiltered" });
}, 5000);

it("accepts a missing adjacent npm release receipt", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  f.state.provisionReply = { version: 1, kind: "provision", value: { state: "failed", reason: "npm-not-found" } };
  expect(await port.executeProvision(handle, request)).toEqual({ state: "failed", reason: "npm-not-found" });
}, 5000);

it("accepts npm installation failure without admitting stderr into the reply", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  f.state.provisionReply = { version: 1, kind: "provision", value: { state: "failed", reason: "npm-install-failed" } };
  expect(await port.executeProvision(handle, request)).toEqual({ state: "failed", reason: "npm-install-failed" });
  f.state.provisionReply = { version: 1, kind: "provision", value: { state: "failed", reason: "npm-install-failed", stderrTail: "fixture-private" } };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  f.state.provisionReply = { version: 1, kind: "provision", value: { state: "failed", reason: "npm-install-failed",
    diagnostic: { step: "pi", exitCode: 1, signal: null, npmCode: "E404", packageName: "sample" } } };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
}, 5000);

it("accepts legacy provision failures and carries only validated cause details", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  const base = { version: 1, kind: "provision", error: "provision-failed" };
  f.state.provisionReply = base;
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "provision-failed", details: undefined });
  for (const cause of [{ errno: "ENOENT" }, { name: "SyntaxError" }]) {
    f.state.provisionReply = { ...base, cause };
    await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "provision-failed", details: { cause } });
  }
});

it("rejects malformed or misplaced causes as invalid provision replies", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  const base = { version: 1, kind: "provision", error: "provision-failed" };
  const invalid = [
    ...[null, "ENOENT", [], {}, { errno: 2 }, { errno: `E${"A".repeat(32)}` }, { errno: "ENOENT\n" },
      { name: "CustomError" }, { name: "Error", message: "fixture-private" }, { name: "Error", errno: "ENOENT" }]
      .map(cause => ({ ...base, cause })),
    { ...base, cause: { errno: "ENOENT" }, message: "fixture-private" },
    { ...base, error: "command-failed", cause: { name: "Error" } },
    { ...base, error: "unknown-from-old-release", cause: { name: "Error" } },
    { ...base, error: "unknown-from-old-release" },
    { ...base, error: "unknown from old release" },
    { ...base, error: "a".repeat(65) },
    { version: 1, kind: "provision", value: { state: "started" }, cause: { name: "Error" } },
  ];
  for (const reply of invalid) {
    f.state.provisionReply = reply;
    await expect(port.executeProvision(handle, request), JSON.stringify(reply)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  }
});

it("reports only a valid blocking operation from a release-in-progress reply", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "clear-secrets", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  f.state.provisionReply = { version: 1, kind: "provision", error: "release-in-progress", operationId: "previous-op" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "release-in-progress", details: { blockingOperationId: "previous-op" } });
  f.state.provisionReply = { version: 1, kind: "provision", error: "release-in-progress", operationId: "unsafe\nvalue" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  f.state.provisionReply = { version: 1, kind: "provision", error: "command-failed", operationId: "previous-op" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
}, 5000);

it("accepts only coherent named intercom evidence from remote verification", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "verify", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  const value = { corePin: "ready", piSignedIn: true, nativeSqlite: true, extensionLoaded: true, exactSession: true, privateModes: true, bundledIntercom: true,
    intercomUnique: true, legacyDrained: true, federation: true,
    intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-private-agent", federation: "federation-v1", otherExtensions: [] } };
  f.state.provisionReply = { version: 1, kind: "provision", value };
  expect(await port.executeProvision(handle, request)).toEqual(value);
  for (const invalid of [
    { ...value, corePin: undefined },
    { ...value, corePin: "unrecognized-state" },
    { ...value, intercomEvidence: undefined },
    { ...value, intercomEvidence: { ...value.intercomEvidence, settings: "legacy-extension-declared" } },
    { ...value, intercomEvidence: { ...value.intercomEvidence, legacy: "arbitrary-untrusted-text" } },
    { ...value, federation: false, intercomEvidence: { ...value.intercomEvidence, federation: "federation-feature-missing" } },
  ]) {
    f.state.provisionReply = { version: 1, kind: "provision", value: invalid };
    await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  }
}, 5000);

it("fences an enrolled installer and sends sensitive request data only on stdin", async () => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "secret-chunk", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, providers: ["github-copilot"], data: Buffer.from("fixture-secret").toString("base64") };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "consent-required" });
  f.consent();
  expect(await port.executeProvision(handle, request)).toBe(true);
  const call = f.calls.at(-1)!;
  expect(JSON.parse(call.stdin!.toString("utf8"))).toEqual({ ...request, core: bootstrapPeer.core, coreId: "remote-core" });
  expect(call.argv).toContain("--stdin");
  const seconds = Number(call.argv[call.argv.indexOf("--timeout") + 1]);
  expect(call.argv).toContain("--timeout"); expect(Number.isInteger(seconds) && seconds > 0).toBe(true);
  expect(JSON.stringify(call.argv)).not.toContain("fixture-secret");
  expect(JSON.stringify(call.argv)).not.toContain(request.data);
  expect(f.events.slice(-5)).toEqual(["server", "machine", "identity", "server", "machine"]);
}, 5000);

it("refuses credential chunks and files for an unconsented provider before sending bytes", async () => {
  const f = fixture();
  f.journal.record("op-1", "provision-consent", { target: bootstrapPeer.alias, machineId: bootstrapPeer.machineId, approved: true, providers: ["github-copilot"] });
  const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer), before = f.calls.length;
  const base = { operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  const chunk = { ...base, action: "secret-chunk", providers: ["demo"], data: Buffer.from("fixture-secret").toString("base64") };
  await expect(port.executeProvision(handle, chunk)).rejects.toMatchObject({ code: "consent-required" });
  await expect(port.executeProvision(handle, { ...chunk, providers: [] })).rejects.toMatchObject({ code: "consent-required" });
  await expect(port.executeProvision(handle, { ...chunk, providers: ["github-copilot", "github-copilot"] })).rejects.toMatchObject({ code: "consent-required" });
  await expect(port.executeProvision(handle, { ...base, action: "auth-install", providers: ["demo"] })).rejects.toMatchObject({ code: "consent-required" });
  await expect(port.executeProvision(handle, { ...base, action: "auth-install" })).rejects.toMatchObject({ code: "consent-required" });
  await expect(port.executeProvision(handle, { ...base, action: "install-files", providers: ["demo"],
    file: { path: "models.json", chunks: [{ name: "secret-file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }] } })).rejects.toMatchObject({ code: "consent-required" });
  expect(f.calls).toHaveLength(before);
  expect(await port.executeProvision(handle, { ...chunk, providers: ["github-copilot"] })).toBe(true);
  expect(await port.executeProvision(handle, { ...base, action: "auth-install", providers: ["github-copilot"] })).toBe(true);
  expect(f.calls.length).toBeGreaterThan(before);
  expect(JSON.stringify(f.calls.at(-1)!.argv)).not.toContain("fixture-secret");
}, 5000);

it("admits a consented enrollment action through the real transport policy", async () => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "enrollment", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, hubMachineId: "00000000-0000-4000-8000-000000000001", coreUnit: "fixture.service" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "consent-required" });
  f.consent(); f.state.provisionReply = { version: 1, kind: "provision", value: "enrolled" };
  expect(await port.executeProvision(handle, request)).toBe("enrolled");
  expect(f.events.slice(-5)).toEqual(["server", "machine", "identity", "server", "machine"]);
  expect(JSON.parse(f.calls.at(-1)!.stdin!.toString("utf8"))).toEqual({ ...request, core: bootstrapPeer.core, coreId: "remote-core" });
  f.state.provisionReply = { version: 1, kind: "provision", value: "untrusted" };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  f.state.provisionReply = { version: 1, kind: "provision", value: "already-enrolled" };
  expect(await port.executeProvision(handle, request)).toBe("already-enrolled"); f.state.replaceDuringCall = true;
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "core-changed" });
}, 5000);

it.each(["invalid-enrollment", "unsafe-enrollment", "enrollment-identity-mismatch", "enrollment-conflict", "enrollment-publication-pending"])("retains the named %s enrollment refusal", async reason => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.state.provisionReply = { version: 1, kind: "provision", error: reason };
  await expect(port.executeProvision(handle, { action: "enrollment", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi })).rejects.toMatchObject({ code: reason });
}, 5000);

it.each(["invalid-destination-settings", "settings-preview-changed", "invalid-settings-preview", "credential-file-requires-consent", "provider-consent-required"])("preserves the named %s settings refusal", async reason => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.state.provisionReply = { version: 1, kind: "provision", error: reason };
  await expect(port.executeProvision(handle, { action: "install-files", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi }))
    .rejects.toMatchObject({ code: reason });
}, 5000);

it("preserves cli-timeout for a bounded provisioning write", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.state.provisionError = new HerdrError("cli-timeout", "fixture-secret");
  await expect(port.executeProvision(handle, { action: "secret-chunk", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, providers: ["github-copilot"] }))
    .rejects.toMatchObject({ code: "cli-timeout" });
}, 5000);

it("redacts untrusted transport error codes and details", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.state.provisionError = Object.assign(new Error("fixture-secret"), { name: "UnsupportedProvisioningNodeError", code: "fixture-secret", details: { stderr: "fixture-secret" } });
  let caught: unknown;
  try { await port.executeProvision(handle, { action: "secret-chunk", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, providers: ["github-copilot"] }); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: "provision-transport-failed" });
  expect(String(caught)).not.toContain("fixture-secret");
  expect(JSON.stringify(caught)).not.toContain("fixture-secret");
}, 5000);

it("invalidates a handle when a destination core self-check changes", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.state.provisionReply = { version: 1, kind: "provision", error: "core-changed" };
  const request = { action: "release-observe", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "core-changed" });
  const count = f.calls.length;
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "core-changed" });
  expect(f.calls).toHaveLength(count);
}, 5000);

it("discards installer results when the permanent core changes", async () => {
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.state.replaceDuringCall = true;
  await expect(port.executeProvision(handle, { action: "cleanup", operationId: "op-1", machineId: bootstrapPeer.machineId,
    globalRoot: bootstrapPeer.globalRoot, node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi })).rejects.toMatchObject({ code: "core-changed" });
}, 5000);

it("never contacts hc without consent recorded for this identity and target", async () => {
  expect(create).toBeTypeOf("function");
  const f = fixture(), port = create!(f.options, f.journal);
  await expect(port.claimIdentity(bootstrapPeer, "op-1", coreFence)).rejects.toMatchObject({ code: "consent-required" });
  f.consent({ ...bootstrapPeer, alias: "box-2.invalid" });
  await expect(port.claimIdentity(bootstrapPeer, "op-1", coreFence)).rejects.toMatchObject({ code: "consent-required" });
  expect(f.events).toEqual([]);
  expect(f.calls).toEqual([]);
}, 5000);

it("pins the core ID in the request and verifies the returned identity", async () => {
  expect(create).toBeTypeOf("function");
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal);
  await expect(port.claimIdentity(bootstrapPeer, "op-1", coreFence)).resolves.toEqual({ machineId: bootstrapPeer.machineId, coreId: "remote-core" });
  expect(f.events).toEqual(["server", "machine", "identity", "server", "machine"]);
  expect(f.calls).toHaveLength(1);
  const request = JSON.parse(f.calls[0].stdin!.toString("utf8"));
  expect(request).toEqual({ globalRoot: bootstrapPeer.globalRoot, machineId: bootstrapPeer.machineId, core: bootstrapPeer.core, coreId: "remote-core", operationId: "op-1" });
  const argv = f.calls[0].argv, program = argv[argv.indexOf("--") + 4];
  expect(argv).toContain("--stdin");
  expect(program).not.toContain(bootstrapPeer.alias);
  expect(program).not.toContain(bootstrapPeer.globalRoot);
  await expect(port.transport.exec(bootstrapPeer, ["status"], { timeoutMs: 1000, maxBytes: 1024 })).rejects.toMatchObject({ code: "unresolved-peer" });
}, 5000);

it("discards a reply for a different core or machine identity", async () => {
  expect(create).toBeTypeOf("function");
  const f = fixture(); f.consent(); const port = create!(f.options, f.journal);
  f.state.reply.coreId = "other-core";
  await expect(port.claimIdentity(bootstrapPeer, "op-1", coreFence)).rejects.toMatchObject({ code: "core-changed" });
  f.state.reply.coreId = "remote-core"; f.state.reply.machineId = "22222222-2222-4222-8222-222222222222";
  await expect(port.claimIdentity(bootstrapPeer, "op-1", coreFence)).rejects.toMatchObject({ code: "machine-mismatch" });
}, 5000);

it("discards the receipt if the core changes during the call", async () => {
  expect(create).toBeTypeOf("function");
  const f = fixture(); f.consent(); f.state.replaceDuringCall = true;
  await expect(create!(f.options, f.journal).claimIdentity(bootstrapPeer, "op-1", coreFence)).rejects.toMatchObject({ code: "core-changed" });
  expect(f.events).toEqual(["server", "machine", "identity", "server", "machine"]);
}, 5000);

it("returns a named identity conflict without leaking remote details", async () => {
  expect(create).toBeTypeOf("function");
  const f = fixture(); f.consent(); f.state.reply = { version: 1, kind: "identity", error: "machine-mismatch" };
  await expect(create!(f.options, f.journal).claimIdentity(bootstrapPeer, "op-1", coreFence)).rejects.toMatchObject({ code: "machine-mismatch" });
  expect(JSON.stringify(f.events)).not.toContain("fixture-secret");
}, 5000);

it("does not enable roaming from installation consent without enablesRoaming", async () => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "roaming-enabled", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, hubMachineId: "00000000-0000-4000-8000-000000000001", enabled: true };
  f.consent(); const before = f.calls.length;
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "consent-required" });
  expect(f.calls).toHaveLength(before);
  f.actions[0].result.enablesRoaming = true;
  f.state.provisionReply = { version: 1, kind: "provision", value: { enabled: true } };
  expect(await port.executeProvision(handle, request)).toEqual({ enabled: true });
}, 5000);

it.each([
  { action: "unit-write", unit: "spider-roam-supervisor.service", contents: "replacement" },
  { action: "systemctl", argv: ["--user", "daemon-reload"] },
  { action: "systemctl", argv: ["--user", "enable", "spider-roam-supervisor.service"] },
  { action: "systemctl", argv: ["--user", "disable", "herdr-core.service"] },
  { action: "roaming-enabled", enabled: true, restoreAutostart: true },
])("refuses retired provisioning requests before contacting the peer: $action $argv", async request => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  f.journal.record("op-1", "provision-consent", { approved: true, scope: "roaming-enabled", enabled: true, restoreAutostart: true,
    target: bootstrapPeer.alias, machineId: bootstrapPeer.machineId });
  f.state.provisionReply = { version: 1, kind: "provision", value: request.action === "roaming-enabled" ? { enabled: true } : true };
  const before = f.calls.length;
  await expect(port.executeProvision(handle, { ...request, operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, hubMachineId: "00000000-0000-4000-8000-000000000001" }))
    .rejects.toMatchObject({ code: "invalid-provision-request" });
  expect(f.calls).toHaveLength(before);
}, 5000);

it("explicit flag consent accepts only the exact authenticated enabled reply", async () => {
  const f = fixture(), port = create!(f.options, f.journal), handle = await port.transport.resolve(bootstrapPeer);
  const request = { action: "roaming-enabled", operationId: "op-1", machineId: bootstrapPeer.machineId, globalRoot: bootstrapPeer.globalRoot,
    node: bootstrapPeer.node, cli: bootstrapPeer.cli, pi: bootstrapPeer.pi, hubMachineId: "00000000-0000-4000-8000-000000000001", enabled: true };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "consent-required" });
  f.journal.record("op-1", "provision-consent", { approved: true, scope: "roaming-enabled", enabled: true, target: bootstrapPeer.alias, machineId: bootstrapPeer.machineId });
  f.state.provisionReply = { version: 1, kind: "provision", value: { enabled: true } };
  expect(await port.executeProvision(handle, request)).toEqual({ enabled: true });
  f.state.provisionReply = { version: 1, kind: "provision", value: { enabled: false } };
  await expect(port.executeProvision(handle, request)).rejects.toMatchObject({ code: "invalid-provision-reply" });
  const count = f.calls.length;
  await expect(port.executeProvision(handle, { ...request, enabled: false })).rejects.toMatchObject({ code: "consent-required" });
  expect(f.calls).toHaveLength(count);
}, 5000);


it("uses configured agent paths for directory, inventory and settings probes", async () => {
  const peer = { ...bootstrapPeer, agentDir: "/home/fixture/install/agent" }, f = fixture(peer), port = create!(f.options, f.journal);
  expect(port.probeHome).toBeTypeOf("function");
  expect(await port.probeHome(peer)).toBe("/home/fixture");
  await port.probeAgentDirectory(peer, "/home/fixture");
  expect(JSON.parse(f.calls.at(-1)!.stdin!.toString())).toMatchObject({ agentDir: peer.agentDir });
  await port.transport.bootstrapProbe(peer, "inventory");
  expect(JSON.parse(f.calls.at(-1)!.stdin!.toString())).toMatchObject({ agentDir: peer.agentDir });
  await port.previewSettings(peer, "/home/fixture", [{ path: ["theme"], sha256: "b".repeat(64) }], 1024, coreFence);
  expect(JSON.parse(f.calls.at(-1)!.stdin!.toString())).toMatchObject({ agentDir: peer.agentDir });
}, 5000);

it("does not claim or resolve an identity after the reserved exact route changes core", async () => {
  const f = fixture(); f.consent();
  vi.mocked(coreClient.invokeCli).mockImplementation(async (_binary, argv) => argv[0] === "server"
    ? { core: { id: "local-core" }, version: "0.1.16" }
    : { machines: [{ name: bootstrapPeer.alias, id: "replacement-core", state: "connected" }] });
  const port = create!(f.options, f.journal, enrollmentFor(bootstrapPeer));
  await expect(port.claimIdentity(bootstrapPeer, "op-1", coreFence)).rejects.toMatchObject({ code: "core-changed", retryable: true });
  await expect(port.transport.resolve(bootstrapPeer)).rejects.toMatchObject({ code: "core-changed", retryable: true });
  expect(f.calls).toEqual([]);
});

it("runs the actual fresh claim, refusing an occupied root and reusing a matching identity", async () => {
  const home = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "first-claim-"));
  try {
    const peer = { ...bootstrapPeer, globalRoot: join(home, "roaming"), core: join(home, "hc") };
    mkdirSync(peer.globalRoot, { mode: 0o700 });
    writeFileSync(join(peer.globalRoot, "occupied"), "not roaming state");
    writeFileSync(peer.core, `#!/bin/sh\nprintf '%s\\n' '{"core":{"id":"remote-core"}}'\n`, { mode: 0o700 });
    const f = fixture(peer); f.consent(peer);
    vi.mocked(coreClient.invokeCli).mockImplementation(async (_binary, argv) => argv[0] === "server"
      ? { core: { id: "local-core" }, version: "0.1.16" }
      : { machines: [{ name: peer.alias, id: "remote-core", state: "connected" }] });
    vi.mocked(bytesClient.invokeBytes).mockImplementation(async (_binary, argv, _env, options) => {
      const args = argv.slice(argv.indexOf("--") + 1);
      const run = spawnSync(process.execPath, args.slice(1), {
        input: options.stdin, env: { ...process.env, HOME: home }, cwd: home, encoding: "utf8", timeout: 3000,
      });
      expect(run.status, run.stderr).toBe(0);
      return Buffer.from(run.stdout);
    });
    const port = create!(f.options, f.journal, enrollmentFor(peer));
    const claim = () => port.claimIdentity(peer, "op-1", coreFence);
    const identity = join(peer.globalRoot, "roam", "machine.json");
    await expect(claim()).rejects.toMatchObject({ code: "unsafe-identity" });
    expect(existsSync(identity)).toBe(false);
    rmSync(join(peer.globalRoot, "occupied"));
    const roam = join(peer.globalRoot, "roam");
    mkdirSync(roam, { mode: 0o700 });
    writeFileSync(join(roam, ".machine-00000000-0000-4000-8000-000000000001.tmp"), "", { mode: 0o600 });
    await expect(claim()).resolves.toEqual({ machineId: peer.machineId, coreId: "remote-core" });
    const bytes = readFileSync(identity);
    await expect(claim()).resolves.toEqual({ machineId: peer.machineId, coreId: "remote-core" });
    expect(readFileSync(identity)).toEqual(bytes);
    expect(lstatSync(identity).mode & 0o7777).toBe(0o600);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("keeps independent reservations private, reuses only exact options, and refuses an unsafe legacy file", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "reserve-"));
  try {
    const roam = join(root, "roam"), hubMachineId = "00000000-0000-4000-8000-000000000002";
    mkdirSync(roam, { mode: 0o700 });
    writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: hubMachineId }), { mode: 0o600 });
    writeFileSync(join(roam, "intercom-v0.json"), JSON.stringify({ version: 1, sendTo: [], acceptFrom: [] }), { mode: 0o600 });
    const config = { enabled: false, role: "hub", machineId: hubMachineId, hubMachineId, coreUnit: "launchd", peers: [] };
    const configure = () => writeFileSync(join(roam, "config.json"), JSON.stringify(config), { mode: 0o600 });
    const request = { alias: "build-box", core: coreFence, operationId: "first-op", paths: {
      core: bootstrapPeer.core, node: bootstrapPeer.node, globalRoot: bootstrapPeer.globalRoot,
      npmPrefix: "/home/fixture/install", agentDir: "/home/fixture/agent",
    } };
    const store = openPeerReservations(root), lock = <T>(work: () => T) => withProcessLock(roam, "roam-configuration", async () => work());
    const reserve = (input: FreshEnrollmentRequest) => lock(() => store.reserve(input));
    configure();
    await expect(reserve(request)).rejects.toMatchObject({ message: "provision-enroll-requires-enabled-hub" });
    expect(store.get(request.alias)).toBeNull();
    config.enabled = true; configure();
    const saved = await reserve(request);
    expect(saved).toEqual({ version: 1, hubMachineId, machineId: expect.stringMatching(/^[a-f0-9-]{36}$/), ...request });
    expect(saved.machineId).not.toBe(hubMachineId);
    const file = join(roam, "journal.db"), legacy = join(roam, "setup-peer.json");
    expect(lstatSync(file).mode & 0o7777).toBe(0o600);
    expect(lstatSync(file).nlink).toBe(1);
    expect(existsSync(legacy)).toBe(false);
    await expect(reserve({ ...request, operationId: undefined })).resolves.toEqual(saved);
    await expect(reserve({ ...request, paths: { ...request.paths, node: "/different/node" } })).rejects.toThrow();
    await expect(reserve({ ...request, alias: "second-box" })).rejects.toThrow();
    await expect(reserve({ ...request, core: { ...coreFence, remote: "replacement-core" } })).rejects.toMatchObject({ message: "provision-core-changed" });
    await expect(reserve({ ...request, alias: "second-box", core: { ...coreFence, remote: "second-core" }, operationId: "second-op" }))
      .resolves.toMatchObject({ alias: "second-box", operationId: "second-op" });
    expect(store.get(request.alias)).toEqual(saved);
    writeFileSync(legacy, JSON.stringify(saved), { mode: 0o644 });
    chmodSync(legacy, 0o644);
    await expect(lock(() => store.importLegacy())).rejects.toThrow("provision-reservation-invalid");
    expect(store.get(request.alias)).toEqual(saved);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
