import { randomUUID } from "node:crypto";
import type { Db } from "@spider/db-core";
import { assertOwner } from "../store";
import { required } from "../transitions";
import type { Owner } from "../types";

export type RequestId = string & { readonly __requestId: unique symbol };

/** Only the host supplies a qualifying event and the policy's readiness decision. */
export interface Milestone {
  eventId: string;
  ready: boolean;
}

export function requestReport(db: Db, owner: Owner, cause: Milestone): RequestId {
  return db.transaction(() => {
    assertOwner(db, owner);
    const { project, sessionId } = owner;
    const event = required(cause.eventId, "report event");
    const replay = db.prepare(`SELECT group_id FROM ledger_report_causes
      WHERE project=? AND session_id=? AND event_id=?`).get(project, sessionId, event) as
      { group_id: RequestId } | undefined;
    if (replay) return replay.group_id;

    // An explicit status request can precede the first workstream. Reserve
    // the initial owner revision without consuming a display number.
    db.prepare(`INSERT INTO ledger_owners(project, session_id, revision, next_number)
      VALUES (?,?,1,1) ON CONFLICT(project, session_id) DO NOTHING`).run(project, sessionId);
    const { group_id } = db.prepare(`INSERT INTO ledger_pending
        (project, session_id, group_id, first_revision, requested_revision, urgent)
      SELECT project, session_id, ?, revision, revision, ? FROM ledger_owners WHERE project=? AND session_id=?
      ON CONFLICT(project, session_id) DO UPDATE SET requested_revision=excluded.requested_revision,
        urgent=max(urgent,excluded.urgent), lease_id=NULL RETURNING group_id`)
      .get(randomUUID(), cause.ready ? 1 : 0, project, sessionId) as { group_id: RequestId };
    db.prepare(`INSERT INTO ledger_report_causes(project, session_id, event_id, group_id) VALUES (?,?,?,?)`)
      .run(project, sessionId, event, group_id);
    return group_id;
  }, "immediate")();
}
