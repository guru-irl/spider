import type { Db } from "@spider/db-core";
import { ensureScopedStartupIndex } from "@spider/db-core/roam/export";
import { GENERATED_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated";
import * as coreLayout from "@spider/db-core/roam/layout";
import type { SessionRowReleaseArgs, SessionRowReleaseCommit, SessionRowReleasePin, SessionRowReleaseResult } from "../../contracts";
import { parseSessionRowReleaseResult, sessionRowReleaseDigest as digest, sessionRowReleaseHold } from "../../session-row-activation";

type LayoutAction = "prepare-store" | "deactivate-store";
type LayoutArgs<A extends LayoutAction> = Omit<SessionRowReleaseArgs, "target" | "request"> & {
  target: SessionRowReleasePin;
  request: Extract<SessionRowReleaseArgs["request"], { action: A }>;
};

// The fork runs without the core branch. On the combined head the same test
// uses both actual layout transactions, with the same request and read-back.
const core: typeof coreLayout & {
  prepareStore?: (db: Db, args: LayoutArgs<"prepare-store">, guard: () => void, options?: { lockBudgetMs: number }) => unknown;
  deactivateStore?: (db: Db, args: LayoutArgs<"deactivate-store">, guard: () => void) => unknown;
} = coreLayout;
const coreReceipts = "roam_session_row_receipts_v1";
export const fixtureReceiptSchema = `CREATE TABLE fixture_steps (
  release_id TEXT, action TEXT, work_id TEXT, step_index INTEGER, receipt_json TEXT NOT NULL,
  PRIMARY KEY(release_id, action, work_id, step_index))`;
export const optionalIndex = "idx_roam_changes_startup_session_rows";
const legacyIndex = "idx_roam_changes_startup_session";

function schemaSql(db: Db, name: string): string | undefined {
  return db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").pluck().get(name) as string | undefined;
}
function optionalTriggers(db: Db) {
  return db.prepare(`SELECT name,sql FROM sqlite_schema WHERE type='trigger'
    AND tbl_name IN ('decisions','status_reports','status_pull_requests') ORDER BY name`).raw().all();
}
function layoutProof(db: Db, active: boolean) {
  const legacy = schemaSql(db, legacyIndex), optional = schemaSql(db, optionalIndex);
  if (!legacy || !optional || (active ? !coreLayout.sessionRowsActive(db) : optionalTriggers(db).length !== 0)) {
    throw new Error("The fixture layout cannot be read back");
  }
  const fields = { legacyStartupIndexDigest: digest("index", legacy), sessionRowsStartupIndexDigest: digest("index", optional),
    optionalGroupDigest: active ? digest("triggers", optionalTriggers(db)) : null };
  return { ...fields, layoutDigest: digest("layout", fields) };
}
export function fixtureStep(db: Db, args: SessionRowReleaseArgs): SessionRowReleaseCommit | null {
  if (!("step" in args.request)) throw new Error("Expected a durable fixture step");
  const { action, step: { workId, index } } = args.request;
  const table = action !== "seed-store" && schemaSql(db, coreReceipts) ? coreReceipts : "fixture_steps";
  const saved = db.prepare(`SELECT receipt_json FROM ${table} WHERE release_id=? AND action=? AND work_id=? AND step_index=?`)
    .pluck().get(args.releaseId, action, workId, index) as string | undefined;
  if (!saved) return null;
  const receipt: unknown = JSON.parse(saved);
  if (action === "prepare-store" || action === "deactivate-store") {
    const { layoutDigest } = layoutProof(db, action === "prepare-store");
    if ((receipt as { proof: { layoutDigest: string } }).proof.layoutDigest !== layoutDigest) {
      throw new Error("The layout differs from the committed fixture receipt");
    }
  }
  return receipt as SessionRowReleaseCommit;
}
export function proveFixtureUnprepared(db: Db): void {
  const inspected = coreLayout.validateRoamLayout(db, "worktree", "inspect");
  if (!inspected.captureSafe || inspected.needsWrite || optionalTriggers(db).length || schemaSql(db, coreReceipts) ||
      db.prepare("SELECT 1 FROM fixture_steps WHERE action='prepare-store'").get()) throw new Error("Not proved inactive");
}
export function fixtureReceipt(db: Db, args: SessionRowReleaseArgs, result: object): SessionRowReleaseCommit {
  if (!("step" in args.request)) throw new Error("Expected a durable fixture step");
  const { version, releaseId, requestDigest, target, request } = args;
  const body = { version, releaseId, requestDigest, target, action: request.action, ...request.step, ...result };
  const receipt = { ...body, receiptDigest: digest("receipt", body) };
  const checked = parseSessionRowReleaseResult(receipt, args);
  if (!checked || !("receiptDigest" in checked)) throw new Error("Invalid fixture receipt");
  db.prepare("INSERT INTO fixture_steps VALUES (?,?,?,?,?)").run(releaseId, request.action, request.step.workId, request.step.index, JSON.stringify(checked));
  return checked;
}
export function runFixtureLayout(db: Db, args: SessionRowReleaseArgs, pin: SessionRowReleasePin, guard: () => void,
  options?: { lockBudgetMs: number }): SessionRowReleaseResult {
  const { request } = args;
  if (request.action !== "prepare-store" && request.action !== "deactivate-store") throw new Error("Expected a layout action");
  if (core.prepareStore || core.deactivateStore) {
    if (!core.prepareStore || !core.deactivateStore) throw new Error("Expected both core layout calls on the combined head");
    const reply = request.action === "prepare-store" ? core.prepareStore(db, { ...args, target: pin, request }, guard, options)
      : core.deactivateStore(db, { ...args, target: pin, request }, guard);
    const result = parseSessionRowReleaseResult(reply, args);
    if (!result) throw new Error("Core layout reply does not match the release contract");
    return result;
  }
  return db.raw.transaction(() => {
    guard();
    if (request.action === "prepare-store") {
      proveFixtureUnprepared(db);
      ensureScopedStartupIndex(db);
      for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
      ensureScopedStartupIndex(db);
    } else {
      const saved = db.prepare("SELECT receipt_json FROM fixture_steps WHERE action='prepare-store'").pluck().get() as string | undefined;
      const prepare = saved ? JSON.parse(saved) as { receiptDigest: string; releaseId: string; proof: { layoutDigest: string } } : null;
      if (!prepare || prepare.receiptDigest !== request.prepareReceiptDigest || prepare.releaseId === args.releaseId)
        return sessionRowReleaseHold(args, "not-prepared");
      if (layoutProof(db, true).layoutDigest !== prepare.proof.layoutDigest) return sessionRowReleaseHold(args, "layout-drift");
      for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(`DROP TRIGGER main.${trigger.name}`);
    }
    const result = fixtureReceipt(db, args, { status: "complete", proof: layoutProof(db, request.action === "prepare-store") });
    guard();
    return result;
  }).immediate();
}
export function countFixtureRemovals(db: Db): number {
  const table = schemaSql(db, coreReceipts) ? coreReceipts : "fixture_steps";
  return db.prepare(`SELECT count(*) FROM ${table} WHERE action='deactivate-store'`).pluck().get() as number;
}
