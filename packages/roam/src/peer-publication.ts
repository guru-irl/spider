import { dispatchPeers } from "./peer-policy";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { syncStateDirectory, writePrivateJson } from "@spider/herdr/sessions/registry";
import { parseConfig, readPeer } from "./config";
import type { Peer, RoamConfig } from "./contracts";
import { openJournal, readPeerReservationDatabase, readProvisionHistory } from "./journal";
import { openPeerReservations, type EnrollmentReservation } from "./peer-reservations";
import { readPrivateProvisionJson, validProvisionOperationId } from "./provision-input";
import { isV0Alias, parseV0RouteFile, V0_ROUTE_MAX_BYTES, type V0RouteFile } from "./relocate/intercom-routes";
import { isRevoked } from "./revocation";
import { readLocalIdentity } from "./runtime";

export interface PeerPublicationSlots {
  peer: Peer | null;
  route: Peer | null;
}
export interface PeerPublicationIntent {
  operationId: string;
  alias: string;
  before: PeerPublicationSlots;
  after: PeerPublicationSlots;
}

export class PeerPublicationConflict extends Error {
  constructor(readonly detail?: string) { super("provision-peer-state-conflict"); }
}

export class PeerRouteJournalError extends Error {
  constructor(cause: unknown) { super("Cannot verify peer revocations", { cause }); }
}

const CONFIG_MAX_BYTES = 1024 * 1024;
const action = "peer-publish-intent";
const conflict = () => new PeerPublicationConflict();
const pending = () => new Error("provision-peer-publication-unconfirmed");
const equal = isDeepStrictEqual;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw conflict();
  return value as Record<string, unknown>;
}
function readIntent(value: unknown): PeerPublicationIntent {
  const raw = object(value);
  const { operationId, alias, before, after } = raw;
  if (!validProvisionOperationId(operationId) || !isV0Alias(alias) || Object.keys(raw).length !== 4) throw conflict();
  function readSlots(value: unknown): PeerPublicationSlots {
    const slots = object(value);
    if (Object.keys(slots).length !== 2) throw conflict();
    const peer = slots.peer === null ? null : readPeer(slots.peer), route = slots.route === null ? null : readPeer(slots.route);
    if ([peer, route].some(entry => entry && entry.alias !== alias) || peer && route && peer.machineId !== route.machineId) throw conflict();
    return { peer, route };
  }
  const intent = { operationId, alias, before: readSlots(before), after: readSlots(after) };
  if (!equal(intent.after.peer, intent.after.route) || !(intent.before.peer || intent.before.route || intent.after.peer)) throw conflict();
  return intent;
}
function machineIds(intent: PeerPublicationIntent): string[] {
  return [intent.before.peer, intent.before.route, intent.after.peer].flatMap(peer => peer ? [peer.machineId] : []);
}
function journalState(root: string, operationId: string) {
  try {
    const row = readPeerReservationDatabase(join(root, "roam", "journal.db"), db => readProvisionHistory(db, operationId));
    const intents = row?.actions.filter(row => row.action === action) ?? [];
    if (intents.length > 1) throw pending();
    const intent = intents.length ? readIntent(intents[0].result) : null;
    if (intent && (intent.operationId !== operationId || !row || !machineIds(intent).includes(row.machineId))) throw pending();
    return { row, intent };
  } catch { throw pending(); }
}
export function readDirectPeerIntent(root: string, operationId: string): PeerPublicationIntent | null {
  return journalState(root, operationId).intent;
}

function readHubFiles(root: string) {
  const directory = join(root, "roam"), configFile = join(directory, "config.json"), routeFile = join(directory, "intercom-v0.json");
  let raw: unknown, rawRoutes: unknown, hub: RoamConfig;
  try {
    hub = readLocalIdentity(root);
    raw = readPrivateProvisionJson(configFile, CONFIG_MAX_BYTES);
    rawRoutes = readPrivateProvisionJson(routeFile, V0_ROUTE_MAX_BYTES);
  } catch { throw pending(); }
  if (hub.role !== "hub" || hub.intercom.enabled) throw conflict();
  const config = object(raw), route = object(rawRoutes);
  let routes: V0RouteFile;
  try {
    if (!equal(parseConfig(config), hub) || new Set(hub.peers.map(peer => peer.alias.toLowerCase())).size !== hub.peers.length) throw conflict();
    routes = parseV0RouteFile(route, hub);
  } catch { throw conflict(); }
  if (routes.version !== 1) throw new Error("provision-route-version-unsupported");
  return { directory, configFile, routeFile, hub, routes, config, route };
}
type HubFiles = ReturnType<typeof readHubFiles>;

