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

export async function recall(
  db: Db,
  scope: MemoryScope,
  query: string | undefined,
  embedder: Embedder | null,
  opts?: RecallOpts,
): Promise<MemoryRecord[]> {
  const limit = opts?.limit ?? 10;

  if (typeof query === "string" && query.length > 0) {
    const words = searchMemoryFts(db, scope, query, opts);
    if (embedder !== null && scope === "repo") {
      try {
        const qv = await queryVector(embedder, query);
        if (!qv) return words;
        const hits = knn(db, qv, limit * 5, "memory");
        const records: MemoryRecord[] = [];
        for (const hit of hits) {
          const rec = getMemory(db, scope, hit.ownerId);
          if (!rec) continue;
          if (rec.status !== "active") continue;
          if (opts?.category && rec.category !== opts.category) continue;
          records.push(rec);
        }
        if (records.length < limit) {
          const seen = new Set(records.map(record => record.uuid));
          for (const record of words) {
            if (!seen.has(record.uuid)) { records.push(record); seen.add(record.uuid); }
          }
        }
        if (records.length) return records.slice(0, limit);
      } catch { /* Crashed/unavailable workers degrade to lexical recall. */ }
    }
    return words;
  }

  return listActive(db, scope, opts);
}
