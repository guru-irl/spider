import { safeCauseCode } from "./cause-codes";
import { withPeerPolicy } from "./local-identity";
import { dispatchOptions, dispatchPeers } from "./peer-policy";
import { launchctlBinary, systemctlBinary } from "./service-manager";
import { resolveParticipantPi } from "./launcher";
import { openJournal } from "./journal";
import { isRevoked, revokeMachine } from "./revocation";
import { readPendingMoves } from "./pending-moves";
import { inspectLegacyUpgrade, legacyUpgradeDiagnostic, type LegacyUpgradeInventory } from "./legacy-upgrade";
import { inspectLegacyPairServices } from "./legacy-pair-upgrade";
import { remoteDoctor } from "./remote-observations";
import { execFile, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { openDb, openDbReadOnly } from "@spider/db-core";
import { storeScope } from "@spider/db-core/roam/codec";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { shellQuote } from "@spider/herdr/sessions/launch-environment";
import type { Diagnostic, Peer, RoamConfig, Transport } from "./contracts";
import { LEGACY_MOVE_UPGRADE_ADVICE, assertCompatibleConsumers } from "./diagnostics";
import { hubCoreSelection, hubExecutables, hubServiceExists, installHubService, removeHubService, type LaunchdPorts } from "./launchd";
import { createLocalDiagnosticPorts, isPendingLaunchDiagnostic, localPendingLaunchDiagnostics } from "./local-diagnostics";
import { compatibleConsumerPorts } from "./remote-observations";
import { openLocalCore, readLocalIdentity } from "./runtime";
import { listStoreKeys } from "./store-inventory";
import { createStorePort } from "./stores";
import { createTransport } from "./transport";
import { renderSupervisorUnit } from "./systemd";
import { installLocalV0Supervisor, localSupervisorInstallPorts, removeLocalSupervisor, type SupervisorInstallPorts } from "./relocate/service-install";
import { createHomeStore } from "./relocate/home";
import { withV0HomeLifecycle } from "./relocate/home-lifecycle";
import { localHerdrConnection } from "./relocate/local";

export interface ControlResult { code: 0 | 1 | 2 | 3; reason: string; message: string; causeCode?: string; operationId?: string; repairCommand?: string; nextStep?: string; issues?: readonly { reason: string; repairCommand: string; detail?: string; causeCode?: string; severity?: "warning" }[];
  information?: readonly { machine: string; reason: string }[] }
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 1000);
function servicePorts(): LaunchdPorts {
  type ServiceFailure = Error & { code: string; notLoaded: boolean };
  const invoke = (argv: readonly string[]) => new Promise<void>((done, reject) => execFile(launchctlBinary(), [...argv], { timeout: 15_000, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
    if (!error) { done(); return; }
    const output = `${stdout}\n${stderr}`;
    const notLoaded = argv[0] === "print" && argv.length === 2 && !error.killed && !error.signal && error.code === 113 &&
      (!output.trim() || /could not find (?:the |specified )?service\b|\bnot loaded\b|\bno such process\b/i.test(output));
    const code = error.killed ? "service-timeout" : safeCauseCode(error.code) ?? "service-failed";
    reject(Object.assign(new Error("Service manager request failed"), { code, notLoaded } satisfies Pick<ServiceFailure, "code" | "notLoaded">));
  }));
  return { plistDir: join(homedir(), "Library", "LaunchAgents"), async launchctl(argv) {
    try { await invoke(argv); }
    catch (error) {
      if (argv[0] === "bootout" && argv.length === 3 && argv[2].endsWith(".plist")) {
        try { await invoke(["print", `${argv[1]}/${basename(argv[2], ".plist")}`]); }
        catch (probe) {
          if ((probe as ServiceFailure).notLoaded) throw Object.assign(new Error("Service is not loaded"), { code: "service-not-loaded" });
        }
      }
      throw error;
    }
  } };
}
async function writeEnabled(root: string, previous: RoamConfig, enabled: boolean): Promise<void> {
  const current = readLocalIdentity(root);
  if (JSON.stringify(current) !== JSON.stringify(previous)) throw new Error("Roaming configuration changed during the operation");
  const file = join(root, "roam", "config.json"), raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid roaming configuration");
  await writePrivateJson(file, { ...raw, enabled });
  if (readLocalIdentity(root).enabled !== enabled) throw new Error("Cannot verify roaming configuration");
}
async function locked<T>(root: string, config: RoamConfig, work: () => Promise<T>, key = "roam-configuration", timeoutMs = 5000): Promise<T> {
  const ports = createLocalDiagnosticPorts(root, []), local = { machineId: config.machineId, label: "local machine", peer: null };
  const probe = (pid: number) => ports.probeProcess(local, pid), self = await probe(process.pid);
  if (self.kind !== "live") throw new Error("Cannot verify the control process identity");
  return withProcessLock(join(root, "roam"), key, work,
    { identity: { pid: process.pid, startIdentity: self.startIdentity }, probe, timeoutMs });
}
export interface V0ServiceOptions {
  resolveCli(): string;
  bundleUrl?: URL;
  launchd?: LaunchdPorts;
  systemd?: SupervisorInstallPorts;
  inspectLegacyPairServices?(): Promise<LegacyUpgradeInventory["status"]>;
}

