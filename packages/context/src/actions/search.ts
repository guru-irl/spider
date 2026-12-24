import type { Db } from "@spider/db-core";
import { parseLocationStores } from "@spider/db-core/roam/catalog";
import { openRoamStoreReadOnly } from "@spider/db-core/roam/reads";
import { StoreProofError } from "@spider/db-core/roam/store-links";
import { conversationFeedPosition } from "@spider/db-core/roam/conversation-feed";
import { runEventPresence, searchSessionWithNotice, unifiedSearch, type LedgerSearchPort, type LedgerSearchRequest, type SearchResultRow } from "../search";
import { conversationHits, DEFAULT_CONVERSATION_HITS, readAround } from "../conversations/search";

export interface SearchActionCtx {
  db: Db;         // worktree DB
  repoDb: Db;     // repo DB
  globalDb?: Db;
  cwd: string;
  conversations?: boolean;
  ledgerSearch?: LedgerSearchPort;
  callerRuns?: SessionSearchResult; // Required for implicit run scope. The host owns store selection.
}

interface SearchResult {
  text: string;
  details: SearchResultRow[];
  cursor?: string;
  incomplete?: boolean;
  unverified?: true;
  isError?: boolean;
}
interface SessionSearchResult extends SearchResult { unavailable?: true; notice?: string }

const hasAround = (around: unknown): around is string => typeof around === "string" && around.length > 0;

function conversationNotice(repo: Db | undefined, sessionId?: string): string | undefined {
  try {
    const position = conversationFeedPosition(repo, sessionId);
    if (!position) return;
    if (position.collision !== null) return "Conversation index is blocked by a row conflict. A manual repair is needed. See spider roam status for the blocked range.";
    if (position.cursor < position.head) return "Conversation index is still syncing.";
  } catch { /* Coverage is optional; keep any available search results. */ }
}

function withNotice(result: SearchResult, notice: string | undefined): SearchResult {
  return notice ? { ...result, incomplete: true, text: `${result.text}\n${notice}` } : result;
}

export function callerRunScope(args: Record<string, unknown>): "only" | "mixed" | undefined {
  if (args.cursor !== undefined || args.session !== undefined || args.since !== undefined || args.until !== undefined ||
      hasAround(args.around) || !Array.isArray(args.kinds) || !args.kinds.includes("run")) return;
  return args.kinds.every(kind => kind === "run") ? "only" : "mixed";
}

function renderRows(rows: SearchResultRow[]): SearchResult {
  const text = rows.length
    ? rows.map((r, i) => `${i + 1}. [${r.kind}] ${r.title}${r.match && r.match !== "words and meaning" ? ` (${r.match})` : ""}\n   ${r.snippet}`).join("\n")
    : "(no results)";
  return { text, details: rows };
}

// The host adds safety warnings and may expand redacted text before returning the 8 KiB reply.
const replyBytes = 7680;
const failure = (text: string): SearchResult => ({ text, details: [], isError: true });

interface ScopedSearch { port: LedgerSearchPort; request: LedgerSearchRequest }

function scopedRequest(args: any, port?: LedgerSearchPort): ScopedSearch | SearchResult | undefined {
  const kinds: string[] | undefined = args.kinds;
  if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some(kind => typeof kind !== "string"))) {
    return failure("Check the search kinds.");
  }
  if (kinds?.includes("todo")) return failure("Use the ledger search kind instead.");
  // Ranked previews do not implement date windows; never present them as filtered hits.
  if ((args.since !== undefined || args.until !== undefined) &&
      (!kinds?.length || kinds.some(kind => kind !== "ledger" && kind !== "status"))) {
    return failure("Date filters require only ledger or status kinds.");
  }
  const ledger = kinds?.includes("ledger");
  const status = kinds?.includes("status");
  const includeByDefault = kinds === undefined && port && !hasAround(args.around);
  if (!ledger && !status && !includeByDefault) {
    return args.cursor === undefined ? undefined : failure("Refresh the original search.");
  }
  if (hasAround(args.around)) return failure("Use the authorized work or report detail instead.");
  if (!port) return failure("Ledger search unavailable.");
  if (typeof args.query !== "string" || args.query.length > 1024 || !args.query.trim() ||
      (args.session !== undefined && typeof args.session !== "string")) return failure("Check the search query and session.");
  const request: LedgerSearchRequest = {
    query: args.query, sessionId: args.session, cursor: args.cursor, since: args.since, until: args.until,
    limit: Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 20) : 5,
    kind: ledger === status ? undefined : ledger ? "ledger" : "status",
    contextKinds: kinds ? JSON.stringify([...new Set(kinds)].sort()) : "default",
  };
  return { port, request };
}

