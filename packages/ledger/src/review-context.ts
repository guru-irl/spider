import { STOPWORDS, type Db } from "@spider/db-core";

/** An observed work revision, not authority to change it. */
export type ReviewCandidate = {
  id: string;
  displayNumber: number;
  goal: string;
  doneWhen: string;
  revision: number;
};

export type ReviewOwner = { project: string; sessionId: string };
export type ReviewContext =
  | { kind: "exact"; target: ReviewCandidate }
  | { kind: "shortlist"; entries: ReviewCandidate[] };

export const MAX_ENTRY_LENGTH = 2_000;
const SHORTLIST_SIZE = 12;
const registered = new WeakSet<Db["raw"]>();

// This is the todo reviewer's distinct, non-stopword term rule and Jaccard score.
function terms(text: string, limit = Infinity): Set<string> {
  const distinct = new Set<string>();
  for (const [term] of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!STOPWORDS.has(term)) distinct.add(term);
    if (distinct.size === limit) break;
  }
  return distinct;
}

function registerScore(db: Db): void {
  if (registered.has(db.raw)) return;
  let lastQuery = "";
  let query = new Set<string>();
  db.raw.function("ledger_review_score", { deterministic: true }, (goal: string, encoded: string) => {
    if (goal.length > MAX_ENTRY_LENGTH) return 0;
    if (lastQuery !== encoded) {
      lastQuery = encoded;
      query = new Set(JSON.parse(encoded) as string[]);
    }
    const rowTerms = terms(goal);
    let shared = 0;
    for (const term of query) if (rowTerms.has(term)) shared++;
    return shared ? shared / (query.size + rowTerms.size - shared) : 0;
  });
  registered.add(db.raw);
}

const columns = `id, display_number AS displayNumber, goal, done_when AS doneWhen, revision`;

/**
 * The caller supplies the store's normalized goal and an already-authorized owner.
 * This read does not check home authority; the caller must check it again on commit.
 * Both queries finish before returning, so no reader remains open during review.
 */
export function readReviewContext(
  db: Db, owner: ReviewOwner, normalizedGoal: string, includeShortlist = true,
): ReviewContext {
  const exact = db.prepare(`SELECT ${columns} FROM ledger_work
    WHERE project = ? AND session_id = ? AND normalized_goal = ?
      AND state NOT IN ('delivered', 'abandoned') LIMIT 1`)
    .get(owner.project, owner.sessionId, normalizedGoal) as ReviewCandidate | undefined;
  if (exact) return { kind: "exact", target: exact };
  const query = includeShortlist ? terms(normalizedGoal, 24) : new Set<string>();
  if (!query.size) return { kind: "shortlist", entries: [] };

  registerScore(db);
  const encoded = JSON.stringify([...query]);
  const entries = db.prepare(`SELECT ${columns}, ledger_review_score(goal, ?) AS score
    FROM ledger_work
    WHERE project = ? AND session_id = ? AND state NOT IN ('delivered', 'abandoned')
      AND ledger_review_score(goal, ?) > 0
    ORDER BY score DESC, display_number ASC, id ASC LIMIT ?`)
    .all(encoded, owner.project, owner.sessionId, encoded, SHORTLIST_SIZE) as Array<ReviewCandidate & { score: number }>;
  return { kind: "shortlist", entries: entries.map(({ score: _score, ...entry }) => entry) };
}
