import { sanitizeQuery, scrubSecrets, type Db } from "@spider/db-core";
import { randomUUID } from "node:crypto";
import type { MemoryCategory, MemoryScope, MemoryStatus, MemoryRecord, AddMemoryInput } from "./types";
import { assertWithinCap, DEFAULT_MEMORY_CHAR_CAP, memoryCharLength } from "./overflow";
import { mapRow, tableFor } from "./internal";
import { enqueueEmbed, safeEmbeddingText } from "./embeddings/queue";
import { deleteOwnerVectors } from "./embeddings/vectors";
import { memoryCredentialsThreat } from "./scanner";

export { activeCharTotal, listActive } from "./internal";

export { tagMemory } from "./tags";

export function addMemory(db: Db, scope: MemoryScope, input: AddMemoryInput, cap: number = DEFAULT_MEMORY_CHAR_CAP): MemoryRecord {
  // Serialize admission with supersessions; a waiting writer must check the latest total.
  // insertMemory must not register afterCommit effects inside this raw transaction.
  return db.raw.transaction(() => insertMemory(db, scope, input, cap)).immediate();
}

function insertMemory(db: Db, scope: MemoryScope, input: AddMemoryInput, cap: number): MemoryRecord {
  tableFor(scope);
  const threat = memoryCredentialsThreat([input.content, input.link, input.justification, input.evidence]);
  if (threat) throw Error(threat);
  const uuid = randomUUID();
  const createdAt = Date.now();
  const status = input.status ?? "active";
  const source = input.source ?? "user";
  const link = input.link ?? null;
  const confidence = input.confidence ?? null;
  const sessionId = input.sessionId ?? null;

  // Guard against overflow for active writes
  if (status === "active") {
    assertWithinCap(db, scope, memoryCharLength(input.content), cap);
  }


  if (tableFor(scope) === "memory") {
    const insertRecord = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO memory (uuid, category, content, link, status, source, confidence, session_id, created_at, updated_at, justification, evidence)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(uuid, input.category, input.content, link, status, source, confidence, sessionId, createdAt, null, input.justification ?? null, input.evidence ?? null);

      // Only mirror to FTS if status is active
      if (status === "active") {
        db.prepare(`
          INSERT INTO memory_fts (uuid, category, content, link)
          VALUES (?, ?, ?, ?)
        `).run(uuid, input.category, input.content, link);
      }

      return {
        id: Number(result.lastInsertRowid),
        uuid,
        category: input.category,
        content: input.content,
        link,
        status,
        source,
        confidence,
        sessionId,
        createdAt,
        updatedAt: null,
        ...(input.justification ? { justification: input.justification } : {}),
        ...(input.evidence ? { evidence: input.evidence } : {}),
      };
    })();

    if (status === "active" || status === "staged") {
      const text = scrubSecrets(input.content).text;
      if (safeEmbeddingText(text)) enqueueEmbed(db, "memory", uuid, text);
    }

    return insertRecord;
  } else {
    // Global scope: no session_id, no FTS, must set scope='global'
    const result = db.prepare(`
      INSERT INTO global_memory (uuid, category, content, link, scope, status, source, confidence, created_at, updated_at, justification, evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uuid, input.category, input.content, link, "global", status, source, confidence, createdAt, null, input.justification ?? null, input.evidence ?? null);

    const record: MemoryRecord = {
      id: Number(result.lastInsertRowid),
      uuid,
      category: input.category,
      content: input.content,
      link,
      status,
      source,
      confidence,
      sessionId: null,
      createdAt,
      updatedAt: null,
      ...(input.justification ? { justification: input.justification } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
    };

    // Global memory uses LIKE recall; its schema has no embed_queue.
    return record;
  }
}

export function getMemory(db: Db, scope: MemoryScope, uuid: string): MemoryRecord | null {
  
  if (tableFor(scope) === "memory") {
    const row = db.prepare(`
      SELECT *
      FROM memory
      WHERE uuid = ?
    `).get(uuid) as any;

    return row ? mapRow(scope, row) : null;
  } else {
    const row = db.prepare(`
      SELECT *
      FROM global_memory
      WHERE uuid = ?
    `).get(uuid) as any;

    return row ? mapRow("global", row) : null;
  }
}

export function searchMemoryFts(
  db: Db,
  scope: MemoryScope,
  query: string,
  opts?: { category?: MemoryCategory; limit?: number }
): MemoryRecord[] {
  const category = opts?.category;
  const limit = opts?.limit ?? 10;


  if (tableFor(scope) === "memory") {
    // Both modes use the same literal-token sanitizer as unified search.
    const andQuery = sanitizeQuery(query, "AND");
    if (andQuery === '""' || limit === 0) return [];
    const find = (ftsQuery: string, remaining: number, seen: string[] = []): any[] => {
      let sql = `
        WITH hits AS MATERIALIZED (
          SELECT uuid, bm25(memory_fts) AS score FROM memory_fts WHERE memory_fts MATCH ?
        )
        SELECT m.*, MIN(h.score) AS score
        FROM hits h JOIN memory m ON m.uuid = h.uuid
        WHERE m.status = 'active'
      `;
      const params: (string | number)[] = [ftsQuery];
      if (category) {
        sql += ` AND m.category = ?`;
        params.push(category);
      }
      if (seen.length) {
        sql += ` AND m.uuid NOT IN (${seen.map(() => "?").join(", ")})`;
        params.push(...seen);
      }
      sql += ` GROUP BY m.uuid ORDER BY score, m.created_at DESC LIMIT ?`;
      return db.prepare(sql).all(...params, remaining) as any[];
    };
    const rows = find(andQuery, limit);
    if (rows.length < limit) {
      rows.push(...find(sanitizeQuery(query, "OR"), limit - rows.length, rows.map(row => row.uuid as string)));
    }
    return rows.map((row) => mapRow(scope, row));
  } else {
    // Global scope: fallback to LIKE (no FTS table)
    let sql = `
      SELECT *
      FROM global_memory
      WHERE status = 'active'
      AND content LIKE ?
    `;
    const params: any[] = [`%${query}%`];

    if (category) {
      sql += ` AND category = ?`;
      params.push(category);
    }

    sql += ` ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = db.prepare(sql).all(...params) as any[];
    return rows.map((row) => mapRow("global", row));
  }
}

