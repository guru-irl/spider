import type { Db } from "@spider/db-core";
import { parseLocationStores } from "@spider/db-core/roam/catalog";
import { openRoamStoreReadOnly } from "@spider/db-core/roam/reads";
import { StoreProofError } from "@spider/db-core/roam/store-links";
import { searchSession, unifiedSearch, type SearchResultRow } from "../search";
import { conversationHits, DEFAULT_CONVERSATION_HITS, readAround } from "../conversations/search";

export interface SearchActionCtx {
  db: Db;         // worktree DB
  repoDb: Db;     // repo DB
  globalDb?: Db;
  cwd: string;
  conversations?: boolean;
  callerRuns?: SessionSearchResult; // Required for implicit run scope. The host owns store selection.
}

interface SearchResult { text: string; details: SearchResultRow[] }
interface SessionSearchResult extends SearchResult { unavailable?: true; notice?: string }

const hasAround = (around: unknown): around is string => typeof around === "string" && around.length > 0;

export function callerRunScope(args: Record<string, unknown>): "only" | "mixed" | undefined {
  if (args.session !== undefined || hasAround(args.around) || !Array.isArray(args.kinds) || !args.kinds.includes("run")) return;
  return args.kinds.every(kind => kind === "run") ? "only" : "mixed";
}

function renderRows(rows: SearchResultRow[]): SearchResult {
  const text = rows.length
    ? rows.map((r, i) => `${i + 1}. [${r.kind}] ${r.title}\n   ${r.snippet}`).join("\n")
    : "(no results)";
  return { text, details: rows };
}

export function runSessionSearch(args: any, globalDb: Db | undefined, worktreeDb?: Db | (() => Db | undefined), repoDb?: Db | (() => Db | undefined)): SessionSearchResult {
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
    const conversations = !kinds || kinds.includes("conversation")
      ? conversationHits(typeof repoDb === "function" ? repoDb() : repoDb, { query: String(args.query ?? ""), limit: kinds ? limit : DEFAULT_CONVERSATION_HITS, sessionId })
      : [];
    const found = db && (replica || db.prepare(`SELECT 1 FROM sessions WHERE id=?
      UNION ALL SELECT 1 FROM todos WHERE session_id=? UNION ALL SELECT 1 FROM runs WHERE session_id=?
      UNION ALL SELECT 1 FROM run_events WHERE session_id=? LIMIT 1`).get(sessionId, sessionId, sessionId, sessionId));
    if (!db || !found) return conversations.length ? renderRows(conversations) : { text: "session not found", details: [] };
    const machineDb = replica ? globalDb! : db;
    const localMachineId = hasTable(machineDb, "roam_meta")
      ? (machineDb.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: string } | undefined)?.machine_id : undefined;
    const result = renderRows([...searchSession(db, sessionId, { query: String(args.query ?? ""), limit: args.limit, kinds: args.kinds, localMachineId }), ...conversations]);
    return notice ? { ...result, text: `${result.text}\n${notice}`, notice } : result;
  } finally { replica?.close(); }
}

export async function runSearch(args: any, ctx: SearchActionCtx): Promise<SearchResult> {
  if (hasAround(args.around)) return readAround(ctx.repoDb, args.around, args.limit);
  if (args.session !== undefined) return runSessionSearch(args, ctx.globalDb, ctx.db, ctx.conversations === false ? undefined : ctx.repoDb);
  const runScope = callerRunScope(args);
  const callerRuns = runScope ? ctx.callerRuns : undefined;
  if (runScope && !callerRuns) throw new Error("Caller run search requires host-provided history");
  if (runScope === "only" && callerRuns) return callerRuns;
  if (args.kinds?.length === 1 && args.kinds[0] === "conversation" && ctx.conversations !== false) {
    const hasMessages = ctx.repoDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_messages'").get()
      && ctx.repoDb.prepare("SELECT 1 FROM conversation_messages LIMIT 1").get();
    if (!hasMessages) return { text: "No conversations stored for this repository yet.", details: [] };
  }
  const result = renderRows(await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, {
    query: String(args.query ?? ""), limit: args.limit, kinds: args.kinds, conversations: ctx.conversations, callerRuns: callerRuns?.details,
  }));
  const notice = callerRuns?.unavailable ? callerRuns.text : callerRuns?.notice;
  return notice ? { ...result, text: `${result.text}\n${notice}` } : result;
}

export function registerSearchAction(
  register: (name: string, handler: (a: any, c: any) => any) => void,
): void {
  register("search", runSearch);
}
