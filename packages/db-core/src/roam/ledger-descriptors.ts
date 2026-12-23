import { LEDGER_TUPLES } from "../ledger-row-keys";
export { LEDGER_TUPLES };
import type { Descriptor } from "./types";

/** Parent-first for puts. Within reviews use revision order, within publications version order.
 * End the previous assignment before its replacement. Delete children first. */
export const LEDGER_ENTITIES = [
  "ledger_owners", "ledger_work", "ledger_steps", "ledger_assignments", "ledger_events", "ledger_references",
  "ledger_operations", "ledger_reviews", "ledger_pending", "ledger_report_causes", "ledger_publications",
  "ledger_report_sections", "ledger_notice_intents",
] as const;
export type LedgerEntity = typeof LEDGER_ENTITIES[number];

type Owner = "direct" | "work" | "step" | "event" | "publication";
export interface LedgerDescriptor extends Omit<Descriptor, "sessionColumn"> {
  scope: "worktree";
  owner: Owner;
  primaryKey: readonly string[];
  insertOnly: boolean;
}

function row(table: LedgerEntity, owner: Owner, primaryKey: readonly string[], fixed: string[], mutable: string[] = []): LedgerDescriptor {
  const tuple = primaryKey.length > 1;
  const immutable = [...primaryKey, ...fixed];
  return {
    scope: "worktree", table, owner, primaryKey, immutable, insertOnly: !mutable.length,
    key: tuple ? "roam_key" : primaryKey[0], ...(tuple && { generatedKey: true as const }),
    columns: [...(tuple ? ["roam_key"] : []), ...immutable, ...mutable],
  };
}

export const LEDGER_DESCRIPTORS: Readonly<Record<LedgerEntity, LedgerDescriptor>> = {
  ledger_owners: row("ledger_owners", "direct", LEDGER_TUPLES.ledger_owners, [], ["revision", "next_number"]),
  ledger_work: row("ledger_work", "direct", ["id"], ["project", "session_id", "display_number", "created_at"],
    ["goal", "normalized_goal", "done_when", "state", "next", "checkpoint", "reason", "waiting_for", "resume_when", "outcome",
      "warning", "revision", "owner_revision", "updated_at"]),
  ledger_steps: row("ledger_steps", "work", ["id"], ["work_id", "position", "required_result"], ["disposition", "result", "reason"]),
  ledger_assignments: row("ledger_assignments", "step", ["id"],
    ["work_id", "step_id", "run_id", "stage_id", "generation", "worker_name", "assigned_at"], ["ended_at"]),
  ledger_events: row("ledger_events", "direct", ["id"], ["project", "session_id", "work_id", "step_id", "revision", "owner_revision",
    "actor", "source_event_id", "late", "time", "phase", "decision", "reason", "evidence", "result", "step_facts", "change_json"]),
  ledger_references: row("ledger_references", "event", ["id"], ["work_id", "event_id"],
    ["role", "kind", "destination", "label", "state", "dependency_owner", "required_outcome"]),
  ledger_operations: row("ledger_operations", "direct", LEDGER_TUPLES.ledger_operations, ["digest", "receipt_json", "review_json"]),
  ledger_reviews: row("ledger_reviews", "direct", LEDGER_TUPLES.ledger_reviews, ["archive_id", "source_version", "source_digest",
    "owner_revision", "operation_id", "input_digest", "time", "disposition", "reason", "work_id"]),
  ledger_pending: row("ledger_pending", "direct", LEDGER_TUPLES.ledger_pending, [],
    ["group_id", "first_revision", "requested_revision", "urgent"]),
  ledger_report_causes: row("ledger_report_causes", "direct", LEDGER_TUPLES.ledger_report_causes, ["group_id"]),
  ledger_publications: row("ledger_publications", "direct", ["publication_id"], ["project", "session_id", "version", "group_id",
    "covered_revision", "published_at", "headline", "unresolved", "paused_count", "corrects"]),
  ledger_report_sections: row("ledger_report_sections", "publication", LEDGER_TUPLES.ledger_report_sections, ["section_id", "payload"]),
  ledger_notice_intents: row("ledger_notice_intents", "publication", ["publication_id"], [], ["acknowledged_at"]),
};

/** Use a distinct outer alias for seed queries. These lookups also work on OLD during deletion. */
export function ledgerOwnerSql(owner: Owner, row: "OLD" | "NEW" | "source", field: "project" | "session_id"): string {
  switch (owner) {
    case "direct": return `${row}.${field}`;
    case "work": return `(SELECT w.${field} FROM ledger_work w WHERE w.id=${row}.work_id)`;
    case "step": return `(SELECT w.${field} FROM ledger_steps s JOIN ledger_work w ON w.id=s.work_id WHERE s.work_id=${row}.work_id AND s.id=${row}.step_id)`;
    case "event": return `(SELECT e.${field} FROM ledger_events e WHERE e.work_id=${row}.work_id AND e.id=${row}.event_id)`;
    case "publication": return `(SELECT p.${field} FROM ledger_publications p WHERE p.publication_id=${row}.publication_id)`;
  }
}
