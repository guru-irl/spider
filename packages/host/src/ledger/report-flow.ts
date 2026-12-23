import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  previous,
  previousRow,
  decideReportRequest,
  type ReportEvent,
  publishReport,
  unresolved,
  type Publication,
  requestReport,
  type RequestId,
  cancelSnapshot,
  leaseSnapshot,
  submitDraft,
  type DraftPart,
  type Snapshot,
  type SnapshotPorts,
} from "@spider/ledger";
import type { LedgerGrant } from "./authority";
import { reportNotices, type LocalHistory, type ReportNotices } from "./notices";
import { runReporter, type ReporterRun } from "./reporter";

export interface ParentDraft {
  revision: number;
  parts: Iterable<DraftPart>;
  corrects?: string;
}

export type ReportOutcome =
  | { status: "pending" }
  | { status: "published"; publication: Publication; delivery: Awaited<ReturnType<ReportNotices["deliverNotice"]>> };

export interface ReportHost extends LocalHistory, Pick<ReporterRun, "skills" | "maxTurns" | "signal"> {
  timeoutMs: number;
  resolveModel(): ReporterRun["model"] | undefined;
  writingInstructions?: () => string;
  warnInstructionsOmitted?: () => void;
  track(job: Promise<ReportOutcome>): void;
}

export interface ReportFlow {
  /** Record alongside the source change in Db.transaction. False means ignored or replayed. */
  request(event: ReportEvent, direct?: ParentDraft): boolean;
  /** Recover committed notices only. Never start a reporter on activation. */
  reconcile: ReportNotices["reconcile"];
}

/** One flow per authenticated parent activation. Abort and drain before closing its stores. */
export function createReportFlow(grant: LedgerGrant, host: ReportHost): ReportFlow {
  const { db, owner } = grant;
  const { project, sessionId } = owner;
  function checkParent(): true {
    host.signal.throwIfAborted();
    grant.assertCanWrite();
    return true;
  }
  const notices = reportNotices(db, owner, checkParent, { historyDbPath: host.historyDbPath });
  let queued: { group: RequestId; direct?: ParentDraft } | undefined;
  let active: AbortController | undefined;

  async function draft(request: RequestId, controller: AbortController, direct?: ParentDraft): Promise<ReportOutcome> {
    let snapshot: Snapshot | undefined;
    try {
      controller.signal.throwIfAborted();
      checkParent();
      if (db.raw.inTransaction) throw Error("Report requires committed state");
      const timeout = Math.min(host.timeoutMs, 120_000);
      const deadline = performance.now() + timeout;
      const signal = AbortSignal.any([host.signal, controller.signal, AbortSignal.timeout(timeout)]);
      const runId = randomUUID();
      const ports: SnapshotPorts = {
        previous, previousRow, unresolved,
        isCurrentRun: (target, group, run) => active === controller && !signal.aborted && group === request &&
          run === runId && isDeepStrictEqual(target, owner) && checkParent() && performance.now() < deadline,
        isCurrentActivation: target => isDeepStrictEqual(target, owner) && checkParent(),
      };
      if (direct) {
        snapshot = leaseSnapshot(db, owner, request, runId, ports);
        if (direct.revision !== snapshot.revision) throw Error("Stale parent draft");
        for (const part of direct.parts) submitDraft(snapshot, part);
      } else {
        const model = host.resolveModel();
        if (!model) return { status: "pending" };
        const writingInstructions = host.writingInstructions?.();
        const result = await runReporter({ db, owner, request, runId, ports, model, signal,
          skills: host.skills, maxTurns: host.maxTurns, writingInstructions,
          warnInstructionsOmitted: () => host.warnInstructionsOmitted?.() });
        if (result.status === "incomplete") return { status: "pending" };
        snapshot = result.snapshot;
      }
      // publishReport checks the original run and grant again inside its transaction.
      const publication = publishReport(db, owner, { snapshot, corrects: direct?.corrects });
      const delivery = await notices.deliverNotice(publication.publicationId).catch(() => "pending" as const);
      return { status: "published", publication, delivery };
    } catch {
      if (snapshot) {
        try { cancelSnapshot(snapshot); } catch { /* Frozen homes cannot clean up locally. */ }
      }
      return { status: "pending" };
    } finally {
      if (active === controller) active = undefined;
    }
  }

  function request(event: ReportEvent, direct?: ParentDraft): boolean {
    return db.transaction(() => {
      checkParent();
      const cause = db.prepare(`SELECT 1 FROM ledger_report_causes WHERE project=? AND session_id=? AND event_id=?`)
        .get(project, sessionId, event.eventId);
      const pending = db.prepare(`SELECT urgent FROM ledger_pending WHERE project=? AND session_id=?`)
        .get(project, sessionId) as { urgent: number } | undefined;
      const decision = decideReportRequest(event, { alreadyRequested: !!cause,
        pending: pending && { urgency: pending.urgent ? "immediate" : "normal" } });
      if (decision.action === "ignore") return false;
      const group = requestReport(db, owner, { eventId: event.eventId, ready: decision.urgency === "immediate" });
      db.afterCommit(() => {
        // Fold committed causes into one job before leasing. Once leased, a
        // new cause invalidates the run. Never wait for a stalled provider.
        if (queued?.group === group) {
          queued.direct = direct;
          return;
        }
        const batch = { group, direct };
        queued = batch;
        const prior = active;
        const controller = new AbortController();
        active = controller;
        prior?.abort();
        host.track(Promise.resolve().then(() => {
          if (queued === batch) queued = undefined;
          return draft(group, controller, batch.direct);
        }));
      });
      return true;
    }, "immediate")();
  }

  return { request, reconcile: notices.reconcile };
}
