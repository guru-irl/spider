import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import { reviewCandidates, type ReviewOptions as CandidateOptions } from "./review-candidates";
import { readReviewContext } from "./review-context";
import { commitReviewedAdd, normalizeGoal, replayChange } from "./store";
import { initialWork } from "./transitions";
import type { Add, AddReview, Owner, Receipt } from "./types";

export interface ReviewOptions extends CandidateOptions {
  /** The host can revoke access independently of the local home record. */
  assertCanWrite?: () => void;
}
// Only prepareAdd can issue this handle. Neither the caller nor the reviewer
// gets a mutable reference to the command used for operation identity.
const snapshot: unique symbol = Symbol("prepared add");
type Choice = AddReview | { kind: "replay" };
export interface PreparedAdd {
  readonly [snapshot]: { db: Db; owner: Owner; command: Add; checkAccess: (current: Owner) => void; choice: Choice };
}

function skipped(reason: string): AddReview {
  return { kind: "add", warning: `Duplicate review skipped: ${reason}` };
}

export async function prepareAdd(
  db: Db, authority: Owner, input: Add, options: ReviewOptions = {},
): Promise<PreparedAdd> {
  if (db.raw.inTransaction) throw new Error("Cannot prepare an add in a transaction");
  const owner = structuredClone(authority);
  const command = structuredClone(input);
  const { signal, assertCanWrite } = options;
  const checkAccess = (current: Owner) => {
    assertCanWrite?.();
    signal?.throwIfAborted();
    if (!isDeepStrictEqual(owner, current)) throw new Error("Prepared add belongs to another owner");
  };
  checkAccess(authority);
  if (command.op !== "add") throw new Error("Expected an explicit add");
  const prepared = (choice: Choice): PreparedAdd => ({ [snapshot]: { db, owner, command, checkAccess, choice } });
  const context = db.transaction(() => {
    // replayChange checks the active home and the original operation digest.
    if (replayChange(db, owner, command)) return undefined;
    initialWork(command.operationId, command);
    return readReviewContext(db, owner, normalizeGoal(command.goal), !!options.reviewer);
  })();
  if (!context) return prepared({ kind: "replay" });
  if (context.kind === "exact") {
    return prepared({ kind: "duplicate", id: context.target.id, expectedRevision: context.target.revision });
  }

  const result = await reviewCandidates(command, context.entries, options);
  signal?.throwIfAborted();
  if (result.kind === "cancelled") throw new Error("Add cancelled");
  if (result.kind === "skipped") return prepared(skipped(result.reason));
  const { verdict } = result;
  if (verdict.verdict === "add") return prepared(verdict.targetRejected ? skipped(verdict.reason) : { kind: "add" });
  const { id, revision: expectedRevision } = verdict.target;
  return prepared(verdict.verdict === "duplicate" ? { kind: "duplicate", id, expectedRevision }
    : { kind: "refine", id, expectedRevision, detail: verdict.detail });
}

/** Exact matches take precedence even if another writer created one during review.
 * The store repeats this lookup and enforces the revision on semantic targets. */
function currentChoice(db: Db, owner: Owner, command: Add, choice: Choice): AddReview {
  if (choice.kind === "replay") throw new Error("Prepared operation no longer exists");
  const current = readReviewContext(db, owner, normalizeGoal(command.goal), false);
  if (current.kind === "exact") {
    return { kind: "duplicate", id: current.target.id, expectedRevision: current.target.revision };
  }
  if (choice.kind === "add") return choice;
  const target = db.prepare(`SELECT next FROM ledger_work WHERE project=? AND session_id=? AND id=?
    AND revision=? AND state NOT IN ('delivered','abandoned')`)
    .get(owner.project, owner.sessionId, choice.id, choice.expectedRevision) as { next: string | null } | undefined;
  if (!target) return skipped("stale review target");
  // Only a refinement would apply reviewed detail to the existing work. Keep
  // facts the reviewer did not see on a separate commitment instead.
  if (choice.kind === "refine" &&
      (command.next !== target.next || command.steps?.length || command.references?.length || command.dependency)) {
    return { kind: "add", warning: `Refinement not applied to ${choice.id}. Additional facts were preserved in this new work.` };
  }
  return choice;
}

// A duplicate records an operation but no work event. Use its durable
// verdict, not today's work state, to give the same notice on retries.
function reviewedReceipt(db: Db, owner: Owner, operationId: string, receipt: Receipt): Receipt {
  const duplicate = db.prepare(`SELECT 1 FROM ledger_operations WHERE project=? AND session_id=?
    AND operation_id=? AND json_extract(review_json, '$.kind')='duplicate'`)
    .get(owner.project, owner.sessionId, operationId);
  if (!duplicate) return receipt;
  const notice = "Duplicate: existing work returned. Proposed changes were not applied.";
  receipt.warning = receipt.warning ? `${notice} ${receipt.warning}` : notice;
  return receipt;
}

/** Replay without reviewing again, after checking the current host and store. */
export function replayReviewedAdd(db: Db, authority: Owner, command: Add, assertCanWrite: () => void): Receipt | undefined {
  const owner = structuredClone(authority);
  return db.transaction(() => {
    assertCanWrite();
    if (!isDeepStrictEqual(owner, authority)) throw new Error("Add belongs to another owner");
    const receipt = replayChange(db, owner, command);
    return receipt && reviewedReceipt(db, owner, command.operationId, receipt);
  })();
}

export function commitPreparedAdd(db: Db, authority: Owner, prepared: PreparedAdd, expected?: Add): Receipt {
  const state = prepared[snapshot];
  if (!state || (expected && !isDeepStrictEqual(state.command, expected))) {
    throw new Error("Invalid prepared add for this command");
  }
  if (state.db !== db) throw new Error("Prepared add belongs to another store");
  const { owner, command, checkAccess, choice } = state;
  return db.transaction(() => {
    checkAccess(authority);
    const replay = replayChange(db, owner, command);
    const receipt = replay ?? commitReviewedAdd(db, owner, command, currentChoice(db, owner, command, choice));
    return reviewedReceipt(db, owner, command.operationId, receipt);
  }, "immediate")();
}
