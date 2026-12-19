import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Peer, RoamConfig } from "./contracts";
import type { TransportOptions } from "./transport";
import { peerPolicySource } from "./local-identity";

// peer-policy.json: { version: 1, hubMachineId, peers: [{ peer, coreId }] }.
// Only return enrolled records, never paths or commands supplied by the policy.
interface Pin { peer: Peer; coreId: string }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function readPins(file: string, config: RoamConfig): Pin[] {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 ||
        typeof process.getuid === "function" && stat.uid !== process.getuid() ||
        process.platform !== "win32" && (stat.mode & 0o7777) !== 0o600) return [];
    const bytes = readFileSync(fd);
    if (createHash("sha256").update(bytes).digest("hex") !== config.peerPolicySha256) return [];
    const value: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
    if (!record(value) || value.version !== 1 || value.hubMachineId !== config.machineId || Object.keys(value).length !== 3 ||
        !Array.isArray(value.peers) || value.peers.length > config.peers.length) return [];
    const pins: Pin[] = [];
    for (const pin of value.peers) {
      if (!record(pin) || Object.keys(pin).length !== 2 || typeof pin.coreId !== "string" || !pin.coreId ||
          pin.coreId.length > 4096 || /[\u0000-\u001f\u007f]/.test(pin.coreId)) return [];
      const peer = config.peers.find(row => isDeepStrictEqual(row, pin.peer));
      if (!peer || pins.some(saved => saved.peer === peer || saved.coreId === pin.coreId)) return [];
      pins.push({ peer, coreId: pin.coreId });
    }
    return pins;
  } finally { closeSync(fd); }
}

// undefined means unrestricted. An empty set is a refusal, including a lost or changed declaration.
function currentPins(config: RoamConfig): Pin[] | undefined {
  const source = peerPolicySource(config);
  if (!source) return config.peerPolicySha256 === undefined ? undefined : [];
  try {
    const current = source.reload();
    if (current.role !== "hub" || current.machineId !== config.machineId || current.peerPolicySha256 !== config.peerPolicySha256) return [];
    return current.peerPolicySha256 === undefined ? undefined : readPins(source.file, current);
  } catch { return []; }
}

/** Dispatch only. History, holder completeness and revocation still use config.peers. */
export function dispatchPeers(config: RoamConfig, candidates: Peer[]): Peer[];
export function dispatchPeers(config: RoamConfig, candidates?: readonly Peer[]): readonly Peer[];
export function dispatchPeers(config: RoamConfig, candidates: readonly Peer[] = config.peers): readonly Peer[] {
  const pins = currentPins(config);
  if (!pins) return candidates;
  return candidates.filter(peer => pins.some(pin => isDeepStrictEqual(pin.peer, peer)));
}

export function assertDispatch(config: RoamConfig, peer: Peer): void {
  if (!dispatchPeers(config, [peer]).length)
    throw new Error("Peer dispatch refused by local policy");
}

/** Check the local Herdr inventory before even the remote machine.json probe. */
export function matchesDispatchCore(config: RoamConfig, alias: string, coreId: string): boolean {
  return currentPins(config)?.some(pin => pin.peer.alias === alias && pin.coreId === coreId) === true;
}

/** Transport checks enrollment before each route observation and every handle use. */
export function dispatchOptions(config: RoamConfig, binary: string, env: Readonly<NodeJS.ProcessEnv>, routes?: readonly Peer[]): TransportOptions {
  return { binary, env, policy: config, get enrolled() { return dispatchPeers(config, routes); } };
}
