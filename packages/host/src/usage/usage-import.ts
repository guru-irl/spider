import { createHash, randomUUID } from "node:crypto";
import type { Db } from "@spider/db-core";
import { isUsagePage, isUsageRequest, USAGE_MAX_CHANGES, type UsageFacts, type UsageFailure,
  type UsageKind, type UsagePage, type UsageRequest } from "@spider/roam/usage-contract";

/** Trusted enrollment, never inferred from the first reply. */
export type UsagePeer = { peer: string; source: string; generation: string };
export type UsagePull = { peer: UsagePeer; id: string; request: UsageRequest };
export type UsageImportResult = "applied" | "duplicate" | "resync" | "revoked";
type LocalFailure = "timeout" | "offline" | "invalid" | "storage-limit";
export const USAGE_IMPORT_MAX_RECORDS = 2_000_000;
type Failure = LocalFailure | UsageFailure["error"];
export type UsageImportCoverage = {
  state: "absent" | "stale" | "complete"; through: number | null;
  lastSuccess: number | null; collectedAt: number | null; failure: Failure | null;
};
export type ImportedUsageFact<K extends UsageKind> = UsagePeer & { key: string; revision: number; fact: UsageFacts[K] };
type Page = Extract<UsagePage, { ok: true }>;
type State = UsagePeer & {
  enrollment: string; request_id: string; request: string; stage: string; active: string | null;
  through: number | null; highest: number; known_through: number; last_success: number | null; failure: Failure | null;
};
const initial: UsageRequest = { version: 1, kind: "usage", mode: "snapshot", source: null, generation: null, through: null, after: null };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function lookup(db: Db, peer: UsagePeer): State | undefined {
  return db.prepare("SELECT * FROM usage_import_peer WHERE peer=? AND source=? AND generation=?")
    .get(peer.peer, peer.source, peer.generation) as State | undefined;
}

// Replacing a large image must not turn its final page into a full-table write.
function retire(db: Db, state: State, image: string | null): void {
  if (image) db.prepare(`INSERT OR IGNORE INTO usage_import_retired(image,source,generation)
    SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM usage_import_head WHERE image=?)`)
    .run(image, state.source, state.generation, image);
}

/** Call only with the current explicit mapping. A changed mapping starts a new enrollment. */
export function prepareUsageRequest(db: Db, peer: UsagePeer): UsagePull {
  if (!peer.peer || !isUsageRequest({ version: 1, kind: "usage", mode: "delta", source: peer.source,
    generation: peer.generation, after: 0, through: null })) throw new Error("Invalid usage enrollment");
  return db.transaction(() => {
    const state = db.prepare("SELECT * FROM usage_import_peer WHERE peer=?").get(peer.peer) as State | undefined;
    if (state && state.source === peer.source && state.generation === peer.generation) {
      return { peer: { ...peer }, id: state.request_id, request: JSON.parse(state.request) as UsageRequest };
    }
    if (state) {
      retire(db, state, state.stage);
      retire(db, state, state.active);
    }
    const id = randomUUID();
    // Pin the existing stream cut once. A later sparse snapshot from another
    // peer may omit revisions still due in this enrollment's dense tail.
    db.prepare(`INSERT OR REPLACE INTO usage_import_peer(peer,source,generation,enrollment,request_id,request,stage,known_through)
      VALUES(?,?,?,?,?,?,?,(SELECT coalesce(max(through),0) FROM usage_import_peer WHERE source=? AND generation=?))`)
      .run(peer.peer, peer.source, peer.generation, randomUUID(), id, JSON.stringify(initial), randomUUID(), peer.source, peer.generation);
    return { peer: { ...peer }, id, request: { ...initial } };
  })();
}

export function revokeUsagePeer(db: Db, peer: UsagePeer): void {
  db.transaction(() => {
    const state = lookup(db, peer);
    if (!state) return;
    retire(db, state, state.stage);
    retire(db, state, state.active);
    db.prepare("DELETE FROM usage_import_peer WHERE peer=?").run(peer.peer);
  })();
}

function fail(db: Db, state: State, reason: Failure): void {
  if (reason === "expired") {
    if (state.stage !== state.active) retire(db, state, state.stage);
    db.prepare(`UPDATE usage_import_peer SET failure=?,stage=?,request_id=?,request=? WHERE peer=?`)
      .run(reason, randomUUID(), randomUUID(), JSON.stringify(initial), state.peer);
  } else {
    db.prepare("UPDATE usage_import_peer SET failure=? WHERE peer=?").run(reason, state.peer);
  }
}

