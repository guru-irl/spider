import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IconStyle } from "@spider/ui";
import type { DecisionScreenOptions } from "../decisions/screens";
import { hasDecisionUi, type DecisionSession } from "../decisions/session";
import { pullRequestView } from "../decisions/pull-requests";
import { readPublishedStatus } from "../decisions/needs";
import type { LedgerGrant } from "./authority";
import type { ReportRuntime } from "./report-runtime";
import { registerLedgerCommand, type LedgerCommand } from "./command";
import { nextPauseDue } from "./summary";
import { readOwned } from "./owner-read";
import { mountLedgerStatusScreen, type StatusLifecycle, type StatusSelection, type StatusTarget } from "./status-screen";

const decisionTitles = (session: DecisionSession) => session.store.list().filter(row => row.state === "open")
  .map(({ id, title, revision }) => ({ id, title, revision }));

function publishedWork({ db, owner, assertCanWrite }: LedgerGrant, target: StatusTarget) {
  return readOwned(db, owner, () => db.prepare(`SELECT 1 FROM ledger_publications p JOIN ledger_report_sections s USING(publication_id)
    JOIN ledger_work w ON w.project=p.project AND w.session_id=p.session_id AND w.id=s.section_id
    WHERE p.project=? AND p.session_id=? AND p.publication_id=? AND s.section_id=?`)
    .get(owner.project, owner.sessionId, target.reportId, target.workId), assertCanWrite);
}

// Show a public destination only on explicit selection. Never launch a
// process, look up today's reference, or use a label as a destination.
function publishedLink({ db, owner, assertCanWrite }: LedgerGrant, target: Extract<StatusTarget, { kind: "reference" }>) {
  const value = readOwned(db, owner, () => db.prepare(`SELECT r.value->>'destination' FROM ledger_publications p
    JOIN ledger_report_sections s USING(publication_id), json_each(s.payload,'$.references') r
    WHERE p.project=? AND p.session_id=? AND p.publication_id=? AND s.section_id=? AND r.value->>'id'=?
      AND length(r.value->>'destination')<=512`).pluck()
    .get(owner.project, owner.sessionId, target.reportId, target.workId, target.referenceId), assertCanWrite);
  if (typeof value !== "string" || !/^https?:\/\/[^\s@\\\p{Cc}\p{Cf}]+$/iu.test(value)) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return value;
  } catch { return; }
}

/** Same scoped publication for the Status dock and Herdr's notification list. */
export function publicationPreview(grant: LedgerGrant | undefined): { at: number; headline: string } | undefined {
  if (!grant) return;
  try { return readOwned(grant.db, grant.owner, () => readPublishedStatus(grant.db, grant.owner), grant.assertCanWrite); }
  catch { return; }
}

