PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  parent_session_id TEXT,
  name TEXT,
  reason TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER,
  summary TEXT, imported_from TEXT
, origin_machine TEXT NOT NULL DEFAULT '');
CREATE VIRTUAL TABLE sessions_fts USING fts5(id UNINDEXED, name, summary, content);
CREATE TABLE content (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, path TEXT, hash TEXT,
  heading TEXT, chunk TEXT NOT NULL, is_code INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE content_fts USING fts5(source, heading, chunk);
CREATE TABLE todos (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER
, uuid TEXT);
CREATE VIRTUAL TABLE todos_fts USING fts5(text, content=todos, content_rowid=id);
CREATE TABLE runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_run_id TEXT,
  agent TEXT NOT NULL, role TEXT, name TEXT,
  status TEXT NOT NULL,
  phase TEXT, model TEXT, task TEXT, thinking TEXT,
  started_at INTEGER, ended_at INTEGER,
  step_count INTEGER DEFAULT 0, token_count INTEGER DEFAULT 0,
  result TEXT,
  pid INTEGER, host_pid INTEGER,
  child_mode TEXT NOT NULL DEFAULT 'print',
  intercom_session TEXT,
  pid_start_time TEXT
, origin_machine TEXT NOT NULL DEFAULT '');
CREATE TABLE run_events (
  id INTEGER PRIMARY KEY, run_id TEXT, session_id TEXT NOT NULL,
  ts INTEGER NOT NULL, type TEXT NOT NULL,
  tool TEXT, summary TEXT, payload TEXT
, uuid TEXT);
CREATE TABLE events (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, ts INTEGER NOT NULL,
  phase TEXT NOT NULL,
  tool TEXT NOT NULL, description TEXT, added INTEGER, removed INTEGER,
  flagged TEXT, payload TEXT
);
CREATE TABLE vector_map (
  rowid INTEGER PRIMARY KEY, owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL,
  embedding BLOB   -- raw little-endian float32[dim]; brute-force cosine + reembed source
);
CREATE TABLE embed_queue (
  id INTEGER PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
  text TEXT NOT NULL, enqueued_at INTEGER NOT NULL, tries INTEGER DEFAULT 0
);
CREATE TABLE decisions (
  session_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  why TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  recommended_json TEXT,
  multi_select INTEGER NOT NULL DEFAULT 0 CHECK (multi_select IN (0, 1)),
  waiting INTEGER NOT NULL DEFAULT 0 CHECK (waiting IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'withdrawn')),
  revision INTEGER NOT NULL DEFAULT 1,
  seen_revision INTEGER NOT NULL DEFAULT 0,
  answer_json TEXT,
  note TEXT,
  withdraw_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  answer_seq INTEGER,
  answered_at INTEGER,
  delivered_at INTEGER,
  PRIMARY KEY (session_id, number)
);
CREATE TABLE status_reports (
  session_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, version)
);
CREATE TABLE status_pull_requests (
  session_id TEXT NOT NULL,
  key TEXT NOT NULL,
  url TEXT NOT NULL,
  generation TEXT NOT NULL,
  title TEXT,
  state TEXT CHECK (state IN ('open', 'draft')),
  last_attempt INTEGER,
  rate_limited INTEGER NOT NULL DEFAULT 0 CHECK (rate_limited IN (0, 1)),
  PRIMARY KEY (session_id, key)
);
CREATE TABLE roam_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  machine_id TEXT NOT NULL,
  stream_id TEXT NOT NULL UNIQUE,
  store_key TEXT,
  hlc_ms INTEGER NOT NULL DEFAULT 0,
  hlc_count INTEGER NOT NULL DEFAULT 0,
  capture_enabled INTEGER NOT NULL DEFAULT 0,
  importing INTEGER NOT NULL DEFAULT 0,
  roamable INTEGER NOT NULL DEFAULT 1,
  problem TEXT
);
CREATE TABLE roam_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id TEXT NOT NULL UNIQUE,
  entity TEXT NOT NULL,
  row_key TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('put', 'delete')),
  hlc_ms INTEGER NOT NULL,
  hlc_count INTEGER NOT NULL,
  origin_machine TEXT NOT NULL,
  origin_stream TEXT NOT NULL,
  writer_session TEXT,
  writer_epoch INTEGER,
  schema_version INTEGER NOT NULL,
  body_json TEXT,
  wire_json TEXT,
  CHECK ((op = 'delete') = (body_json IS NULL))
);
CREATE TABLE roam_versions (
  entity TEXT NOT NULL,
  row_key TEXT NOT NULL,
  change_id TEXT NOT NULL,
  hlc_ms INTEGER NOT NULL,
  hlc_count INTEGER NOT NULL,
  origin_machine TEXT NOT NULL,
  origin_stream TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  PRIMARY KEY (entity, row_key)
);
CREATE TABLE roam_cursors (
  peer_machine TEXT NOT NULL,
  peer_stream TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (peer_machine, peer_stream)
);
CREATE TABLE roam_receipts (
  peer_machine TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  peer_stream TEXT NOT NULL,
  after_seq INTEGER NOT NULL,
  through_seq INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (peer_machine, batch_id)
);
CREATE TABLE roam_sessions (
  session_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL CHECK(epoch > 0),
  state TEXT NOT NULL CHECK(state IN ('active','frozen','retired')),
  move_id TEXT, freeze_seq INTEGER
);
CREATE TABLE roam_seed_progress (
  session_id TEXT NOT NULL, entity TEXT NOT NULL, last_key TEXT,
  complete INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session_id, entity)
);
INSERT INTO "runs" ("id", "session_id", "parent_run_id", "agent", "role", "name", "status", "phase", "model", "task", "thinking", "started_at", "ended_at", "step_count", "token_count", "result", "pid", "host_pid", "child_mode", "intercom_session", "pid_start_time", "origin_machine") VALUES ('fixture-run-a', 'fixture-owner', NULL, 'fixture-agent', NULL, 'Fixture alpha', 'running', NULL, NULL, NULL, NULL, 1000.0, NULL, 0.0, 0.0, NULL, NULL, NULL, 'rpc', NULL, NULL, 'fixture-machine');
INSERT INTO "roam_meta" ("id", "machine_id", "stream_id", "store_key", "hlc_ms", "hlc_count", "capture_enabled", "importing", "roamable", "problem") VALUES (1.0, 'fixture-machine', '00000000-0000-4000-8000-000000000001', NULL, 0.0, 0.0, 0.0, 0.0, 1.0, NULL);
CREATE UNIQUE INDEX idx_decisions_session_answer_seq
  ON decisions (session_id, answer_seq) WHERE answer_seq IS NOT NULL;
