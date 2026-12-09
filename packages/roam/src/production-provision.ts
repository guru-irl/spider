import { join } from "node:path";
import { withProcessLock, type ProcessLockOptions } from "@spider/herdr/sessions/registry";
import type { Journal, Limits, Peer } from "./contracts";
import type { ProvisionInstallOutcome, ProvisionPorts, ProvisionRequest } from "./provision-contracts";
import { createHcProvisionAdapter } from "./provision-adapter";
import type { EnrollmentReservation } from "./peer-reservations";
import { assertProvisionPeerActive, enrollmentPeer } from "./provision-config";
import { provision } from "./provision";
import { createProvisionLock } from "./provision-lock";
import type { ProvisionTransport } from "./transport";
import { openLocalCore, readLocalIdentity } from "./runtime";
import { setEnrolledPeerEnabled } from "./peer-enabled";
import { recordRelease } from "./release-record";

export interface ProductionProvisionOptions {
  root: string; hubMachineId: string; peer: Peer; operationId: string; transport: ProvisionTransport; journal: Journal; limits: Limits;
  source: ProvisionPorts["source"]; destination: ProvisionPorts["destination"];
  release: ProvisionPorts["release"]; configuredClis?: ProvisionPorts["configuredClis"];
  present: ProvisionPorts["present"]; confirm: ProvisionPorts["confirm"]; report: ProvisionPorts["report"];
  resources: ProvisionPorts["resources"]; bootId: ProvisionPorts["bootId"]; lockOptions?: ProcessLockOptions;
  enrollment?: EnrollmentReservation; persistPeer: ProvisionPorts["persistPeer"]; beginInstall?: ProvisionPorts["beginInstall"];
}
function samePeer(a: Peer, b: Peer): boolean {
  return a.machineId === b.machineId && a.alias === b.alias && a.node === b.node && a.pi === b.pi &&
    a.cli === b.cli && a.core === b.core && a.globalRoot === b.globalRoot && a.agentDir === b.agentDir && a.coreUnit === b.coreUnit;
}

/** Never use stale readiness to re-enable a box after a completed provisioning retry. */
export async function setProvisionParticipation(input: Pick<ProductionProvisionOptions, "root" | "hubMachineId" | "journal" | "transport" | "lockOptions"> &
    { peer: Peer; ready: boolean | null }): Promise<void> {
  await withProcessLock(join(input.root, "roam"), "roam-configuration", async () => {
    const config = readLocalIdentity(input.root);
    if (config.role !== "hub" || config.machineId !== input.hubMachineId || !config.peers.some(peer => samePeer(peer, input.peer))) {
      throw new Error("machine-not-enrolled");
    }
    assertProvisionPeerActive(input.root, input.peer.machineId);
    if (config.enabled && input.ready === null) return;
    await setEnrolledPeerEnabled({ config, peer: input.peer, enabled: config.enabled && input.ready === true,
      journal: input.journal, transport: input.transport });
  }, input.lockOptions);
}