export function registerHumanLedger(pi: Pick<ExtensionAPI, "registerCommand">,
  current: (ctx: ExtensionContext) => LedgerGrant | undefined, active: () => DecisionSession | undefined, iconStyle: IconStyle,
  reportTable?: () => boolean, reportRefresh?: ReportRuntime["refreshFor"],
): {
  command: LedgerCommand;
  status: NonNullable<DecisionScreenOptions["status"]>;
  subscribeIntro(refresh: () => void, resolve: () => LedgerGrant | undefined): () => void;
  reconcile(): void;
  dispose(): void;
} {
  // One clock per registration, only while a header or overlay is mounted.
  const listeners = new Set<{ check(): void; retire(): void }>();
  let interval: ReturnType<typeof setInterval> | undefined;
  function reconcile() {
    // A detached view must not interrupt another view or the session's drain.
    for (const listener of listeners) {
      try { listener.check(); } catch { /* Recheck on the next tick. */ }
    }
  }
  function listen(check: () => void, refresh: () => void, off?: () => void) {
    function stop() {
      if (!listeners.delete(listener)) return;
      if (!listeners.size) { clearInterval(interval); interval = undefined; }
      off?.();
    }
    const listener = { check, retire() { stop(); refresh(); } };
    listeners.add(listener);
    interval ??= setInterval(reconcile, 1000).unref();
    return stop;
  }
  function dispose() {
    for (const listener of listeners) {
      try { listener.retire(); } catch { /* Continue retiring the remaining views. */ }
    }
  }

  // Always recheck the grant, including when a data read fails.
  function sample<T>(grant: LedgerGrant, read: () => T) {
    return readOwned(grant.db, grant.owner, () => { try { return read(); } catch { return undefined; } }, grant.assertCanWrite);
  }
  // A failed screen check clears its view; the next healthy tick must reload it.
  let misses = 0;
  // Human cursors follow this owner's work, not the database-wide host revision.
  function scoped(resolve: () => LedgerGrant | undefined): { grant?: LedgerGrant; stamp?: string } | undefined {
    try {
      const grant = resolve();
      if (!grant) return;
      const { db, owner, reader } = grant;
      const value = sample(grant, () => db.prepare(`SELECT
          (SELECT revision FROM ledger_owners WHERE project=@project AND session_id=@sessionId) AS revision,
          (SELECT max(version) FROM ledger_publications WHERE project=@project AND session_id=@sessionId) AS publication,
          EXISTS(SELECT 1 FROM ledger_pending WHERE project=@project AND session_id=@sessionId) AS pending`)
          .get(owner) as { revision: number | null; publication: number | null; pending: number });
      if (!value) return {};
      return { grant: { ...grant, reader: { ...reader, indexRevision: value.revision ?? 0 } },
        stamp: JSON.stringify([owner, reader.cursorAuthority, !!reader.incomplete, misses, value]) };
    } catch { return; }
  }
  const humanCurrent = (ctx: ExtensionContext) => {
    const grant = scoped(() => current(ctx))?.grant;
    if (!grant) misses++;
    return grant;
  };

  // Each listener acknowledges only a successful read. Intro has its own due
  // timer; the screen clock also wakes when a pause becomes due.
  function subscribeView(refresh: (nativeUnavailable?: boolean) => false | void, resolve: () => LedgerGrant | undefined,
    screen: boolean, native?: DecisionSession, repaint?: () => void) {
    let minute = Math.floor(Date.now() / 60_000);
    let stamp: string | undefined = "", due = Infinity; // A failed initial sample is not a known absence.
    let nativeState: { stamp: ReturnType<DecisionSession["store"]["needsStamp"]>; value: string } | undefined;
    function nativeAdmitted() {
      try { return !native || active() === native && native.admitted(); } catch { return false; }
    }
    function check(initial = false) {
      const now = Math.floor(Date.now() / 60_000);
      if (now !== minute) { minute = now; repaint?.(); }
      let value = scoped(resolve);
      if (!nativeAdmitted()) value = undefined;
      let nextNative = nativeState;
      if (value?.grant && native) {
        try {
          nextNative = sample(value.grant, () => {
            const nativeStamp = native.store.needsStamp();
            if (nativeState && nativeState.stamp.source === nativeStamp.source && nativeState.stamp.dataVersion === nativeStamp.dataVersion && nativeState.stamp.changes === nativeStamp.changes) return nativeState;
            return { stamp: nativeStamp, value: JSON.stringify([decisionTitles(native),
              native.store.listPullRequests().map(pullRequestView), native.store.retainedStatuses?.().map(report => report.version)]) };
          });
        } catch { value = undefined; }
        if (!nativeAdmitted()) value = undefined;
      }
      let nextDue = due;
      const ledgerChanged = value?.stamp !== stamp || Date.now() >= due;
      const changed = ledgerChanged || nextNative?.value !== nativeState?.value;
      if (screen && changed && value?.grant) {
        try {
          const { db, owner } = value.grant;
          const result = sample(value.grant, () => nextPauseDue(db, owner, Date.now()) ?? Infinity);
          if (result === undefined) return;
          nextDue = result;
        } catch { value = undefined; }
      }
      if (value && !value.grant) return;
      if (!initial && changed && refresh(!ledgerChanged && !!nativeState && !nextNative) === false) return;
      stamp = value?.stamp; due = value ? nextDue : Infinity;
      if (value) nativeState = nextNative;
    }
    check(true);
    const off = native?.subscribe(() => check());
    return listen(check, refresh, off);
  }
  const command = registerLedgerCommand(pi, { current: humanCurrent,
    subscribe: (refresh, ctx, repaint) => subscribeView(refresh, () => current(ctx), true, undefined, repaint), iconStyle });
  function selected(ctx: ExtensionContext) {
    const grant = hasDecisionUi(ctx) && humanCurrent(ctx);
    const session = active();
    if (grant && session?.sessionId === grant.owner.sessionId && session.admitted()) {
      try { grant.assertCanWrite(); return { grant, session }; } catch { return; }
    }
  }
  const status = {
    available: (ctx: ExtensionContext) => !!selected(ctx),
    latest: (ctx: ExtensionContext) => publicationPreview(current(ctx))?.at,
    async open(ctx: ExtensionContext, signal: AbortSignal, lifecycle: StatusLifecycle) {
      const initial = selected(ctx);
      if (!initial) return;
      initial.session.refreshPullRequests();
      const table = reportTable?.() ?? false;
      const panel = new AbortController();
      let work: StatusTarget | undefined;
      function authorize(): StatusSelection | undefined {
        const live = selected(ctx);
        if (!live || signal.aborted || live.session !== initial?.session) return;
        const { grant, session } = live;
        const { owner, db, reader } = grant;
        return { db, owner, table, decisions() {
          if (active() !== session || !session.admitted()) throw new Error("Decision session unavailable");
          const titles = decisionTitles(session);
          if (active() !== session || !session.admitted()) throw new Error("Decision session unavailable");
          return titles;
        },
          get draftPending() { return !!readOwned(db, owner, () => db.prepare("SELECT 1 FROM ledger_pending WHERE project=? AND session_id=?")
            .get(owner.project, owner.sessionId), grant.assertCanWrite); }, assertCurrent: grant.assertCanWrite,
          refresh: reportRefresh?.(grant),
          reader: { kind: "human", readerId: `human:${owner.sessionId}`, sessionId: owner.sessionId,
            project: owner.project, cursorAuthority: reader.cursorAuthority, indexRevision: reader.indexRevision, incomplete: reader.incomplete },
          pullRequests: () => session.store.listPullRequests().map(pullRequestView),
          retained: () => session.store.retainedStatuses?.().map(({ version, createdAt, report }) => ({
            id: `v${version}`, at: createdAt, lines: [report.headline, ...(["done", "now", "next", "risks"] as const)
              .flatMap(key => (report[key] ?? []).map(line => `${key}: ${line}`))],
          })),
          reference: target => publishedLink(grant, target),
          navigate(target) {
            if (target.kind !== "work" || !publishedWork(grant, target)) return;
            work = target;
            panel.abort();
          },
        };
      }
      await mountLedgerStatusScreen(ctx.ui, { authorize, subscribe: (refresh, repaint) => subscribeView(refresh,
        () => hasDecisionUi(ctx) && active() === initial.session && initial.session.admitted() ? current(ctx) : undefined, true, initial.session, repaint),
        onPublished: reconcile, iconStyle,
        lifecycle, signal: AbortSignal.any([signal, panel.signal]) });
      if (!work || signal.aborted) return;
      const live = selected(ctx);
      if (!live || live.session !== initial.session || live.grant.db !== initial.grant.db) return;
      try { if (!publishedWork(live.grant, work)) return; }
      catch { return; }
      await command.openWork(ctx, work.workId, signal);
    },
  };
  return { command, status, subscribeIntro: (refresh, resolve) => subscribeView(refresh, resolve, false), reconcile, dispose };
}
