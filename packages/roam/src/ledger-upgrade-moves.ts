import { parseRoamJson } from "@spider/db-core/roam/codec";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { evidenceDigest, type ReadDeparture } from "@spider/db-core/roam/upgrade-evidence";
import type { ReplayPart } from "@spider/db-core/roam/upgrade-input";
import { parseCheckpoint } from "./relocate/journal";

const same = (a: unknown, b: unknown) => canonicalScopedJson(a) === canonicalScopedJson(b);
type Row = Record<string, unknown>;
function result(row: Row): Row {
  if (typeof row.result_json !== "string") throw new Error("Incomplete move journal");
  const value = parseRoamJson(row.result_json);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid move journal");
  return value as Row;
}

/** Replay the saved operation, not a cut supplied by the plan or the latest cursor. */
export function readDepartures(parts: readonly Pick<ReplayPart, "machine" | "journal">[]): ReadDeparture {
  return (hub, root, key, moveId) => {
    function rows(machine: string, table: string) {
      const journal = parts.find(part => part.machine === machine)?.journal;
      return journal?.tables[table]?.rows.filter(row => row.operation_id === moveId) ?? [];
    }
    const actions = rows(hub, "roam_operation_actions");
    const checkpoints = actions.filter(row => row.action === "relocate-checkpoint")
      .sort((a, b) => Number(a.seq) - Number(b.seq)).map(row => parseCheckpoint(result(row).checkpoint));
    const final = checkpoints.at(-1);
    if (!final) throw new Error("Missing move checkpoint");
    const { plan, captured, installed, destinationCuts, result: outcome } = final;
    if (plan.version !== 1 || plan.moveId !== moveId || plan.source.sessionId !== root || plan.source.state !== "running" ||
        plan.sourcePlacement.stores[0] !== key || !captured || !("sourceCuts" in captured) || !installed?.proof ||
        !same(captured.sourceCuts, destinationCuts) || outcome?.disposition !== "relocated" || outcome.home.state !== "running" ||
        !final.completed.includes("commit-home") || checkpoints.some(c => !same(c.plan, plan) ||
          c.captured && !same(c.captured, captured) || c.destinationCuts?.length && !same(c.destinationCuts, destinationCuts))) {
      throw new Error("Conflicting move checkpoint");
    }
    const expected = { machineId: hub, expectedEpoch: plan.source.epoch, kind: "relocate-v0", args: { plan } };
    const source = plan.source.machineId;
    for (const machine of new Set([hub, source])) {
      const operations = rows(machine, "roam_operations"), op = operations[0];
      if (operations.length !== 1 || op.kind !== expected.kind || op.machine_id !== hub || op.expected_epoch !== expected.expectedEpoch ||
          op.digest !== evidenceDigest(expected) || machine === hub && !same(result(op).result, outcome)) throw new Error("Unbound move operation");
    }
    const captures = rows(source, "roam_operation_actions").filter(row => row.action === "relocate-capture");
    if (captures.length !== 1 || !same(result(captures[0]).captured, captured)) throw new Error("Missing or conflicting source capture");
    const link = installed.proof.stores[0];
    return { source: plan.source, arrival: outcome.home, cut: captured.sourceCuts[0],
      destinationStream: link.streamId, historyMachine: plan.sourcePlacement.historyMachine,
      sourcePlacement: plan.sourcePlacement, destinationPlacement: plan.destinationPlacement };
  };
}
