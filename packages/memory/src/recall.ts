import type { Db } from "@spider/db-core";
import type { MemoryCategory, MemoryScope, MemoryRecord } from "./types";
import { queryVector, type Embedder } from "./embeddings/embedder";
import { knn } from "./embeddings/vectors";
import { listActive } from "./internal";
import { getMemory, searchMemoryFts } from "./store";

export interface RecallOpts {
  category?: MemoryCategory;
  limit?: number;
}

export type MatchChannel = "words" | "meaning";
export type Match = "words only" | "meaning only" | "words and meaning";

/** Each unique item gets one vote per list; words win equal scores. */
export function rrfFuse<T extends { key: string }>(lists: Array<{ channel: MatchChannel; items: T[] }>): Array<T & { rrfScore: number; match: Match }> {
  const scores = new Map<string, { item: T; score: number; words: boolean; meaning: boolean }>();
  for (const channel of ["words", "meaning"] as const) {
    for (const list of lists.filter(list => list.channel === channel)) {
      const seen = new Set<string>();
      for (const item of list.items) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        const existing = scores.get(item.key);
        const entry = existing ?? { item, score: 0, words: false, meaning: false };
        entry.score += 1 / (60 + seen.size);
        entry[channel] = true;
        if (!existing) scores.set(item.key, entry);
      }
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score || Number(b.words) - Number(a.words))
    .map(({ item, score, words, meaning }) => ({ ...item, rrfScore: score, match: words && meaning ? "words and meaning" : words ? "words only" : "meaning only" }));
}

/** Read words before inference; meaning uses only this call's database handle. */
export function memoryCandidates(db: Db, scope: MemoryScope, query: string, opts?: RecallOpts): {
  words: MemoryRecord[];
  meaning(vector: Float32Array): MemoryRecord[];
} {
  const limit = opts?.limit ?? 10;
  const words = searchMemoryFts(db, scope, query, opts);
  return {
    words,
    meaning(vector: Float32Array): MemoryRecord[] {
      if (scope !== "repo") return [];
      const records: MemoryRecord[] = [];
      const seen = new Set<string>();
      for (const hit of knn(db, vector, limit * 5, "memory")) {
        const rec = getMemory(db, scope, hit.ownerId);
        if (!rec || rec.status !== "active" || (opts?.category && rec.category !== opts.category) || seen.has(rec.uuid)) continue;
        seen.add(rec.uuid);
        records.push(rec);
        if (records.length === limit) break;
      }
      return records;
    },
  };
}

export async function recall(
  db: Db,
  scope: MemoryScope,
  query: string | undefined,
  embedder: Embedder | null,
  opts?: RecallOpts,
): Promise<Array<MemoryRecord & { match?: Match }>> {
  const limit = opts?.limit ?? 10;
  if (typeof query !== "string" || !query.length) return listActive(db, scope, opts);

  const candidates = memoryCandidates(db, scope, query, opts);
  let meaning: MemoryRecord[] = [];
  if (embedder !== null && scope === "repo") {
    try {
      const vector = await queryVector(embedder, query);
      if (vector) meaning = candidates.meaning(vector);
    } catch { /* Missing tables and worker failures fall back to words. */ }
  }
  const keyed = (records: MemoryRecord[]) => records.map(record => ({ ...record, key: record.uuid }));
  return rrfFuse([{ channel: "words", items: keyed(candidates.words) }, { channel: "meaning", items: keyed(meaning) }])
    .slice(0, limit).map(({ key, rrfScore, ...record }) => record);
}