export function failUsageRequest(db: Db, pull: UsagePull, reason: LocalFailure): void {
  db.prepare(`UPDATE usage_import_peer SET failure=? WHERE peer=? AND source=? AND generation=? AND request_id=?`)
    .run(reason === "timeout" || reason === "offline" ? reason : "invalid", pull.peer.peer, pull.peer.source, pull.peer.generation, pull.id);
}

function matches(state: State, request: UsageRequest, page: Page): boolean {
  return page.source === state.source && page.generation === state.generation && page.mode === request.mode
    && page.after === request.after && (request.through === null || page.through === request.through)
    // Expiry resets the request but cannot undo a cut already observed.
    && page.through >= state.highest;
}

function successor(page: Page): UsageRequest {
  const stream = { version: 1, kind: "usage", source: page.source, generation: page.generation } as const;
  if (page.complete) return { ...stream, mode: "delta", through: null, after: page.through };
  return page.mode === "snapshot" ? { ...stream, mode: "snapshot", through: page.through, after: page.next }
    : { ...stream, mode: "delta", through: page.through, after: page.next };
}

// Validate the whole page before writing any version. A snapshot may revisit
// a stored revision, but it cannot give that revision another key or body.
function stage(db: Db, state: State, page: Page, limit: number): "ok" | "invalid" | "storage-limit" {
  const existing = db.prepare(`SELECT kind,key,fact FROM usage_import_version WHERE source=? AND generation=? AND revision=?`);
  const newer = db.prepare(`SELECT 1 FROM usage_import_version WHERE source=? AND generation=? AND kind=? AND key=?
    AND revision>? AND revision<=? LIMIT 1`);
  // Once a complete cut is known, a missing old revision cannot be
  // reassigned to another key after collection. Receipts handle retries.
  const known = Math.max(state.known_through, state.through ?? 0);
  const changes = page.changes.map(change => ({ ...change, fact: change.fact === null ? null : JSON.stringify(change.fact) }));
  let additional = 0;
  for (const { kind, key, revision, fact } of changes) {
    const old = existing.get(page.source, page.generation, revision) as { kind: string; key: string; fact: string | null } | undefined;
    if (!old && revision <= known) return "invalid";
    if (old && (old.kind !== kind || old.key !== key || old.fact !== fact)) return "invalid";
    if (page.mode === "snapshot" && newer.get(page.source, page.generation, kind, key, revision, page.through)) return "invalid";
    if (!old) additional++;
  }
  const stored = db.prepare("SELECT records FROM usage_import_storage WHERE source=?").pluck().get(page.source) as number | undefined;
  if ((stored ?? 0) + additional > limit) return "storage-limit";
  const insert = db.prepare(`INSERT INTO usage_import_version(source,generation,revision,kind,key,fact)
    VALUES(?,?,?,?,?,?) ON CONFLICT(source,generation,revision) DO UPDATE SET refs=refs+1`);
  // One incoming reference replaces one slot. Moving latest to previous
  // preserves its reference; another edit in the same batch drops latest.
  const release = db.prepare(`UPDATE usage_import_version SET refs=refs-1
    WHERE source=? AND generation=? AND revision=(SELECT CASE WHEN latest<=? THEN previous ELSE latest END
      FROM usage_import_head WHERE image=? AND kind=? AND key=?)`);
  // Repeated edits in one delta must preserve the same pre-batch revision.
  const head = db.prepare(`INSERT INTO usage_import_head(image,kind,key,latest) VALUES(?,?,?,?)
    ON CONFLICT(image,kind,key) DO UPDATE SET previous=CASE WHEN latest<=? THEN latest ELSE previous END,
    latest=excluded.latest`);
  for (const { kind, key, revision, fact } of changes) {
    insert.run(page.source, page.generation, revision, kind, key, fact);
    release.run(page.source, page.generation, state.through, state.stage, kind, key);
    head.run(state.stage, kind, key, revision, state.through);
  }
  return "ok";
}

/** Stop requesting pages until collection has freed room for a full page. */
export function usageImportAtLimit(db: Db, peer: UsagePeer, limit: number = USAGE_IMPORT_MAX_RECORDS): boolean {
  if (lookup(db, peer)?.failure !== "storage-limit") return false;
  const stored = db.prepare("SELECT records FROM usage_import_storage WHERE source=?").pluck().get(peer.source) as number | undefined;
  return (stored ?? 0) > Math.max(0, limit - USAGE_MAX_CHANGES);
}