CREATE UNIQUE INDEX idx_todos_uuid ON todos(uuid);
CREATE UNIQUE INDEX idx_run_events_uuid ON run_events(uuid);
CREATE INDEX idx_runs_session_id ON runs(session_id);
CREATE INDEX idx_run_events_session_id ON run_events(session_id);
CREATE UNIQUE INDEX idx_todos_session_seq ON todos(session_id, seq);
CREATE INDEX idx_roam_changes_entity_row_key ON roam_changes(entity, row_key);
CREATE TRIGGER roam_meta_clock_bi BEFORE INSERT ON roam_meta
WHEN (typeof(NEW.hlc_ms) != 'integer' OR NEW.hlc_ms < 0 OR NEW.hlc_ms > 9007199254740991
	OR typeof(NEW.hlc_count) != 'integer' OR NEW.hlc_count < 0 OR NEW.hlc_count > 9007199254740991)
BEGIN
	SELECT RAISE(ABORT, 'roaming clock out of range');
END;
CREATE TRIGGER roam_meta_clock_bu BEFORE UPDATE OF hlc_ms, hlc_count ON roam_meta
WHEN (typeof(NEW.hlc_ms) != 'integer' OR NEW.hlc_ms < 0 OR NEW.hlc_ms > 9007199254740991
	OR typeof(NEW.hlc_count) != 'integer' OR NEW.hlc_count < 0 OR NEW.hlc_count > 9007199254740991)
