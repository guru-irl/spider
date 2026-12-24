import { COMPETING_SIBLING, HISTORY_SCHEMA } from "./history-schema.js";

// Identifies this local stream, not an enrolled machine. Copying a database
// preserves both identifiers; opening it never assigns it to the current host.
export const USAGE_SCHEMA_V8: string = `
CREATE TABLE usage_source (
  id INTEGER PRIMARY KEY CHECK(id=1), collector TEXT NOT NULL,
  generation TEXT NOT NULL, machine TEXT, history_revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO usage_source VALUES (1, lower(hex(randomblob(16))), lower(hex(randomblob(16))), NULL, 0);

CREATE TABLE poll_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL, source_sequence INTEGER UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('legacy','pending','failed','ok')),
  clock_epoch TEXT, start_mono REAL, finish_mono REAL,
  started_at INTEGER, finished_at INTEGER, interval_ms INTEGER, uncertainty_ms INTEGER,
  failure_code TEXT, sampled_at INTEGER, login TEXT, credits_used REAL,
  entitlement REAL, remaining REAL, reset_date TEXT,
  CHECK ((state='legacy') = (source_sequence IS NULL)),
  CHECK ((state IN ('ok','failed')) = (finished_at IS NOT NULL)),
  CHECK ((state='failed') = (failure_code IS NOT NULL)),
  CHECK ((state IN ('ok','legacy')) = (sampled_at IS NOT NULL))
);
-- Equal timestamps can describe distinct readings. No inferred order or cadence.
INSERT INTO poll_attempts(attempt_id,state,sampled_at,login,credits_used,entitlement,remaining,reset_date)
  SELECT lower(hex(randomblob(16))),'legacy',ts,NULLIF(trim(account_login),''),credits_used,entitlement,remaining,reset_date
  FROM counter_snapshots;

CREATE TABLE call_occurrences (
  occurrence TEXT PRIMARY KEY NOT NULL, call_id TEXT NOT NULL, source_generation INTEGER NOT NULL,
  at INTEGER NOT NULL, request_started_at INTEGER, machine TEXT, proof TEXT NOT NULL CHECK(proof IN ('segment','run-origin','unknown')),
  uncertainty_ms INTEGER, direct_account TEXT, copied INTEGER NOT NULL, aggregate INTEGER NOT NULL,
  clock_epoch TEXT, observed_at INTEGER, observed_mono REAL,
  run_key TEXT, run_ended_at INTEGER,
  entry_key TEXT, payload_hash TEXT NOT NULL, retained INTEGER NOT NULL,
  CHECK ((proof='unknown') = (machine IS NULL))
);
CREATE INDEX idx_occurrence_entry ON call_occurrences(entry_key) WHERE entry_key IS NOT NULL;
CREATE INDEX idx_occurrence_call ON call_occurrences(call_id,source_generation);
CREATE TABLE call_conflicts (
  occurrence TEXT NOT NULL, retained_id TEXT NOT NULL, retained_generation INTEGER NOT NULL,
  PRIMARY KEY(occurrence,retained_id,retained_generation)
);
CREATE TABLE live_witnesses (entry_key TEXT PRIMARY KEY NOT NULL, observed_at INTEGER NOT NULL, clock_epoch TEXT, observed_mono REAL);
-- Resolve at read time: a later duplicate must invalidate a formerly unique match.
CREATE VIEW competing_entries AS
SELECT o.occurrence FROM call_occurrences o JOIN call_occurrences d ON d.entry_key=o.entry_key
WHERE d.occurrence<>o.occurrence AND NOT (d.retained=1 AND d.source_generation<o.source_generation
  AND d.call_id=o.call_id AND d.payload_hash=o.payload_hash AND d.machine IS o.machine AND d.proof=o.proof);
CREATE VIEW call_evidence AS
SELECT o.occurrence,o.call_id,o.source_generation,o.at,o.request_started_at,o.uncertainty_ms,o.direct_account,o.copied,o.aggregate,o.retained,
  CASE WHEN w.entry_key IS NULL THEN o.proof ELSE 'live' END AS proof,
  CASE WHEN w.entry_key IS NULL THEN o.machine ELSE s.collector END AS machine
FROM call_occurrences o CROSS JOIN usage_source s
LEFT JOIN live_witnesses w ON o.entry_key=w.entry_key AND o.retained=1 AND o.proof='unknown'
  AND NOT EXISTS (SELECT 1 FROM competing_entries other WHERE other.occurrence=o.occurrence)
  AND EXISTS (SELECT 1 FROM calls c WHERE c.id=o.call_id AND c.source_generation=o.source_generation
    AND NOT ${COMPETING_SIBLING});
${HISTORY_SCHEMA}
`;