function advance(db: Db, state: State, page: Page, hash: string, now: number): void {
  db.prepare("INSERT INTO usage_import_receipt(id,enrollment,request,digest) VALUES(?,?,?,?)")
    .run(state.request_id, state.enrollment, state.request, hash);
  // Bound even an idle peer's empty delta receipts. Older retries fail closed.
  db.prepare(`DELETE FROM usage_import_receipt WHERE rowid=(SELECT rowid FROM usage_import_receipt ORDER BY rowid DESC LIMIT 1 OFFSET 1024)`).run();
  const request = JSON.stringify(successor(page));
  if (page.complete) {
    if (state.stage !== state.active) retire(db, state, state.active);
    db.prepare(`UPDATE usage_import_peer SET active=stage,through=?,highest=?,last_success=?,failure=NULL,request_id=?,request=? WHERE peer=?`)
      .run(page.through, page.through, now, randomUUID(), request, state.peer);
  } else {
    db.prepare("UPDATE usage_import_peer SET highest=?,request_id=?,request=? WHERE peer=?")
      .run(page.through, randomUUID(), request, state.peer);
  }
}

/** The synchronous fence must recheck both enablement and the exact enrollment.
 * Throwing here also rolls back the receipt, stage and publication together. */
export function applyUsagePage(db: Db, pull: UsagePull, page: unknown, enabled: () => boolean, now: number = Date.now(),
  limit: number = USAGE_IMPORT_MAX_RECORDS): UsageImportResult {
  const revoked = Symbol();
  try {
    return db.transaction((): UsageImportResult => {
      const state = lookup(db, pull.peer);
      if (!state) return "resync";
      const request = JSON.stringify(pull.request);
      if (state.request_id !== pull.id) {
        if (!isUsagePage(page) || !page.ok) return "resync";
        const receipt = db.prepare("SELECT 1 FROM usage_import_receipt WHERE id=? AND enrollment=? AND request=? AND digest=?")
          .get(pull.id, state.enrollment, request, digest(JSON.stringify(page)));
        return receipt ? "duplicate" : "resync";
      }
      if (state.request !== request) return "resync";
      let result: UsageImportResult = "resync";
      if (!isUsagePage(page)) fail(db, state, "invalid");
      else if (!page.ok) fail(db, state, page.error);
      else if (!matches(state, pull.request, page)) fail(db, state, "invalid");
      else {
        const staged = stage(db, state, page, limit);
        if (staged !== "ok") fail(db, state, staged);
        else {
          advance(db, state, page, digest(JSON.stringify(page)), now);
          result = "applied";
        }
      }
      if (!enabled()) throw revoked;
      return result;
    })();
  } catch (error) {
    if (error === revoked) return "revoked";
    throw error;
  }
}

function members(scope: readonly UsagePeer[]): UsagePeer[] {
  const peers = new Map<string, UsagePeer>();
  for (const member of scope) {
    const prior = peers.get(member.peer);
    if (prior && (prior.source !== member.source || prior.generation !== member.generation)) throw new Error("Ambiguous usage enrollment");
    peers.set(member.peer, member);
  }
  return [...peers.values()].sort((a, b) => a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0);
}

/** Read membership and facts in the same database snapshot as local selection. */
export function usageImportRevision(db: Db, scope: readonly UsagePeer[]): string {
  return digest(JSON.stringify(members(scope).map(peer => {
    const state = lookup(db, peer);
    return [peer.peer, peer.source, peer.generation, state?.active ?? null, state?.through ?? null];
  })));
}

export function importedUsageFacts<K extends UsageKind>(db: Db, scope: readonly UsagePeer[], kind: K, key?: string): ImportedUsageFact<K>[] {
  const query = db.prepare(`SELECT key,revision,fact FROM usage_import_active WHERE peer=? AND source=? AND generation=? AND kind=?
    ${key === undefined ? "" : "AND key=?"} ORDER BY key`);
  return members(scope).flatMap(peer => {
    const rows = query.all(peer.peer, peer.source, peer.generation, kind, ...(key === undefined ? [] : [key])) as
      { key: string; revision: number; fact: string }[];
    return rows.map(row => ({ ...peer, key: row.key, revision: row.revision, fact: JSON.parse(row.fact) as UsageFacts[K] }));
  });
}

export function usageImportCoverage(db: Db, peer: UsagePeer, freshSince: number): UsageImportCoverage {
  const state = lookup(db, peer);
  const sources = db.prepare(`SELECT fact FROM usage_import_active WHERE peer=? AND source=? AND generation=? AND kind='source' LIMIT 2`)
    .all(peer.peer, peer.source, peer.generation) as { fact: string }[];
  const source: UsageFacts["source"] | null = sources.length === 1 ? JSON.parse(sources[0].fact) : null;
  const complete = state && state.highest === state.through && !state.failure && source?.completeCoverage
    && source.collectedAt !== null && source.collectedAt >= freshSince;
  return { state: !state?.active ? "absent" : complete ? "complete" : "stale", through: state?.through ?? null,
    lastSuccess: state?.last_success ?? null, collectedAt: source?.collectedAt ?? null, failure: state?.failure ?? null };
}