BEGIN
	SELECT RAISE(ABORT, 'roaming clock out of range');
END;
CREATE TRIGGER roam_sessions_origin_fill AFTER INSERT ON sessions
WHEN NEW.origin_machine IS NULL OR NEW.origin_machine = ''
BEGIN
	UPDATE sessions SET origin_machine = (SELECT machine_id FROM roam_meta WHERE id = 1) WHERE id = NEW.id;
END;
CREATE TRIGGER roam_sessions_frozen_bi BEFORE INSERT ON sessions
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = NEW.id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_sessions_capture_ai AFTER INSERT ON sessions
WHEN NEW.origin_machine IS NOT NULL AND NEW.origin_machine != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'sessions', NEW.id, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.id), 14,
		json_object('id', NEW.id, 'parent_session_id', NEW.parent_session_id, 'name', NEW.name,
			'reason', NEW.reason, 'started_at', NEW.started_at, 'ended_at', NEW.ended_at,
			'summary', NEW.summary, 'origin_machine', NEW.origin_machine)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_sessions_frozen_bu BEFORE UPDATE ON sessions
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT importing FROM roam_meta WHERE id = 1) = 0
		AND ((SELECT state FROM roam_sessions WHERE session_id = OLD.id) IN ('frozen', 'retired')
			OR (SELECT state FROM roam_sessions WHERE session_id = NEW.id) IN ('frozen', 'retired'));
	SELECT RAISE(ABORT, 'roaming identity cannot change') WHERE NEW.id IS NOT OLD.id;
	SELECT RAISE(ABORT, 'roaming origin cannot change') WHERE OLD.origin_machine IS NOT NULL AND OLD.origin_machine != '' AND NEW.origin_machine IS NOT OLD.origin_machine;
END;
CREATE TRIGGER roam_sessions_frozen_bd BEFORE DELETE ON sessions
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = OLD.id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_sessions_capture_au AFTER UPDATE ON sessions
WHEN NEW.origin_machine IS NOT NULL AND NEW.origin_machine != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.id)
	AND json_object('id', OLD.id, 'parent_session_id', OLD.parent_session_id, 'name', OLD.name,
			'reason', OLD.reason, 'started_at', OLD.started_at, 'ended_at', OLD.ended_at,
			'summary', OLD.summary, 'origin_machine', OLD.origin_machine) IS NOT json_object('id', NEW.id, 'parent_session_id', NEW.parent_session_id, 'name', NEW.name,
			'reason', NEW.reason, 'started_at', NEW.started_at, 'ended_at', NEW.ended_at,
			'summary', NEW.summary, 'origin_machine', NEW.origin_machine)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'sessions', NEW.id, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.id), 14,
		json_object('id', NEW.id, 'parent_session_id', NEW.parent_session_id, 'name', NEW.name,
			'reason', NEW.reason, 'started_at', NEW.started_at, 'ended_at', NEW.ended_at,
			'summary', NEW.summary, 'origin_machine', NEW.origin_machine)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_sessions_capture_ad AFTER DELETE ON sessions
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = OLD.id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'sessions', OLD.id, 'delete', hlc_ms, hlc_count,
		machine_id, stream_id, OLD.id,
		(SELECT epoch FROM roam_sessions WHERE session_id = OLD.id), 14,
		NULL
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 1
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_todos_uuid_fill AFTER INSERT ON todos
WHEN NEW.uuid IS NULL OR NEW.uuid = ''
BEGIN
	UPDATE todos SET uuid = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
CREATE TRIGGER roam_todos_uuid_fixed BEFORE UPDATE ON todos
WHEN OLD.uuid IS NOT NULL AND OLD.uuid != '' AND NEW.uuid IS NOT OLD.uuid
BEGIN
	SELECT RAISE(ABORT, 'roaming UUID cannot change');
