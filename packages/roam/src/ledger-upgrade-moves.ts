import { join } from "node:path";
import { isRoamUuid, parseJournalJson } from "@spider/db-core/roam/codec";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { evidenceDigest, type ReadDeparture } from "@spider/db-core/roam/upgrade-evidence";
import type { JsonObject } from "@spider/db-core/roam/types";
import type { LegacyInventory, ReplayPart } from "@spider/db-core/roam/upgrade-input";
import { matchesSavedInodeAtSamePath } from "@spider/db-core/roam/store-links";
import { wireContextPlan } from "./relocate/context-placement";
import { incomingMoveAction, parseCheckpoint, parseContextPlan, parseMoveStoreLinks, readLocalArrival, transcriptReadyAction } from "./relocate/journal";
import type { ArrivalStoreProof } from "./relocate/types";

const same = (a: unknown, b: unknown) => canonicalScopedJson(a) === canonicalScopedJson(b);
function installedStoreLinks(proof: ArrivalStoreProof) {
  return proof.stores.map(store => {
    if (!("cursor" in store)) return store;
    const { cursor: _, ...link } = store;
    return link;
  });
}
type Row = Record<string, unknown>;
const proofFields: Readonly<Record<string, readonly string[]>> = {
  "relocate-checkpoint": ["checkpoint"],
  "relocate-context-source": ["plan", "links"],
  "relocate-incoming": ["plan", "links"],
  "relocate-capture": ["captured", "prepared"],
  "relocate-transcript-ready": ["session", "capture", "cuts"],
  "relocate-installed": ["installed"],
  "relocate-arrival-finalized": ["sessionId", "leaf", "sha256", "note", "startupRows"],
  "relocate-startup-spawn": ["sessionId", "leaf", "sha256", "note", "startupRows"],
  done: ["result", "refusal"],
};
function result(row: Row): JsonObject {
  if (typeof row.result_json !== "string") throw new Error("Incomplete move journal");
  const fields = typeof row.action === "string" && Object.hasOwn(proofFields, row.action) ? proofFields[row.action] : [];
  const value = parseJournalJson(row.result_json, fields);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid move journal");
  return value as JsonObject;
}

/** Only the other endpoint's journal can omit done. This is a deferral, not proof of completion. */
export function isBoxParticipant(row: Row, machine: string, hub: unknown): boolean {
  return isRoamUuid(hub) && machine !== hub && row.machine_id === hub && row.kind === "relocate-v0" &&
    row.result_json === null && row.completed_at === null && typeof row.operation_id === "string" &&
    row.operation_id.startsWith("v0-") && isRoamUuid(row.operation_id.slice(3)) &&
    typeof row.expected_epoch === "number" && Number.isSafeInteger(row.expected_epoch) && row.expected_epoch > 0 &&
    typeof row.digest === "string" && /^[0-9a-f]{64}$/.test(row.digest);
}

/** Scope unresolved participants only when their own plan and operation digest identify one root. */
export function pendingMoveHolds(parts: readonly Pick<ReplayPart, "machine" | "journal" | "sources" | "configuration">[], pending: ReadonlySet<string>): { unknown: boolean; roots: Map<string, string> } {
  const roots = new Map<string, string>();
  let unknown = false;
  for (const encoded of pending) {
    try {
      const [machine, id] = JSON.parse(encoded) as [string, string];
      const part = parts.find(item => item.machine === machine);
      const config = part?.configuration.find(item => item.path === join(part.sources.globalRoot, "roam", "config.json"));
      const facts = config?.facts as { hubMachineId?: unknown; machineId?: unknown; role?: unknown } | undefined;
      const hub = facts?.hubMachineId;
      const operations = part?.journal?.tables.roam_operations?.rows.filter(row => row.operation_id === id) ?? [];
      if (config?.kind !== "present" || facts?.role !== "box" || facts.machineId !== machine || operations.length !== 1 ||
          !isBoxParticipant(operations[0], machine, hub)) throw new Error("Unidentified participant");
      const actions = (part?.journal?.tables.roam_operation_actions?.rows ?? []).filter(row => row.operation_id === id);
      const sequences = new Set<number>();
      for (const action of actions) {
        if (typeof action.seq !== "number" || !Number.isSafeInteger(action.seq) || action.seq < 1 || sequences.has(action.seq) ||
            typeof action.action !== "string" || action.action === "done" || action.action === "relocate-checkpoint") throw new Error("Unidentified participant");
        sequences.add(action.seq);
      }
      const authorizations = actions.filter(row => row.action === "relocate-context-source" || row.action === incomingMoveAction);
      if (authorizations.length !== 1) throw new Error("Unidentified participant");
      const action = authorizations[0], plan = parseContextPlan(result(action).plan);
      const role = plan.source.machineId === machine ? "relocate-context-source" :
        plan.destinationPlacement.machineId === machine ? incomingMoveAction : null;
      const expected = { machineId: hub, expectedEpoch: plan.source.epoch, kind: "relocate-v0", args: { plan } };
      if (action.action !== role || plan.moveId !== id || operations[0].expected_epoch !== plan.source.epoch ||
          operations[0].digest !== evidenceDigest(expected)) throw new Error("Unidentified participant");
      const hubPart = parts.find(item => item.machine === hub);
      const hubConfig = hubPart?.configuration.find(item => item.path === join(hubPart.sources.globalRoot, "roam", "config.json"));
      const hubFacts = hubConfig?.facts as { machineId?: unknown; hubMachineId?: unknown; role?: unknown } | undefined;
      if (!hubPart?.journal || hubConfig?.kind !== "present" || hubFacts?.role !== "hub" || hubFacts.machineId !== hub || hubFacts.hubMachineId !== hub) {
        throw new Error("Unidentified hub");
      }
      const hubOps = hubPart.journal.tables.roam_operations?.rows.filter(row => row.operation_id === id) ?? [];
      if (hubOps.length > 1) throw new Error("Unidentified hub");
      const rootKey = canonicalScopedJson([plan.source.sessionId, plan.sourcePlacement.stores[0]]);
      const reason = hubOps.length ? "Unmatched participant operation" : "Hub move record missing or pruned";
      if (!roots.has(rootKey) || reason === "Hub move record missing or pruned") roots.set(rootKey, reason);
    } catch { unknown = true; }
  }
  return { unknown, roots };
}

