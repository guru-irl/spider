import { isRoamUuid, parseRoamJson } from "@spider/db-core/roam/codec";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { evidenceDigest, type ReadDeparture } from "@spider/db-core/roam/upgrade-evidence";
import type { JsonObject } from "@spider/db-core/roam/types";
import type { ReplayPart } from "@spider/db-core/roam/upgrade-input";
import { matchesSavedInodeAtSamePath } from "@spider/db-core/roam/store-links";
import { wireContextPlan } from "./relocate/context-placement";
import { incomingMoveAction, parseCheckpoint, parseMoveStoreLinks, readLocalArrival, transcriptReadyAction } from "./relocate/journal";

const same = (a: unknown, b: unknown) => canonicalScopedJson(a) === canonicalScopedJson(b);
type Row = Record<string, unknown>;
function result(row: Row): JsonObject {
  if (typeof row.result_json !== "string") throw new Error("Incomplete move journal");
  const value = parseRoamJson(row.result_json);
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

/** Replay the saved operation, not a cut supplied by the plan or the latest cursor. */
export function readDepartures(parts: readonly Pick<ReplayPart, "machine" | "journal" | "files">[], pending: Set<string>): ReadDeparture {
  return (hub, root, key, moveId) => {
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
    const checkpoints = actions.filter(row => row.action === "relocate-checkpoint")
      .map(row => parseCheckpoint(row.result.checkpoint));
    const final = checkpoints.at(-1);
    if (!final) throw new Error("Missing move checkpoint");
    const { plan, captured, installed, destinationCuts, result: outcome } = final;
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
      const files = parts.find(part => part.machine === machine)!.files;
      for (const [index, link] of links.entries()) {
        const file = files.find(file => file.path === link.file)?.inventory;
        if (!file || link.storage !== (machine === hub ? "native" : "private") || file.storeKey !== link.key || file.machine !== machine || file.stream !== link.streamId ||
            !matchesSavedInodeAtSamePath(link, file.file) || outgoing && link.streamId !== captured.sourceCuts[index].streamId) {
          throw new Error("Unbound participant store");
        }
      }
      if (outgoing) {
        if (captures.length !== 1 || captures[0].seq < sources[0].seq || !same(captures[0].result.captured, captured)) {
          throw new Error("Missing or conflicting source capture");
        }
      } else {
        if (installs.length !== 1 || receipts.length !== 1 || installs[0].seq < arrivals[0].seq || receipts[0].seq < installs[0].seq) {
          throw new Error("Unproved move arrival");
        }
        const arrival = readLocalArrival({ read: () => local }, outcome.home, plan.destinationPlacement);
        const installedLinks = installed.proof.stores.map(store => {
          if (!("cursor" in store)) return store;
          const { cursor: _, ...link } = store;
          return link;
        });
        if (!arrival?.finalized || !same(arrival.installed, installed) || !same(links, installedLinks)) throw new Error("Unproved move arrival");
      }
    }
    for (const machine of [source, destination]) if (machine !== hub) pending.delete(canonicalScopedJson([machine, moveId]));
    const link = installed.proof.stores[0];
    return { source: plan.source, arrival: outcome.home, cut: captured.sourceCuts[0],
      destinationStream: link.streamId, historyMachine: plan.sourcePlacement.historyMachine,
      sourcePlacement: plan.sourcePlacement, destinationPlacement: plan.destinationPlacement };
  };
}
