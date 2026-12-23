// The writer replaces rows component by component at revision + 1. One
// watermark publishes all relations together. Older rows are collected lazily.
const columns = {
  calls: `id ts source_file entry_id source_generation project repo session_id run_id actor role agent run_name phase parent_run_id
    aux_purpose provider model raw_provider raw_model requested_model thinking api source_kind input output cache_read cache_write
    cache_write_1h reasoning total_tokens aic aic_input aic_cache_read aic_cache_write aic_output price_status unpriced_reason rate_version
    tier confidence pi_cost latency_ms aggregate counted origin_key response_id copied fingerprint is_report selection_shadowed
    selection_undercount thinking_level provider_thinking_level tool_call_id tool_duration_ms execution_machine managed_entry_key
    possible_overlap possible_undercount source`,
  sessions: `id owner_session_id name name_source project first_activity last_activity name_order source`,
  runs_meta: `id db_path project repo session_id parent_run_id agent role name model thinking phase started_at ended_at status source`,
  counter_snapshots: `ts account_login credits_used entitlement remaining reset_date source account_id`,
  poll_attempts: `attempt_id source_sequence state clock_epoch start_mono finish_mono started_at finished_at interval_ms uncertainty_ms
    failure_code sampled_at login credits_used entitlement remaining reset_date source account_id`,
  account_history: `call_id at kind account reason left_id right_id reset_date account_id source occurrence`,
  links: `call_id source key local_id source_generation session_id run_id parent_run_id copied`,
  coverage: `report_run_id included_run_id`,
  accounts: `account id`,
};
export type Output = keyof typeof columns;
const views = Object.entries(columns).map(([name, fields]) => `CREATE VIEW usage_projected_${name} AS
  SELECT rowid AS rowid,${fields.split(/\s+/).map(c => `json_extract(data,'$.${c}') AS ${c}`).join(',')}
  FROM usage_projection_output WHERE relation='${name}' AND born<=(SELECT revision FROM usage_projection_state)
    AND (dead IS NULL OR dead>(SELECT revision FROM usage_projection_state));`).join('\n');
function index(name: string, relation: Output, fields: string) {
  return `CREATE INDEX usage_projection_${name} ON usage_projection_output(relation,${fields.split(' ').map(c =>
    `json_extract(data,'$.${c}')`).join(',')},born,dead) WHERE relation='${relation}';`;
}

const enabled = "EXISTS(SELECT 1 FROM usage_projection_state WHERE target IS NOT NULL OR published IS NOT NULL)";
function privateUpdate(table: string, kind: string, keys: string, fields: string) {
  const columns = fields.split(" ");
  return `CREATE TRIGGER usage_projection_private_${kind} AFTER UPDATE OF ${columns.join(",")} ON ${table}
    WHEN ${enabled} AND (${columns.map(c => `OLD.${c} IS NOT NEW.${c}`).join(" OR ")}) BEGIN
    INSERT INTO usage_projection_keys VALUES('${kind}',json_array(${keys}),1)
      ON CONFLICT(kind,identity) DO UPDATE SET refresh=1;
  END;`;
}

export const USAGE_PROJECTION_SCHEMA: string = `
CREATE TABLE usage_projection_state (
  id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL DEFAULT 0,
  gc_source TEXT NOT NULL DEFAULT '', gc_generation TEXT NOT NULL DEFAULT '', gc_more INTEGER NOT NULL DEFAULT 0,
  scope TEXT, published TEXT, target TEXT, cursors TEXT NOT NULL DEFAULT '[]',
  seed INTEGER NOT NULL DEFAULT 0, position INTEGER, upper_id INTEGER, key_goal INTEGER
);
INSERT INTO usage_projection_state(id) VALUES(1);

-- The wire keys cannot be reversed. Remember the local primary keys separately
-- so private fields never enter a normalized version or an outgoing page.
CREATE TABLE usage_projection_identity(kind TEXT NOT NULL,key TEXT NOT NULL,identity TEXT NOT NULL,PRIMARY KEY(kind,key)) WITHOUT ROWID;
CREATE TABLE usage_projection_keys(kind TEXT NOT NULL,identity TEXT NOT NULL,refresh INTEGER NOT NULL,UNIQUE(kind,identity));
CREATE TRIGGER usage_projection_key AFTER INSERT ON usage_export_queue
  WHEN NEW.kind IN ('call','run','session') AND NEW.data IS NOT NULL AND ${enabled} BEGIN
  INSERT OR IGNORE INTO usage_projection_keys VALUES(NEW.kind,NEW.identity,0);
END;

${privateUpdate("calls", "call", "NEW.id,NEW.source_generation", "project repo run_name phase aux_purpose requested_model api tool_call_id")}
${privateUpdate("sessions", "session", "NEW.id", "name name_source project first_activity last_activity name_order")}
${privateUpdate("runs_meta", "run", "NEW.db_path,NEW.id", "project repo agent role name model thinking phase status")}

CREATE TABLE usage_projection_fact (
  node TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  revision INTEGER NOT NULL, fact TEXT NOT NULL, at INTEGER
);
CREATE INDEX usage_projection_login_facts ON usage_projection_fact(json_extract(fact,'$.login')) WHERE kind IN ('attempt','reading');
CREATE INDEX usage_projection_source ON usage_projection_fact(source,kind,at,key);
CREATE INDEX usage_projection_purge ON usage_projection_fact(source,node);
CREATE TABLE usage_projection_edge(node TEXT NOT NULL,alias TEXT NOT NULL,PRIMARY KEY(node,alias)) WITHOUT ROWID;
CREATE INDEX usage_projection_neighbors ON usage_projection_edge(alias,node);
CREATE TABLE usage_projection_dirty(node TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
CREATE TABLE usage_projection_midpoint(source TEXT NOT NULL,at INTEGER NOT NULL,node TEXT NOT NULL,PRIMARY KEY(source,at,node)) WITHOUT ROWID;
CREATE INDEX usage_projection_evidence ON usage_projection_midpoint(node);
CREATE TABLE usage_projection_ranges(source TEXT NOT NULL,lo INTEGER NOT NULL,hi INTEGER NOT NULL,cursor TEXT NOT NULL DEFAULT '',
  UNIQUE(source,lo,hi,cursor));

CREATE TABLE usage_projection_output (
  rowid INTEGER PRIMARY KEY,relation TEXT NOT NULL,owner TEXT NOT NULL,born INTEGER NOT NULL,dead INTEGER,data TEXT NOT NULL
);
CREATE INDEX usage_projection_replace ON usage_projection_output(owner) WHERE dead IS NULL;
CREATE INDEX usage_projection_collect ON usage_projection_output(dead) WHERE dead IS NOT NULL;
${index('period','calls','ts id')}
${index('session','calls','session_id ts id')}
${index('run','calls','run_id ts id')}
${index('charge','calls','id')}
${index('owners','sessions','id')}
${index('runs','runs_meta','id')}
${index('readings','counter_snapshots','ts')}
${index('accounts','counter_snapshots','account_login ts')}
${index('attempt','poll_attempts','attempt_id')}
${index('samples','poll_attempts','sampled_at')}
${index('login','poll_attempts','login sampled_at')}
${index('payer','account_history','account at')}
${index('history','account_history','call_id')}
${index('links','links','call_id')}
${index('coverage','coverage','report_run_id included_run_id')}
${index('directory','accounts','id')}
${views}
`;