// Ordinary search is a ranked top-N preview, not a keyset. Only include it on
// the first request. Changing that preview must not change the cursor's limit.
function previewArgs(args: any, request: LedgerSearchRequest) {
  if (request.cursor !== undefined) return;
  const kinds = args.kinds?.filter((kind: string) => kind !== "ledger" && kind !== "status");
  if (kinds?.length === 0) return;
  return { ...args, kinds, limit: request.limit };
}

// Include the tool envelope, even when a host only forwards the flat hit array.
function encodedSize({ text, details: rows, cursor, incomplete, unverified, isError = false }: SearchResult): number {
  return Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }], details: { rows, cursor, incomplete, unverified }, isError }));
}

function scopedResult({ port, request }: ScopedSearch, preview?: SessionSearchResult): SearchResult {
  const fit = port(request);
  const ordinary = preview?.details ?? [];
  const reserve = ordinary.length && request.limit > 1 ? 1 : 0;
  const tooLarge = failure("Result too large. Narrow the request.");
  // Mapping summaries to search hits adds keys and titles. Refit the same
  // snapshot rather than dropping a hit after its cursor has been sealed.
  let budget = replyBytes - reserve * 1024;
  while (budget >= 128) {
    const reply = fit(budget, request.limit - reserve);
    if (reply.isError) {
      const result = failure(reply.content[0].text);
      return encodedSize(result) <= replyBytes ? result : tooLarge;
    }
    const { rows, cursor, unverified } = reply.details;
    const incomplete = preview?.incomplete || preview?.unavailable || preview?.notice ? true : reply.details.incomplete;
    const hits = rows.map(({ id, text, info }): SearchResultRow => {
      const kind = info?.source === "status" ? "status" : "ledger";
      const workId = info?.workId !== id ? info?.workId : undefined;
      const title = [info?.source, id, workId, info?.sessionId, info?.time].filter(Boolean).join(" · ");
      return { kind, id, key: `${kind}:${info?.source}:${id}`, title, snippet: text, info };
    });
    function combine(count: number): SearchResult {
      const result = renderRows([...hits, ...ordinary.slice(0, count)]);
      if (unverified) result.text += "\nLedger history unverified: check limit reached.";
      if (incomplete) result.text += "\nIncomplete results.";
      if (preview?.notice) result.text += `\n${preview.notice}`;
      if (count < ordinary.length) result.text += "\nSearch the other kinds separately for more results.";
      if (cursor) result.text += `\nCursor: ${cursor}`;
      return { ...result, cursor, incomplete, unverified };
    }
    let result = combine(0);
    const excess = encodedSize(result) - replyBytes;
    if (excess > 0) {
      // Never jump straight past a smaller page when several titles were large.
      budget = Math.max(Math.floor(budget / 2), budget - Math.max(256, excess));
      continue;
    }
    for (let i = 0; i < ordinary.length && hits.length + i < request.limit; i++) {
      if (Object.values(ordinary[i]).some(value => typeof value === "string" && value.length > replyBytes)) break;
      const candidate = combine(i + 1);
      if (encodedSize(candidate) > replyBytes) break;
      result = candidate;
    }
    return result;
  }
  return tooLarge;
}

type Store = Db | (() => Db | undefined);

export function runSessionSearch(args: any, globalDb: Db | undefined, worktreeDb?: Store, repoDb?: Store,
  ledgerSearch?: LedgerSearchPort): SessionSearchResult {
  const plan = scopedRequest(args, ledgerSearch);
  if (!plan) return ordinarySessionSearch(args, globalDb, worktreeDb, repoDb);
  if ("details" in plan) return plan;
  if (args.session === undefined) return failure("Specify a session to search.");
  const preview = previewArgs(args, plan.request);
  try {
    return scopedResult(plan, preview && ordinarySessionSearch(preview, globalDb, worktreeDb, repoDb));
  } catch { return failure("Session search unavailable."); }
}

export async function runSearch(args: any, ctx: SearchActionCtx): Promise<SearchResult> {
  if (args.session !== undefined && !hasAround(args.around)) {
    return runSessionSearch(args, ctx.globalDb, ctx.db, ctx.conversations === false ? undefined : ctx.repoDb, ctx.ledgerSearch);
  }
  const plan = scopedRequest(args, ctx.ledgerSearch);
  if (!plan) return hasAround(args.around) ? readAround(ctx.repoDb, args.around, args.limit) : ordinaryRepoSearch(args, ctx);
  if ("details" in plan) return plan;
  const preview = previewArgs(args, plan.request);
  try {
    return scopedResult(plan, preview && await ordinaryRepoSearch(preview, ctx));
  } catch { return failure("Repository search unavailable."); }
}

