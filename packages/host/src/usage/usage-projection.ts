import type { Db } from "@spider/db-core";
import type { UsageKind } from "@spider/roam/usage-contract";
import { captureKeyV9, USAGE_CAPTURE_V9 } from "./schema-v9.js";
import { usageImportCoverage, type UsagePeer } from "./usage-import.js";
import { normalizeUsage } from "./usage-normalize.js";
import { expandRange, refreshPrivate, replaceFact, selectComponent, type Version } from "./usage-projection-graph.js";
import { hash, outputWriter, type Stream, type Writer } from "./usage-projection-output.js";
export { USAGE_PROJECTION_SCHEMA } from "./usage-projection-schema.js";

type Head = Stream & { image: string | null; through: number | null };
type Cursor = Head & { after?: [string, string]; retiring?: boolean };
type Cut = { scope: string; heads: Head[] };
type Blocked = { failure: "selection-limit"; cut: Cut };
const blocked = (target: string | null): Blocked | undefined => {
  if (!target) return;
  const value = JSON.parse(target) as Cut | Blocked;
  return "failure" in value ? value : undefined;
};
type State = { revision: number; scope: string | null; published: string | null; target: string | null;
  cursors: string; seed: number; position: number | null; upper_id: number | null; key_goal: number | null };
export type UsageProjectionState = { ready: boolean; pending: boolean; complete: boolean; coveredUntil: number | null;
  failure: "selection-limit" | null; revision: string };

function current(db: Db, peers: readonly UsagePeer[]) {
  const local = db.prepare(`SELECT collector AS source,generation,through,floor FROM usage_export_state
    JOIN usage_source USING(id,collector,generation)`).get() as Stream & { through: number | null; floor: number };
  const heads: Head[] = [{ source: local.source, generation: local.generation, image: "local", through: local.through }];
  const members = [[local.source, local.generation]], seen = new Set([local.source]);
  let staging = false;
  const lookup = db.prepare(`SELECT active AS image,through,enrollment,highest FROM usage_import_peer
    WHERE peer=? AND source=? AND generation=?`);
  for (const { peer, source, generation } of [...peers].sort((a,b) => a.source < b.source ? -1 : a.source > b.source ? 1 : 0)) {
    // A copied database is not an independent collector. Keep other peers
    // readable, but do not claim full coverage for this enrollment.
    if (seen.has(source)) continue;
    seen.add(source);
    const p = lookup.get(peer, source, generation) as { image: string | null; through: number | null; enrollment: string; highest: number } | undefined;
    if (p && p.highest > (p.through ?? 0)) staging = true;
    members.push([peer, source, generation, p?.enrollment ?? ""]);
    heads.push({ source, generation, image: p?.image ?? null, through: p?.through ?? null });
  }
  const cut: Cut = { scope: hash(members), heads };
  const state = db.prepare("SELECT * FROM usage_projection_state WHERE id=1").get() as State;
  return { state, cut, floor: local.floor, staging };
}

/** Read inside the same snapshot as the dashboard queries. Never reuse an
 * image after enrollment changed. A transport success is not collection. */
export function usageProjectionState(db: Db, peers: readonly UsagePeer[], freshSince: number, now: number = Infinity): UsageProjectionState {
  if (!peers.length) return { ready: false, pending: false, complete: false, coveredUntil: null, failure: null, revision: "local" };
  const { state, cut, staging } = current(db, peers);
  const failure = blocked(state.target)?.failure ?? null;
  const ready = !failure && cut.heads.length > 1 && state.scope === cut.scope;
  const pending = !ready || staging || !!state.target || state.published !== JSON.stringify(cut)
    || !!db.prepare("SELECT 1 FROM usage_export_queue LIMIT 1").get() || privatePending(db);
  const health = db.prepare("SELECT collected_at,complete FROM usage_export_health WHERE id=1").get() as
    { collected_at: number | null; complete: number };
  // A normal collection + pull may take longer than the freshness window.
  // Age turns the indicator stale, not previously observed intervals into gaps.
  const coverage = peers.map(p => usageImportCoverage(db, p, 0));
  const coveredUntil = !pending && cut.heads.length === peers.length + 1 && health.complete
    && health.collected_at !== null && health.collected_at <= now
    && coverage.every(c => c.state === "complete" && c.collectedAt !== null && c.collectedAt <= now)
    ? Math.min(health.collected_at, ...coverage.map(c => c.collectedAt!)) : null;
  const complete = coveredUntil !== null && coveredUntil >= freshSince;
  return { ready, pending, complete, coveredUntil, failure, revision: hash(state.revision, cut, pending, complete, coveredUntil, failure, coverage) };
}

