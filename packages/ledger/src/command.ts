import type { Db } from "@spider/db-core";
import type { LedgerAccess } from "./actions";
import { assertOwner } from "./store";
import type { Owner } from "./types";

export interface LedgerCommand {
  historyLink(workId: string, eventId: string): { reference: string; targetId?: string } | undefined;
}

/** One human view of an admitted parent. The host reauthorizes each load and
 * discards this command whenever the grant changes. */
export function makeLedgerCommand({ db, reader }: LedgerAccess): LedgerCommand {
  if (reader.kind !== "parent") throw new Error("Ledger access unavailable");
  const owner = structuredClone(reader.owner);
  assertOwner(db, owner);
  return {
    historyLink(workId, eventId) {
      return db.transaction(() => {
        assertOwner(db, owner);
        return historyLink(db, owner, workId, eventId);
      })();
    },
  };
}

// Links are resolved only for an event in this scope. A work destination must
// also be in the same scope; file destinations are never displayed or opened.
function historyLink(db: Db, owner: Owner, workId: string, eventId: string): { reference: string; targetId?: string } | undefined {
  const row = db.prepare(`SELECT json_extract(link.value,'$.ref.destination') AS destination,
      target.id AS targetId, target.display_number AS targetNumber
    FROM ledger_events e
    JOIN json_each(CASE WHEN json_valid(e.evidence) THEN e.evidence ELSE '[]' END) link
    LEFT JOIN ledger_work target ON target.id=json_extract(link.value,'$.ref.destination')
      AND target.project=e.project AND target.session_id=e.session_id
    WHERE e.project=@project AND e.session_id=@sessionId AND e.work_id=@workId AND e.id=@eventId
      AND (target.id IS NOT NULL OR (length(json_extract(link.value,'$.ref.destination'))<=256 AND
        (json_extract(link.value,'$.ref.destination') GLOB 'https://*' OR
         json_extract(link.value,'$.ref.destination') GLOB 'http://*') AND
        instr(json_extract(link.value,'$.ref.destination'),'@')=0))
    ORDER BY CASE WHEN target.id IS NOT NULL THEN 0 ELSE 1 END,link.key LIMIT 1`)
    .get({ project: owner.project, sessionId: owner.sessionId, workId, eventId }) as
      { destination: string; targetId: string | null; targetNumber: number | null } | undefined;
  if (!row) return;
  if (row.targetId) {
    const link = { reference: `Work L${row.targetNumber}`, targetId: row.targetId };
    return Buffer.byteLength(JSON.stringify([link.reference, link.targetId])) <= 512 ? link : undefined;
  }
  if (!/^https?:\/\/[^\s@\x00-\x1f\x7f-\x9f]+$/iu.test(row.destination) ||
      Buffer.byteLength(JSON.stringify([row.destination, undefined])) > 512) return;
  try {
    const url = new URL(row.destination);
    if (!url.hostname || url.username || url.password) return;
    return { reference: row.destination };
  } catch { return; }
}
