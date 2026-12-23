import { createHash } from "node:crypto";
import { openSync, fstatSync, readSync, closeSync } from "node:fs";
import { MAX_SCRUB_BYTES, scrubSecrets, type Db } from "@spider/db-core";
import { deleteOwnerVectors, enqueueEmbed } from "@spider/memory";
import { chunkMarkdown, detectContentType } from "./chunker";
import { sanitizeQuery } from "./fts-query";

export interface IndexResult {
  source: string;
  chunkCount: number;
  codeChunkCount: number;
  ids: number[];
}

export interface ContentHit {
  id: number;
  source: string;
  path?: string;
  heading?: string;
  chunk: string;
  isCode: boolean;
  rank: number;
  matchLayer: "porter" | "trigram";
}

interface ContentRow {
  id: number;
  source: string;
  path: string | null;
  heading: string | null;
  chunk: string;
  is_code: number;
  rank: number;
}

/** Read from one verified descriptor, rejecting growth past the inspection limit. */
export function readContentFile(path: string): Buffer {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("Content source is not a regular file");
    if (st.size > MAX_SCRUB_BYTES) throw new RangeError("Content exceeds 4 MiB; split it into smaller files.");
    let buffer = Buffer.allocUnsafe(Math.min(st.size + 1, MAX_SCRUB_BYTES + 1));
    let size = 0;
    while (true) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (!n) break;
      size += n;
      if (size > MAX_SCRUB_BYTES) throw new RangeError("Content exceeds 4 MiB; split it into smaller files.");
      if (size === buffer.length) {
        const grown = Buffer.allocUnsafe(MAX_SCRUB_BYTES + 1);
        buffer.copy(grown);
        buffer = grown;
      }
    }
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export class ContentStore {
  #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  indexContent(opts: { content?: string; path?: string; source?: string }): IndexResult {
    const hasContent = typeof opts.content === "string" && opts.content.length > 0;
    if (!hasContent && !opts.path) {
      throw new Error("Either content or path must be provided");
    }

    const source = opts.source ?? opts.path ?? "untitled";
    for (const identity of [source, opts.path]) {
      if (identity !== undefined && scrubSecrets(identity).text !== identity) throw new Error("Content name or path contains a credential; remove it and try again.");
    }
    const original = hasContent ? opts.content! : readContentFile(opts.path!);
    if (Buffer.byteLength(original) > MAX_SCRUB_BYTES) throw new RangeError("Content exceeds 4 MiB; split it into smaller files.");
    const text = scrubSecrets(typeof original === "string" ? original : original.toString("utf8")).text;
    const hash = createHash("sha256").update(original).digest("hex");
    const chunks = chunkMarkdown(text);
    this.#db.openForWrite?.();

    return this.#db.transaction(() => {
      this.deleteBySource(source); // replace prior chunks for this source
      const ids: number[] = [];
      let codeChunkCount = 0;
      const now = Date.now();
      const insC = this.#db.prepare(
        "INSERT INTO content (source, path, hash, heading, chunk, is_code, created_at) VALUES (?,?,?,?,?,?,?)",
      );
      const insF = this.#db.prepare(
        "INSERT INTO content_fts (rowid, source, heading, chunk) VALUES (?,?,?,?)",
      );
      for (const c of chunks) {
        const isCode = detectContentType(c) === "code" ? 1 : 0;
        if (isCode) codeChunkCount++;
        const info = insC.run(source, opts.path ?? null, hash, c.title, c.content, isCode, now);
        const id = Number(info.lastInsertRowid);
        ids.push(id);
        insF.run(id, source, c.title, c.content);
        let safe = false;
        try { safe = scrubSecrets(c.content).text === c.content; } catch { /* keep words without a vector */ }
        if (safe) enqueueEmbed(this.#db, "content", String(id), c.content);
      }
      return { source, chunkCount: chunks.length, codeChunkCount, ids };
    })();
  }

  ftsSearch(query: string, limit: number, opts?: { source?: string; isCode?: boolean }): ContentHit[] {
    const porterHits = this.#ftsSearchPorter(query, limit, opts);
    if (porterHits.length > 0) return porterHits;
    return this.#ftsSearchTrigram(query, limit, opts);
  }

  #ftsSearchPorter(query: string, limit: number, opts?: { source?: string; isCode?: boolean }): ContentHit[] {
    const q = sanitizeQuery(query, "OR");
    let sql =
      "SELECT content.id, content.source, content.path, content.heading, content.chunk, content.is_code, bm25(content_fts) AS rank " +
      "FROM content_fts JOIN content ON content.id = content_fts.rowid " +
      "WHERE content_fts MATCH ?";
    const params: unknown[] = [q];
    if (opts?.source) {
      sql += " AND content.source LIKE ?";
      params.push(opts.source);
    }
    if (opts?.isCode !== undefined) {
      sql += " AND content.is_code = ?";
      params.push(opts.isCode ? 1 : 0);
    }
    sql += " ORDER BY rank LIMIT ?";
    params.push(limit);

    let rows: ContentRow[];
    try {
      rows = this.#db.prepare(sql).all(...params) as ContentRow[];
    } catch {
      // A malformed FTS query must not throw — fall back to no porter hits.
      return [];
    }
    return rows.map((r) => this.#toHit(r, "porter"));
  }

  #ftsSearchTrigram(query: string, limit: number, opts?: { source?: string; isCode?: boolean }): ContentHit[] {
    const terms = query
      .split(/\s+/)
      .map((w) => w.trim())
      .filter((w) => w.length >= 3);
    if (terms.length === 0) return [];

    let sql = "SELECT id, source, path, heading, chunk, is_code, 0 AS rank FROM content WHERE (";
    sql += terms.map(() => "chunk LIKE ?").join(" OR ");
    sql += ")";
    const params: unknown[] = terms.map((t) => `%${t}%`);
    if (opts?.source) {
      sql += " AND source LIKE ?";
      params.push(opts.source);
    }
    if (opts?.isCode !== undefined) {
      sql += " AND is_code = ?";
      params.push(opts.isCode ? 1 : 0);
    }
    sql += " LIMIT ?";
    params.push(limit);

    const rows = this.#db.prepare(sql).all(...params) as ContentRow[];
    return rows.map((r) => this.#toHit(r, "trigram"));
  }

  #toHit(r: ContentRow, matchLayer: "porter" | "trigram"): ContentHit {
    return {
      id: r.id,
      source: r.source,
      path: r.path ?? undefined,
      heading: r.heading ?? undefined,
      chunk: r.chunk,
      isCode: r.is_code === 1,
      rank: r.rank,
      matchLayer,
    };
  }

  deleteBySource(source: string): number {
    return this.#db.transaction(() => {
      const rows = this.#db.prepare("SELECT id FROM content WHERE source = ?").all(source) as { id: number }[];
      for (const r of rows) {
        this.#db.prepare("DELETE FROM content_fts WHERE rowid = ?").run(r.id);
        deleteOwnerVectors(this.#db, "content", String(r.id));
        this.#db.prepare("DELETE FROM embed_queue WHERE owner_kind = 'content' AND owner_id = ?").run(String(r.id));
      }
      return Number(this.#db.prepare("DELETE FROM content WHERE source = ?").run(source).changes);
    })();
  }

  listStaleSources(): Array<{ source: string; path: string; hash: string }> {
    return this.#db
      .prepare("SELECT DISTINCT source, path, hash FROM content WHERE path IS NOT NULL")
      .all() as Array<{ source: string; path: string; hash: string }>;
  }
}