/** Bind production effects to one peer and operation; UI and resource probes stay injected. */
export function createProductionProvisionPorts(input: ProductionProvisionOptions): ProvisionPorts {
  const adapter = createHcProvisionAdapter({ peer: input.peer, operationId: input.operationId, destination: input.destination,
    limits: input.limits, transport: input.transport, piProviders: input.source.piProviders, enrollment: input.enrollment });
  const lock = createProvisionLock(input.root, input.lockOptions);
  return {
    hubMachineId: input.hubMachineId, transport: input.transport.transport, journal: input.journal, limits: input.limits, ...(input.peer.coreUnit ? { coreUnit: input.peer.coreUnit } : {}),
    ...(input.configuredClis ? { configuredClis: input.configuredClis } : {}),
    source: input.source, destination: input.destination, release: input.release,
    confirm: input.confirm, present: input.present, report: input.report, resources: input.resources, bootId: input.bootId,
    beginInstall: input.beginInstall,
    transfer: { ...adapter, async installRelease(peer, release) {
      const installed = await adapter.installRelease(peer, release);
      try { await recordRelease(input.root, release.sha256, release.bytes); }
      catch { await input.report([{ severity: "warning", repairCommand: null, reason: "Could not record this release's build identity. The upgrade can continue." }]); }
      return installed;
    } }, verifyPeer: adapter.verifyPeer, permissionTightening: adapter.permissionTightening,
    withPeerLock: lock,
    async assertCorePinReplaceIdle(peer) {
      const unavailable = () => Object.assign(new Error("Cannot inspect hub configuration or global store; run spider roam doctor on the hub"), { code: "core-pin-check-unavailable" });
      let core: ReturnType<typeof openLocalCore>;
      try { core = openLocalCore(input.root); } catch { throw unavailable(); }
      try {
        const inUse = () => Object.assign(new Error("Finish or undo moves and move homes off this box before replacing its core pin"), { code: "core-pin-in-use" });
        if (core.config.enabled) throw inUse();
        let busy: unknown;
        try {
          const columns = (core.db.prepare("PRAGMA table_info(session_homes)").all() as { name: string }[]).map(row => row.name).sort().join(",");
          const local = "SELECT 1 FROM session_homes WHERE machine_id = ?";
          if (columns === "epoch,machine_id,move_id,session_id,updated_at") busy = core.db.prepare(local + " LIMIT 1").get(peer.machineId);
          else if (columns === "destination,epoch,machine_id,move_id,session_id,state,updated_at")
            busy = core.db.prepare(local + " OR (state = 'moving' AND destination = ?) LIMIT 1").get(peer.machineId, peer.machineId);
          else throw unavailable();
        } catch { throw unavailable(); }
        if (busy) throw inUse();
      } finally { core.close(); }
    },
    bootstrap: { async probeAgentDirectory(peer, home) {
      if (!samePeer(input.peer, peer) || home !== input.destination.home) throw new Error("Provision target changed");
      return input.transport.probeAgentDirectory(peer, home);
    }, async previewSettings(peer, home, entries, maximum, core, selectedPaths) {
      if (!samePeer(input.peer, peer) || home !== input.destination.home) throw new Error("Provision target changed");
      return input.transport.previewSettings(peer, home, entries, maximum, core, selectedPaths);
    }, async claimIdentity(peer, operationId, core) {
      if (!samePeer(input.peer, peer) || operationId !== input.operationId) throw new Error("Provision target changed");
      const claimed = await input.transport.claimIdentity(peer, operationId, core);
      if (input.enrollment && claimed.machineId === peer.machineId && claimed.coreId === core.remote &&
          !input.journal.read(operationId).some(row => row.action === "provision-identity-claimed" && row.result.machineId === peer.machineId)) {
        input.journal.record(operationId, "provision-identity-claimed", { machineId: peer.machineId });
      }
      return claimed;
    } },
    async persistPeer(peer) {
      if (!samePeer(input.peer, peer)) throw new Error("Provision target changed");
      await input.persistPeer(peer);
    },
    async setParticipation(peer, ready) {
      if (!samePeer(input.peer, peer)) throw new Error("Provision target changed");
      if (!input.enrollment) await setProvisionParticipation({ ...input, peer, ready });
    },
  };
}

export interface FreshInstallRequest {
  reservation: EnrollmentReservation;
  releaseHash: string;
  expectedFiles?: ProvisionRequest["expectedFiles"];
  expectedSelectionDigest?: string;
  look: ProvisionRequest["look"];
}
export type FreshInstallPorts = ProvisionPorts;

/** A fresh root uses destination sign-in and carries only the hub look. */
export function installFreshPeer(input: FreshInstallRequest, ports: FreshInstallPorts): Promise<ProvisionInstallOutcome> {
  const { reservation, releaseHash, expectedFiles, expectedSelectionDigest, look } = input;
  const id = `${reservation.operationId}-install`, peer = enrollmentPeer(reservation, releaseHash);
  if (ports.hubMachineId !== reservation.hubMachineId || ports.release.spiderSha256 !== releaseHash ||
      ports.destination.npmPrefix !== reservation.paths.npmPrefix || ports.destination.agentDir !== reservation.paths.agentDir) {
    throw new Error("provision-enrollment-conflict");
  }
  return provision({ operation: { id, kind: "provision", machineId: peer.machineId, expectedEpoch: null, args: {} },
    peer, selected: [], includeAuth: false, requireDestinationAuth: true, confirmedProviders: [], expectedFiles, expectedSelectionDigest, look }, ports);
}
