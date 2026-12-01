import { afterEach, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import manifest from "../../../../../package.json";
import { createHash } from "node:crypto";
import { migrate, openDb, type Db } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { HerdrError } from "@spider/herdr/client/parse";
import * as bytesClient from "../../../../herdr/src/client/bytes";
import * as coreClient from "../../../../herdr/src/client/hc";
import * as liveness from "../../../../herdr/src/client/liveness";
import { main } from "../../cli";
import type { Peer } from "../../contracts";
import { openJournal } from "../../journal";
import { runProvisionCli, type confirmProvision, type ProvisionCliOptions, type ProvisionCliRequest } from "../../provision-cli";
import { BOOTSTRAP_HOME_SCRIPT, BOOTSTRAP_AGENT_DIRECTORY_SCRIPT, BOOTSTRAP_IDENTITY_SCRIPT, BOOTSTRAP_LEGACY_PAIR_SCRIPT, BOOTSTRAP_SCRIPT, BOOTSTRAP_SETTINGS_SCRIPT } from "../../bootstrap-script";
import { openPeerReservations, type EnrollmentPaths, type EnrollmentReservation, type PeerReservations } from "../../peer-reservations";
import { revokeMachine } from "../../revocation";
import { healthyInventory, inventoryEnvelope } from "../bootstrap-fixture";

export function writeReleaseArchive(root: string, file: string, pin?: string) {
  const entry = join(root, "archive-fixture", "package", "dist", "roam", "cli-main.mjs");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `#!/usr/bin/env node\n${pin === undefined ? "" : `const boxPiPin = ${JSON.stringify(`spider-box-pi-pin:${pin}`)};\n`}throw new Error("must not execute the archived CLI");\n`);
  execFileSync("tar", ["-czf", file, "-C", join(root, "archive-fixture"), "package"]);
  return readFileSync(file);
}

interface ProvisionFixture {
  root: string;
  db: Db;
  journal: ReturnType<typeof openJournal>;
  release: string;
  request: Parameters<typeof confirmProvision>[1];
}

type FixturePaths = Required<EnrollmentPaths>;
interface Target {
  alias: string;
  paths: FixturePaths;
  peer: Peer;
  installedCli: string;
  claimed: string | null;
  coreId: string;
  connected: boolean;
  enabled: boolean;
  prepared: boolean;
  installs: number;
  piVersion: string;
  loseSetup: boolean;
  loseClaim: boolean;
  invalidSetup: boolean;
  releaseReply: "success" | "failed" | "lost";
  provisionError?: { action: string; reply: { error: string; cause?: unknown } };
  afterSetup(machineId: string): void | Promise<void>;
  actions: string[];
  legacyPairs: string;
}
interface EnrollmentFixture extends Omit<ProvisionFixture, "request"> {
  request: ProvisionCliRequest;
  paths: FixturePaths;
  installedCli: string;
  peer: Peer;
  remote: Target;
  configFile: string;
  routeFile: string;
  reservationFile: string;
  reservations: PeerReservations;
  out: string[];
  err: string[];
  addTarget(alias: string, coreId: string, paths?: FixturePaths, claimed?: string | null): Target;
  writePeers(peers: readonly unknown[]): void;
  writeRoutes(value?: unknown): void;
  writeLegacy(saved: EnrollmentReservation): void;
  seedLegacyPeer(): EnrollmentReservation;
  enroll(box: Target, operationId?: string): Promise<{ code: number; errors: string; envelope: unknown }>;
  forget(machineId: string): void;
  abandon(target?: string): Promise<number>;
  run(input?: ProvisionCliRequest, options?: ProvisionCliOptions): ReturnType<typeof runProvisionCli>;
}

