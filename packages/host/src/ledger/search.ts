import { isDeepStrictEqual } from "node:util";
import { callerRunScope, runSearch, type LedgerSearchPort, type SearchActionCtx, type runSessionSearch } from "@spider/context";
import type { Db } from "@spider/db-core";
import { emptyLedgerReply, fitReply, pageLimit, searchLedger } from "@spider/ledger";
import type { SpiderArgs } from "../dispatch";
import { toToolResult, type ToolResult } from "../result";
import { processToolContent, scrubToolData, type SafetyConfig } from "../routing/safety";
import type { LedgerGrant } from "./authority";

export interface SearchHost {
  current?: () => LedgerGrant | undefined;
  sessionId: string;
  empty?: boolean;
  safety: SafetyConfig;
  session(args: SpiderArgs, callerOnly: boolean, port?: LedgerSearchPort): ReturnType<typeof runSessionSearch>;
  repository(): SearchActionCtx;
}

// A report requested before the first work item can reserve revision one.
// A carry review and its add share the latter revision.
function historyCoverage(db: Db, project: string, session: string): "complete" | "incomplete" | "unverified" {
  const owner = db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?")
    .get(project, session) as { revision: number } | undefined;
  if (!owner) return "complete";
  const reserved = () => !!db.prepare(`SELECT 1 FROM ledger_report_causes c
    LEFT JOIN ledger_pending p USING(project,session_id,group_id)
    LEFT JOIN ledger_publications h USING(project,session_id,group_id)
    WHERE c.project=? AND c.session_id=? AND (p.first_revision=1 OR h.covered_revision>=1) LIMIT 1`)
    .get(project, session);
  const rows = db.prepare(`SELECT e.owner_revision, 0 AS decision,
      EXISTS (SELECT 1 FROM ledger_reviews r WHERE r.project=e.project AND r.session_id=e.session_id
        AND r.owner_revision=e.owner_revision AND r.disposition='carry' AND r.work_id=e.work_id
        AND e.phase IN ('add','refine')) AS shared
    FROM ledger_events e WHERE e.project=? AND e.session_id=?
    UNION ALL
    SELECT r.owner_revision, 1, 0 FROM ledger_reviews r WHERE r.project=? AND r.session_id=?
    ORDER BY owner_revision, decision LIMIT 257`)
    .all(project, session, project, session) as Array<{ owner_revision: number; shared: number }>;
  if (rows.length > 256) return "unverified";
  if (!rows.length) return owner.revision === 1 && reserved() ? "complete" : "incomplete";
  // A published report can cover a first reserved revision, but cannot prove
  // it was reserved rather than missing. Accept that first-gap ambiguity.
  const first = rows[0].owner_revision - rows[0].shared;
  if (first !== 1 && (first !== 2 || !reserved())) return "incomplete";
  let seen = 0;
  for (const row of rows) {
    const revision = row.owner_revision - row.shared;
    if (seen && revision > seen + 1) return "incomplete";
    seen = Math.max(seen, revision);
  }
  return seen < owner.revision ? "incomplete" : "complete";
}

// The ranked preview can await an embedding. Recheck the original binding
// before reading work, and refit only that snapshot if the envelope grows.
function searchPort(current: NonNullable<SearchHost["current"]>, initial: LedgerGrant): LedgerSearchPort {
  return request => {
    const grant = current();
    try { initial.assertCanWrite(); } catch {
      return budget => fitReply({ error: "Ledger search unavailable." }, budget);
    }
    if (!grant || grant.db !== initial.db || !isDeepStrictEqual(grant.owner, initial.owner)) {
      return budget => fitReply({ error: "Ledger search unavailable." }, budget);
    }
    const { db, reader, owner } = grant;
    const page = db.transaction(() => {
      if (reader.incomplete || !owner.project.startsWith("worktree:")) return searchLedger(db, reader, request);
      const coverage = historyCoverage(db, owner.project, owner.sessionId);
      return searchLedger(db, { ...reader, incomplete: coverage === "incomplete",
        unverified: reader.unverified || (coverage === "unverified" ? true : undefined) }, request);
    })();
    return (budget, limit) => fitReply("error" in page ? page : { ...page, limit }, budget);
  };
}

function failure(text: string): ToolResult {
  return toToolResult({ text, details: { rows: [] }, isError: true });
}

/** Return undefined only for ordinary ranked searches, which keep their array details. */
export async function executeLedgerSearch(args: SpiderArgs, host: SearchHost): Promise<ToolResult | undefined> {
  // Reject retired kinds before resolving the search target.
  if (Array.isArray(args.kinds) && args.kinds.includes("todo")) return failure("Use the ledger search kind instead.");
  const explicit = args.cursor !== undefined || args.since !== undefined || args.until !== undefined ||
    Array.isArray(args.kinds) && args.kinds.some(kind => kind === "ledger" || kind === "status");
  if (!explicit && (args.kinds !== undefined || args.around)) return;
  try {
    const initial = host.current?.();
    if (initial ? !host.current || initial.owner.sessionId !== host.sessionId : !host.empty) {
      return explicit ? failure("Ledger search unavailable.") : undefined;
    }
    if (args.on !== undefined) return failure("Ledger search does not support remote execution.");
    const ledgerSearch: LedgerSearchPort = initial && host.current ? searchPort(host.current, initial)
      : request => () => request.cursor !== undefined ? fitReply({ error: "Refresh the original search." })
        : emptyLedgerReply();
    // Never register a cwd or open a writer for a continuation. Even an
    // unrelated catalog write can advance the authority's index revision.
    let preview: SearchActionCtx | undefined;
    const repo = () => preview ??= host.repository();
    const result = args.session !== undefined ? host.session(args, false, ledgerSearch) : await runSearch(args, {
      ledgerSearch,
      get db() { return repo().db; },
      get repoDb() { return repo().repoDb; },
      get cwd() { return repo().cwd; },
      get conversations() { return repo().conversations; },
      get callerRuns() {
        if (callerRunScope(args) !== "mixed") return;
        const limit = pageLimit(typeof args.limit === "number" ? args.limit : undefined);
        try { return host.session({ ...args, limit }, true); }
        catch { return { text: "Run history unavailable.", details: [], unavailable: true as const }; }
      },
    });
    const { text, details: rows, cursor, incomplete, unverified, isError } = result;
    const safeText = processToolContent(text, host.safety).content;
    const safeRows = scrubToolData(rows, host.safety.secretScrub).value;
    if (!Array.isArray(safeRows)) return failure("Search results unavailable.");
    const reply = toToolResult({ text: safeText, details: { rows: safeRows, cursor, incomplete, unverified }, isError });
    return Buffer.byteLength(JSON.stringify(reply)) <= 8192 ? reply : failure("Result too large. Narrow the request.");
  } catch {
    return failure("Ledger search unavailable.");
  }
}