/** Replay the saved operation, not a cut supplied by the plan or the latest cursor. */
export function readDepartures(parts: readonly (Pick<ReplayPart, "machine" | "journal"> & { platform?: string;
  files: { path: string; inventory?: Pick<LegacyInventory, "machine" | "storeKey" | "stream"> & { file: { dev: string; ino: string } } }[];
})[], pending: Set<string>): ReadDeparture {
  return (hub, root, key, moveId) => {
    if (!moveId.startsWith("v0-") || !isRoamUuid(moveId.slice(3))) throw new Error("Unsupported move ID");
    function rows(machine: string, table: string) {
      const journal = parts.find(part => part.machine === machine)?.journal;
      return journal?.tables[table]?.rows.filter(row => row.operation_id === moveId) ?? [];
    }
    function ordered(machine: string) {
      return rows(machine, "roam_operation_actions").sort((a, b) => Number(a.seq) - Number(b.seq)).map((row, index, all) => {
        if (typeof row.action !== "string" || typeof row.seq !== "number" || !Number.isSafeInteger(row.seq) || row.seq < 1 ||
            index && row.seq === all[index - 1].seq) throw new Error("Invalid move journal");
        return { seq: row.seq, action: row.action, result: result(row), encoded: row.result_json };
      });
    }
    const actions = ordered(hub);
    const receiverLinks = actions.filter(row => row.action === "relocate-receiver-links");
    const checkReceiverLinks = (links: unknown) => {
      if (receiverLinks.some(row => !same(row.result.links, links))) throw new Error("Conflicting receiver links");
    };
    const checkpoints = actions.filter(row => row.action === "relocate-checkpoint")
      .map(row => parseCheckpoint(row.result.checkpoint));
    const final = checkpoints.at(-1);
    if (!final) throw new Error("Missing move checkpoint");
    const { plan, captured, installed, destinationCuts, result: outcome } = final;
    const cuts = captured && "sourceCuts" in captured ? captured.sourceCuts : undefined;
    if (plan.version === 1 && outcome?.disposition === "undone") {
      const source = plan.source.machineId, destination = plan.destinationPlacement.machineId;
      if (plan.moveId !== moveId || plan.source.sessionId !== root || plan.source.state !== "running" ||
          plan.sourcePlacement.stores[0] !== key || outcome.home.state !== "running" || outcome.home.machineId !== source ||
          outcome.home.sessionId !== root || outcome.home.epoch !== plan.source.epoch + 2 || outcome.home.moveId !== moveId ||
          outcome.home.updatedAt !== plan.startedAt || outcome.moveId !== moveId || !("placement" in outcome) ||
          !same(outcome.placement, plan.sourcePlacement) || !("terminal" in outcome) || final.terminal !== outcome.terminal || !final.completed.includes("check") ||
          final.completed.includes("commit-home") || destinationCuts?.length && (!cuts || !same(destinationCuts, cuts)) ||
          checkpoints.some((c, i) => !same(c.plan, plan) || i > 0 && checkpoints[i - 1].completed.length > c.completed.length ||
            c !== final && c.result || c.installed && !same(c.installed, installed) || c.captured && !same(c.captured, captured) ||
            c.destinationCuts?.length && !same(c.destinationCuts, destinationCuts))) throw new Error("Conflicting undo checkpoint");
      const wire = wireContextPlan(plan);
      const destinationEngaged = receiverLinks.length > 0 || final.completed.includes("push-destination");
      for (const machine of new Set([hub, source, destination])) {
        const localPlan = machine === hub ? plan : wire;
        const expected = { machineId: hub, expectedEpoch: plan.source.epoch, kind: "relocate-v0", args: { plan: localPlan } };
        const operations = rows(machine, "roam_operations"), local = machine === hub ? actions : ordered(machine), op = operations[0];
        if (!operations.length && machine !== hub && !local.length) {
          if (machine === source && captured || machine === destination && (installed || destinationEngaged)) throw new Error("Missing move participant");
          continue;
        }
        if (operations.length !== 1 || op.kind !== expected.kind || op.machine_id !== hub || op.expected_epoch !== expected.expectedEpoch ||
            op.digest !== evidenceDigest(expected)) throw new Error("Unbound move operation");
        if (machine === hub) {
          const done = local.at(-1);
          if (op.completed_at == null || done?.action !== "done" || done.encoded !== op.result_json ||
              local.filter(row => row.action === "done").length !== 1 || !same(done.result.result, outcome)) throw new Error("Incomplete move journal");
        } else if (!isBoxParticipant(op, machine, hub) || local.some(row => row.action === "done" || row.action === "relocate-checkpoint")) {
          throw new Error("Conflicting move participant role");
        }
        const outgoing = machine === source, incoming = machine === destination;
        const named = (name: string) => local.filter(row => row.action === name);
        const sources = named("relocate-context-source"), captures = named("relocate-capture"), arrivals = named(incomingMoveAction);
        const installs = named("relocate-installed"), receipts = named("relocate-arrival-finalized"), spawns = named("relocate-startup-spawn");
        if (!outgoing && (sources.length || captures.length) || !incoming &&
            (arrivals.length || installs.length || receipts.length || named(transcriptReadyAction).length) || receipts.length || spawns.length) {
          throw new Error("Conflicting move participant role");
        }
        if (!outgoing && !incoming) continue;
        const authorization = outgoing ? sources : arrivals;
        // On a return, local also contains the hub's checkpoints and done row.
        // This is safe because proveMovedHistory rejects an undo without a captured cut.
        if (authorization.length > 1 || authorization.length && !same(authorization[0].result.plan, localPlan) ||
            !authorization.length && (captures.length || installs.length || incoming && (local.length || destinationEngaged))) {
          throw new Error("Unbound participant plan");
        }
        if (authorization.length) {
          const placement = outgoing ? plan.sourcePlacement : plan.destinationPlacement;
          const links = parseMoveStoreLinks(authorization[0].result.links, placement);
          if (incoming) checkReceiverLinks(links);
          if (incoming && installed && (!installed.proof || !same(links, installedStoreLinks(installed.proof)))) throw new Error("Unproved move arrival");
          const { files, platform } = parts.find(part => part.machine === machine)!;
          for (const [index, link] of links.entries()) {
            const file = files.find(file => file.path === link.file)?.inventory;
            if (!file || link.storage !== (machine === hub ? "native" : "private") || file.storeKey !== link.key ||
                file.machine !== machine || file.stream !== link.streamId || !matchesSavedInodeAtSamePath(link, file.file, platform) ||
                outgoing && cuts && link.streamId !== cuts[index].streamId) throw new Error("Unbound participant store");
          }
        }
        if (outgoing && cuts && (captures.length !== 1 || !authorization.length || captures[0].seq < authorization[0].seq ||
            !same(captures[0].result.captured, captured))) throw new Error("Missing or conflicting source capture");
        if (incoming && (installed && !installs.length || installs.some(row => !authorization.length || row.seq < authorization[0].seq || !installed ||
            !same(row.result.installed, installed)))) throw new Error("Unproved move arrival");
      }
      for (const machine of [source, destination]) if (machine !== hub) pending.delete(canonicalScopedJson([machine, moveId]));
      return { disposition: "undone", source: plan.source, arrival: outcome.home, destinationMachine: destination,
        ...(cuts ? { cut: cuts[0] } : {}), historyMachine: plan.sourcePlacement.historyMachine, sourcePlacement: plan.sourcePlacement };
    }
    if (plan.version !== 1 || plan.moveId !== moveId || plan.source.sessionId !== root || plan.source.state !== "running" ||
        plan.sourcePlacement.stores[0] !== key || !captured || !("sourceCuts" in captured) || !installed?.proof ||
        !same(captured.sourceCuts, destinationCuts) || outcome?.disposition !== "relocated" || outcome.home.state !== "running" ||
        final.completed.at(-1) !== "confirm" || !("terminal" in outcome) || final.terminal !== outcome.terminal ||
        checkpoints.some((c, i) => !same(c.plan, plan) || i > 0 && checkpoints[i - 1].completed.length > c.completed.length ||
          c !== final && c.result || c.installed && !same(c.installed, installed) ||
          c.captured && !same(c.captured, captured) || c.destinationCuts?.length && !same(c.destinationCuts, destinationCuts))) {
      throw new Error("Conflicting move checkpoint");
    }
    const source = plan.source.machineId, destination = plan.destinationPlacement.machineId;
    const wire = wireContextPlan(plan);
    for (const machine of new Set([hub, source, destination])) {
      const localPlan = machine === hub ? plan : wire;
      const expected = { machineId: hub, expectedEpoch: plan.source.epoch, kind: "relocate-v0", args: { plan: localPlan } };
      const operations = rows(machine, "roam_operations"), op = operations[0];
      if (operations.length !== 1 || op.kind !== expected.kind || op.machine_id !== hub || op.expected_epoch !== expected.expectedEpoch ||
          op.digest !== evidenceDigest(expected)) throw new Error("Unbound move operation");
      const local = machine === hub ? actions : ordered(machine);
      if (machine === hub) {
        const done = local.at(-1);
        if (op.completed_at == null || done?.action !== "done" || done.encoded !== op.result_json ||
            local.filter(row => row.action === "done").length !== 1 || !same(done.result.result, outcome)) throw new Error("Incomplete move journal");
      } else if (!isBoxParticipant(op, machine, hub) || local.some(row => row.action === "done" || row.action === "relocate-checkpoint")) {
        throw new Error("Conflicting move participant role");
      }
      const outgoing = machine === source, incoming = machine === destination;
      const named = (name: string) => local.filter(row => row.action === name);
      const sources = named("relocate-context-source"), captures = named("relocate-capture"), arrivals = named(incomingMoveAction);
      const installs = named("relocate-installed"), receipts = named("relocate-arrival-finalized");
      if (!outgoing && (sources.length || captures.length) || !incoming &&
          (arrivals.length || installs.length || receipts.length || named(transcriptReadyAction).length || named("relocate-startup-spawn").length)) {
        throw new Error("Conflicting move participant role");
      }
      if (!outgoing && !incoming) continue;
      const authorization = outgoing ? sources : arrivals;
      if (authorization.length !== 1 || !same(authorization[0].result.plan, localPlan)) throw new Error("Unbound participant plan");
      const placement = outgoing ? plan.sourcePlacement : plan.destinationPlacement;
      const links = parseMoveStoreLinks(authorization[0].result.links, placement);
      if (incoming) checkReceiverLinks(links);
      const { files, platform } = parts.find(part => part.machine === machine)!;
      for (const [index, link] of links.entries()) {
        const file = files.find(file => file.path === link.file)?.inventory;
        if (!file || link.storage !== (machine === hub ? "native" : "private") || file.storeKey !== link.key || file.machine !== machine || file.stream !== link.streamId ||
            !matchesSavedInodeAtSamePath(link, file.file, platform) || outgoing && link.streamId !== captured.sourceCuts[index].streamId) {
          throw new Error("Unbound participant store");
        }
      }
      if (outgoing) {
        if (captures.length !== 1 || captures[0].seq < sources[0].seq || !same(captures[0].result.captured, captured)) {
          throw new Error("Missing or conflicting source capture");
        }
      } else {
        if (!installs.length || receipts.length !== 1 || installs.some(install => install.seq < arrivals[0].seq ||
            install.seq > receipts[0].seq || !same(install.result, installs[0].result))) {
          throw new Error("Unproved move arrival");
        }
        const arrival = readLocalArrival({ read: () => local }, outcome.home, plan.destinationPlacement);
        if (!arrival?.finalized || !same(arrival.installed, installed) || !same(links, installedStoreLinks(installed.proof))) throw new Error("Unproved move arrival");
      }
    }
    for (const machine of [source, destination]) if (machine !== hub) pending.delete(canonicalScopedJson([machine, moveId]));
    const link = installed.proof.stores[0];
    return { source: plan.source, arrival: outcome.home, cut: captured.sourceCuts[0],
      destinationStream: link.streamId, historyMachine: plan.sourcePlacement.historyMachine,
      sourcePlacement: plan.sourcePlacement, destinationPlacement: plan.destinationPlacement };
  };
}
