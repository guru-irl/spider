import type { Db } from "@spider/db-core";
import { captureDataV9, captureKeyV9, USAGE_CAPTURE_V9, USAGE_EXPORT_TRIGGER_NAMES, USAGE_EXPORT_TRIGGERS_V9 } from "./schema-v9.js";
import { normalizeUsage, type CaptureRow, type UsageStream } from "./usage-normalize.js";

type State = UsageStream & {
  seed: number; cursor: number | null; upper_id: number | null; goal: number | null;
  through: number | null; floor: number; pruned: number; revision: number; enabled: number;
};
type Collection = { at: number; complete: boolean; enabled?: boolean };
const lost = Symbol("export lease lost");

// Advance the floor at published transaction boundaries only. A key's last
// revision at the new floor remains its baseline, including a deletion. Walk
// newly expired revisions, not all source keys, even for a very old ledger.
function prune(db: Db, state: State, limit: number, retention: number): boolean {
  if (state.through === null) return false;
  const cut = db.prepare("SELECT max(revision) FROM usage_export_cuts WHERE revision<=?").pluck().get(state.through - retention) as number | null;
  if (cut === null || cut <= state.pruned) return false;
  state.floor = Math.max(state.floor, cut);
  const stop = Math.min(cut, state.pruned + limit);
  db.prepare(`DELETE FROM usage_export_versions WHERE generation=@generation AND revision IN (
    SELECT (SELECT max(p.revision) FROM usage_export_versions p WHERE p.generation=v.generation
      AND p.kind=v.kind AND p.key=v.key AND p.revision<v.revision)
    FROM usage_export_versions v WHERE v.generation=@generation AND v.revision>@start AND v.revision<=@stop
  )`).run({ generation: state.generation, start: state.pruned, stop });
  db.prepare("DELETE FROM usage_export_cuts WHERE revision<?").run(stop);
  state.pruned = stop;
  return stop < cut;
}

/** One fenced batch. Return true when caught up. A caller that loses the
 * lease rolls back its entire pass, including queue consumption and pruning. */
