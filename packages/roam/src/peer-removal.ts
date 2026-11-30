import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PublicControl } from "./commands";
import type { Operation, Outcome } from "./contracts";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import { openJournal, openPrivateJournalSnapshot, peerRemovalKind, readBoundOperation } from "./journal";
import { preflightDirectPeerLocked, publishDirectPeerLocked, readDirectPeerIntent, readDirectPeerSlots, type PeerPublicationIntent } from "./peer-publication";
import { isProvisionAttemptId, matchesReservedPeerRoute, openPeerReservations, readRemovalReservation } from "./peer-reservations";
import { withProvisionConfiguration } from "./provision-config";
import { inspectRebindEvidence } from "./rebind-evidence";
import { isRevoked } from "./revocation";
import { readLocalIdentity } from "./runtime";

type RemovalControl = Extract<PublicControl, { kind: "remove" }>;
interface RemovedPeer { alias: string; machineId: string }
type RemovalOutcome = Outcome<RemovedPeer>;
type RemovalCheck = RemovalOutcome | { kind: "new" | "resume"; intent: PeerPublicationIntent };
const refusalReasons = {
  "rebind-peer-has-homes": "peer-has-homes",
  "rebind-operation-incomplete": "peer-operation-incomplete",
  "rebind-move-in-flight": "peer-move-in-flight",
} as const;

function outcome(operationId: string, code: 0 | 1 | 3, reason: string, value: RemovedPeer | null = null): RemovalOutcome {
  return { code, reason, operationId, home: null, epoch: null, repairCommand: null, value };
}

function inspectRemoval(root: string, journalFile: string, operation: Operation, peer: RemovedPeer): RemovalCheck {
  const { id, machineId } = operation, { alias } = peer;
  const mismatch = () => outcome(id, 1, "peer-mismatch");
  const pending = () => outcome(id, 3, "remove-pending");
  const hub = readLocalIdentity(root);
  if (hub.role !== "hub" || hub.machineId === machineId) return mismatch();
  const journal = openPrivateJournalSnapshot(journalFile);
  if (!journal) return pending();
  try {
    // Resolve a replay before consulting today's roster. The alias may already
    // have a new UUID, and a pending removal may have erased its old slots.
    const prior = readBoundOperation(journal, operation);
    if (prior?.kind === "mismatch" || isProvisionAttemptId(journal, id)) return mismatch();
    const recorded = prior?.kind === "pending" ? readDirectPeerIntent(root, id) : null;
    if (prior?.kind !== "done" && !recorded) {
      const slots = hub.peers.filter(item => item.alias.toLowerCase() === alias.toLowerCase() || item.machineId === machineId);
      if (slots.length !== 1 || slots[0].alias !== alias || slots[0].machineId !== machineId) return mismatch();
    }
    if (!isRevoked(journal, machineId)) return outcome(id, 1, "peer-not-revoked");
    if (prior?.kind === "done") return isDeepStrictEqual(prior.result, { operationId: id, ...peer })
      ? outcome(id, 0, "peer-removed", peer) : pending();

    const global = openDiagnosticSnapshot(join(root, "spider.db"));
    try {
      const evidence = inspectRebindEvidence({ snapshots: { global, journal }, oldMachineId: machineId, hubMachineId: hub.machineId,
        scope: "hub", removalOperationId: id });
      if (evidence.kind === "unknown") return pending();
      if (evidence.kind === "blocked") return outcome(id, 1, refusalReasons[evidence.reason]);
    } finally { global?.close(); }

    const saved = readRemovalReservation(journal, root, hub, alias);
    if (!saved || saved.alias !== alias || saved.machineId !== machineId || saved.operationId === id || `${saved.operationId}-install` === id)
      return recorded ? pending() : mismatch();
    if (recorded) {
      if (recorded.alias !== alias || !matchesReservedPeerRoute(saved, recorded.before.peer, recorded.before.route) ||
          recorded.after.peer || recorded.after.route) return pending();
      return { kind: "resume", intent: recorded };
    }
    const before = readDirectPeerSlots(root, alias, machineId);
    if (!matchesReservedPeerRoute(saved, before.peer, before.route)) return mismatch();
    return { kind: prior ? "resume" : "new", intent: { operationId: id, alias, before, after: { peer: null, route: null } } };
  } finally { journal.close(); }
}

/** No remote effects. Consent is outside the short lock used by hub config writers. */
export async function removePeer(root: string, request: RemovalControl, confirm?: (prompt: string) => Promise<string | null>): Promise<RemovalOutcome> {
  const { alias, from: machineId } = request, id = request.operationId ?? `remove-peer-${machineId}`;
  const peer = { alias, machineId };
  const operation: Operation = { id, kind: peerRemovalKind, machineId, expectedEpoch: null, args: { alias } };
  const journalFile = join(root, "roam", "journal.db");
  const pending = () => outcome(id, 3, "remove-pending");
  try {
    const initial = inspectRemoval(root, journalFile, operation, peer);
    if ("code" in initial) return initial;
    let confirmed = request.yes;
    if (initial.kind === "new" && !confirmed) {
      if (!confirm) return outcome(id, 1, "remove-consent-required");
      const answer = await confirm(`Remove ${alias} (${machineId}) from this hub? This removes the config entry, direct route and reservation. The revocation stays permanent. [y/N] `);
      confirmed = /^(?:y|yes)$/i.test(answer?.trim() ?? "");
      if (!confirmed) return outcome(id, 1, "consent-refused");
    }
    return await withProvisionConfiguration(root, async () => {
      const checked = inspectRemoval(root, journalFile, operation, peer);
      if ("code" in checked) return checked;
      if (checked.kind === "new" && !confirmed) return pending();
      preflightDirectPeerLocked(root, checked.intent);
      const reservations = openPeerReservations(root);
      reservations.importLegacy();
      openJournal(journalFile).begin(operation);
      await publishDirectPeerLocked(root, checked.intent);
      reservations.finishRemoval(operation);
      return outcome(id, 0, "peer-removed", peer);
    }, { timeoutMs: 1000 });
  } catch (error) {
    if (error instanceof Error) {
      switch (error.message) {
        case "provision-route-version-unsupported": return outcome(id, 1, "peer-route-unsupported");
        case "provision-peer-state-conflict":
        case "provision-enrollment-conflict":
        case "provision-reservation-import-conflict":
        case "provision-operation-arguments-changed":
        case "provision-roster-too-large": return outcome(id, 1, "peer-mismatch");
      }
    }
    return pending();
  }
}
