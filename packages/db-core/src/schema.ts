// Canonical three-tier schema — column/table names are canonical (plans/README.md).
// This v13 base includes repo skill review, global run routes, and worktree child columns.
// WORKTREE_SCHEMA is the historical input. New worktrees use WORKTREE_SCHEMA_V15.
// Do not rename. `vectors` (vec0) is created at runtime by Db.loadVec(), not here.

import { sessionRowKeyColumn } from "./session-row-keys";

export const GLOBAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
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

CREATE TABLE IF NOT EXISTS global_memory (
  id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL, content TEXT NOT NULL, link TEXT,
  scope TEXT NOT NULL DEFAULT 'global',
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'user',
  confidence REAL, created_at INTEGER NOT NULL, updated_at INTEGER,
  justification TEXT, evidence TEXT
);

CREATE TABLE IF NOT EXISTS upstream_refs (
  package TEXT PRIMARY KEY,
  upstream_repo TEXT NOT NULL, upstream_ref TEXT,
  last_reviewed_commit TEXT, last_checked_at INTEGER, notes TEXT
);

CREATE TABLE IF NOT EXISTS message_mirror (
  id INTEGER PRIMARY KEY, from_session TEXT, to_session TEXT,
  kind TEXT, body TEXT, created_at INTEGER NOT NULL,
  delivered_at INTEGER, read_at INTEGER
);