export function setStatus(db: Db, scope: MemoryScope, uuid: string, status: MemoryStatus): void {
  const updatedAt = Date.now();
  db.transaction(() => {
    if (status === "active") {
      const rec = getMemory(db, scope, uuid);
      if (rec && rec.status !== "active") {
        const threat = memoryCredentialsThreat([rec.content, rec.link, rec.justification, rec.evidence]);
        if (threat) throw Error(threat);
      }
    }
    if (tableFor(scope) === "memory") {
      // Get current status to determine FTS sync action
      const current = db.prepare(`SELECT status FROM memory WHERE uuid = ?`).get(uuid) as { status: string } | undefined;
      
      if (!current) return;

      const wasActive = current.status === "active";
      const isActive = status === "active";
      if (status !== "active" && status !== "staged") {
        deleteOwnerVectors(db, "memory", uuid);
        db.prepare("DELETE FROM embed_queue WHERE owner_kind = 'memory' AND owner_id = ?").run(uuid);
      }

      // Update status
      db.prepare(`
        UPDATE memory
        SET status = ?, updated_at = ?
        WHERE uuid = ?
      `).run(status, updatedAt, uuid);

      // Sync FTS
      if (wasActive && !isActive) {
        // Leaving active: remove from FTS
        db.prepare(`DELETE FROM memory_fts WHERE uuid = ?`).run(uuid);
      } else if (!wasActive && isActive) {
        // Entering active: replace any row left by an older FTS rebuild.
        db.prepare(`DELETE FROM memory_fts WHERE uuid = ?`).run(uuid);
        const rec = db.prepare(`
          SELECT uuid, category, content, link
          FROM memory
          WHERE uuid = ?
        `).get(uuid) as any;
        
        if (rec) {
          db.prepare(`
            INSERT INTO memory_fts (uuid, category, content, link)
            VALUES (?, ?, ?, ?)
          `).run(rec.uuid, rec.category, rec.content, rec.link);
        }
      }
    } else {
      // Global scope: no FTS to sync
      db.prepare(`
        UPDATE global_memory
        SET status = ?, updated_at = ?
        WHERE uuid = ?
      `).run(status, updatedAt, uuid);
    }
  })();
}

export function removeMemory(db: Db, scope: MemoryScope, uuid: string): void {
  // Never hard-delete: archive and remove from FTS
  const updatedAt = Date.now();


  if (tableFor(scope) === "memory") {
    db.transaction(() => {
      db.prepare(`
        UPDATE memory
        SET status = 'archived', updated_at = ?
        WHERE uuid = ?
      `).run(updatedAt, uuid);

      // Remove from FTS and both vector stores in the same lifecycle transaction.
      db.prepare(`DELETE FROM memory_fts WHERE uuid = ?`).run(uuid);
      deleteOwnerVectors(db, "memory", uuid);
      db.prepare("DELETE FROM embed_queue WHERE owner_kind = 'memory' AND owner_id = ?").run(uuid);
    })();
  } else {
    db.prepare(`
      UPDATE global_memory
      SET status = 'archived', updated_at = ?
      WHERE uuid = ?
    `).run(updatedAt, uuid);
  }
}

export function isDuplicate(db: Db, scope: MemoryScope, category: MemoryCategory, content: string, source: AddMemoryInput["source"] = "user"): boolean {
  const statuses = source === "auto" || source === "import"
    ? "('active', 'staged', 'rejected')" : "('active', 'staged')";
  const table = tableFor(scope);
  const result = db.prepare(`
    SELECT COUNT(*) as count
    FROM ${table}
    WHERE category = ? AND content = ? AND status IN ${statuses}
  `).get(category, content) as { count: number };
  return result.count > 0;
}
