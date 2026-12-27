import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  previous,
  previousRow,
  nextPreviousPosition,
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
import { logLedgerError } from "./error-log";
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

export type ReportProgress = (
  | { kind: "idle" | "requested" | "writing" | "published" }
  | { kind: "failed"; reason: string; at: number }
) & { attempt?: AbortSignal };

export interface ReportFlow {
  progress(): ReportProgress;
  subscribe(listener: () => void): () => void;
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
  const notices = reportNotices(db, owner, checkParent, host);
  let queued: { group: RequestId; direct?: ParentDraft; silent: boolean } | undefined;
  let notice: { group: RequestId; silent: boolean } | undefined;
  let active: AbortController | undefined;
  let progress: ReportProgress = { kind: "idle" };
  const listeners = new Set<() => void>();
  function update(controller: AbortController, next: ReportProgress) {
    if (active !== controller || host.signal.aborted) return;
    progress = { ...next, attempt: controller.signal };
    // Notify outside commit callbacks and report processing. Views do not own the job.
    queueMicrotask(() => {
      for (const listener of listeners) {
        try { listener(); } catch { /* A closed view cannot fail a report. */ }
      }
    });
  }

  async function draft(request: RequestId, controller: AbortController, direct?: ParentDraft, silent = false): Promise<ReportOutcome> {
    let snapshot: Snapshot | undefined;
    let deadline = Infinity;
    const fail = (reason: string, error: unknown = new Error(reason)): ReportOutcome => {
      if (active === controller && !controller.signal.aborted && !host.signal.aborted) logLedgerError("status", error);
      update(controller, { kind: "failed", reason, at: Date.now() });
      return { status: "pending" };
    };
    try {
      controller.signal.throwIfAborted();
      checkParent();
      if (db.raw.inTransaction) throw Error("Report requires committed state");
      const timeout = Math.min(host.timeoutMs, 120_000);
      deadline = performance.now() + timeout;
      const signal = AbortSignal.any([host.signal, controller.signal, AbortSignal.timeout(timeout)]);
      const runId = randomUUID();
      const ports: SnapshotPorts = {
        previous, previousRow, nextPreviousPosition, unresolved,
        isCurrentRun: (target, group, run) => active === controller && !signal.aborted && group === request &&
          run === runId && isDeepStrictEqual(target, owner) && checkParent() && performance.now() < deadline,
        isCurrentActivation: target => isDeepStrictEqual(target, owner) && checkParent(),
      };
      update(controller, { kind: "writing" });
      if (direct) {
        snapshot = leaseSnapshot(db, owner, request, runId, ports);
        if (direct.revision !== snapshot.revision) throw Error("Stale parent draft");
        for (const part of direct.parts) submitDraft(snapshot, part);
      } else {
        const model = host.resolveModel();
        if (!model) return fail("No report model is available.");
        const writingInstructions = host.writingInstructions?.();
        let error: unknown;
        const result = await runReporter({ db, owner, request, runId, ports, model, signal,
          skills: host.skills, maxTurns: host.maxTurns, writingInstructions, onError: cause => { error = cause; },
          warnInstructionsOmitted: () => host.warnInstructionsOmitted?.() });
        if (result.status === "incomplete") return fail(performance.now() >= deadline
          ? "The report took too long." : "The model did not finish the report.", error);
        snapshot = result.snapshot;
      }
      // publishReport checks the original run and grant again inside its transaction.
      const publication = publishReport(db, owner, { snapshot, corrects: direct?.corrects, silent });
      update(controller, { kind: "published" });
      const delivery = await notices.deliverNotice(publication.publicationId).catch(() => "pending" as const);
      return { status: "published", publication, delivery };
    } catch (error) {
      if (snapshot) {
        try { cancelSnapshot(snapshot); } catch { /* Frozen homes cannot clean up locally. */ }
      }
      return fail(performance.now() >= deadline ? "The report took too long." : "The report could not be saved.", error);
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
      const lastPublishedAt = event.kind === "ordinary-progress" ? db.prepare(`SELECT published_at FROM ledger_publications
        WHERE project=? AND session_id=? ORDER BY version DESC LIMIT 1`).pluck().get(project, sessionId) as string | undefined : undefined;
      const decision = decideReportRequest(event, { alreadyRequested: !!cause, lastPublishedAt,
        pending: pending && { urgency: pending.urgent ? "immediate" : "normal" } });
      if (decision.action === "ignore") return false;
      const group = requestReport(db, owner, { eventId: event.eventId, ready: decision.urgency === "immediate" });
      db.afterCommit(() => {
        const silent = event.kind === "ordinary-progress" && !pending?.urgent && (notice?.group === group ? notice.silent : !pending);
        notice = { group, silent };
        // Fold committed causes into one job before leasing. Once leased, a
        // new cause invalidates the run. Never wait for a stalled provider.
        if (queued?.group === group) {
          queued.direct = direct;
          queued.silent = silent;
          return;
        }
        const batch = { group, direct, silent };
        queued = batch;
        const prior = active;
        const controller = new AbortController();
        active = controller;
        prior?.abort();
        update(controller, { kind: "requested" });
        host.track(Promise.resolve().then(() => {
          if (queued === batch) queued = undefined;
          return draft(group, controller, batch.direct, batch.silent);
        }));
      });
      return true;
    }, "immediate")();
  }

  return { request, reconcile: notices.reconcile, progress: () => progress, subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  } };
}