export function readDirectPeerRoster(root: string): { config: RoamConfig; routes: readonly Peer[] } {
  const { hub, routes } = readHubFiles(root);
  return { config: hub, routes: routes.sendTo };
}

function slotIndex(entries: readonly Peer[], alias: string, ids: readonly string[], slot?: "config entry" | "direct route"): number {
  let index = -1;
  for (const [i, peer] of entries.entries()) {
    if (peer.alias.toLowerCase() !== alias.toLowerCase() && !ids.includes(peer.machineId)) continue;
    if (index >= 0 || peer.alias !== alias || !ids.includes(peer.machineId)) {
      throw new PeerPublicationConflict(slot && `The ${slot} has a conflicting alias or machine ID.`);
    }
    index = i;
  }
  return index;
}
export function readDirectPeerSlots(root: string, alias: string, machineId: string): PeerPublicationSlots {
  const { hub, routes } = readHubFiles(root);
  return { peer: hub.peers[slotIndex(hub.peers, alias, [machineId], "config entry")] ?? null,
    route: routes.sendTo[slotIndex(routes.sendTo, alias, [machineId], "direct route")] ?? null };
}

function replace(entries: readonly unknown[], index: number, after: Peer | null): readonly unknown[] {
  if (index < 0) return after ? [...entries, after] : entries;
  const next = [...entries];
  next.splice(index, 1, ...(after ? [after] : []));
  return next;
}
function project(files: HubFiles, intent: PeerPublicationIntent, resume: boolean) {
  const ids = machineIds(intent);
  const peerIndex = slotIndex(files.hub.peers, intent.alias, ids), routeIndex = slotIndex(files.routes.sendTo, intent.alias, ids);
  const current = { peer: files.hub.peers[peerIndex] ?? null, route: files.routes.sendTo[routeIndex] ?? null };
  const writeConfig = !equal(current.peer, intent.after.peer), writeRoute = !equal(current.route, intent.after.route);
  if ((writeConfig || writeRoute) && (resume
    ? writeConfig && !equal(current.peer, intent.before.peer) || writeRoute && !equal(current.route, intent.before.route)
    : !equal(current, intent.before))) throw conflict();
  // Use the raw arrays; a supported update never fills in defaults or normalizes an unrelated slot.
  const config = writeConfig ? { ...files.config, peers: replace(files.config.peers as unknown[] ?? [], peerIndex, intent.after.peer) } : files.config;
  const route = writeRoute ? { ...files.route, sendTo: replace(files.route.sendTo as unknown[], routeIndex, intent.after.route) } : files.route;
  return { config, route, writeConfig, writeRoute };
}
function checkSize(config: unknown, route: unknown): void {
  if (Buffer.byteLength(JSON.stringify(config)) > CONFIG_MAX_BYTES || Buffer.byteLength(JSON.stringify(route)) > V0_ROUTE_MAX_BYTES) {
    throw new Error("provision-roster-too-large");
  }
}

/** Check the exact serialized projection, including capacity for other reservations still in flight. */
export function preflightDirectPeerLocked(root: string, requested: PeerPublicationIntent, projected: readonly Peer[] = []): void {
  const intent = readIntent(requested), saved = readDirectPeerIntent(root, intent.operationId);
  if (saved && !equal(saved, intent)) throw pending();
  try {
    const files = readHubFiles(root), next = project(files, intent, !!saved);
    const peers = [...(next.config.peers as Peer[] ?? [])], sendTo = [...next.route.sendTo as Peer[]];
    for (const peer of projected) {
      if (peer.alias === intent.alias) continue;
      if (slotIndex(peers, peer.alias, [peer.machineId]) < 0) peers.push(peer);
      if (slotIndex(sendTo, peer.alias, [peer.machineId]) < 0) sendTo.push(peer);
    }
    checkSize(peers.length ? { ...next.config, peers } : next.config, { ...next.route, sendTo });
    parseConfig(next.config);
    parseV0RouteFile(next.route, files.hub);
  } catch (error) { throw saved ? pending() : error; }
}

