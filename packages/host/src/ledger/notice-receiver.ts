import type { Db } from "@spider/db-core";
import type { SessionId } from "../../../herdr/src/contracts.js";
import type { Owner } from "@spider/ledger";
import { statusNoticeTitle } from "../notifications/presentation.js";
import { appendStatusOnce } from "../notifications/store.js";

export type ReportNotice = Readonly<{ publicationId: string; headline: string }>;

/** The host resolves this path independently from the authenticated session's history. */
export type LocalHistory = Readonly<{ historyDbPath: string; noticeAuthor: () => string }>;

export function acknowledgeNotice(db: Db, owner: Owner, publicationId: string): boolean {
  return db.prepare(`UPDATE ledger_notice_intents SET acknowledged_at=?
    WHERE publication_id=? AND acknowledged_at IS NULL AND EXISTS (
      SELECT 1 FROM ledger_publications WHERE project=? AND session_id=? AND publication_id=?)`)
    .run(new Date().toISOString(), publicationId, owner.project, owner.sessionId, publicationId).changes === 1;
}

/** Synchronous inside the dispatcher's authorized transaction. Throwing rolls
 * back both the claim and the event, including any queued bus notification. */
export function receiveNotice(db: Db, owner: Owner, history: LocalHistory, notice: ReportNotice): "acknowledged" | "skipped" {
  if (!db.raw.inTransaction || db.raw.memory || !history.historyDbPath || db.raw.name !== history.historyDbPath) {
    throw new Error("Local status delivery requires the same session history transaction");
  }
  if (!acknowledgeNotice(db, owner, notice.publicationId)) return "skipped";
  appendStatusOnce(db, owner.sessionId as SessionId, notice.publicationId, notice.headline, statusNoticeTitle(history.noticeAuthor()));
  return "acknowledged";
}