export function maintainUsageExport(db: Db, limit: number, guard: () => boolean = () => true,
  collection?: Collection, retention = 100000): boolean {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000 || !Number.isSafeInteger(retention) || retention < 0)
    throw new Error("Invalid usage export batch");
  try {
    return db.raw.transaction(() => {
      if (!guard()) return false;
      const state = db.prepare(`SELECT e.* FROM usage_export_state e JOIN usage_source s USING(id,collector,generation)`).get() as State | undefined;
      if (!state) return false;
      if (collection?.enabled === false) {
        if (state.enabled) {
          for (const name of USAGE_EXPORT_TRIGGER_NAMES) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
          db.exec(`DELETE FROM usage_export_queue; DELETE FROM usage_export_versions; DELETE FROM usage_export_cuts;
            DELETE FROM usage_export_invalid;
            UPDATE usage_export_state SET seed=0,cursor=NULL,upper_id=NULL,goal=NULL,through=NULL,floor=0,pruned=0,enabled=0;
            UPDATE usage_export_health SET complete=0;`);
          if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_projection_state'").get()) {
            db.exec(`UPDATE usage_projection_state SET revision=0,scope=NULL,published=NULL,target=NULL,cursors='[]',
              seed=0,position=NULL,upper_id=NULL,key_goal=NULL,gc_source='',gc_generation='',gc_more=0;
              DELETE FROM usage_projection_identity; DELETE FROM usage_projection_keys; DELETE FROM usage_projection_fact;
              DELETE FROM usage_projection_edge; DELETE FROM usage_projection_dirty; DELETE FROM usage_projection_midpoint;
              DELETE FROM usage_projection_ranges; DELETE FROM usage_projection_output;`);
          }
        }
        if (!guard()) throw lost;
        return true;
      }
      if (!state.enabled) {
        db.exec(USAGE_EXPORT_TRIGGERS_V9);
        db.exec("UPDATE usage_export_health SET machine=(SELECT machine FROM usage_source WHERE id=1),complete=0 WHERE id=1");
        state.enabled = 1;
      }
      if (collection) {
        db.prepare(`UPDATE usage_export_health SET collected_at=?,complete=(?
          AND EXISTS (SELECT 1 FROM ledger_metadata WHERE key='backfill-state' AND value='complete')
          AND NOT EXISTS (SELECT 1 FROM import_state WHERE offset<size OR parse_errors>0 OR source_error_code IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM runs_meta r INDEXED BY runs_meta_nonterminal WHERE r.ended_at IS NULL
            AND EXISTS (SELECT 1 FROM calls c WHERE c.run_id=r.id AND c.is_report=0))
          AND NOT EXISTS (SELECT 1 FROM pending_reports) AND NOT EXISTS (SELECT 1 FROM incomplete_reports)
          AND NOT EXISTS (SELECT 1 FROM usage_export_invalid))`)
          .run(collection.at, Number(collection.complete));
      }
      const insert = db.prepare("INSERT INTO usage_export_versions(generation,revision,kind,key,fact) VALUES (?,?,?,?,?)");
      let revision = state.revision;
      function append(row: CaptureRow) {
        let change;
        try {
          change = normalizeUsage(row, state!, ++revision);
          db.prepare("DELETE FROM usage_export_invalid WHERE kind=? AND identity=?").run(row.kind, row.identity);
        } catch (error) {
          // Only a contract validation failure is an invalid row. SQL and
          // programming errors still abort the transaction.
          if (!(error instanceof Error) || error.message !== "Invalid local usage evidence") throw error;
          change = normalizeUsage({ ...row, data: null }, state!, revision);
          db.prepare("INSERT OR IGNORE INTO usage_export_invalid VALUES (?,?)").run(row.kind, row.identity);
          db.prepare("UPDATE usage_export_health SET complete=0 WHERE complete=1").run();
        }
        insert.run(state!.generation, revision, change.kind, change.key, change.fact === null ? null : JSON.stringify(change.fact));
      }
      const pending = db.prepare("SELECT 1 FROM usage_export_queue WHERE kind=? AND identity=? LIMIT 1");
      let remaining = limit;
      while (remaining && state.seed < USAGE_CAPTURE_V9.length) {
        const spec = USAGE_CAPTURE_V9[state.seed]!;
        state.upper_id ??= db.prepare(`SELECT max(rowid) FROM ${spec.table}`).pluck().get() as number | null;
        // Rowid is only the local scan position. All touched identities have
        // a captured version, even if their row moved behind the scan cursor.
        const rows = db.prepare(`SELECT r.rowid AS position,'${spec.kind}' AS kind,
          ${captureKeyV9(spec, "r")} AS identity,${captureDataV9(spec, "r")} AS data
          FROM ${spec.table} r WHERE r.rowid>? AND r.rowid<=? ORDER BY r.rowid LIMIT ?`)
          .all(state.cursor ?? Number.MIN_SAFE_INTEGER, state.upper_id, remaining) as (CaptureRow & { position: number })[];
        for (const row of rows) {
          if (!pending.get(row.kind, row.identity)) append(row);
          state.cursor = row.position;
        }
        if (rows.length < remaining || state.cursor === state.upper_id) {
          state.seed++; state.cursor = state.upper_id = null;
        }
        remaining -= rows.length;
      }
      if (state.seed === USAGE_CAPTURE_V9.length) {
        // An arbitrary queue page can split a billing transaction. Pin a
        // committed tail under the writer lock and publish only at that tail.
        state.goal ??= db.prepare("SELECT coalesce(max(seq),0) FROM usage_export_queue").pluck().get() as number;
        const rows = db.prepare("SELECT seq,kind,identity,data FROM usage_export_queue WHERE seq<=? ORDER BY seq LIMIT ?")
          .all(state.goal, remaining) as (CaptureRow & { seq: number })[];
        for (const row of rows) append(row);
        const last = rows.at(-1)?.seq ?? 0;
        if (last) db.prepare("DELETE FROM usage_export_queue WHERE seq<=?").run(last);
        if (last === state.goal) {
          if (state.through === null) state.floor = revision;
          state.goal = null; state.through = revision;
          db.prepare("INSERT OR IGNORE INTO usage_export_cuts VALUES (?)").run(revision);
        }
      }
      const more = prune(db, state, limit, retention);
      db.prepare(`UPDATE usage_export_state SET seed=@seed,cursor=@cursor,upper_id=@upper_id,goal=@goal,
        through=@through,floor=@floor,pruned=@pruned,revision=@revision,enabled=@enabled WHERE id=1`).run({ ...state, revision });
      if (!guard()) throw lost;
      return !more && state.through !== null && !db.prepare("SELECT 1 FROM usage_export_queue LIMIT 1").get();
    }).immediate();
  } catch (failure) {
    if (failure === lost) return false;
    throw failure;
  }
}
