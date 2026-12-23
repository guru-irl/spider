import type { Db } from "@spider/db-core";
import {
  isUsagePage, isUsageRequest, USAGE_MAX_BYTES, USAGE_MAX_CHANGES, usageReplyBytes,
  type UsageChange, type UsageFailure, type UsagePage, type UsageRequest,
} from "@spider/roam/usage-contract";

type Cut = { source: string; generation: string; through: number | null; floor: number };
type Version = { kind: string; key: string; revision: number; fact: string | null };
const fail = (error: UsageFailure["error"]): UsageFailure => ({ version: 1, ok: false, error });

function versions(db: Db, request: UsageRequest, generation: string, through: number): Version[] {
  const limit = USAGE_MAX_CHANGES + 1;
  if (request.mode === "delta") {
    return db.prepare(`SELECT kind,key,revision,fact FROM usage_export_versions
      WHERE generation=? AND revision>? AND revision<=? ORDER BY revision LIMIT ?`)
      .all(generation, request.after, through, limit) as Version[];
  }
  const [kind, key] = request.after?.split(":") ?? ["", ""];
  return db.prepare(`SELECT v.kind,v.key,v.revision,v.fact FROM usage_export_versions v
    WHERE v.generation=@generation AND (v.kind,v.key)>(@kind,@key) AND v.revision<=@through
      AND v.revision=(SELECT max(p.revision) FROM usage_export_versions p WHERE p.generation=v.generation
        AND p.kind=v.kind AND p.key=v.key AND p.revision<=@through) AND v.fact IS NOT NULL
    ORDER BY v.kind,v.key LIMIT @limit`).all({ generation, kind, key, through, limit }) as Version[];
}

/** No discovery, writes or migrations. The adapter authenticates the caller
 * and opens the existing database read-only. maxBytes includes v0 framing. */
export function readUsagePage(db: Db, request: UsageRequest, maxBytes: number): UsagePage {
  if (!isUsageRequest(request)) return fail("unsupported");
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return fail("oversized");
  const budget = Math.min(maxBytes, USAGE_MAX_BYTES);
  try {
    return db.raw.transaction((): UsagePage => {
      if (Number(db.pragma("user_version")) < 9) return fail("not-ready");
      const cut = db.prepare(`SELECT e.collector AS source,e.generation,e.through,e.floor FROM usage_export_state e
        JOIN usage_source s USING(id,collector,generation)`).get() as Cut | undefined;
      if (!cut || cut.through === null) return fail("not-ready");
      const through = request.through ?? cut.through;
      if ((request.source !== null && (request.source !== cut.source || request.generation !== cut.generation))
        || through < cut.floor || through > cut.through || (request.mode === "delta" && (request.after < cut.floor || request.after > through))
        || !db.prepare("SELECT 1 FROM usage_export_cuts WHERE revision=?").get(through)) return fail("expired");
      // A new delta may start only at a published cut, not in the middle of
      // an import transaction. A continuation is already pinned to its end.
      if (request.mode === "delta" && request.through === null
        && !db.prepare("SELECT 1 FROM usage_export_cuts WHERE revision=?").get(request.after)) return fail("expired");
      if (request.mode === "snapshot" && request.after !== null) {
        const [kind, key] = request.after.split(":");
        const predecessor = db.prepare(`SELECT fact IS NOT NULL FROM usage_export_versions
          WHERE generation=? AND kind=? AND key=? AND revision<=? ORDER BY revision DESC LIMIT 1`)
          .pluck().get(cut.generation, kind, key, through);
        if (!predecessor) return fail("expired");
      }
      const rows = versions(db, request, cut.generation, through);
      const changes: UsageChange[] = [];
      const base = { version: 1, ok: true, mode: request.mode, after: request.after, source: cut.source, generation: cut.generation, through };
      let next: number | string | null = null, payload = 0;
      for (const row of rows) {
        if (changes.length === USAGE_MAX_CHANGES) break;
        const change = { ...row, fact: row.fact === null ? null : JSON.parse(row.fact) } as UsageChange;
        const complete = changes.length + 1 === rows.length;
        const cursor = complete ? null : request.mode === "snapshot" ? `${row.kind}:${row.key}` : row.revision;
        // Size the empty frame and each encoded change once, including commas.
        const bytes = payload + Buffer.byteLength(JSON.stringify(change)) + Number(changes.length !== 0);
        if (bytes + usageReplyBytes({ ...base, changes: [], complete, next: cursor }) > budget) {
          if (!changes.length) return fail("oversized");
          break;
        }
        payload = bytes; next = cursor; changes.push(change);
      }
      const reply = { ...base, changes, complete: next === null, next };
      if (!isUsagePage(reply)) return fail("unsupported");
      return usageReplyBytes(reply) <= budget ? reply : fail("oversized");
    })();
  } catch {
    // SQLite and JSON errors can contain paths, SQL or fragments of data.
    return fail("not-ready");
  }
}
