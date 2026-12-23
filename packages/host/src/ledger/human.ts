import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IconStyle } from "@spider/ui";
import { createCursors, type Page } from "@spider/ledger";
import type { DecisionScreenOptions } from "../decisions/screens";
import { hasDecisionUi, type DecisionSession } from "../decisions/session";
import { sessionStatusPullRequests } from "../decisions/status-screen";
import { readPublishedStatus } from "../decisions/needs";
import type { LedgerGrant } from "./authority";
import { registerLedgerCommand, type LedgerCommand } from "./command";
import { nextPauseDue } from "./summary";
import { readOwned } from "./owner-read";
import { mountLedgerStatusScreen, type StatusLifecycle, type StatusSelection, type StatusTarget } from "./status-screen";

const bind = createCursors();

// Native decision storage can differ from the bound worktree. Bind each
// continuation to the selected reader and the exact retained list as well.
function continuation(grant: LedgerGrant, kind: string, rows: unknown[], cursor?: string) {
  const cursors = bind({ reader: `human:${grant.owner.sessionId}`, project: grant.owner.project,
    authority: grant.reader.cursorAuthority ?? "", revision: grant.reader.indexRevision,
    filters: kind + createHash("sha256").update(JSON.stringify(rows)).digest("hex") });
  const position = cursor ? cursors.open(cursor) : undefined;
  if (position && "error" in position) throw new Error("Refresh this list");
  return { cursors, position };
}

function pullRequests(session: DecisionSession, grant: LedgerGrant, cursor?: string) {
  const all = sessionStatusPullRequests(session);
  const { cursors, position } = continuation(grant, "prs", all, cursor);
  const start = position?.offset ?? 0;
  for (let count = Math.min(5, all.length - start); count > 0; count--) {
    const end = start + count;
    const page = { rows: all.slice(start, end), nextCursor: end < all.length
      ? cursors.seal({ id: "prs", sortKey: "", offset: end }) : undefined };
    if (Buffer.byteLength(JSON.stringify(page)) <= 8192) return page;
  }
  if (all.length) throw new Error("PR unavailable");
  return { rows: [] };
}

function retained(session: DecisionSession, grant: LedgerGrant, cursor?: string): Page {
  const reports = session.store.retainedStatuses?.();
  if (!reports) return { error: "History unavailable" };
  const { cursors, position } = continuation(grant, "retained", reports, cursor);
  const rows = reports.flatMap(({ version, createdAt, report }) => {
    const sortKey = String(version);
    if (position && (version > Number(position.sortKey) || (sortKey === position.sortKey && !position.offset))) return [];
    const offset = sortKey === position?.sortKey ? position.offset : 0;
    const text = [report.headline, ...(["done", "now", "next", "risks"] as const)
      .flatMap(key => (report[key] ?? []).map(line => `${key}: ${line}`))].join("\n");
    return [{ id: `v${version} · ${new Date(createdAt).toISOString()}`, sortKey, offset,
      text: offset ? Array.from(text).slice(offset).join("") : text }];
  });
  return { cursors, rows };
}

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
  reportTable?: () => boolean,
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

  // Intro owns its due timer. Don't reopen run history on unrelated database
  // writes or consult the native PR store when only the header is mounted.
  function subscribeIntro(refresh: () => void, resolve: () => LedgerGrant | undefined) {
    let revision: number | undefined;
    // A failed stamp read (null) must not mask subsequent permission loss (undefined).
    let stamp: string | null | undefined;
    function check(initial = false) {
      const grant = resolve();
      if (stamp !== null && revision === grant?.reader.indexRevision) return;
      let next: string | null | undefined;
      if (grant) {
        try {
          next = JSON.stringify(readOwned(grant.db, grant.owner, () => grant.db.prepare(`SELECT
            (SELECT revision FROM ledger_owners WHERE project=@project AND session_id=@sessionId) AS revision,
            (SELECT max(version) FROM ledger_publications WHERE project=@project AND session_id=@sessionId) AS publication,
            EXISTS(SELECT 1 FROM ledger_pending WHERE project=@project AND session_id=@sessionId) AS pending`).get(grant.owner), grant.assertCanWrite));
        } catch { next = null; }
      }
      if (!initial && next !== stamp) refresh();
      revision = grant?.reader.indexRevision;
      stamp = next;
    }
    check(true);
    return listen(check, refresh);
  }

  function subscribe(refresh: () => void, ctx: ExtensionContext) {
    let revision: number | undefined;
    let decisionStamp: string | undefined;
    let due = Infinity;
    function check(initial = false) {
      const grant = current(ctx);
      let stamp: string | undefined;
      try {
        const value = grant && active()?.store.needsStamp();
        if (value) stamp = `${value.dataVersion}:${value.changes}`;
      } catch { /* PR storage is independent of the Ledger. */ }
      if (!initial && revision === grant?.reader.indexRevision && stamp === decisionStamp && Date.now() < due) return;
      decisionStamp = stamp;
      revision = grant?.reader.indexRevision;
      due = Infinity;
      if (grant) {
        try {
          due = readOwned(grant.db, grant.owner, () => nextPauseDue(grant.db, grant.owner, Date.now()), grant.assertCanWrite) ?? Infinity;
        } catch { due = 0; }
      }
      if (!initial) refresh();
    }
    check(true);
    const off = active()?.subscribe(change => { if (change.kind === "pull-requests" || change.kind === "status") check(); });
    return listen(check, refresh, off);
  }
  const command = registerLedgerCommand(pi, { current, subscribe, iconStyle });
  function selected(ctx: ExtensionContext) {
    const grant = hasDecisionUi(ctx) && current(ctx);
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
      const table = reportTable?.() ?? false;
      const panel = new AbortController();
      let work: StatusTarget | undefined;
      function authorize(): StatusSelection | undefined {
        const live = selected(ctx);
        if (!live || signal.aborted || live.session !== initial?.session) return;
        const { grant, session } = live;
        const { owner, db, reader } = grant;
        const pending = readOwned(db, owner, () => db.prepare("SELECT 1 FROM ledger_pending WHERE project=? AND session_id=?")
          .get(owner.project, owner.sessionId), grant.assertCanWrite);
        return { db, owner, table, ownerLabel: "Parent", draft: pending ? "pending" : "idle", assertCurrent: grant.assertCanWrite,
          reader: { kind: "human", readerId: `human:${owner.sessionId}`, sessionId: owner.sessionId,
            project: owner.project, indexRevision: reader.indexRevision, incomplete: reader.incomplete },
          pullRequests: cursor => pullRequests(session, grant, cursor),
          retained: cursor => retained(session, grant, cursor),
          reference: target => publishedLink(grant, target),
          navigate(target) {
            if (target.kind !== "work" || !publishedWork(grant, target)) return;
            work = target;
            panel.abort();
          },
        };
      }
      await mountLedgerStatusScreen(ctx.ui, { authorize, subscribe: refresh => subscribe(refresh, ctx), iconStyle,
        lifecycle, signal: AbortSignal.any([signal, panel.signal]) });
      if (!work || signal.aborted) return;
      const live = selected(ctx);
      if (!live || live.session !== initial.session || live.grant.db !== initial.grant.db) return;
      try { if (!publishedWork(live.grant, work)) return; }
      catch { return; }
      await command.openWork(ctx, work.workId, signal);
    },
  };
  return { command, status, subscribeIntro, reconcile, dispose };
}