function v0EnablePeers(root: string, config: RoamConfig): readonly Peer[] {
  if (config.role !== "hub" || !config.peers.length) return [];
  const file = join(root, "roam", "journal.db");
  const db = openDbReadOnly(file);
  try {
    if (!db && existsSync(file)) throw new Error("Cannot verify peer revocations. Run spider roam doctor.");
    const peers = dispatchPeers(config);
    return db ? peers.filter(peer => !isRevoked(db, peer.machineId)) : peers;
  } finally { db?.close(); }
}

async function pendingLegacyLaunchWarnings(root: string, config: RoamConfig, transport: Transport | null): Promise<NonNullable<ControlResult["issues"]>> {
  const warning = (reason: string, detail: string, repairCommand: string) => ({ severity: "warning" as const, reason, detail: clean(detail), repairCommand });
  const pending = (machine: string, label: string, doctor: string, rows: readonly Diagnostic[]) => rows.filter(isPendingLaunchDiagnostic)
    .map(row => {
      const session = /^Session ([A-Za-z0-9._-]{1,96}): exact launch /.exec(row.reason)?.[1];
      const reason = `exact-launch:${machine}${session ? `:${session}` : ""}`;
      return warning(reason, `${label}: ${row.reason}`, doctor);
    });
  const issues = pending(config.machineId, "Local machine", "spider roam doctor", await localPendingLaunchDiagnostics({ root, machineId: config.machineId }));
  try {
    if (!transport) return issues;
    const peers = dispatchPeers(config);
    for (let offset = 0; offset < peers.length; offset += config.limits.peerConcurrency) {
      const batch = await Promise.all(peers.slice(offset, offset + config.limits.peerConcurrency).map(async peer => {
        const doctor = `spider roam doctor ${peer.machineId}`;
        try { return pending(peer.machineId, peer.alias, doctor, (await remoteDoctor(transport, peer, config)).diagnostics); }
        catch { return [warning(`legacy-launch-check-unavailable:${peer.machineId}`, `Could not check ${peer.alias} for pending legacy launches.`, doctor)]; }
      }));
      issues.push(...batch.flat());
    }
    return issues;
  } catch {
    return [...issues, warning("legacy-launch-check-unavailable", "Could not check peers for pending legacy launches.", "spider roam doctor")];
  }
}

async function v0DisableBlocker(root: string, config: RoamConfig): Promise<ControlResult | null> {
  const file = join(root, "spider.db");
  try { statSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && !config.enabled) return null; throw error; }
  const db = openDbReadOnly(file);
  if (!db) throw new Error("Could not read local session homes. Run spider roam doctor.");
  try {
    const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id?: unknown } | undefined;
    if (meta?.machine_id !== config.machineId) throw new Error("Could not verify the local home database. Run spider roam doctor.");
    const homes = await createHomeStore({ db, localMachineId: config.machineId, hubMachineId: config.hubMachineId }).list();
    const moving = homes.find(home => home.state === "moving" &&
      (home.machineId === config.machineId || home.destination === config.machineId));
    if (!moving || moving.state !== "moving") return null;
    const id = /^[A-Za-z0-9._-]+$/.test(moving.sessionId) && !moving.sessionId.startsWith("-") ? moving.sessionId : shellQuote(moving.sessionId);
    const nextStep = `On the Mac, run spider roam relocate ${id} ${moving.destination} to finish, or spider roam relocate ${id} ${moving.machineId} to undo. If neither works and you have a verified backup, run spider roam set-home ${id} ${moving.machineId} --force.`;
    return { code: 1, reason: "v0-move-in-progress", operationId: moving.moveId, message: `Session ${moving.sessionId} is still moving. Roaming was not disabled.\n${nextStep}`, nextStep };
  } finally { db.close(); }
}

function upgradeRefusal(inventory: LegacyUpgradeInventory): ControlResult {
  return { code: 1, reason: inventory.status, repairCommand: "spider roam doctor",
    message: `${legacyUpgradeDiagnostic(inventory).reason} Roaming was not enabled.` };
}

