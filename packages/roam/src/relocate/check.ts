import type { MachineId } from "@spider/db-core/roam/types";
import { dispatchPeers } from "../peer-policy";
import { resolveParticipantPi } from "../launcher";
import { callV0, refusal } from "./remote";
import type { RelocateAdapterOptions, V0Result } from "./types";

/** Probe only identity and capabilities; never prepare a destination or join a store. */
export async function checkParticipants(options: RelocateAdapterOptions, source: MachineId | null, target: MachineId): Promise<V0Result<void>> {
  async function probe(machineId: MachineId, isSource: boolean): Promise<V0Result<{ relay: boolean }>> {
    if (machineId === options.config.machineId) return resolveParticipantPi() ? { ok: true, value: { relay: true } }
      : refusal("destination-not-provisioned", "The local pi executable is unavailable.");
    const label = isSource ? "source" : "destination";
    try {
      const configured = dispatchPeers(options.config).find(peer => peer.machineId === machineId);
      if (!configured) throw new Error("Peer not configured");
      const peer = await options.transport.resolve(configured, { timeoutMs: options.limits.controlMs });
      if (peer.machineId !== machineId) throw new Error("Peer identity changed");
      const reply = await callV0(options.transport, peer, { version: 1, kind: "check-hello" },
        { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
      if (!reply.ok) {
        if (reply.refusal.code !== "invalid-arguments") return reply;
        return refusal(isSource ? "source-upgrade-required" : "destination-upgrade-required",
          `The ${label} box does not support read-only relocation checks.`, `Update the ${label} box, then retry --check.`);
      }
      const value = reply.value;
      if (value.machineId !== machineId || value.checkReadOnly !== 1 || value.contextOnlyMove !== 1 ||
          value.spider !== true || value.pi !== true || typeof value.enabled !== "boolean")
        return refusal(isSource ? "source-upgrade-required" : "destination-upgrade-required",
          `The ${label} box cannot prove support for a read-only check.`, `Update the ${label} box, then retry --check.`);
      if (!value.enabled) return refusal("replication-disabled", `Roaming is disabled on the ${label} box.`,
        `Enable roaming on the ${label} box, then retry --check.`);
      return { ok: true, value: { relay: value.relayMove === 1 } };
    } catch { return refusal(isSource ? "source-unreachable" : "destination-unreachable", `The ${label} box is unreachable.`); }
  }
  const destination = await probe(target, false);
  if (!destination.ok) return destination;
  const origin = source ? await probe(source, true) : null;
  if (origin && !origin.ok) return origin;
  if (source && source !== target && source !== options.config.hubMachineId && target !== options.config.hubMachineId) {
    if (origin?.ok && !origin.value.relay)
      return refusal("source-upgrade-required", "The source box does not support relay moves.", "Upgrade the source box, then retry relocation.");
    if (!destination.value.relay)
      return refusal("destination-upgrade-required", "The destination box does not support relay moves.", "Upgrade the destination box, then retry relocation.");
  }
  return { ok: true, value: undefined };
}
