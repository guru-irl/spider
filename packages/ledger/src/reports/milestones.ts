/** Events must come from the owning parent's authoritative change record. */
export type ReportEvent =
  | {
      eventId: string;
      kind:
        | "started" | "progress" | "ordinary-progress" | "blocked" | "decision" | "paused"
        | "resumed" | "finished" | "status-request"
        | "session-start" | "parent-resume" | "task-switch" | "compaction"
        | "reporter-finished" | "status-view" | "observation" | "redraft";
    }
  | { eventId: string; kind: "check" | "merge"; material: boolean };

export interface ReportRequestContext {
  /** True when this exact source event has already been requested or published. */
  alreadyRequested: boolean;
  lastPublishedAt?: string;
  /** Only the parent's unpublished group belongs here, never a published group. */
  pending?: { urgency: "normal" | "immediate" };
}

export type ReportRequestDecision =
  | { action: "ignore" }
  | { action: "create" | "coalesce"; urgency: "normal" | "immediate" };

/**
 * Decide whether to request reporting, not whether work has been delivered.
 * A create or coalesce decision is eligible for a report; normal urgency may
 * be debounced, while immediate urgency must not wait on unrelated work.
 * Persist the source event identity and allocate a new group transactionally.
 * A recurrence needs a new source event identity.
 */
export function decideReportRequest(
  event: ReportEvent,
  context: ReportRequestContext,
): ReportRequestDecision {
  if (context.alreadyRequested) return { action: "ignore" };

  let qualifies: boolean;
  switch (event.kind) {
    case "started": case "progress": case "blocked": case "decision":
    case "paused": case "resumed": case "finished": case "status-request":
      qualifies = true;
      break;
    case "ordinary-progress":
      qualifies = !!context.pending || (context.lastPublishedAt !== undefined && Date.now() - Date.parse(context.lastPublishedAt) >= 30 * 60_000);
      break;
    case "check": case "merge":
      qualifies = event.material;
      break;
    case "session-start": case "parent-resume": case "task-switch":
    case "compaction": case "reporter-finished": case "status-view":
    case "observation": case "redraft":
      qualifies = false;
      break;
  }
  if (!qualifies) return { action: "ignore" };
  return {
    action: context.pending ? "coalesce" : "create",
    urgency: context.pending?.urgency === "immediate" || event.kind === "blocked" ||
      event.kind === "decision" || event.kind === "status-request" ? "immediate" : "normal",
  };
}