END;
CREATE TRIGGER roam_todos_frozen_bi BEFORE INSERT ON todos
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = NEW.session_id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_todos_capture_ai AFTER INSERT ON todos
WHEN NEW.uuid IS NOT NULL AND NEW.uuid != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.session_id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'todos', NEW.uuid, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.session_id), 14,
		json_object('uuid', NEW.uuid, 'session_id', NEW.session_id, 'seq', NEW.seq,
			'text', NEW.text, 'done', NEW.done, 'created_at', NEW.created_at,
			'updated_at', NEW.updated_at)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_todos_frozen_bu BEFORE UPDATE ON todos
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT importing FROM roam_meta WHERE id = 1) = 0
		AND ((SELECT state FROM roam_sessions WHERE session_id = OLD.session_id) IN ('frozen', 'retired')
			OR (SELECT state FROM roam_sessions WHERE session_id = NEW.session_id) IN ('frozen', 'retired'));
	SELECT RAISE(ABORT, 'roaming identity cannot change') WHERE NEW.session_id IS NOT OLD.session_id;
END;
CREATE TRIGGER roam_todos_frozen_bd BEFORE DELETE ON todos
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = OLD.session_id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_todos_capture_au AFTER UPDATE ON todos
WHEN NEW.uuid IS NOT NULL AND NEW.uuid != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.session_id)
	AND json_object('uuid', OLD.uuid, 'session_id', OLD.session_id, 'seq', OLD.seq,
			'text', OLD.text, 'done', OLD.done, 'created_at', OLD.created_at,
			'updated_at', OLD.updated_at) IS NOT json_object('uuid', NEW.uuid, 'session_id', NEW.session_id, 'seq', NEW.seq,
			'text', NEW.text, 'done', NEW.done, 'created_at', NEW.created_at,
			'updated_at', NEW.updated_at)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'todos', NEW.uuid, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.session_id), 14,
		json_object('uuid', NEW.uuid, 'session_id', NEW.session_id, 'seq', NEW.seq,
			'text', NEW.text, 'done', NEW.done, 'created_at', NEW.created_at,
			'updated_at', NEW.updated_at)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_todos_capture_ad AFTER DELETE ON todos
WHEN OLD.uuid IS NOT NULL AND OLD.uuid != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = OLD.session_id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'todos', OLD.uuid, 'delete', hlc_ms, hlc_count,
		machine_id, stream_id, OLD.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = OLD.session_id), 14,
		NULL
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 1
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_runs_origin_fill AFTER INSERT ON runs
WHEN NEW.origin_machine IS NULL OR NEW.origin_machine = ''
BEGIN
	UPDATE runs SET origin_machine = (SELECT machine_id FROM roam_meta WHERE id = 1) WHERE id = NEW.id;
END;
CREATE TRIGGER roam_runs_frozen_bi BEFORE INSERT ON runs
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = NEW.session_id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_runs_capture_ai AFTER INSERT ON runs
WHEN NEW.origin_machine IS NOT NULL AND NEW.origin_machine != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.session_id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'runs', NEW.id, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.session_id), 14,
		json_object('id', NEW.id, 'session_id', NEW.session_id, 'parent_run_id', NEW.parent_run_id,
			'agent', NEW.agent, 'role', NEW.role, 'name', NEW.name,
			'status', NEW.status, 'phase', NEW.phase, 'model', NEW.model,
			'task', NEW.task, 'thinking', NEW.thinking, 'started_at', NEW.started_at,
			'ended_at', NEW.ended_at, 'step_count', NEW.step_count, 'token_count', NEW.token_count,
			'result', NEW.result, 'child_mode', NEW.child_mode, 'origin_machine', NEW.origin_machine)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_runs_frozen_bu BEFORE UPDATE ON runs
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT importing FROM roam_meta WHERE id = 1) = 0
		AND ((SELECT state FROM roam_sessions WHERE session_id = OLD.session_id) IN ('frozen', 'retired')
			OR (SELECT state FROM roam_sessions WHERE session_id = NEW.session_id) IN ('frozen', 'retired'));
	SELECT RAISE(ABORT, 'roaming identity cannot change') WHERE NEW.id IS NOT OLD.id;
	SELECT RAISE(ABORT, 'roaming identity cannot change') WHERE NEW.session_id IS NOT OLD.session_id;
	SELECT RAISE(ABORT, 'roaming origin cannot change') WHERE OLD.origin_machine IS NOT NULL AND OLD.origin_machine != '' AND NEW.origin_machine IS NOT OLD.origin_machine;
