import { STOPWORDS, type Db } from "@spider/db-core";

export type TodoReviewEntry = { sessionId: string; seq: number; text: string };
export type OpenTodoSnapshot = TodoReviewEntry & { id: number; uuid: string; updatedAt: number | null };

type ReviewContext = { kind: "exact"; target: OpenTodoSnapshot } | { kind: "shortlist"; entries: OpenTodoSnapshot[] };
type Ranked = { row: OpenTodoSnapshot; score: number };

const SHORTLIST_SIZE = 12;
const CURRENT_RESERVE = 8;
export const MAX_ENTRY_LENGTH = 2_000;

export function normalizeTodoText(text: string): string {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function terms(text: string, limit = Infinity): Set<string> {
  const distinct = new Set<string>();
  for (const [term] of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!STOPWORDS.has(term)) distinct.add(term);
    if (distinct.size === limit) break;
  }
  return distinct;
}

function byAddress(a: OpenTodoSnapshot, b: OpenTodoSnapshot): number {
  if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
  return a.seq - b.seq || a.id - b.id;
}

function rank(a: Ranked, b: Ranked): number {
  return b.score - a.score || byAddress(a.row, b.row);
}

export function readTodoReviewContext(
  db: Db, sessionId: string, text: string, includeShortlist = true,
): ReviewContext {
  const key = normalizeTodoText(text);
  const query = includeShortlist ? terms(text, 24) : new Set<string>();
  const current: Ranked[] = [];
  const others: Ranked[] = [];
  let exact: OpenTodoSnapshot | undefined;
  const open = db.prepare(`SELECT id, uuid, session_id AS sessionId, seq, text, updated_at AS updatedAt
    FROM todos WHERE done = 0`).iterate() as Iterable<OpenTodoSnapshot>;
  for (const row of open) {
    const isCurrent = row.sessionId === sessionId;
    if (normalizeTodoText(row.text) === key) {
      if (!exact || (isCurrent === (exact.sessionId === sessionId) ? byAddress(row, exact) < 0 : isCurrent)) {
        exact = row;
      }
      continue;
    }
    if (exact || !query.size || row.text.length > MAX_ENTRY_LENGTH) continue;
    const rowTerms = terms(row.text);
    let shared = 0;
    for (const term of query) if (rowTerms.has(term)) shared++;
    if (!shared) continue;
    const bucket = isCurrent ? current : others;
    bucket.push({ row, score: shared / (query.size + rowTerms.size - shared) });
    bucket.sort(rank);
    if (bucket.length > SHORTLIST_SIZE) bucket.pop();
  }
  if (exact) return { kind: "exact", target: exact };
  // Reserve space for both buckets, then give any unused slots to the other.
  const currentCount = Math.min(current.length, Math.max(CURRENT_RESERVE, SHORTLIST_SIZE - others.length));
  const entries = [...current.slice(0, currentCount), ...others.slice(0, SHORTLIST_SIZE - currentCount)]
    .map(({ row }) => row);
  return { kind: "shortlist", entries };
}
