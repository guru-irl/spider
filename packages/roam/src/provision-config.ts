import { closeSync, constants, fsyncSync, openSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withProcessLock, writePrivateJson, type ProcessLockOptions } from "@spider/herdr/sessions/registry";
import { parseConfig } from "./config";
import type { Peer, RoamConfig } from "./contracts";
import { loadHerdrConfig } from "./host-config";
import { readPeerReservationDatabase } from "./journal";
import { PeerPublicationConflict, readDirectPeerIntent, readDirectPeerSlots, preflightDirectPeerLocked, publishDirectPeerLocked, type PeerPublicationIntent } from "./peer-publication";
import { matchesReservedPeerRoute, openPeerReservations, type EnrollmentReservation } from "./peer-reservations";
import { readPrivateProvisionJson } from "./provision-input";
import { isRevoked } from "./revocation";
import { readLocalIdentity } from "./runtime";
import { createIntercomRegistry } from "./intercom-registry";
import type { IntercomEnrollmentPair } from "./provision-contracts";

const equal = isDeepStrictEqual;
const conflict = () => new Error("provision-peer-state-conflict");
const pending = () => new Error("provision-peer-publication-unconfirmed");
const configLimit = 1024 * 1024;
const placeholderHash = "0".repeat(64);

type EnrollmentProjection = Pick<EnrollmentReservation, "alias" | "machineId" | "paths" | "operationId">;
export type OrdinaryPeerOverrides = Pick<Partial<Peer>, "node" | "coreUnit">;
export function provisionReleasePaths(npmPrefix: string, hash: string): { cli: string; supervisor: string } {
  const root = posix.join(npmPrefix, "spider-releases", hash, "node_modules", "@guru-irl", "spider", "dist", "roam");
  return { cli: posix.join(root, "cli.mjs"), supervisor: posix.join(root, "supervisor.mjs") };
}
export function enrollmentPeer(saved: Pick<EnrollmentReservation, "alias" | "machineId" | "paths">, hash: string): Peer {
  const { paths, alias, machineId } = saved;
  // The key order is part of the legacy serialized firstBoxContext digest.
  return { machineId, alias, node: paths.node, core: paths.core, globalRoot: paths.globalRoot,
    agentDir: paths.agentDir, pi: posix.join(paths.npmPrefix, "bin", "pi"), cli: provisionReleasePaths(paths.npmPrefix, hash).cli,
    ...(paths.coreUnit ? { coreUnit: paths.coreUnit } : {}) };
}
function matchesEnrollment(peer: Peer, saved: EnrollmentProjection): boolean {
  const prefix = `${posix.join(saved.paths.npmPrefix, "spider-releases")}/`;
  const hash = peer.cli.startsWith(prefix) ? peer.cli.slice(prefix.length).split("/", 1)[0] : "";
  return /^[a-f0-9]{64}$/.test(hash) && equal(peer, enrollmentPeer(saved, hash));
}

export function withProvisionConfiguration<T>(root: string, work: () => T | Promise<T>, options?: ProcessLockOptions): Promise<T> {
  return withProcessLock(join(root, "roam"), "roam-configuration", async () => work(), options);
}

/** An enabled hub already has a journal. Missing evidence is not an empty revocation list. */
export function readProvisionRevocations(root: string, machineIds: readonly string[]): ReadonlySet<string> {
  let revoked: ReadonlySet<string> | undefined;
  try {
    revoked = readPeerReservationDatabase(join(root, "roam", "journal.db"), db =>
      new Set([...new Set(machineIds)].filter(id => isRevoked(db, id))));
  } catch { throw new Error("provision-revocations-unverified"); }
  if (revoked === undefined) throw new Error("provision-revocations-unverified");
  return revoked;
}
export function assertProvisionPeerActive(root: string, machineId: string): void {
  if (readProvisionRevocations(root, [machineId]).has(machineId)) throw new Error("machine-revoked");
}
function assertCurrentEnrollment(root: string, saved: EnrollmentReservation): void {
  const config = readLocalIdentity(root), store = openPeerReservations(root);
  if (config.role !== "hub" || config.machineId !== saved.hubMachineId || !config.enabled) throw conflict();
  assertProvisionPeerActive(root, saved.machineId);
  store.importLegacy();
  if (!equal(store.get(saved.alias), saved)) throw conflict();
  const herdr = loadHerdrConfig(root);
  if (process.env.PI_CODING_AGENT_DIR !== undefined && process.env.PI_CODING_AGENT_DIR !== herdr.agentDirectory) throw conflict();
}