// Existing v9 ledgers can have a fully seeded journal before this migration.
// Scan primary keys only once. Later insertions arrive via the local queue.
const localKeys = USAGE_CAPTURE_V9.filter(c => ["call", "session", "run"].includes(c.kind));
type Identity = { position: number; kind: UsageKind; identity: string; refresh?: number };
function privatePending(db: Db): boolean {
  return !!db.prepare("SELECT 1 FROM usage_projection_keys LIMIT 1").get();
}
function rememberKeys(db: Db, writer: Writer, state: State, stream: Stream, limit: number): number {
  if (state.key_goal === 0 && state.seed === localKeys.length) return 0;
  const insert = db.prepare("INSERT OR REPLACE INTO usage_projection_identity VALUES(?,?,?)");
  function remember(row: Identity) {
    const { key } = normalizeUsage({ ...row, data: null }, { collector: stream.source, generation: stream.generation }, 1);
    insert.run(row.kind, key, row.identity);
    if (row.refresh) refreshPrivate(db, writer, stream.source, row.kind, key);
  }
  while (state.seed < localKeys.length) {
    const spec = localKeys[state.seed];
    state.upper_id ??= db.prepare(`SELECT max(rowid) FROM ${spec.table}`).pluck().get() as number | null;
    const rows = db.prepare(`SELECT r.rowid AS position,'${spec.kind}' AS kind,${captureKeyV9(spec,"r")} AS identity
      FROM ${spec.table} r WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`)
      .all(state.position ?? Number.MIN_SAFE_INTEGER, state.upper_id, limit) as Identity[];
    for (const row of rows) remember(row);
    if (rows.length < limit || rows.at(-1)?.position === state.upper_id) { state.seed++; state.position = state.upper_id = null; }
    else state.position = rows.at(-1)!.position;
    if (rows.length) return rows.length;
  }
  const rows = db.prepare("SELECT rowid AS position,* FROM usage_projection_keys WHERE rowid<=? ORDER BY rowid LIMIT ?")
    .all(state.key_goal, limit) as Identity[];
  if (rows.length < limit || rows.at(-1)?.position === state.key_goal) state.key_goal = 0;
  for (const row of rows) remember(row);
  if (rows.length) db.prepare("DELETE FROM usage_projection_keys WHERE rowid<=?").run(rows.at(-1)!.position);
  return rows.length;
}

