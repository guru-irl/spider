import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { openDbReadOnly } from "@spider/db-core";
import { withProcessLock, writePrivateJson, type ProcessLockOptions } from "@spider/herdr/sessions/registry";
import { parseConfig, readPeer } from "./config";
import type { Peer } from "./contracts";
import { loadHerdrConfig } from "./host-config";
import { readFirstBoxFile, readFirstBoxReservation, type FirstBoxReservation } from "./provision-first-box";
import { isRevoked } from "./revocation";
import { readLocalIdentity } from "./runtime";
import { createIntercomRegistry } from "./intercom-registry";
import type { IntercomEnrollmentPair } from "./provision-contracts";

/** Store the destination's absolute launcher paths without replacing another identity. */
export async function persistProvisionPeer(root: string, peer: Peer, options: ProcessLockOptions = {}, firstBox?: FirstBoxReservation): Promise<void> {
  if (firstBox) return firstBoxPublication(root, peer, firstBox, true, options);
  const initial = readLocalIdentity(root);
  if (initial.role !== "hub") throw new Error("Peer configuration requires the hub");
  const directory = join(root, "roam"), file = join(directory, "config.json");
  await withProcessLock(directory, "roam-configuration", async () => {
    const current = readLocalIdentity(root);
    if (current.role !== "hub" || current.machineId !== initial.machineId) throw new Error("Roaming configuration changed");
    const conflicts = current.peers.filter(item => item.alias === peer.alias || item.machineId === peer.machineId);
    if (conflicts.some(item => item.alias !== peer.alias || item.machineId !== peer.machineId) || conflicts.length > 1) {
      throw new Error("Peer identity or alias already belongs to another machine");
    }
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid roaming configuration");
    const peers = conflicts.length ? current.peers.map(item => item.machineId === peer.machineId ? peer : item) : [...current.peers, peer];
    const next = { ...raw, peers }, validated = parseConfig(next);
    await writePrivateJson(file, next);
    const saved = readLocalIdentity(root);
    if (JSON.stringify(saved) !== JSON.stringify(validated)) throw new Error("Cannot verify peer configuration");
  }, options);
}

/** An enabled hub already has a journal. Missing evidence is not an empty revocation list. */
export function assertFirstBoxNotRevoked(root: string, machineId: string): void {
  const file = join(root, "roam", "journal.db");
  let revoked: boolean;
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      let stat;
      try { stat = lstatSync(file + suffix); }
      catch (error) { if (suffix && (error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) throw new Error("Unsafe hub journal");
    }
    const db = openDbReadOnly(file);
    if (!db) throw new Error("Missing hub journal");
    try { revoked = isRevoked(db, machineId); } finally { db.close(); }
  } catch { throw new Error("provision-revocations-unverified"); }
  if (revoked) throw new Error("machine-revoked");
}

export async function verifyFirstBoxPublication(root: string, peer: Peer, firstBox: FirstBoxReservation): Promise<void> {
  return firstBoxPublication(root, peer, firstBox, false, {});
}

async function firstBoxPublication(root: string, peer: Peer, firstBox: FirstBoxReservation, publish: boolean, options: ProcessLockOptions): Promise<void> {
  const directory = join(root, "roam"), configFile = join(directory, "config.json"), routeFile = join(directory, "intercom-v0.json");
  // Validate the root before handing it to the process-lock writer.
  readLocalIdentity(root);
  await withProcessLock(directory, "roam-configuration", async () => {
    const conflict = () => new Error("provision-first-box-conflict");
    const saved = await readFirstBoxReservation(root), config = readLocalIdentity(root);
    if (!saved || JSON.stringify(saved) !== JSON.stringify(firstBox) || config.role !== "hub" ||
        config.machineId !== saved.hubMachineId || !config.enabled || config.intercom.enabled) throw conflict();
    assertFirstBoxNotRevoked(root, saved.machineId);
    const { paths } = saved;
    if (peer.alias !== saved.alias || peer.machineId !== saved.machineId || peer.agentDir !== paths.agentDir || peer.globalRoot !== paths.globalRoot ||
        peer.core !== paths.core || peer.node !== paths.node || peer.coreUnit !== paths.coreUnit || peer.pi !== posix.join(paths.npmPrefix, "bin", "pi")) throw conflict();
    const prefix = posix.join(paths.npmPrefix, "spider-releases") + "/";
    if (!peer.cli.startsWith(prefix) || !/^[a-f0-9]{64}\/node_modules\/@guru-irl\/spider\/dist\/roam\/cli\.mjs$/.test(peer.cli.slice(prefix.length))) throw conflict();
    const raw = readFirstBoxFile(configFile, 1024 * 1024), active = parseConfig(raw);
    if (JSON.stringify(active) !== JSON.stringify(config)) throw conflict();
    const routes = readFirstBoxFile(routeFile, 64 * 1024);
    if (!routes || typeof routes !== "object" || Array.isArray(routes) || !("version" in routes) || routes.version !== 1 ||
        !("sendTo" in routes) || !Array.isArray(routes.sendTo) || !("acceptFrom" in routes) || !Array.isArray(routes.acceptFrom) || routes.acceptFrom.length ||
        Object.keys(routes).length !== 3) throw conflict();
    const sendTo = routes.sendTo.map(readPeer), pinnedPeer = readPeer(peer), encoded = JSON.stringify(pinnedPeer);
    const matches = (peers: readonly Peer[]) => peers.length === 1 && JSON.stringify(peers[0]) === encoded;
    const enrolled = matches(active.peers), routed = matches(sendTo);
    if (active.peers.length && !enrolled || sendTo.length && !routed || !publish && !(enrolled && routed)) throw conflict();
    const herdr = loadHerdrConfig(root);
    if (process.env.PI_CODING_AGENT_DIR !== undefined && process.env.PI_CODING_AGENT_DIR !== herdr.agentDirectory) throw conflict();
    const next = { ...raw as Record<string, unknown>, peers: [pinnedPeer] };
    parseConfig(next);
    if (!enrolled) await writePrivateJson(configFile, next);
    if (!routed) await writePrivateJson(routeFile, { version: 1, sendTo: [pinnedPeer], acceptFrom: [] }, undefined, 64 * 1024);
  }, options);
}