/** Use a fixed-width release hash for capacity before a release or UUID is assigned. */
export function prepareEnrollmentPublicationLocked(root: string, candidate: EnrollmentProjection,
    reservations: readonly EnrollmentReservation[], installed?: Peer): PeerPublicationIntent {
  const { alias, machineId, operationId } = candidate;
  const recorded = readDirectPeerIntent(root, operationId);
  let intent: PeerPublicationIntent;
  if (recorded) {
    const desired = recorded.after.peer;
    if (!desired || !matchesEnrollment(desired, candidate) || installed && !equal(installed, desired)) throw pending();
    intent = recorded;
  } else {
    const before = readDirectPeerSlots(root, alias, machineId);
    if (before.route && !equal(before.peer, before.route) || before.peer && !matchesEnrollment(before.peer, candidate)) throw conflict();
    if (before.peer && installed && !equal(before.peer, installed)) throw pending();
    const desired = installed ?? before.peer ?? enrollmentPeer(candidate, placeholderHash);
    intent = { operationId, alias, before, after: { peer: desired, route: desired } };
  }
  preflightDirectPeerLocked(root, intent, reservations.map(saved => enrollmentPeer(saved, placeholderHash)));
  return intent;
}

/** Journal both entries, including any drift that the requested upgrade can repair. */
export function prepareOrdinaryPublicationLocked(root: string, before: Peer, peer: Peer, operationId: string,
    overrides: OrdinaryPeerOverrides = {}): PeerPublicationIntent | null {
  const store = openPeerReservations(root), recorded = readDirectPeerIntent(root, operationId), managed = store.get(peer.alias);
  if (!managed) {
    if (recorded) throw pending();
    return null;
  }
  if (managed.alias !== peer.alias || managed.machineId !== peer.machineId) {
    throw new PeerPublicationConflict("The config entry does not match the reserved alias and machine ID.");
  }
  const slots = recorded?.before ?? readDirectPeerSlots(root, peer.alias, peer.machineId);
  if (!recorded) {
    if (!equal(slots.peer, before)) throw new PeerPublicationConflict("The config entry changed during the upgrade.");
    if (!slots.route) throw new PeerPublicationConflict("The direct route is missing.");
    const comparable = { ...slots.route };
    if (overrides.node !== undefined) comparable.node = before.node;
    if (overrides.coreUnit !== undefined) {
      if (before.coreUnit === undefined) delete comparable.coreUnit;
      else comparable.coreUnit = before.coreUnit;
    }
    if (!matchesReservedPeerRoute(managed, before, comparable)) {
      const fields = [...new Set([...Object.keys(before), ...Object.keys(comparable)])] as (keyof Peer)[];
      const changed = fields.filter(field => before[field] !== comparable[field]);
      throw new PeerPublicationConflict(`The config entry and direct route differ in ${changed.join(", ")}.`);
    }
  }
  const intent = { operationId, alias: peer.alias, before: slots, after: { peer, route: peer } };
  preflightDirectPeerLocked(root, intent);
  return intent;
}

export async function publishProvisionPeer(root: string, intent: PeerPublicationIntent, enrollment?: EnrollmentReservation): Promise<void> {
  try {
    await withProvisionConfiguration(root, async () => {
      if (enrollment) assertCurrentEnrollment(root, enrollment);
      else assertProvisionPeerActive(root, intent.after.peer!.machineId);
      await publishDirectPeerLocked(root, intent);
    });
  } catch { throw Object.assign(pending(), { code: "provision-peer-publication-unconfirmed" }); }
}

export async function verifyProvisionPublication(root: string, peer: Peer, enrollment?: EnrollmentReservation): Promise<void> {
  try {
    await withProvisionConfiguration(root, () => {
      if (enrollment) assertCurrentEnrollment(root, enrollment);
      else assertProvisionPeerActive(root, peer.machineId);
      if (!equal(readDirectPeerSlots(root, peer.alias, peer.machineId), { peer, route: peer })) throw pending();
    });
  } catch { throw pending(); }
}

/** Keep the config-only projection for ordinary peers without a managed direct route. */
export async function persistProvisionPeer(root: string, peer: Peer, options: ProcessLockOptions = {}, expected?: Peer): Promise<void> {
  const initial = readLocalIdentity(root);
  if (initial.role !== "hub") throw conflict();
  const file = join(root, "roam", "config.json");
  await withProvisionConfiguration(root, async () => {
    const current: RoamConfig = readLocalIdentity(root);
    if (current.role !== "hub" || current.machineId !== initial.machineId) throw conflict();
    const conflicts = current.peers.filter(item => item.alias.toLowerCase() === peer.alias.toLowerCase() || item.machineId === peer.machineId);
    if (conflicts.some(item => item.alias !== peer.alias || item.machineId !== peer.machineId) || conflicts.length > 1) throw conflict();
    const existing = conflicts[0];
    if (expected) {
      assertProvisionPeerActive(root, peer.machineId);
      if (!equal(existing, expected) && !equal(existing, peer)) throw conflict();
    }
    if (equal(existing, peer)) return;
    const raw = readPrivateProvisionJson(file, configLimit);
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !equal(parseConfig(raw), current)) throw conflict();
    const source = raw as { peers?: unknown[] }, peers = [...(source.peers ?? [])];
    if (existing) peers[current.peers.indexOf(existing)] = peer; else peers.push(peer);
    const next = { ...raw, peers }, validated = parseConfig(next);
    await writePrivateJson(file, next, undefined, configLimit);
    if (!equal(readLocalIdentity(root), validated)) throw pending();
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