const matches = (a: Head, b: Head) => a.source === b.source && a.generation === b.generation && a.image === b.image;
function advance(db: Db, writer: Writer, target: Cut, cursors: Cursor[], live: Cut, limit: number): number {
  for (const old of cursors.slice()) {
    if (!old.retiring && target.heads.some(h => matches(h, old))) continue;
    // Once any fact has been removed this cursor no longer describes a
    // complete prefix. Finish retirement even if the same peer returns.
    old.retiring = true;
    const rows = db.prepare("SELECT * FROM usage_projection_fact WHERE source=? ORDER BY node LIMIT ?").all(old.source, limit) as Version[];
    for (const row of rows) replaceFact(db, writer, old.source, { ...row, fact: null });
    if (rows.length < limit) cursors.splice(cursors.indexOf(old), 1);
    if (rows.length) return rows.length;
  }
  for (const head of target.heads) {
    if (head.through === null) continue;
    const { source, generation, image } = head;
    let cursor = cursors.find(c => matches(c, head));
    if (!cursor) {
      cursor = image === "local" ? { ...head, through: 0 } : { ...head, after: ["", ""] };
      cursors.push(cursor);
    }
    if (cursor.after) {
      // A new image can omit keys from its predecessor. Read its heads, not
      // the shared version history. If deltas arrive mid-scan, replay them
      // from the original watermark after reaching the end of the image.
      const through = live.heads.find(h => matches(h, head))!.through!;
      const rows = db.prepare(`SELECT h.kind,h.key,v.revision,v.fact FROM usage_import_head h
        LEFT JOIN usage_import_version v ON v.source=? AND v.generation=?
          AND v.revision=CASE WHEN h.latest<=? THEN h.latest ELSE h.previous END
        WHERE h.image=? AND (h.kind,h.key)>(?,?) ORDER BY h.kind,h.key LIMIT ?`)
        .all(source, generation, through, image, ...cursor.after, limit) as Version[];
      for (const row of rows) if (row.revision != null) replaceFact(db, writer, source, row);
      if (rows.length < limit) { delete cursor.after; head.through = through; }
      else { const last = rows.at(-1)!; cursor.after = [last.kind, last.key]; }
      if (rows.length) return rows.length;
    }
    if (cursor.through === head.through) continue;
    // A delta is contiguous within one active image. Local pruning retains
    // each key's last version at the floor, including deletion tombstones.
    const rows = (image === "local" ? db.prepare(`SELECT * FROM usage_export_versions
      WHERE generation=? AND revision>? AND revision<=? ORDER BY revision LIMIT ?`)
      .all(generation, cursor.through, head.through, limit) : db.prepare(`SELECT * FROM usage_import_version
      WHERE source=? AND generation=? AND revision>? AND revision<=? ORDER BY revision LIMIT ?`)
      .all(source, generation, cursor.through, head.through, limit)) as Version[];
    for (const row of rows) replaceFact(db, writer, source, row);
    cursor.through = rows.length < limit ? head.through : rows.at(-1)!.revision;
    if (rows.length) return rows.length;
  }
  return 0;
}

// Run only with the working cursors fully published. A source omitted by
// policy is still enrolled: it is not equivalent to a retired generation.
function collectImports(db: Db, published: Cut, limit: number): boolean {
  // Each queued image has heads. Their delete trigger releases both slots
  // and removes the queue entry with its last head.
  const retired = db.prepare(`DELETE FROM usage_import_head WHERE (image,kind,key) IN (
    SELECT h.image,h.kind,h.key FROM usage_import_retired r CROSS JOIN usage_import_head h
    WHERE h.image=r.image ORDER BY r.rowid LIMIT ?)`).run(limit);

  // Seek past a blocked stream rather than scanning its unpublished tail.
  // Rotate even when a single stream uses the entire deletion budget.
  const next = db.prepare(`SELECT source,generation FROM usage_import_version INDEXED BY usage_import_unlinked
    WHERE refs=0 AND (source,generation)>(?,?) ORDER BY source,generation,revision LIMIT 1`);
  const earliest = db.prepare(`SELECT through FROM usage_import_peer WHERE source=? AND generation=? ORDER BY through LIMIT 1`);
  const remove = db.prepare(`DELETE FROM usage_import_version WHERE source=? AND generation=? AND revision IN
    (SELECT revision FROM usage_import_version INDEXED BY usage_import_unlinked
      WHERE source=? AND generation=? AND refs=0 AND revision<=? ORDER BY revision LIMIT ?)`);
  const start = db.prepare(`SELECT gc_source AS source,gc_generation AS generation,gc_more AS more
    FROM usage_projection_state WHERE id=1`).get() as Stream & { more: number };
  let cursor: Stream = start, more = !!start.more;
  const cuts = new Map(published.heads.slice(1).map(h => [h.source, h]));
  let remaining = limit;
  while (remaining > 0) {
    const stream = next.get(cursor.source, cursor.generation) as Stream | undefined;
    if (!stream) { cursor = { source: "", generation: "" }; break; }
    cursor = stream;
    const { source, generation } = stream;
    // NULL sorts first: an initial snapshot can still need any revision.
    const enrolled = earliest.get(source, generation) as { through: number | null } | undefined;
    const cut = cuts.get(source);
    const projected = cut?.generation === generation ? cut.through ?? 0 : 0;
    const through = enrolled ? Math.min(enrolled.through ?? 0, projected) : Number.MAX_SAFE_INTEGER;
    const { changes } = remove.run(source, generation, source, generation, through, remaining);
    if (changes === remaining) more = true;
    remaining -= Math.max(1, changes);
  }
  // Remember a full batch until this sweep ends. Blocked streams cost one
  // probe each but cannot by themselves cause repeated sweeps.
  if (start.source || cursor.source) {
    db.prepare("UPDATE usage_projection_state SET gc_source=?,gc_generation=?,gc_more=? WHERE id=1")
      .run(cursor.source, cursor.generation, cursor.source && more ? 1 : 0);
  }
  return retired.changes === limit || remaining === 0 || more;
}

