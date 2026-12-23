import type { Db } from "@spider/db-core";
import { assertOwner, type Owner } from "@spider/ledger";
import { cleanNotificationText } from "../notifications/action.js";
import { acknowledgeNotice, receiveNotice, type LocalHistory, type ReportNotice } from "./notice-receiver";

export type { ReportNotice, LocalHistory } from "./notice-receiver";

/** Bound to the same authenticated parent as the dispatcher. Atomically record
 * one visible occurrence per publicationId. Return accepted only after commit
 * or on finding that durable receipt, including after restart or transfer.
 * Enqueue, timeout and uncertain outcomes are pending, never acceptance. */
export type NoticeSink = (notice: ReportNotice) => Promise<
  { status: "accepted"; publicationId: string } | { status: "pending" }
>;

type Delivery = "acknowledged" | "pending" | "skipped";
export interface ReportNotices {
  afterCommit(publicationId: string, track: (delivery: Promise<Delivery>) => void): void;
  deliverNotice(publicationId: string): Promise<Delivery>;
  reconcile(afterVersion?: number): Promise<{ pending: number; nextVersion?: number }>;
}

const pageSize = 5;

function overview(headline: string): string {
  const text = cleanNotificationText(headline).replace(/[\n\t]/g, " ");
  const chars = Array.from(text);
  return chars.length <= 500 ? text : `${chars.slice(0, 499).join("")}…`;
}

/** Host-only. Bind a fresh dispatcher on activation. isCurrentParent checks
 * the active parent and global home generation synchronously, not tool input.
 * Pass the resolved history path for atomic local delivery, or an independent
 * sink for two-phase delivery. Never switch destinations while replaying. */
export function reportNotices(
  db: Db, authority: Owner, isCurrentParent: (owner: Owner) => boolean, destination: NoticeSink | LocalHistory,
): ReportNotices {
  const owner = structuredClone(authority);
  const target = typeof destination === "function" ? destination : { historyDbPath: destination.historyDbPath, noticeAuthor: destination.noticeAuthor };
  const { project, sessionId } = owner;

  function authorized<T>(operation: () => T, mode: "deferred" | "immediate" = "deferred"): T {
    if (db.raw.inTransaction) throw new Error("Report delivery requires committed state");
    return db.transaction(() => {
      if (isCurrentParent(owner) !== true) throw new Error("Inactive report owner");
      assertOwner(db, owner);
      return operation();
    }, mode)();
  }

  async function deliverNotice(publicationId: string): Promise<Delivery> {
    function pending(): ReportNotice | undefined {
      const row = db.prepare(`SELECT p.headline FROM ledger_publications p
        JOIN ledger_notice_intents i USING(publication_id)
        WHERE p.project=? AND p.session_id=? AND p.publication_id=? AND i.acknowledged_at IS NULL`)
        .get(project, sessionId, publicationId) as { headline: string } | undefined;
      return row && { publicationId, headline: overview(row.headline) };
    }

    if (typeof target !== "function") {
      const notice = authorized(pending);
      if (!notice) return "skipped";
      if (db.raw.memory || !target.historyDbPath || db.raw.name !== target.historyDbPath) {
        throw new Error("Local status delivery requires the same session history transaction");
      }
      db.openForWrite?.();
      return authorized(() => {
        const current = pending();
        return current ? receiveNotice(db, owner, target, current) : "skipped";
      }, "immediate");
    }

    const notice = authorized(pending);
    if (!notice) return "skipped";
    try {
      const receipt = await target(notice);
      if (receipt.status !== "accepted" || receipt.publicationId !== publicationId) return "pending";
    } catch {
      // The receiver may have committed even if its reply never arrived.
      return "pending";
    }

    if (!authorized(pending)) return "skipped";
    db.openForWrite?.();
    return authorized(() => acknowledgeNotice(db, owner, publicationId) ? "acknowledged" : "skipped", "immediate");
  }

  /** Register alongside publishReport. The host observes failures and drains
   * started deliveries before closing the store. Rollback starts no work. */
  function afterCommit(publicationId: string, track: (delivery: Promise<Delivery>) => void): void {
    db.afterCommit(() => track(deliverNotice(publicationId)));
  }

  /** Resume this pass after nextVersion. A fresh pass starts at zero so that
   * pending receipts cannot hide later reports or be forgotten on restart. */
  async function reconcile(afterVersion = 0): Promise<{ pending: number; nextVersion?: number }> {
    const rows = authorized(() => db.prepare(`SELECT p.publication_id, p.version FROM ledger_publications p
      JOIN ledger_notice_intents i USING(publication_id)
      WHERE p.project=? AND p.session_id=? AND p.version>? AND i.acknowledged_at IS NULL
      ORDER BY p.version LIMIT ?`).all(project, sessionId, afterVersion, pageSize + 1) as
      { publication_id: string; version: number }[]);
    let pending = 0;
    for (const row of rows.slice(0, pageSize)) {
      if (await deliverNotice(row.publication_id) === "pending") pending++;
    }
    return rows.length > pageSize ? { pending, nextVersion: rows[pageSize - 1].version } : { pending };
  }

  return { afterCommit, deliverNotice, reconcile };
}
