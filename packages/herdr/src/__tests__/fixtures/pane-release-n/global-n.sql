PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE projects (
  project_key     TEXT PRIMARY KEY,
  real_path       TEXT NOT NULL,
  git_common_dir  TEXT,
  repo_key        TEXT,
  db_path         TEXT NOT NULL,
  name            TEXT,
  created_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  session_count   INTEGER NOT NULL DEFAULT 0,
  memory_count    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE global_memory (
  id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL, content TEXT NOT NULL, link TEXT,
  scope TEXT NOT NULL DEFAULT 'global',
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'user',
  confidence REAL, created_at INTEGER NOT NULL, updated_at INTEGER,
  justification TEXT, evidence TEXT
, machine_id TEXT);
CREATE TABLE upstream_refs (
  package TEXT PRIMARY KEY,
  upstream_repo TEXT NOT NULL, upstream_ref TEXT,
  last_reviewed_commit TEXT, last_checked_at INTEGER, notes TEXT
);
CREATE TABLE message_mirror (
  id INTEGER PRIMARY KEY, from_session TEXT, to_session TEXT,
  kind TEXT, body TEXT, created_at INTEGER NOT NULL,
  delivered_at INTEGER, read_at INTEGER
);
CREATE TABLE insights (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL,
  a TEXT, b TEXT, weight REAL, payload TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE model_stats (
  id INTEGER PRIMARY KEY, model TEXT NOT NULL, ms INTEGER, ok INTEGER, tokens INTEGER, ts INTEGER NOT NULL
);
CREATE TABLE run_routes (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  db_path TEXT NOT NULL
);
CREATE TABLE session_bindings (
  session_id TEXT PRIMARY KEY,
  worktree_root TEXT NOT NULL,
  bound_at INTEGER NOT NULL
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
CREATE TABLE session_homes (
  session_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch > 0), move_id TEXT, updated_at INTEGER NOT NULL,
  state TEXT, destination TEXT
);
CREATE TABLE roam_repo_maps (
  repo_key TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, origin_fingerprint TEXT,
  root_fingerprint TEXT, worktree_command_json TEXT
);
CREATE TABLE roam_workspace_maps (
  repo_key TEXT NOT NULL, workspace_id TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
  snapshot_json TEXT, PRIMARY KEY(repo_key, workspace_id)
);
CREATE TABLE roam_locations (
  session_id TEXT PRIMARY KEY, stores_json TEXT NOT NULL, home_json TEXT, file TEXT, cwd TEXT
);
CREATE TABLE roam_home_actions (
  move_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, expected_epoch INTEGER NOT NULL,
  args_digest TEXT NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0, committed_home_json TEXT
);
CREATE TABLE roam_store_links (
      store_key TEXT PRIMARY KEY NOT NULL,
      file TEXT NOT NULL UNIQUE,
      storage TEXT NOT NULL CHECK (storage IN ('native', 'private')),
      machine_id TEXT NOT NULL, stream_id TEXT NOT NULL,
      dev TEXT NOT NULL, ino TEXT NOT NULL, UNIQUE (dev, ino)
    );
CREATE TABLE roam_folder_associations (
      path TEXT PRIMARY KEY NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL, git_common_dir TEXT,
      worktree_key TEXT NOT NULL REFERENCES roam_store_links(store_key),
      repo_key TEXT NOT NULL REFERENCES roam_store_links(store_key)
    );
INSERT INTO "roam_meta" ("id", "machine_id", "stream_id", "store_key", "hlc_ms", "hlc_count", "capture_enabled", "importing", "roamable", "problem") VALUES (1.0, 'fixture-machine', '00000000-0000-4000-8000-000000000001', NULL, 0.0, 0.0, 0.0, 0.0, 1.0, NULL);
INSERT INTO "session_homes" ("session_id", "machine_id", "epoch", "move_id", "updated_at", "state", "destination") VALUES ('fixture-owner', 'fixture-machine', 17.0, NULL, 1300.0, NULL, NULL);
CREATE INDEX idx_roam_folder_common ON roam_folder_associations(git_common_dir);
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
CREATE TRIGGER roam_global_memory_uuid_fixed BEFORE UPDATE ON global_memory
WHEN OLD.uuid IS NOT NULL AND OLD.uuid != '' AND NEW.uuid IS NOT OLD.uuid
BEGIN
	SELECT RAISE(ABORT, 'roaming UUID cannot change');
END;
CREATE TRIGGER roam_global_memory_capture_ai AFTER INSERT ON global_memory
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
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
	SELECT lower(hex(randomblob(16))), 'global_memory', NEW.uuid, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NULL,
		NULL, 14,
		json_object('uuid', NEW.uuid, 'category', NEW.category, 'content', NEW.content,
			'link', NEW.link, 'scope', NEW.scope, 'status', NEW.status,
			'source', NEW.source, 'confidence', NEW.confidence, 'created_at', NEW.created_at,
			'updated_at', NEW.updated_at, 'justification', NEW.justification, 'evidence', NEW.evidence,
			'machine_id', NEW.machine_id)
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
CREATE TRIGGER roam_global_memory_capture_au AFTER UPDATE ON global_memory
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND json_object('uuid', OLD.uuid, 'category', OLD.category, 'content', OLD.content,
			'link', OLD.link, 'scope', OLD.scope, 'status', OLD.status,
			'source', OLD.source, 'confidence', OLD.confidence, 'created_at', OLD.created_at,
			'updated_at', OLD.updated_at, 'justification', OLD.justification, 'evidence', OLD.evidence,
			'machine_id', OLD.machine_id) IS NOT json_object('uuid', NEW.uuid, 'category', NEW.category, 'content', NEW.content,
			'link', NEW.link, 'scope', NEW.scope, 'status', NEW.status,
			'source', NEW.source, 'confidence', NEW.confidence, 'created_at', NEW.created_at,
			'updated_at', NEW.updated_at, 'justification', NEW.justification, 'evidence', NEW.evidence,
			'machine_id', NEW.machine_id)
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
	SELECT lower(hex(randomblob(16))), 'global_memory', NEW.uuid, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NULL,
		NULL, 14,
		json_object('uuid', NEW.uuid, 'category', NEW.category, 'content', NEW.content,
			'link', NEW.link, 'scope', NEW.scope, 'status', NEW.status,
			'source', NEW.source, 'confidence', NEW.confidence, 'created_at', NEW.created_at,
			'updated_at', NEW.updated_at, 'justification', NEW.justification, 'evidence', NEW.evidence,
			'machine_id', NEW.machine_id)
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
CREATE TRIGGER roam_global_memory_capture_ad AFTER DELETE ON global_memory
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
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
	SELECT lower(hex(randomblob(16))), 'global_memory', OLD.uuid, 'delete', hlc_ms, hlc_count,
		machine_id, stream_id, NULL,
		NULL, 14,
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
CREATE TRIGGER roam_session_homes_capture_ai AFTER INSERT ON session_homes
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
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
	SELECT lower(hex(randomblob(16))), 'session_homes', NEW.session_id, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NULL,
		NULL, 14,
		json_object('session_id', NEW.session_id, 'machine_id', NEW.machine_id, 'epoch', NEW.epoch,
			'move_id', NEW.move_id, 'updated_at', NEW.updated_at, 'state', NEW.state,
			'destination', NEW.destination)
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
CREATE TRIGGER roam_session_homes_identity_bu BEFORE UPDATE ON session_homes
BEGIN
	SELECT RAISE(ABORT, 'roaming identity cannot change') WHERE NEW.session_id IS NOT OLD.session_id;
END;
CREATE TRIGGER roam_session_homes_capture_au AFTER UPDATE ON session_homes
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
	AND json_object('session_id', OLD.session_id, 'machine_id', OLD.machine_id, 'epoch', OLD.epoch,
			'move_id', OLD.move_id, 'updated_at', OLD.updated_at, 'state', OLD.state,
			'destination', OLD.destination) IS NOT json_object('session_id', NEW.session_id, 'machine_id', NEW.machine_id, 'epoch', NEW.epoch,
			'move_id', NEW.move_id, 'updated_at', NEW.updated_at, 'state', NEW.state,
			'destination', NEW.destination)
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
	SELECT lower(hex(randomblob(16))), 'session_homes', NEW.session_id, 'put', hlc_ms, hlc_count,
		machine_id, stream_id, NULL,
		NULL, 14,
		json_object('session_id', NEW.session_id, 'machine_id', NEW.machine_id, 'epoch', NEW.epoch,
			'move_id', NEW.move_id, 'updated_at', NEW.updated_at, 'state', NEW.state,
			'destination', NEW.destination)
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
CREATE TRIGGER roam_session_homes_capture_ad AFTER DELETE ON session_homes
WHEN (SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)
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
	SELECT lower(hex(randomblob(16))), 'session_homes', OLD.session_id, 'delete', hlc_ms, hlc_count,
		machine_id, stream_id, NULL,
		NULL, 14,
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
PRAGMA user_version=14;
COMMIT;