const lost = Symbol("usage projection fence");
/** One immediate transaction per invocation. The budget counts facts or
 * evidence invalidations, rounding up to finish one atomic component. */
export function maintainUsageProjection(db: Db, peers: readonly UsagePeer[], limit: number, guard: () => boolean = () => true): boolean {
  if (!peers.length) return true;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error("Invalid usage projection batch");
  try {
    return db.raw.transaction(() => {
      if (!guard()) return false;
      const { state, cut, floor } = current(db, peers);
      if (cut.heads[0].through === null) return false;
      const stopped = blocked(state.target);
      if (stopped) {
        if (JSON.stringify(stopped.cut) === JSON.stringify(cut)) return true;
        // A changed cut may have removed the offending links. Rebuild the
        // unpublished graph so stale edges cannot keep the new cut blocked.
        db.exec(`DELETE FROM usage_projection_identity; DELETE FROM usage_projection_keys; DELETE FROM usage_projection_fact;
          DELETE FROM usage_projection_edge; DELETE FROM usage_projection_dirty; DELETE FROM usage_projection_midpoint;
          DELETE FROM usage_projection_ranges; DELETE FROM usage_projection_output;
          UPDATE usage_projection_state SET gc_source='',gc_generation='',gc_more=0 WHERE id=1;`);
        Object.assign(state, { revision: 0, scope: null, published: null, target: null, cursors: '[]',
          seed: 0, position: null, upper_id: null, key_goal: null });
      }
      db.prepare(`DELETE FROM usage_projection_output WHERE rowid IN
        (SELECT rowid FROM usage_projection_output WHERE dead<=? LIMIT ?)` ).run(state.revision, limit);
      const live = JSON.stringify(cut);
      if (!state.target && state.published === live && !privatePending(db)) {
        const more = collectImports(db, cut, limit);
        if (!guard()) throw lost;
        return !more;
      }
      let target: Cut = state.target ? JSON.parse(state.target) : cut;
      if (!state.target || target.scope !== cut.scope || target.heads[0].through! < floor
        || target.heads.some((h,i) => !matches(h, cut.heads[i]))) {
        target = cut;
        state.key_goal = db.prepare("SELECT coalesce(max(rowid),0) FROM usage_projection_keys").pluck().get() as number;
      }
      const cursors: Cursor[] = JSON.parse(state.cursors);
      const writer = outputWriter(db, target.heads[0], state.revision + 1);
      let left = limit;
      while (left > 0) {
        const cost = rememberKeys(db, writer, state, target.heads[0], left) || advance(db, writer, target, cursors, cut, left)
          || expandRange(db, left) || selectComponent(db, writer, target.heads.map(h => h.source));
        if (cost < 0) {
          state.cursors = JSON.stringify(cursors);
          state.target = JSON.stringify({ failure: "selection-limit", cut } satisfies Blocked);
          db.prepare(`UPDATE usage_projection_state SET target=@target,cursors=@cursors,seed=@seed,
            position=@position,upper_id=@upper_id,key_goal=@key_goal WHERE id=1`).run(state);
          if (!guard()) throw lost;
          return true;
        }
        if (!cost) break;
        left -= cost;
      }
      state.cursors = JSON.stringify(cursors);
      state.target = JSON.stringify(target);
      let more = false;
      if (left > 0) {
        more = collectImports(db, target, limit);
        state.revision++; state.scope = target.scope; state.published = state.target; state.target = null;
      }
      db.prepare(`UPDATE usage_projection_state SET revision=@revision,scope=@scope,published=@published,target=@target,
        cursors=@cursors,seed=@seed,position=@position,upper_id=@upper_id,key_goal=@key_goal WHERE id=1`).run(state);
      if (!guard()) throw lost;
      return !more && !state.target && state.published === live && !privatePending(db);
    }).immediate();
  } catch (error) {
    if (error === lost) return false;
    throw error;
  }
}
