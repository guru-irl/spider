import type { RoamConfig } from "@spider/roam/contracts";

export function enrolledPeerAlias(config: Pick<RoamConfig, "peers">, machineId: string): string | undefined {
  return config.peers.find(peer => peer.machineId === machineId)?.alias;
}
