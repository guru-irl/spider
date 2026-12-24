/*
 * Derived from context-mode by Mert Koseoglu.
 * Copyright 2026 Mert Koseoglu. Licensed under the Elastic License 2.0.
 * Modified for spider. See ../LICENSE for the license terms.
 */

// ─────────────────────────────────────────────────────────
// Unified hybrid FTS+vector search across memory/content/
// sessions, fused by rank.
// ─────────────────────────────────────────────────────────

import { sanitizeQuery, type Db } from "@spider/db-core";
import { ContentStore } from "./content-store";
import { refreshStaleContent } from "./freshness";
import { getReadyEmbedder, knn, memoryCandidates, queryVector, rrfFuse, type Match } from "@spider/memory";
import { conversationHits, DEFAULT_CONVERSATION_HITS } from "./conversations/search";

// Ranked stores cannot carry the scope and continuation of a Ledger page.
// Combine the two only in runSearch / runSessionSearch at the action boundary.
type RankedKind = "memory" | "content" | "session" | "run" | "conversation";
export type SearchKind = RankedKind | "ledger" | "status";

type HitInfo = Readonly<Record<string, string | number | boolean | null>>;

/** Filters only. The host binds the database and current grant, reads one page,
 * then returns a fitter for that same snapshot. Never fetch a continuation here. */
export interface LedgerSearchRequest {
  query: string;
  kind?: "ledger" | "status";
  sessionId?: string;
  /** Inclusive lower and exclusive upper UTC date or timestamp. */
  since?: string;
  until?: string;
  limit: number;
  cursor?: string;
  /** Pass through to the storage cursor's authenticated selectors. */
  contextKinds: string;
}

export type LedgerSearchPort = (request: LedgerSearchRequest) => (budget: number, limit: number) => {
  content: [{ type: "text"; text: string }];
  details: { rows: { id: string; text: string; info?: HitInfo }[]; cursor?: string; incomplete?: boolean; unverified?: true };
  isError?: boolean;
};

export interface SearchResultRow {
  key: string;
  kind: SearchKind;
  id: string;
  title: string;
  snippet: string;
  info?: HitInfo;
  rrfScore?: number;
  match?: Match;
  source?: string;
}

interface Item {
  key: string;
  kind: SearchKind;
  id: string;
  title: string;
  content: string;
  source?: string;
  rank?: number;
}

export interface SearchCtx {
  worktreeDb: Db;  // sessions, content, worktree vector_map
  repoDb: Db;      // memory, repo vector_map
}

const RUN_EVENT_SCAN_LIMIT = 1000;

function hasRunEventTimeIndex(db: Db): boolean {
  const indexes = db.prepare("PRAGMA index_list(run_events)").all() as Array<{ name: string; partial: number }>;
  if (!indexes.some(index => index.name === "idx_run_events_session_time" && index.partial === 0)) return false;
  const columns = db.prepare("PRAGMA index_xinfo(idx_run_events_session_time)").all() as Array<{ name: string | null; desc: number; key: number; coll: string }>;
  return columns.filter(column => column.key).map(column => `${column.name}:${column.desc}:${column.coll}`).join(",") ===
    "session_id:0:BINARY,ts:1:BINARY,id:1:BINARY";
}

/** Probe at most one bounded window when an old store has no session index. */
export function runEventPresence(db: Db, sessionId: string): "present" | "absent" | "unknown" {
  if (hasRunEventTimeIndex(db)) return db.prepare("SELECT 1 FROM run_events INDEXED BY idx_run_events_session_time WHERE session_id = ? LIMIT 1").get(sessionId) ? "present" : "absent";
  const rows = db.prepare("SELECT session_id FROM run_events ORDER BY id DESC LIMIT ?").all(RUN_EVENT_SCAN_LIMIT + 1) as Array<{ session_id: string }>;
  return rows.some(row => row.session_id === sessionId) ? "present" : rows.length > RUN_EVENT_SCAN_LIMIT ? "unknown" : "absent";
}

export function searchSession(db: Db, sessionId: string, opts: { query: string; limit?: number; kinds?: RankedKind[]; localMachineId?: string }): SearchResultRow[] {
  return searchSessionWithNotice(db, sessionId, opts);
}