/** Public lifecycle: v0 is selected by role, never by the previous service or a stored mode. */
export async function configureV0Service(root: string, enabled: boolean, options: V0ServiceOptions): Promise<ControlResult> {
  const action = enabled ? "enable" : "disable", repairCommand = `spider roam ${action}`;
  const removed: string[] = [];
  let issues: ControlResult["issues"], changed = false;
  const warnings = () => (issues ?? []).map(issue => `Warning: ${issue.detail ?? issue.reason} (${issue.repairCommand})`);
  const information = () => removed.map(reason => ({ machine: "local", reason }));
  try {
    let initial: RoamConfig;
    try { initial = readLocalIdentity(root); }
    catch (error) {
      if (enabled) {
        const inventory = await inspectLegacyUpgrade(root);
        if (inventory.status !== "legacy-upgrade-ready") return upgradeRefusal(inventory);
      }
      throw error;
    }
    return await locked(root, initial, async () => {
      let config = readLocalIdentity(root);
      if (config.machineId !== initial.machineId || config.role !== initial.role) throw new Error("Roaming configuration changed during the operation.");
      if (enabled) {
        const inventory = await inspectLegacyUpgrade(root);
        if (inventory.status !== "legacy-upgrade-ready") return upgradeRefusal(inventory);
      }
      const setEnabled = async (next: boolean) => {
        if (config.enabled === next) return;
        changed = true;
        await writeEnabled(root, config, next);
        config = readLocalIdentity(root);
      };
      // Check every install input before removing a legacy service.
      const cli = enabled ? realpathSync(options.resolveCli()) : null;
      const pi = enabled ? resolveParticipantPi() : null;
      if (enabled && !pi) return { code: 1, reason: "participant-pi-unavailable",
        message: "participant-pi-unavailable: Install pi or set SPIDER_ROAM_PI, then rerun spider roam enable." };
      if (enabled && (!cli || !statSync(cli).isFile())) throw new Error("Install the Spider CLI first, then retry spider roam enable.");
      if (enabled && config.role === "box") {
        let state: LegacyUpgradeInventory["status"];
        try { state = options.inspectLegacyPairServices ? await options.inspectLegacyPairServices() : inspectLegacyPairServices(args =>
          spawnSync(systemctlBinary(), args, { encoding: "utf8", timeout: 5000, maxBuffer: 65536, stdio: ["ignore", "pipe", "pipe"] })); }
        catch { state = "legacy-upgrade-unverified"; }
        if (state !== "legacy-upgrade-ready") return upgradeRefusal({ status: state === "legacy-upgrade-blocked" ? state : "legacy-upgrade-unverified",
          findings: [state === "legacy-upgrade-blocked" ? "legacy intercom pair unit" : "legacy intercom pair units unavailable"] });
      }
      const connection = enabled ? localHerdrConnection(root) : undefined;
      const hc = connection && isAbsolute(connection.binary) ? connection.binary : undefined;
      if (hc) {
        if (!statSync(hc).isFile()) throw new Error("The configured Herdr executable is not a file.");
        accessSync(hc, constants.X_OK);
      }
      if (connection) {
        const peers = v0EnablePeers(root, config);
        const preflight = withPeerPolicy(config, { ...config, peers });
        const env = { ...process.env, HC_SESSION: connection.env.HC_SESSION, HC_SOCKET: connection.env.HC_SOCKET };
        const transport = peers.length ? createTransport(dispatchOptions(preflight, connection.binary, env)) : null;
        const hubPlistDir = config.role === "hub" ? options.launchd?.plistDir : null;
        await assertCompatibleConsumers(preflight, transport
          ? compatibleConsumerPorts(root, preflight, transport, options.bundleUrl, hubPlistDir)
          : createLocalDiagnosticPorts(root, [], options.bundleUrl, hubPlistDir));
        issues = await pendingLegacyLaunchWarnings(root, preflight, transport);
      } else if (config.role === "hub") {
        const pending = readPendingMoves(join(root, "roam", "journal.db"));
        issues = pending?.map(({ operationId }) => ({ severity: "warning", reason: `legacy-move-pending:${operationId}`,
          detail: `Legacy move ${operationId} is still recorded as pending. ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: "spider roam doctor" })) ?? [
          { severity: "warning", reason: "legacy-move-check-unavailable", detail: `Could not check for pending legacy moves. ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: "spider roam doctor" },
        ];
      }
      if (!enabled) {
        const blocker = await withV0HomeLifecycle(root, config.limits.controlMs, async () => {
          const refusal = await v0DisableBlocker(root, config);
          if (refusal) return refusal;
          await setEnabled(false);
          return null;
        });
        if (blocker) return blocker;
      }
      if (config.role === "hub") {
        if (enabled) hubCoreSelection(process.env);
        const ports = options.launchd ?? servicePorts();
        if (enabled && cli && pi) {
          const pair = hubExecutables(root, process.execPath, pi);
          prepareV0MemoryCapture(root);
          if (hubServiceExists(root, ports.plistDir)) {
            changed = true;
            await removeHubService({ globalRoot: root }, ports);
            removed.push("Removed the legacy roaming hub launchd service.");
          }
          changed = true;
          await installHubService({ node: pair.node, cli, globalRoot: root, pi: pair.pi, hc, mode: "v0" }, ports);
          await setEnabled(true);
        } else {
          changed = true;
          await removeHubService({ globalRoot: root, mode: "v0", async verifyStopped() {
            try { await locked(root, config, async () => {}, "roam-hub", 1000); }
            catch { throw new Error("Could not verify the roaming hub stopped. Stop the running hub or run spider roam doctor before retrying."); }
          } }, ports);
        }
      } else {
        const ports = options.systemd ?? localSupervisorInstallPorts();
        const supervisor = cli === null ? "/supervisor.mjs" : realpathSync(join(dirname(cli), "supervisor.mjs"));
        if (enabled && !statSync(supervisor).isFile()) throw new Error("Install the Spider supervisor first.");
        const herdr = connection && hc ? { binary: hc, ...hubCoreSelection(connection.env) } : undefined;
        const unit = renderSupervisorUnit({ node: process.execPath, supervisor, coreUnit: config.coreUnit, globalRoot: root,
          agentDir: connection?.env.PI_CODING_AGENT_DIR, pi: pi ?? undefined, mode: "v0", herdr,
          loginPath: enabled ? process.env.PATH : undefined });
        const rootLine = unit.split("\n").find(line => line.startsWith('Environment="SPIDER_GLOBAL_ROOT='))!;
        if (enabled) {
          prepareV0MemoryCapture(root);
          changed = true;
          const legacy = await removeLocalSupervisor(ports, rootLine, false);
          if (legacy) removed.push(`Removed the legacy roaming supervisor ${legacy}.`);
          await installLocalV0Supervisor(ports, rootLine, unit);
          await setEnabled(true);
        } else {
          changed = true;
          if (await removeLocalSupervisor(ports, rootLine, true)) await ports.run(["--user", "daemon-reload"]);
        }
      }
      const service = config.role === "hub" ? "hub" : "supervisor";
      return { code: 0, reason: enabled ? "roaming-enabled" : "roaming-disabled", information: information(), issues,
        message: [...removed, `Roaming v0 ${service} ${enabled ? "enabled" : "disabled"}.`, ...warnings()].join("\n") };
    });
  } catch (error) {
    return { code: changed ? 3 : 1, reason: `${action}-${changed ? "pending" : "unavailable"}`, repairCommand,
      information: information(), issues, message: [...removed, ...warnings(), clean(error instanceof Error ? error.message : "Cannot change the roaming service."), `Resolve the error, then retry ${repairCommand}.`].join("\n") };
  }
}

export async function forgetV0Peer(root: string, machineId: string): Promise<ControlResult> {
  try {
    const initial = readLocalIdentity(root);
    if (initial.role !== "hub") return { code: 1, reason: "mac-hub-required", message: "Run spider roam forget on the Mac." };
    return await locked(root, initial, async () => {
      const config = readLocalIdentity(root);
      if (config.role !== "hub" || config.machineId !== initial.machineId) throw new Error("Roaming configuration changed.");
      const peer = config.peers.find(peer => peer.machineId === machineId);
      if (!peer) return { code: 1, reason: "machine-not-enrolled", message: "Choose an enrolled box and retry spider roam forget." };
      const file = join(root, "roam", "journal.db");
      openJournal(file);
      const db = openDb(file, { fileMustExist: true, checkpointOnClose: false });
      try { revokeMachine(db, machineId); } finally { db.close(); }
      return { code: 0, reason: "machine-forgotten", message: `Recorded revocation for ${clean(peer.alias)}. Forget did not change homes or restore files.` };
    });
  } catch {
    return { code: 3, reason: "forget-pending", message: "Could not confirm the box was forgotten. Check spider roam doctor and retry forget." };
  }
}

function prepareV0MemoryCapture(root: string): void {
  const core = openLocalCore(root);
  try {
    const stores = createStorePort(core.config, core.db, { allowUnassignedGlobal: true });
    try {
      for (const key of listStoreKeys(core.db)) if (storeScope(key) !== "worktree") enableMemoryCapture(stores.openStore(key).db, key);
    } finally { stores.close(); }
  } finally { core.close(); }
}