END;
CREATE TRIGGER roam_runs_frozen_bd BEFORE DELETE ON runs
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = OLD.session_id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_runs_capture_au AFTER UPDATE ON runs
WHEN NEW.origin_machine IS NOT NULL AND NEW.origin_machine != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.session_id)
	AND json_object('id', OLD.id, 'session_id', OLD.session_id, 'parent_run_id', OLD.parent_run_id,
			'agent', OLD.agent, 'role', OLD.role, 'name', OLD.name,
			'status', OLD.status, 'phase', OLD.phase, 'model', OLD.model,
			'task', OLD.task, 'thinking', OLD.thinking, 'started_at', OLD.started_at,
			'ended_at', OLD.ended_at, 'step_count', OLD.step_count, 'token_count', OLD.token_count,
			'result', OLD.result, 'child_mode', OLD.child_mode, 'origin_machine', OLD.origin_machine) IS NOT json_object('id', NEW.id, 'session_id', NEW.session_id, 'parent_run_id', NEW.parent_run_id,
			'agent', NEW.agent, 'role', NEW.role, 'name', NEW.name,
			'status', NEW.status, 'phase', NEW.phase, 'model', NEW.model,
			'task', NEW.task, 'thinking', NEW.thinking, 'started_at', NEW.started_at,
			'ended_at', NEW.ended_at, 'step_count', NEW.step_count, 'token_count', NEW.token_count,
			'result', NEW.result, 'child_mode', NEW.child_mode, 'origin_machine', NEW.origin_machine)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'runs', NEW.id, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.session_id), 14,
		json_object('id', NEW.id, 'session_id', NEW.session_id, 'parent_run_id', NEW.parent_run_id,
			'agent', NEW.agent, 'role', NEW.role, 'name', NEW.name,
			'status', NEW.status, 'phase', NEW.phase, 'model', NEW.model,
			'task', NEW.task, 'thinking', NEW.thinking, 'started_at', NEW.started_at,
			'ended_at', NEW.ended_at, 'step_count', NEW.step_count, 'token_count', NEW.token_count,
			'result', NEW.result, 'child_mode', NEW.child_mode, 'origin_machine', NEW.origin_machine)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_runs_capture_ad AFTER DELETE ON runs
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = OLD.session_id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'runs', OLD.id, 'delete', hlc_ms, hlc_count,
		machine_id, stream_id, OLD.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = OLD.session_id), 14,
		NULL
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 1
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_run_events_uuid_fill AFTER INSERT ON run_events
WHEN NEW.uuid IS NULL OR NEW.uuid = ''
BEGIN
	UPDATE run_events SET uuid = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
CREATE TRIGGER roam_run_events_uuid_fixed BEFORE UPDATE ON run_events
WHEN OLD.uuid IS NOT NULL AND OLD.uuid != '' AND NEW.uuid IS NOT OLD.uuid
BEGIN
	SELECT RAISE(ABORT, 'roaming UUID cannot change');
