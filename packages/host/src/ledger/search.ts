import { isDeepStrictEqual } from "node:util";
import { callerRunScope, runSearch, type LedgerSearchPort, type SearchActionCtx, type runSessionSearch } from "@spider/context";
import { fitReply, pageLimit, searchLedger } from "@spider/ledger";
import type { SpiderArgs } from "../dispatch";
import { toToolResult, type ToolResult } from "../result";
import type { LedgerGrant } from "./authority";

export interface SearchHost {
  current?: () => LedgerGrant | undefined;
  sessionId: string;
  session(args: SpiderArgs, callerOnly: boolean, port?: LedgerSearchPort): ReturnType<typeof runSessionSearch>;
  repository(): SearchActionCtx;
}

// The ranked preview can await an embedding. Recheck the original binding
// before reading work, and refit only that snapshot if the envelope grows.
function searchPort(current: NonNullable<SearchHost["current"]>, initial: LedgerGrant): LedgerSearchPort {
  return request => {
    const grant = current();
    if (!grant || grant.db !== initial.db || !isDeepStrictEqual(grant.owner, initial.owner)) {
      return budget => fitReply({ error: "Ledger search unavailable." }, budget);
    }
    const { db, reader } = grant;
    const page = db.transaction(() => searchLedger(db, reader, request))();
    return (budget, limit) => fitReply("error" in page ? page : { ...page, limit }, budget);
  };
}

function failure(text: string): ToolResult {
  return toToolResult({ text, details: { rows: [] }, isError: true });
}

/** Return undefined only for ordinary ranked searches, which keep their array details. */
export async function executeLedgerSearch(args: SpiderArgs, host: SearchHost): Promise<ToolResult | undefined> {
  // The ordinary repository path registers its cwd before context validates kinds.
  if (Array.isArray(args.kinds) && args.kinds.includes("todo")) return failure("Use the ledger search kind instead.");
  const explicit = args.cursor !== undefined || args.since !== undefined || args.until !== undefined ||
    Array.isArray(args.kinds) && args.kinds.some(kind => kind === "ledger" || kind === "status");
  if (!explicit && (args.kinds !== undefined || args.around)) return;
  try {
    const initial = host.current?.();
    if (!initial || !host.current || initial.owner.sessionId !== host.sessionId) {
      return explicit ? failure("Ledger search unavailable.") : undefined;
    }
    if (args.on !== undefined) return failure("Ledger search does not support remote execution.");
    const ledgerSearch = searchPort(host.current, initial);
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
    const reply = toToolResult({ text, details: { rows, cursor, incomplete, unverified }, isError });
    return Buffer.byteLength(JSON.stringify(reply)) <= 8192 ? reply : failure("Result too large. Narrow the request.");
  } catch {
    return failure("Ledger search unavailable.");
  }
}
