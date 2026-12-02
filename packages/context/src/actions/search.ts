import type { Db } from "@spider/db-core";
import { resolveSessionReplica } from "@spider/db-core/roam/catalog";
import { searchSession, unifiedSearch, type SearchResultRow } from "../search";
import { conversationHits, DEFAULT_CONVERSATION_HITS, readAround } from "../conversations/search";

export interface SearchActionCtx {
  db: Db;         // worktree DB
  repoDb: Db;     // repo DB
  globalDb?: Db;
  cwd: string;
  conversations?: boolean;
}

function renderRows(rows: SearchResultRow[]): { text: string; details: SearchResultRow[] } {
  const text = rows.length
    ? rows.map((r, i) => `${i + 1}. [${r.kind}] ${r.title}\n   ${r.snippet}`).join("\n")
    : "(no results)";
  return { text, details: rows };
}

export function runSessionSearch(args: any, globalDb: Db | undefined, worktreeDb?: Db | (() => Db | undefined), repoDb?: Db | (() => Db | undefined)): { text: string; details: SearchResultRow[] } {
  const sessionId = String(args.session);
  const hasTable = (db: Db, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const cataloged = globalDb && hasTable(globalDb, "roam_locations")
    && globalDb.prepare("SELECT 1 FROM roam_locations WHERE session_id=?").get(sessionId);
  const replica = cataloged ? resolveSessionReplica(globalDb!, sessionId) : null;
  if (cataloged && !replica) return { text: "session history unavailable", details: [] };
  const db = replica?.db ?? (typeof worktreeDb === "function" ? worktreeDb() : worktreeDb);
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
    return renderRows([...searchSession(db, sessionId, { query: String(args.query ?? ""), limit: args.limit, kinds: args.kinds, localMachineId }), ...conversations]);
  } finally { replica?.db.close(); }
}

export async function runSearch(args: any, ctx: SearchActionCtx): Promise<{ text: string; details: SearchResultRow[] }> {
  if (typeof args.around === "string" && args.around.length > 0) return readAround(ctx.repoDb, args.around, args.limit);
  if (args.session !== undefined) return runSessionSearch(args, ctx.globalDb, ctx.db, ctx.conversations === false ? undefined : ctx.repoDb);
  if (args.kinds?.length === 1 && args.kinds[0] === "conversation" && ctx.conversations !== false) {
    const hasMessages = ctx.repoDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_messages'").get()
      && ctx.repoDb.prepare("SELECT 1 FROM conversation_messages LIMIT 1").get();
    if (!hasMessages) return { text: "No conversations stored for this repository yet.", details: [] };
  }
  return renderRows(await unifiedSearch({ worktreeDb: ctx.db, repoDb: ctx.repoDb }, {
    query: String(args.query ?? ""), limit: args.limit, kinds: args.kinds, conversations: ctx.conversations,
  }));
}

export function registerSearchAction(
  register: (name: string, handler: (a: any, c: any) => any) => void,
): void {
  register("search", runSearch);
}