END;
CREATE TRIGGER roam_run_events_frozen_bi BEFORE INSERT ON run_events
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = NEW.session_id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_run_events_capture_ai AFTER INSERT ON run_events
WHEN NEW.uuid IS NOT NULL AND NEW.uuid != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.session_id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'run_events', NEW.uuid, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.session_id), 14,
		json_object('uuid', NEW.uuid, 'run_id', NEW.run_id, 'session_id', NEW.session_id,
			'ts', NEW.ts, 'type', NEW.type, 'tool', NEW.tool,
			'summary', NEW.summary, 'payload', NEW.payload)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_run_events_frozen_bu BEFORE UPDATE ON run_events
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT importing FROM roam_meta WHERE id = 1) = 0
		AND ((SELECT state FROM roam_sessions WHERE session_id = OLD.session_id) IN ('frozen', 'retired')
			OR (SELECT state FROM roam_sessions WHERE session_id = NEW.session_id) IN ('frozen', 'retired'));
	SELECT RAISE(ABORT, 'roaming identity cannot change') WHERE NEW.session_id IS NOT OLD.session_id;
END;
CREATE TRIGGER roam_run_events_frozen_bd BEFORE DELETE ON run_events
WHEN (SELECT importing FROM roam_meta WHERE id = 1) = 0
BEGIN
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE (SELECT state FROM roam_sessions WHERE session_id = OLD.session_id)
		IN ('frozen', 'retired');
END;
CREATE TRIGGER roam_run_events_capture_au AFTER UPDATE ON run_events
WHEN NEW.uuid IS NOT NULL AND NEW.uuid != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = NEW.session_id)
	AND json_object('uuid', OLD.uuid, 'run_id', OLD.run_id, 'session_id', OLD.session_id,
			'ts', OLD.ts, 'type', OLD.type, 'tool', OLD.tool,
			'summary', OLD.summary, 'payload', OLD.payload) IS NOT json_object('uuid', NEW.uuid, 'run_id', NEW.run_id, 'session_id', NEW.session_id,
			'ts', NEW.ts, 'type', NEW.type, 'tool', NEW.tool,
			'summary', NEW.summary, 'payload', NEW.payload)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'run_events', NEW.uuid, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NEW.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = NEW.session_id), 14,
		json_object('uuid', NEW.uuid, 'run_id', NEW.run_id, 'session_id', NEW.session_id,
			'ts', NEW.ts, 'type', NEW.type, 'tool', NEW.tool,
			'summary', NEW.summary, 'payload', NEW.payload)
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 0
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE TRIGGER roam_run_events_capture_ad AFTER DELETE ON run_events
WHEN OLD.uuid IS NOT NULL AND OLD.uuid != ''
	AND (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = OLD.session_id)
BEGIN
	UPDATE roam_meta SET (hlc_ms, hlc_count) = (
		WITH sample(ms) AS (
			SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
		)
		SELECT max(roam_meta.hlc_ms, sample.ms),
			CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
		FROM sample
	) WHERE id = 1;
	INSERT INTO roam_changes (
		change_id, entity, row_key, op, hlc_ms, hlc_count,
		origin_machine, origin_stream, writer_session, writer_epoch,
		schema_version, body_json
	)
	SELECT lower(hex(randomblob(16))), 'run_events', OLD.uuid, 'delete', hlc_ms, hlc_count,
		machine_id, stream_id, OLD.session_id,
		(SELECT epoch FROM roam_sessions WHERE session_id = OLD.session_id), 14,
		NULL
	FROM roam_meta WHERE id = 1;
	INSERT INTO roam_versions
	SELECT entity, row_key, change_id, hlc_ms, hlc_count,
		origin_machine, origin_stream, 1
	FROM roam_changes WHERE seq = last_insert_rowid()
	ON CONFLICT(entity, row_key) DO UPDATE SET
		change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
		hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
		origin_stream = excluded.origin_stream, deleted = excluded.deleted;
END;
CREATE INDEX idx_run_events_run_id ON run_events(run_id, id);
CREATE INDEX idx_vector_map_owner ON vector_map(owner_kind, owner_id);
CREATE INDEX idx_embed_queue_owner ON embed_queue(owner_kind, owner_id);
PRAGMA user_version=14;
COMMIT;
