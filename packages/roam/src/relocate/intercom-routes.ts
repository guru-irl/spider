import { dispatchPeers } from "../peer-policy";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { RelayPeer } from "@spider/intercom/relay-protocol";
import { label } from "@spider/intercom/roam-link-identifiers";
import { readPeer } from "../config";
import type { Peer, RoamConfig } from "../contracts";
import { loadHerdrConfig } from "../host-config";
import { isMachineId } from "../machine-id";
import { readPublishedDirectPeers } from "../peer-publication";

export const V0_ROUTE_MAX_BYTES: number = 64 * 1024;
interface V0RoutePeers {
  sendTo: readonly Peer[];
  acceptFrom: readonly RelayPeer[];
}
export type V0RouteFile = V0RoutePeers & (
  | { version: 1 }
  | { version: 2; relays?: readonly string[]; linkTo?: readonly string[] }
);
export interface V0Routes extends V0RoutePeers {
  version: 1 | 2;
  agentDir: string;
  relays: readonly string[];
  linkTo: readonly string[];
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}
export function isV0Alias(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && value.trim() === value
    && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}
function distinct(peers: readonly { machineId: string; alias: string }[], local: string): boolean {
  return peers.every(peer => peer.machineId !== local) && new Set(peers.map(peer => peer.machineId)).size === peers.length
    && new Set(peers.map(peer => peer.alias.toLowerCase())).size === peers.length;
}

function machineList(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isMachineId) || new Set(value).size !== value.length)
    throw new Error("Invalid intercom relay machine list");
  return value;
}

export function parseV0RouteFile(value: unknown, config: Pick<RoamConfig, "role" | "machineId" | "hubMachineId">): V0RouteFile {
  if (!object(value) || (value.version !== 1 && value.version !== 2) ||
      !keys(value, ["version", "sendTo", "acceptFrom", ...(value.version === 2
        ? ["relays", "linkTo"].filter(key => Object.hasOwn(value, key)) : [])]) ||
      !Array.isArray(value.sendTo) || (value.version === 2 || config.role !== "hub") && value.sendTo.length > 8 ||
      !Array.isArray(value.acceptFrom) || value.acceptFrom.length > 8) throw new Error("Invalid intercom configuration");
  const sendTo = value.sendTo.map(readPeer);
  if (sendTo.some(peer => !peer.agentDir || !isAbsolute(peer.agentDir) || !isV0Alias(peer.alias)) ||
      !distinct(sendTo, config.machineId) || config.role === "box" && sendTo.some(peer => peer.machineId === config.hubMachineId))
    throw new Error("Invalid intercom routes");
  const acceptFrom = value.acceptFrom.map((entry): RelayPeer => {
    if (!object(entry) || !keys(entry, ["machineId", "alias"]) || !isMachineId(entry.machineId) || !isV0Alias(entry.alias))
      throw new Error("Invalid intercom source");
    return { machineId: entry.machineId, alias: entry.alias };
  });
  if (!distinct(acceptFrom, config.machineId) || value.version === 1 && config.role === "hub" && acceptFrom.length > 0)
    throw new Error("Invalid intercom sources");
  const outboundAliases = new Map(sendTo.map(peer => [peer.alias.toLowerCase(), peer.machineId]));
  for (const source of acceptFrom) {
    const outbound = outboundAliases.get(source.alias.toLowerCase());
    if (outbound !== undefined && outbound !== source.machineId) throw new Error("Conflicting intercom aliases");
  }
  if (value.version === 1) return { version: 1, sendTo, acceptFrom };
  const relays = machineList(value.relays), linkTo = machineList(value.linkTo);
  if ((linkTo.length > 0 && !relays.includes(config.machineId)) ||
      linkTo.some(id => !sendTo.some(peer => peer.machineId === id))) throw new Error("Invalid intercom relay links");
  return { version: 2, sendTo, acceptFrom, ...(value.relays !== undefined ? { relays } : {}), ...(value.linkTo !== undefined ? { linkTo } : {}) };
}

export function readV0Routes(root: string, config: RoamConfig): V0Routes {
  if (!config.enabled || config.intercom.enabled) throw new Error("Intercom v0 is not enabled");
  const file = join(root, "roam", "intercom-v0.json");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let value: unknown;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > V0_ROUTE_MAX_BYTES ||
        typeof process.getuid === "function" && stat.uid !== process.getuid() ||
        process.platform !== "win32" && (stat.mode & 0o7777) !== 0o600) throw new Error("Unsafe intercom configuration");
    const bytes = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = readSync(fd, bytes, total, bytes.length - total, total);
      if (!count) break;
      total += count;
    }
    const after = fstatSync(fd);
    if (total !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      throw new Error("Unsafe intercom configuration");
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total)));
  } finally { closeSync(fd); }
  const routes = parseV0RouteFile(value, config);
  const agentDir = loadHerdrConfig(root).agentDirectory;
  if (!isAbsolute(agentDir) || process.env.PI_CODING_AGENT_DIR !== undefined && process.env.PI_CODING_AGENT_DIR !== agentDir)
    throw new Error("Intercom agent directory mismatch");
  const published = readPublishedDirectPeers(root, config, routes);
  // A retained route may lose authority while lookup, pairing or delivery awaits I/O.
  const current = () => dispatchPeers(config, published);
  const links = (ids: readonly string[] = []) => {
    if (config.peerPolicySha256 === undefined) return ids;
    const peers = current();
    return ids.filter(id => id === config.machineId || peers.some(peer => peer.machineId === id));
  };
  return { ...routes, agentDir, get sendTo() { return current(); },
    get relays() { return routes.version === 2 ? links(routes.relays) : []; },
    get linkTo() { return routes.version === 2 ? links(routes.linkTo) : []; } };
}


/** A published route must still be enrolled. The legacy linkTo list is not authority. */
export function readManagedIntercomRoutes(root: string, config: RoamConfig): readonly Peer[] {
  if (config.role !== "hub" || config.machineId !== config.hubMachineId || !config.enabled || config.intercom.enabled) return [];
  return readV0Routes(root, config).sendTo.filter(route => config.peers.some(peer => sameIntercomRoute(peer, route)));
}

export function sameIntercomRoute(a: Peer, b: Peer): boolean {
  return a.machineId === b.machineId && a.alias === b.alias && a.node === b.node && a.pi === b.pi &&
    a.cli === b.cli && a.core === b.core && a.globalRoot === b.globalRoot && a.agentDir === b.agentDir && a.coreUnit === b.coreUnit;
}

/** Display the local peer alias, or the machine ID if it has no usable alias. */
export function intercomPeerLabel(machineId: string, alias?: string): string {
  return label(alias) && alias.toLowerCase() !== "hub" ? alias : machineId;
}

/** A box uses its persisted hub identity, not legacy relay labels or reach. */
export function readIntercomBoxRoutes(root: string, config: RoamConfig, to: string, hubId: string): V0Routes | null {
  if (config.role !== "box" || config.machineId !== to || config.hubMachineId !== hubId || config.machineId === hubId ||
      !config.enabled || config.intercom.enabled) return null;
  return readV0Routes(root, config);
}

export function readIntercomBoxAgentDir(root: string, config: RoamConfig, to: string, hubId: string): string | null {
  return readIntercomBoxRoutes(root, config, to, hubId)?.agentDir ?? null;
}