/** Publish routing for one approved pair; do not enable intercom or alter replication. */
export async function persistIntercomPairRoute(root: string, pair: IntercomEnrollmentPair, operationId: string, graphDigest: string): Promise<void> {
  const initial = readLocalIdentity(root), directory = join(root, "roam"), file = join(directory, "config.json");
  const local = initial.machineId, remote = local === pair.source.machineId ? pair.target : local === pair.target.machineId ? pair.source : null;
  if (!remote || (local === pair.source.machineId ? pair.source.globalRoot : pair.target.globalRoot) !== root) throw new Error("machine-mismatch");
  await withProcessLock(directory, "roam-configuration", async () => {
    const current = readLocalIdentity(root), record = await createIntercomRegistry(root).get(pair.pairId);
    if (current.machineId !== local || !current.intercom.enabled || !(current.intercom.mode === "peers" || current.role === "box" && current.intercom.mode === "hub-only")) throw new Error("intercom-mode-not-peers");
    const registered = record?.pair as Partial<IntercomEnrollmentPair> | undefined;
    if (!record || !["pending", "active"].includes(record.state) || record.operationId !== operationId || record.graphDigest !== graphDigest ||
        registered?.edgeEpoch !== pair.edgeEpoch || registered?.source?.machineId !== pair.source.machineId || registered?.target?.machineId !== pair.target.machineId ||
        registered?.sshUser !== pair.sshUser || registered?.hostKeyAlias !== pair.hostKeyAlias || registered?.hostKey?.type !== pair.hostKey.type ||
        registered?.hostKey?.base64 !== pair.hostKey.base64) throw new Error("peer-consent-required");
    const previous = current.intercom.routes.find(route => route.peer.machineId === remote.machineId);
    if (current.intercom.mode === "hub-only") {
      if (previous) {
        if (previous.kind !== "relay" || previous.via !== current.hubMachineId) throw new Error("intercom-route-missing");
        return;
      }
      if (!current.intercom.routes.some(route => route.kind === "direct" && route.peer.machineId === current.hubMachineId)) throw new Error("intercom-route-missing");
    } else if (previous && (previous.kind !== "direct" || previous.edgeEpoch !== pair.edgeEpoch) && !record.fenceId) throw new Error("intercom-edge-must-be-revoked");
    const transportPeer = local === pair.source.machineId && record.resources ? { ...remote, alias: record.resources.route.name } : remote;
    // The registry stages the direct edge. Only the durable hub switch activates it.
    const route = current.intercom.mode === "hub-only"
      ? { kind: "relay" as const, peer: remote, via: current.hubMachineId }
      : { kind: "direct" as const, peer: transportPeer, edgeEpoch: pair.edgeEpoch };
    if (previous && JSON.stringify(previous) === JSON.stringify(route)) return;
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid-intercom-config");
    const object = raw as Record<string, unknown>, intercom = object.intercom as Record<string, unknown>;
    if (!intercom || typeof intercom !== "object" || Array.isArray(intercom)) throw new Error("invalid-intercom-config");
    const routes = [...current.intercom.routes.filter(item => item.peer.machineId !== remote.machineId), route];
    const next = { ...object, intercom: { ...intercom, routes } }, validated = parseConfig(next);
    await writePrivateJson(file, next);
    if (process.platform !== "win32") { const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try { fsyncSync(fd); } finally { closeSync(fd); } }
    if (JSON.stringify(readLocalIdentity(root)) !== JSON.stringify(validated)) throw new Error("invalid-intercom-config");
  });
}