export const HUB = "00000000-0000-4000-8000-000000000001";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
export function provisionFixture(): ProvisionFixture {
  const parent = dirname(scratchDbPath("enrollment"));
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "enroll-"));
  const db = openDb(join(root, "spider.db"));
  cleanups.push(() => { try { db.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  migrate(db, "global", { machineId: HUB, globalRoot: root });
  db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
  const journal = openJournal(join(root, "roam", "journal.db")), release = join(root, "release.tgz"); writeFileSync(release, "release-one", { mode: 0o600 });
  const request = { operationId: "provision-1", target: "box-1.invalid", machineId: "00000000-0000-4000-8000-000000000002", hubMachineId: HUB,
    files: [{ path: "auth.json", size: 12, mode: 0o600 }], releaseHash: "a".repeat(64) };
  return { root, db, journal, release, request };
}
export function enrollmentFixture(ordinary = false): EnrollmentFixture {
  const f = provisionFixture(), agent = join(f.root, "agent"), herdr = join(f.root, "herdr"), routeFile = join(f.root, "roam", "intercom-v0.json");
  mkdirSync(herdr, { mode: 0o700 }); mkdirSync(agent, { mode: 0o700 });
  const paths: FixturePaths = { node: "/home/demo/bin/node", core: "/home/demo/bin/hc", globalRoot: "/home/demo/spider",
    agentDir: "/home/demo/agent", npmPrefix: "/home/demo/runtime", coreUnit: "herdr-core.service" };
  const releaseBytes = writeReleaseArchive(f.root, f.release, manifest.devDependencies["@earendil-works/pi-coding-agent"]);
  const target = "build-box", releaseHash = createHash("sha256").update(releaseBytes).digest("hex");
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
  const addTarget = (alias: string, coreId: string, destination = paths, claimed: string | null = null): Target => {
    const installedCli = `${destination.npmPrefix}/spider-releases/${releaseHash}/node_modules/@guru-irl/spider/dist/roam/cli.mjs`;
    const peer = { ...basePeer, alias, node: destination.node, core: destination.core, coreUnit: destination.coreUnit,
      globalRoot: destination.globalRoot, agentDir: destination.agentDir, pi: `${destination.npmPrefix}/bin/pi`, cli: installedCli };
    const remote: Target = { alias, paths: destination, peer, installedCli, claimed, coreId, connected: true, enabled: false,
      prepared: false, installs: 0, piVersion: "1.2.0", loseSetup: false, loseClaim: false, invalidSetup: false, releaseReply: "success",
      afterSetup: (_machineId) => {}, actions: [], legacyPairs: "legacy-upgrade-ready" };
    targets.set(alias, remote);
    return remote;
  };
  const basePeer = peer;
  const targets = new Map<string, Target>();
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
    if (argv.includes(BOOTSTRAP_SCRIPT)) {
      const inventory = healthyInventory();
      return envelope(inventoryEnvelope({ ...inventory, pi: peer.pi, piVersion: remote.piVersion, core: { ...inventory.core, unit: paths.coreUnit },
        roaming: remote.claimed ? { rootExists: true, rootSafe: true, identityExists: true, machineId: remote.claimed } : inventory.roaming }));
    }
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
    const provisionError = remote.provisionError;
    if (provisionError && provisionError.action === request.action) {
      return envelope({ version: 1, kind: "provision", ...provisionError.reply });
    }
    let value: unknown;
    switch (request.action) {
      case "enrollment": value = "enrolled"; break;
      case "prepare": case "clear-secrets": case "pair-unit-repair": value = true; break;
      case "release-observe":
        if (remote.installs && remote.releaseReply === "lost") throw new HerdrError("cli-timeout", "private remote diagnostics");
        if (remote.installs && remote.releaseReply === "success") remote.piVersion = request.piVersion;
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
  async function enroll(box: Target, operationId?: string) {
    const argv = ["roam", "provision", box.alias, "--enroll", "--use-destination-auth", "--yes", "--release", f.release,
      "--node", box.paths.node, "--hc", box.paths.core, "--box-root", box.paths.globalRoot, "--npm-prefix", box.paths.npmPrefix,
      "--agent-dir", box.paths.agentDir, "--core-unit", box.paths.coreUnit, ...(operationId ? ["--operation-id", operationId] : []), "--json"];
    let output = "", errors = "";
    const code = await main(argv, { out: chunk => output += chunk, err: chunk => errors += chunk });
    return { code, errors, envelope: JSON.parse(output) };
  }
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.root);
  return { ...f, releaseBytes, paths, installedCli, peer, remote, request, configFile, routeFile, reservationFile, reservations, addTarget,
    writePeers, writeRoutes, writeLegacy, seedLegacyPeer, enroll, out, err, forget,
    abandon: (target = request.target) => main(["roam", "provision", target, "--enroll", "--abandon"], io),
    run: (input = request, options = { tty: false }) => runProvisionCli(input, io, options) };
}
