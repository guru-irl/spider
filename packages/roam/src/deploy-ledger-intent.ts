import type { MachineId } from "@spider/db-core/roam/types";
import type { InhibitionJournal as Ref } from "./deploy-inhibit";
import { canonicalJson } from "./deploy-wire";
import type { Digest, FleetRun } from "./fleet-record";

export class PlanDecisionPending extends Error {
  constructor(){super('waiting-for-plan-decision');}
}

export type ApplyIntent = {
  child: {parent:Digest; step:"convert"; verb:"db:apply"; target:MachineId; ordinal:number; inputsSha256:Digest};
  unit:string; plan:Digest; answer:Ref; firstApply:Ref;
};
export type ApplyRecord = {
  inspect(run:FleetRun): {kind:"clear"} | {kind:"trial"} | {kind:"ambiguous"} | {kind:"latched"; intent:ApplyIntent};
  transition(path:string, expectedRevision:number, event:{kind:"first-apply"; intent:ApplyIntent}):Promise<FleetRun>;
};

export class ForwardOnly extends Error {
  readonly reason:string;
  constructor(cause?:unknown) {
    super("ledger-forward-only");
    const reason=cause instanceof ForwardOnly?cause.reason:cause instanceof Error?cause.message:'';
    this.reason=['ledger-containment-unverified','ledger-completion-missing','ledger-producer-missing','ledger-home-proof-missing','ledger-proof-mismatch',
      'ledger-home-proof-mismatch','ledger-latch-missing','apply-scan-unverified','apply-window-closed','apply-decision-unverified',
      'apply-completion-missing','apply-completion-coverage','ledger-distribution-missing','ledger-plan-drift','backup-held',
      'child-unpublished-timeout','child-pending-timeout','child-pending','ledger-apply-held'].includes(reason)?reason:'ledger-forward-only';
  }
}

// The record adapter folds BOTH fields from one synced event. Missing, split or
// conflicting evidence (including a possible write without a latch) is ambiguous.
export function createCommitApply(record:ApplyRecord):(run:FleetRun,i:ApplyIntent)=>Promise<FleetRun> {
  return async function commitApply(run:FleetRun, i:ApplyIntent):Promise<FleetRun> {
    if (record.inspect(run).kind !== "clear" || i.answer.from.run !== run.spec.run || i.firstApply.from.run !== run.spec.run ||
        i.child.step !== "convert" || i.child.verb !== "db:apply" || !run.spec.machines.includes(i.child.target) ||
        !i.unit || !Number.isSafeInteger(i.child.ordinal) || i.child.ordinal < 0 ||
        i.child.inputsSha256 !== i.firstApply.artifact.sha256) throw new ForwardOnly();
    const expected = canonicalJson(i);
    const {directory,revision,specSha256} = run;
    try {
      const next = await record.transition(directory, revision, {kind:"first-apply",intent:i});
      const saved = record.inspect(next);
      if (next.revision === revision+1 && next.specSha256 === specSha256 && next.directory === directory &&
          saved.kind === "latched" && canonicalJson(saved.intent) === expected) return next;
    } catch {
      // A failed acknowledgement is not proof that the append failed.
    }
    throw new ForwardOnly();
  };
}