function ordinarySessionSearch(args: any, globalDb: Db | undefined, worktreeDb?: Store, repoDb?: Store): SessionSearchResult {
  if (args.session === undefined) return { text: "No caller session ID. Specify an explicit session to search runs.", details: [], unavailable: true };
  const sessionId = String(args.session);
  const hasTable = (db: Db, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const location = globalDb && hasTable(globalDb, "roam_locations")
    ? globalDb.prepare("SELECT stores_json FROM roam_locations WHERE session_id=?").get(sessionId) as { stores_json: string } | undefined
    : undefined;
  let replica: Db | undefined;
  let notice: string | undefined;
  if (globalDb && location) {
    const stores = parseLocationStores(JSON.parse(location.stores_json), { allowEmpty: true }).filter(key => key.startsWith("worktree:"));
    const [first] = stores;
    if (first) {
      try { replica = openRoamStoreReadOnly(globalDb, first) ?? undefined; }
      catch (error) { if (!(error instanceof StoreProofError)) throw error; }
    }
    if (!replica) return { text: "session history unavailable", details: [], unavailable: true };
    if (stores.length > 1) notice = "Only the first worktree store was searched for this session.";
  }
  const db = replica ?? (typeof worktreeDb === "function" ? worktreeDb() : worktreeDb);
  try {
    const kinds = args.kinds as string[] | undefined;
    const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 100) : 10;
    const repo = !kinds || kinds.includes("conversation") ? (typeof repoDb === "function" ? repoDb() : repoDb) : undefined;
    const feedNotice = conversationNotice(repo, sessionId);
    const conversations = repo ? conversationHits(repo, { query: String(args.query ?? ""), limit: kinds ? limit : DEFAULT_CONVERSATION_HITS, sessionId }) : [];
    let found = !!db && (!!replica || !!db.prepare(`SELECT 1 FROM sessions WHERE id=?
      UNION ALL SELECT 1 FROM runs WHERE session_id=? LIMIT 1`).get(sessionId, sessionId));
    if (db && !found) {
      const presence = runEventPresence(db, sessionId);
      if (presence === "unknown") {
        const notice = "Run events unavailable: the search index is missing. Open the store for indexing.";
        return { ...withNotice(withNotice(renderRows(conversations), feedNotice), notice), notice };
      }
      found = presence === "present";
    }
    if (!db || !found) {
      if (conversations.length) return withNotice(renderRows(conversations), feedNotice);
      return feedNotice ? { text: feedNotice, details: [], incomplete: true } : { text: "session not found", details: [] };
    }
    const machineDb = replica ? globalDb! : db;
    const localMachineId = hasTable(machineDb, "roam_meta")
      ? (machineDb.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: string } | undefined)?.machine_id : undefined;
    const runNotices: string[] = [];
    const hits = searchSessionWithNotice(db, sessionId, { query: String(args.query ?? ""), limit: args.limit, kinds: args.kinds, localMachineId },
      message => runNotices.push(message));
    const runNotice = [...runNotices, ...(notice ? [notice] : [])].join("\n") || undefined;
    const result = withNotice(withNotice(renderRows([...hits, ...conversations]), feedNotice), runNotice);
    return runNotice ? { ...result, notice: runNotice } : result;
  } finally { replica?.close(); }
}

async function ordinaryRepoSearch(args: any, ctx: SearchActionCtx): Promise<SessionSearchResult> {
  const runScope = callerRunScope(args);
  const callerRuns = runScope ? ctx.callerRuns : undefined;
  if (runScope && !callerRuns) throw new Error("Caller run search requires host-provided history");
  if (runScope === "only" && callerRuns) return callerRuns;
  const feedNotice = ctx.conversations !== false && (!args.kinds || args.kinds.includes("conversation")) ? conversationNotice(ctx.repoDb) : undefined;
  if (args.kinds?.length === 1 && args.kinds[0] === "conversation" && ctx.conversations !== false) {
    const hasMessages = ctx.repoDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_messages'").get()
      && ctx.repoDb.prepare("SELECT 1 FROM conversation_messages LIMIT 1").get();
    if (!hasMessages) return feedNotice ? { text: feedNotice, details: [], incomplete: true }
      : { text: "No conversations stored for this repository yet.", details: [] };
  }
  const result = withNotice(renderRows(await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, {
    query: String(args.query ?? ""), limit: args.limit, kinds: args.kinds, conversations: ctx.conversations, callerRuns: callerRuns?.details,
  })), feedNotice);
  const notice = callerRuns?.unavailable ? callerRuns.text : callerRuns?.notice;
  return notice ? { ...withNotice(result, notice), notice } : result;
}

export function registerSearchAction(
  register: (name: string, handler: (a: any, c: any) => any) => void,
): void {
  register("search", runSearch);
}