/** The caller holds roam-configuration and owns a begun operation for the affected machine. */
export async function publishDirectPeerLocked(root: string, requested: PeerPublicationIntent): Promise<void> {
  const intent = readIntent(requested), { row, intent: saved } = journalState(root, intent.operationId);
  let durable = !!saved;
  try {
    if (saved && !equal(saved, intent)) throw pending();
    const files = readHubFiles(root), next = project(files, intent, durable);
    if (next.writeConfig || next.writeRoute) {
      if (!row || row.result || !machineIds(intent).includes(row.machineId)) throw pending();
      checkSize(next.config, next.route);
      parseConfig(next.config);
      parseV0RouteFile(next.route, files.hub);
      if (!saved) {
        durable = true; // An error while committing the intent may also mean it was written.
        openJournal(join(files.directory, "journal.db")).record(intent.operationId, action, {
          operationId: intent.operationId, alias: intent.alias,
          before: { peer: intent.before.peer && { ...intent.before.peer }, route: intent.before.route && { ...intent.before.route } },
          after: { peer: intent.after.peer && { ...intent.after.peer }, route: intent.after.route && { ...intent.after.route } },
        });
      }
      if (next.writeRoute) await writePrivateJson(files.routeFile, next.route, undefined, V0_ROUTE_MAX_BYTES);
      if (next.writeConfig) await writePrivateJson(files.configFile, next.config, undefined, CONFIG_MAX_BYTES);
    } else if (durable) {
      // A prior rename may have completed before its directory sync returned.
      await syncStateDirectory(files.directory);
    }
    const verified = project(readHubFiles(root), intent, true);
    if (verified.writeRoute || verified.writeConfig) throw pending();
  } catch (error) { throw durable ? pending() : error; }
}

function mismatchedRouteOwners(route: Peer, peers: readonly Peer[], reserved: readonly EnrollmentReservation[]): readonly EnrollmentReservation[] {
  const owners = reserved.filter(row => row.machineId === route.machineId || row.alias.toLowerCase() === route.alias.toLowerCase());
  return owners.length === 1 && owners[0].machineId === route.machineId && owners[0].alias === route.alias &&
    peers.some(peer => equal(peer, route)) ? [] : owners;
}

function readRouteReservations(root: string): readonly EnrollmentReservation[] {
  try { return openPeerReservations(root).list(); }
  catch (error) { throw new PeerRouteJournalError(error); }
}

export function readWithheldManagedRouteAliases(root: string): readonly string[] {
  const reserved = readRouteReservations(root);
  if (!reserved.length) return [];
  const { hub, routes } = readHubFiles(root);
  return [...new Set(routes.sendTo.flatMap(route => mismatchedRouteOwners(route, hub.peers, reserved).map(owner => owner.alias)))];
}

/** Retiring a reservation must not turn a forgotten UUID into a usable manual route. */
export function filterRevokedHubPeers<P extends Pick<Peer, "machineId">>(root: string, config: Pick<RoamConfig, "role">, peers: readonly P[]): readonly P[] {
  if (config.role !== "hub" || !peers.length) return peers;
  try {
    return readPeerReservationDatabase(join(root, "roam", "journal.db"),
      db => peers.filter(peer => !isRevoked(db, peer.machineId))) ?? peers;
  } catch (error) { throw new PeerRouteJournalError(error); }
}

/** Direct routes must pass the UUID fence; reserved v1 identities also need the exact config entry. */
export function readPublishedDirectPeers(root: string, config: RoamConfig, routes: V0RouteFile): readonly Peer[] {
  if (config.role !== "hub" || !routes.sendTo.length) return routes.sendTo;
  let published = routes.sendTo;
  if (routes.version === 1) {
    const reserved = readRouteReservations(root);
    published = published.filter(route => !mismatchedRouteOwners(route, config.peers, reserved).length);
  }
  return dispatchPeers(config, filterRevokedHubPeers(root, config, published));
}