export function searchSessionWithNotice(db: Db, sessionId: string, opts: { query: string; limit?: number; kinds?: RankedKind[]; localMachineId?: string }, onRunNotice?: (notice: string) => void): SearchResultRow[] {
  const query = sanitizeQuery(opts.query, "OR");
  const terms = [...query.matchAll(/"([^"]+)"/g)].map(match => match[1]);
  if (!terms.length) return [];
  const kinds: RankedKind[] = opts.kinds ?? ["session", "run"];
  const limit = Number.isSafeInteger(opts.limit) && opts.limit! > 0 ? Math.min(opts.limit!, 100) : 10;
  const results: SearchResultRow[] = [];
  const hasColumn = (table: "sessions" | "run_events", name: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(column => column.name === name);
  if (kinds.includes("session")) {
    const origin = hasColumn("sessions", "origin_machine") ? "origin_machine" : "'' AS origin_machine";
    const row = db.prepare(`SELECT id,parent_session_id,name,reason,started_at,ended_at,summary,${origin} FROM sessions WHERE id = ?`)
      .get(sessionId) as { id: string; parent_session_id: string | null; name: string | null; reason: string | null; started_at: number; ended_at: number | null; summary: string | null; origin_machine: string } | undefined;
    if (row) {
      const lower = terms.map(term => term.toLowerCase());
      const matches = (value: unknown) => value !== null && value !== undefined && lower.some(term => String(value).toLowerCase().includes(term));
      const metadataMatch = Object.values(row).some(matches);
      const hits = db.prepare("SELECT content FROM sessions_fts WHERE sessions_fts MATCH ? AND id = ? LIMIT ?").all(query, sessionId, limit) as Array<{ content: string | null }>;
      const transcript = hits.find(hit => matches(hit.content))?.content;
      if (metadataMatch || transcript) {
        const localText = (db.prepare("SELECT 1 FROM sessions_fts WHERE id = ? AND content IS NOT NULL AND content <> '' LIMIT 1").get(sessionId));
        const note = !localText && row.origin_machine && row.origin_machine !== opts.localMachineId ? "Transcript text lives on the origin machine." : "";
        const metadata = [row.summary, row.reason].filter(Boolean).join("\n");
        const details = note ? `${metadata.slice(0, 299 - note.length)}\n${note}` : metadata.slice(0, 300);
        results.push({ key: `session:${row.id}`, kind: "session", id: row.id, title: row.name ?? row.id, snippet: transcript ? transcript.slice(0, 300) : details });
      }
    }
  }
  if (kinds.includes("run")) {
    const condition = terms.map(() => "instr(lower(search_text), lower(?)) > 0").join(" OR ");
    // Run IDs are random and event row IDs are local to each replica. Use
    // timestamps for recency, with local row IDs breaking ties within a table.
    const runs = db.prepare(`SELECT id,agent,name,task,result,started_at FROM (
      SELECT rowid,id,agent,name,task,result,started_at,coalesce(agent,'') || ' ' || coalesce(name,'') || ' ' || coalesce(task,'') || ' ' || coalesce(result,'') || ' ' || status AS search_text
      FROM runs WHERE session_id = ?
    ) WHERE ${condition} ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(sessionId, ...terms, limit) as Array<{ id: string; agent: string; name: string | null; task: string | null; result: string | null; started_at: number | null }>;
    const eventId = hasColumn("run_events", "uuid") ? "uuid" : "CAST(id AS TEXT) AS uuid";
    // This transaction is read-only. Snapshot Db wrappers intentionally do not
    // expose write transactions, but their raw connection supports read snapshots.
    const events = db.raw.transaction(() => {
      const indexed = hasRunEventTimeIndex(db);
      // Older read-only stores may lack the index. Search them only when their
      // entire event table fits in the same bound, without a migration.
      const smallLegacy = !indexed && (db.prepare("SELECT id FROM run_events ORDER BY id DESC LIMIT ?")
        .all(RUN_EVENT_SCAN_LIMIT + 1).length <= RUN_EVENT_SCAN_LIMIT);
      if (!indexed && !smallLegacy) {
        onRunNotice?.("Run events unavailable: the search index is missing. Open the store for indexing.");
        return [];
      }
      if (indexed && db.prepare("SELECT 1 FROM run_events INDEXED BY idx_run_events_session_time WHERE session_id = ? ORDER BY ts DESC, id DESC LIMIT 1 OFFSET ?")
        .get(sessionId, RUN_EVENT_SCAN_LIMIT)) onRunNotice?.("Older run events were not searched.");
      const source = indexed ? "run_events INDEXED BY idx_run_events_session_time" : "run_events";
      return db.prepare(`SELECT uuid,type,summary,payload,ts FROM (
        SELECT id,${eventId},type,summary,payload,ts,coalesce(type,'') || ' ' || coalesce(tool,'') || ' ' || coalesce(summary,'') || ' ' || coalesce(payload,'') AS search_text
        FROM ${source} WHERE session_id = ? ORDER BY ts DESC, id DESC LIMIT ?
      ) WHERE ${condition} ORDER BY ts DESC, id DESC LIMIT ?`).all(sessionId, RUN_EVENT_SCAN_LIMIT, ...terms, limit) as Array<{ uuid: string; type: string; summary: string | null; payload: string | null; ts: number }>;
    }).deferred();
    const hits: { ts: number; hit: SearchResultRow }[] = [
      ...runs.map(row => ({ ts: row.started_at ?? Number.MIN_SAFE_INTEGER, hit: {
        key: `run:${row.id}`, kind: "run" as const, id: row.id, title: row.name ?? row.agent, snippet: [row.task, row.result].filter(Boolean).join("\n").slice(0, 300),
      } })),
      ...events.map(row => ({ ts: row.ts, hit: {
        key: `run-event:${row.uuid}`, kind: "run" as const, id: row.uuid, title: row.type, snippet: [row.summary, row.payload].filter(Boolean).join("\n").slice(0, 300),
      } })),
    ];
    results.push(...hits.sort((a, b) => b.ts - a.ts).map(row => row.hit));
  }
  return results.slice(0, limit);
}

export async function unifiedSearch(
  ctx: SearchCtx,
  opts: { query: string; limit?: number; kinds?: RankedKind[]; conversations?: boolean; callerRuns?: SearchResultRow[] },
): Promise<SearchResultRow[]> {
  const kinds: RankedKind[] = opts.kinds ?? ["memory", "content", "session", "conversation"];
  const limit = Number.isSafeInteger(opts.limit) && opts.limit! > 0 ? Math.min(opts.limit!, 100) : 10;
  if (kinds.length === 1 && kinds[0] === "conversation") {
    return opts.conversations === false ? [] : conversationHits(ctx.repoDb, { query: opts.query, limit });
  }
  const m = sanitizeQuery(opts.query, "OR");
  if (!m.trim()) return [];

  if (kinds.includes("content")) {
    try {
      refreshStaleContent(new ContentStore(ctx.worktreeDb));
    } catch {
      /* freshness is best-effort; never break search */
    }
  }

  const ftsLists: Item[][] = [];

  if (kinds.includes("content")) {
    try {
      const hits = new ContentStore(ctx.worktreeDb).ftsSearch(opts.query, limit);
      ftsLists.push(
        hits.map((h) => ({
          key: `content:${h.id}`,
          kind: "content" as const,
          id: String(h.id),
          title: h.heading ?? "",
          content: h.chunk,
          source: h.source,
          rank: h.rank,
        })),
      );
    } catch {
      ftsLists.push([]);
    }
  }

  let memory: ReturnType<typeof memoryCandidates> | undefined;
  const memoryItems = (rows: ReturnType<typeof memoryCandidates>["words"]): Item[] => rows.map(row => ({
    key: `memory:${row.uuid}`, kind: "memory", id: row.uuid, title: row.category, content: row.content,
  }));
  if (kinds.includes("memory")) {
    try {
      memory = memoryCandidates(ctx.repoDb, "repo", opts.query, { limit });
      ftsLists.push(memoryItems(memory.words));
    } catch { ftsLists.push([]); }
  }

  if (kinds.includes("session")) {
    try {
      const rows = ctx.worktreeDb
        .prepare(
          "SELECT sessions_fts.id AS id, sessions_fts.name AS name, sessions_fts.summary AS summary, bm25(sessions_fts) AS rank " +
            "FROM sessions_fts WHERE sessions_fts MATCH ? ORDER BY rank LIMIT ?",
        )
        .all(m, limit) as Array<{ id: string; name: string | null; summary: string | null; rank: number }>;
      ftsLists.push(
        rows.map((r) => ({
          key: `session:${r.id}`,
          kind: "session" as const,
          id: r.id,
          title: r.name ?? "",
          content: r.summary ?? "",
          rank: r.rank,
        })),
      );
    } catch {
      ftsLists.push([]);
    }
  }

  if (opts.conversations !== false && kinds.includes("conversation")) {
    try {
      const hits = conversationHits(ctx.repoDb, { query: opts.query, limit: opts.kinds ? limit : DEFAULT_CONVERSATION_HITS });
      ftsLists.push(hits.map(({ snippet, ...hit }) => ({ ...hit, content: snippet })));
    } catch {
      ftsLists.push([]);
    }
  }

  if (kinds.includes("run") && opts.callerRuns?.length) {
    ftsLists.push(opts.callerRuns.map(({ snippet, ...hit }) => ({ ...hit, content: snippet })));
  }

  let vectorLists: Item[][] = [];
  try {
    // Each tier has its own vector_map. Missing tables leave word results intact.
    const hasRepoVec = ctx.repoDb.prepare("SELECT 1 FROM vector_map LIMIT 1").get();
    const hasWtVec = ctx.worktreeDb.prepare("SELECT 1 FROM vector_map LIMIT 1").get();
    if (hasRepoVec || hasWtVec) {
      const embedder = getReadyEmbedder();
      const vector = embedder && await queryVector(embedder, opts.query);
      if (vector) {
        for (const kind of ["content", "memory", "session"] as const) {
          if (!kinds.includes(kind)) continue;
          if (kind === "memory") {
            if (memory) vectorLists.push(memoryItems(memory.meaning(vector)));
            continue;
          }
          const items: Item[] = [];
          for (const hit of knn(ctx.worktreeDb, vector, limit, kind)) {
            if (kind === "content") {
              const row = ctx.worktreeDb.prepare("SELECT heading, chunk, source FROM content WHERE id = ?")
                .get(Number(hit.ownerId)) as { heading: string | null; chunk: string; source: string } | undefined;
              if (row) items.push({ key: `content:${hit.ownerId}`, kind, id: hit.ownerId, title: row.heading ?? "", content: row.chunk, source: row.source });
            } else {
              const row = ctx.worktreeDb.prepare("SELECT name, summary FROM sessions WHERE id = ?")
                .get(hit.ownerId) as { name: string | null; summary: string | null } | undefined;
              if (row) items.push({ key: `session:${hit.ownerId}`, kind, id: hit.ownerId, title: row.name ?? "", content: row.summary ?? "" });
            }
          }
          vectorLists.push(items);
        }
      }
    }
  } catch { vectorLists = []; }

  // Unconditional conversation votes crowd out stronger mixed matches. Use
  // the full message for all-word matching because snippets can omit terms.
  const terms = [...m.matchAll(/"([^"]+)"/g)].map(match => match[1].toLowerCase());
  const wordOnlyLists = vectorLists.some(items => items.length)
    ? ftsLists.filter(items => items[0]?.kind === "conversation" || items[0]?.kind === "run")
      .map(items => items.filter(item => {
        if (item.kind === "run") return true;
        let text = `${item.title} ${item.content}`.toLowerCase();
        if (terms.every(term => text.includes(term))) return true;
        const last = item.id.lastIndexOf(":");
        try {
          const row = ctx.repoDb.prepare("SELECT text FROM conversation_messages WHERE session_id = ? AND seq = ?")
            .get(item.id.slice(5, last), Number(item.id.slice(last + 1))) as { text: string } | undefined;
          text = `${item.title} ${row?.text ?? ""}`.toLowerCase();
          return terms.every(term => text.includes(term));
        } catch { return false; }
      }))
    : [];
  const ranked = rrfFuse([
    ...ftsLists.map(items => ({ channel: "words" as const, items })),
    ...wordOnlyLists.map(items => ({ channel: "words" as const, items })),
    ...vectorLists.map(items => ({ channel: "meaning" as const, items })),
  ]).slice(0, limit);
  return ranked.map((it) => ({
    key: it.key,
    kind: it.kind,
    id: it.id,
    title: it.title,
    snippet: it.kind === "conversation" ? it.content : it.content.slice(0, 300),
    rrfScore: it.rrfScore,
    match: it.match,
    source: it.source,
  }));
}
