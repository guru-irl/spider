// Frozen v9 capture projection. Other writers (including live witnesses) need
// only SQLite, not process-local functions. The short-lived queue is local:
// never send it, or select from it on a read request.
type Capture = { kind: string; table: string; keys: string[]; columns: string[]; watch: string[] };
function capture(kind: string, table: string, keys: string, data: string, watch = ""): Capture {
  const columns = `${keys} ${data}`.trim().split(/\s+/);
  return { kind, table, keys: keys.split(" "), columns, watch: watch ? [...columns, ...watch.split(" ")] : columns };
}
export const USAGE_CAPTURE_V9: readonly Capture[] = [
  capture("call", "calls", "id source_generation", `source_file entry_id ts session_id run_id parent_run_id response_id
    managed_entry_key fingerprint execution_machine copied aggregate selection_undercount actor role agent source_kind provider
    raw_provider model raw_model thinking thinking_level provider_thinking_level latency_ms tool_duration_ms input output
    cache_read cache_write cache_write_1h reasoning total_tokens rate_version`,
  "aic aic_input aic_output aic_cache_read aic_cache_write price_status unpriced_reason tier confidence pi_cost"),
  capture("occurrence", "call_occurrences", "occurrence", `call_id source_generation at request_started_at machine proof
    uncertainty_ms direct_account copied aggregate clock_epoch observed_at observed_mono run_key run_ended_at entry_key payload_hash retained`),
  capture("witness", "live_witnesses", "entry_key", "observed_at clock_epoch observed_mono"),
  capture("conflict", "call_conflicts", "occurrence retained_id retained_generation", ""),
  capture("attempt", "poll_attempts", "attempt_id", `source_sequence state clock_epoch start_mono finish_mono started_at
    finished_at interval_ms uncertainty_ms sampled_at login credits_used entitlement remaining reset_date`),
  capture("reading", "counter_snapshots", "rowid", "ts account_login credits_used entitlement remaining reset_date"),
  capture("session", "sessions", "id", "owner_session_id"),
  capture("run", "runs_meta", "db_path id", "session_id parent_run_id started_at ended_at"),
  capture("coverage", "coverage_edges", "report_run_id included_run_id", "evidence"),
  capture("ancestry", "call_ancestry_edges", "parent child", ""),
  capture("source", "usage_export_health", "id", "machine collected_at complete"),
];

export function captureKeyV9(spec: Capture, row: string): string {
  return `json_array(${spec.keys.map(c => `${row}.${c}`).join(",")})`;
}
export function captureDataV9(spec: Capture, row: string): string {
  return `json_object(${spec.columns.map(c => `'${c}',${row}.${c}`).join(",")})`;
}
const events = ["INSERT", "UPDATE", "DELETE"];
const triggers = USAGE_CAPTURE_V9.flatMap(spec => events.map(event => {
  const before = captureKeyV9(spec, "OLD"), after = captureKeyV9(spec, "NEW");
  const changed = spec.watch.map(c => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
  const queue = `INSERT INTO usage_export_queue(kind,identity,data) SELECT '${spec.kind}',`;
  return `CREATE TRIGGER export_${spec.kind}_${event} AFTER ${event} ON ${spec.table}
    ${event === "UPDATE" ? `WHEN ${changed}` : ""} BEGIN
    ${event === "INSERT" ? "" : `${queue}${before},NULL${event === "UPDATE" ? ` WHERE ${before}<>${after}` : ""};`}
    ${event === "DELETE" ? "" : `${queue}${after},${captureDataV9(spec, "NEW")};`}
  END;`;
})).join("\n");

const invalidationTables = ["import_state", "incomplete_reports", "pending_reports", "coverage_edges", "ledger_metadata"];
const invalidate = invalidationTables.flatMap(table =>
  events.map(event => {
    const row = event === "DELETE" ? "OLD" : "NEW";
    const guard = table === "ledger_metadata" ? `WHEN ${row}.key='backfill-state'${event === "DELETE" ? "" : ` AND ${row}.value<>'complete'`}` : "";
    return `CREATE TRIGGER export_health_${table}_${event} AFTER ${event} ON ${table} ${guard} BEGIN
      UPDATE usage_export_health SET complete=0 WHERE complete=1;
    END;`;
  })).join("\n");

export const USAGE_EXPORT_TRIGGER_NAMES: readonly string[] = [
  ...USAGE_CAPTURE_V9.flatMap(spec => events.map(event => `export_${spec.kind}_${event}`)),
  ...invalidationTables.flatMap(table => events.map(event => `export_health_${table}_${event}`)),
  "export_incomplete_call", "export_machine",
];
export const USAGE_EXPORT_TRIGGERS_V9: string = `
CREATE TRIGGER export_incomplete_call AFTER UPDATE OF selection_undercount ON calls
WHEN NEW.selection_undercount=1 AND OLD.selection_undercount=0 BEGIN
  UPDATE usage_export_health SET complete=0 WHERE complete=1;
END;
CREATE TRIGGER export_machine AFTER UPDATE OF machine ON usage_source BEGIN
  UPDATE usage_export_health SET machine=NEW.machine,complete=0;
END;
${triggers}
${invalidate}
`;

export const USAGE_SCHEMA_V9: string = `
CREATE TABLE usage_export_health(id INTEGER PRIMARY KEY CHECK(id=1),machine TEXT,collected_at INTEGER,complete INTEGER NOT NULL);
INSERT INTO usage_export_health SELECT id,machine,NULL,0 FROM usage_source;
CREATE TABLE usage_export_state(
  id INTEGER PRIMARY KEY CHECK(id=1), collector TEXT NOT NULL, generation TEXT NOT NULL,
  seed INTEGER NOT NULL DEFAULT 0, cursor INTEGER, upper_id INTEGER, goal INTEGER, through INTEGER, floor INTEGER NOT NULL DEFAULT 0,
  pruned INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 0
);
INSERT INTO usage_export_state(id,collector,generation) SELECT id,collector,generation FROM usage_source;
CREATE TABLE usage_export_queue(seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,identity TEXT NOT NULL,data TEXT);
CREATE TABLE usage_export_invalid(kind TEXT NOT NULL,identity TEXT NOT NULL,PRIMARY KEY(kind,identity)) WITHOUT ROWID;
CREATE INDEX export_pending ON usage_export_queue(kind,identity);
CREATE TABLE usage_export_versions(
  generation TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, fact TEXT,
  PRIMARY KEY(generation,revision)
);
CREATE INDEX export_snapshot ON usage_export_versions(generation,kind,key,revision);
CREATE TABLE usage_export_cuts(revision INTEGER PRIMARY KEY);
`;