CREATE TABLE IF NOT EXISTS insights (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL,
  a TEXT, b TEXT, weight REAL, payload TEXT, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS model_stats (
  id INTEGER PRIMARY KEY, model TEXT NOT NULL, ms INTEGER, ok INTEGER, tokens INTEGER, ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS run_routes (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  db_path TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_bindings (
  session_id TEXT PRIMARY KEY,
  worktree_root TEXT NOT NULL,
  bound_at INTEGER NOT NULL
);
`;

export const CONVERSATIONS_SCHEMA: string = `
-- One row. The counter orders all conversation changes in this database.
CREATE TABLE IF NOT EXISTS conversation_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_seq INTEGER NOT NULL,
  generation TEXT NOT NULL           -- random; a full re-index would change it
);

CREATE TABLE IF NOT EXISTS conversation_sessions (
  session_id TEXT PRIMARY KEY,       -- pi's session ID, from the file's first line
  rev INTEGER NOT NULL,              -- counter value of the row's latest change
  started_at TEXT NOT NULL,          -- first line's timestamp
  name TEXT,                         -- latest session_info name
  first_words TEXT                   -- first 60 characters of the first user message
);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id INTEGER PRIMARY KEY,            -- local row ID, used by the full-text index
  seq INTEGER NOT NULL UNIQUE,       -- counter value, assigned on the hub
  row_key TEXT NOT NULL UNIQUE,      -- <entry_at>:<entry_id>:<part>
  session_id TEXT NOT NULL,
  entry_at TEXT NOT NULL,            -- entry timestamp, ISO 8601 UTC
  entry_id TEXT NOT NULL,
  part INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'assistant', 'tool', 'message')),
  label TEXT,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS conversation_messages_by_session
  ON conversation_messages (session_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS conversation_fts USING fts5(
  text, content = 'conversation_messages', content_rowid = 'id',
  tokenize = 'porter unicode61'
);

-- Local reading positions. Paths and byte offsets belong to this machine.
CREATE TABLE IF NOT EXISTS conversation_progress (
  session_id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  header_sha256 TEXT NOT NULL,
  read_bytes INTEGER NOT NULL,       -- always the end of a complete line
  tail_sha256 TEXT NOT NULL,         -- SHA-256 of up to 4,096 bytes before read_bytes
  indexed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_lease (
  name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL
);
INSERT INTO conversation_meta (id, next_seq, generation)
SELECT 1, 1 + max(
  coalesce((SELECT max(seq) FROM conversation_messages), 0),
  coalesce((SELECT max(rev) FROM conversation_sessions), 0)
), lower(hex(randomblob(16)))
WHERE NOT EXISTS (SELECT 1 FROM conversation_meta WHERE id = 1);
`;

export const REPO_SCHEMA: string = `
CREATE TABLE IF NOT EXISTS memory (
  id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL, link TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'user',
  confidence REAL, session_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER,
  justification TEXT, evidence TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(uuid UNINDEXED, category, content, link);

CREATE TABLE IF NOT EXISTS vector_map (
  rowid INTEGER PRIMARY KEY, owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL,
  embedding BLOB   -- raw little-endian float32[dim]; brute-force cosine + reembed source
);
CREATE TABLE IF NOT EXISTS embed_queue (
  id INTEGER PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
  text TEXT NOT NULL, enqueued_at INTEGER NOT NULL, tries INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS skills (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  tier TEXT NOT NULL DEFAULT 'project',
  category TEXT, path TEXT,
  state TEXT NOT NULL DEFAULT 'active',
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'user',
  pinned INTEGER NOT NULL DEFAULT 0, protected INTEGER NOT NULL DEFAULT 0,
  use_count INTEGER NOT NULL DEFAULT 0, view_count INTEGER NOT NULL DEFAULT 0, patch_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER, last_viewed_at INTEGER, last_patched_at INTEGER,
  candidate_body TEXT,
  related TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER,
  review_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_skills_state ON skills(state, status);
CREATE TABLE IF NOT EXISTS skill_review_queue (
  name TEXT PRIMARY KEY,
  category TEXT, body TEXT NOT NULL, origin TEXT NOT NULL,
  related TEXT, created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT
);
CREATE TABLE IF NOT EXISTS skill_review_results (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, verdict TEXT NOT NULL,
  reason TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_review_lock (
  id INTEGER PRIMARY KEY CHECK (id=1), token TEXT NOT NULL, lease_until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS curator_state (
  scope TEXT PRIMARY KEY,
  last_run_at INTEGER, paused INTEGER NOT NULL DEFAULT 0
);
${CONVERSATIONS_SCHEMA}`;

// Worktree rows. Roaming capture is installed separately at activation.
export const DECISIONS_SCHEMA: string = `
CREATE TABLE IF NOT EXISTS decisions (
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
  ${sessionRowKeyColumn("decisions")},
  PRIMARY KEY (session_id, number)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_decisions_session_answer_seq
  ON decisions (session_id, answer_seq) WHERE answer_seq IS NOT NULL;

CREATE TABLE IF NOT EXISTS status_reports (
  session_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ${sessionRowKeyColumn("status_reports")},
  PRIMARY KEY (session_id, version)
);

CREATE TABLE IF NOT EXISTS status_pull_requests (
  session_id TEXT NOT NULL,
  key TEXT NOT NULL,
  url TEXT NOT NULL,
  generation TEXT NOT NULL,
  title TEXT,
  state TEXT CHECK (state IN ('open', 'draft')),
  last_attempt INTEGER,
  rate_limited INTEGER NOT NULL DEFAULT 0 CHECK (rate_limited IN (0, 1)),
  ${sessionRowKeyColumn("status_pull_requests")},
  PRIMARY KEY (session_id, key)
);
`;

const WORKTREE_CONTENT = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  parent_session_id TEXT,
  name TEXT,
  reason TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER,
  summary TEXT, imported_from TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(id UNINDEXED, name, summary, content);

CREATE TABLE IF NOT EXISTS content (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, path TEXT, hash TEXT,
  heading TEXT, chunk TEXT NOT NULL, is_code INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(source, heading, chunk);
`;

const V14_TODOS = `
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER
);
CREATE VIRTUAL TABLE IF NOT EXISTS todos_fts USING fts5(text, content=todos, content_rowid=id);
`;

const WORKTREE_ACTIVITY = `
CREATE TABLE IF NOT EXISTS runs (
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
);
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY, run_id TEXT, session_id TEXT NOT NULL,
  ts INTEGER NOT NULL, type TEXT NOT NULL,
  tool TEXT, summary TEXT, payload TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, ts INTEGER NOT NULL,
  phase TEXT NOT NULL,
  tool TEXT NOT NULL, description TEXT, added INTEGER, removed INTEGER,
  flagged TEXT, payload TEXT
);

CREATE TABLE IF NOT EXISTS vector_map (
  rowid INTEGER PRIMARY KEY, owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL,
  embedding BLOB   -- raw little-endian float32[dim]; brute-force cosine + reembed source
);
CREATE TABLE IF NOT EXISTS embed_queue (
  id INTEGER PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
  text TEXT NOT NULL, enqueued_at INTEGER NOT NULL, tries INTEGER DEFAULT 0
);

${DECISIONS_SCHEMA}`;

// Keep the historical byte sequence and creation order for v14 readers and fixtures.
export const WORKTREE_SCHEMA: string = WORKTREE_CONTENT + V14_TODOS + WORKTREE_ACTIVITY;
export const WORKTREE_SCHEMA_V15: string = WORKTREE_CONTENT + WORKTREE_ACTIVITY;
