# Conversation search

Pi keeps the full history of every session in its session files, but agents can't search it. `spider search` covers memory, indexed files, session names and summaries, and todos. So an agent can find a decision from two months ago only if someone saved it to memory. This design stores what was said and done in each top-level pi session in the repository's spider database, next to repo memory. It updates the stored copy at every compaction and returns conversation hits from `spider search`. The database becomes the lasting record: a conversation stays searchable after pi deletes its session file, and spider's database backups include it. Roaming copies it to the boxes that host the repository's sessions, so sessions there can search it even while the hub sleeps.

## Goals

- An agent in any session of a repository can find what was said or done in that repository's earlier sessions. Each hit shows the session name, the date and time, who said it, and the words around the match.
- The agent can read the messages before and after a hit.
- The stored copy updates after each compaction and catches up when a session starts. Typing, compaction and quitting never wait for it.
- A repository's conversations are searchable only from that repository.
- Conversations live in the repository's spider database. They outlast pi's session files, and the database backups include them.
- A session running on a roaming box can search its repository's conversations from the box's own copy, even while the hub is offline.

## Non-goals

- Subagent sessions. Their results reach the parent session as completion reports, which are indexed.
- Searching across repositories.
- Reading session files on boxes. Boxes receive copies; only the hub reads session files and stores rows.
- Semantic search with embeddings. This is full-text search only.
- Command output, private reasoning, compaction summaries, branch summaries and images.
- Date filters in the search API.
- A command that deletes stored conversations.
- Changes to `spider import`.

## Decisions

- **What to store:** what was said and done. That means messages, plus one short line for each command or edit. Command output would make the store about three times larger and fill results with logs.
- **Where:** the repository's spider database (`repo.db`), next to repo memory. Every other spider search index is a table in the database that holds its data, and conversations follow the same pattern. A separate index file was considered and rejected because it would sit outside spider's backups and roaming.
- **A record, not a cache:** session files are the source, but stored rows are never removed when a file changes or disappears.
- **Roaming:** roaming copies conversation rows to each box that hosts a session of the repository, through a one-way stream in its sync, ordered by the hub's counter. A box searches its own copy, so search keeps working while the hub sleeps. Rows never enter roaming's change log, so the hub stores each message once and moves don't wait for conversations. Boxes need a release that knows the stream.
- **Credentials:** credential shapes are removed before a row is stored, so the hub's rows, the backups and every box copy are clean from the start.
- **Rejected: the hub answers searches from boxes.** Search on a box would stop whenever the hub sleeps.
- **Rejected: conversation rows as ordinary roaming entities.** Roaming's change log is never pruned, so the hub would store every message twice, and a repository's first move to a box would wait for its whole backlog.
- **Rejected: reusing `spider import`.** It rewrites a whole session on every update, loses per-message dates and has side effects: it stages memories and adds todos.

## What is stored

Each stored item is one row with a kind, a label, the entry's timestamp and its text.

| Session file entry | Row kind | Label | Text |
| --- | --- | --- | --- |
| `message` with role `user` | `user` | | Text blocks joined by newlines. Images are skipped. |
| `message` with role `assistant` | `assistant` | | Text blocks joined by newlines. Thinking blocks are skipped. |
| Each `toolCall` block in an assistant message | `tool` | Tool name | Tool name and JSON arguments, cut to 300 characters. |
| `message` with role `bashExecution` | `tool` | `shell` | `! ` and the command, cut to 300 characters. The output is skipped. |
| `custom_message` shown in the transcript | `message` | `customType` without a leading `spider.` | Text blocks of the content. |

Everything else is skipped:
- `toolResult` and `system` messages;
- `custom_message` entries hidden from the transcript (`display` is false), such as reminders;
- `compaction` and `branch_summary` entries;
- `custom` entries, which hold extension state;
- `usage`, `model_change`, `thinking_level_change`, `context_edit` and `label` entries;
- unknown entry types and roles, so a newer pi doesn't break indexing.

`session_info` entries set the session name and add no row.

Rules:
- Before storing a row, the indexer replaces credential values with `[REDACTED:<kind>]`. It matches known token prefixes, JSON Web Tokens, URL passwords and token usernames, authorization and API key headers, cookies, and credentials in command flags and multiline `.netrc` entries. It redacts PEM and PuTTY private key blocks through their end marker or through the end of the input if the marker is missing.
- A credential word can occur anywhere in an assignment name. Harmless suffixes and token counts stay searchable. The indexer handles escaped quotes, indented YAML values, and quoted strings inside bracketed values. It scans at most 4 KiB of a bracketed value. If it cannot find the closing bracket within that limit, it redacts the rest of the input. Standalone variable references and common type and configuration values stay searchable.
- The indexer redacts tool argument keys and values before JSON encoding. It replaces entire values under credential keys, preserves recognized authorization schemes, and omits embedded binary data.
- When the scan window cuts an input short, the indexer drops the last partial word before redaction. Matching still depends on text boundaries, so a credential joined to a preceding word or split across a line wrap can escape detection.
- An entry with no text after trimming adds no row.
- A row's text is cut to 65,536 characters, after redaction.
- Entries on branches left with `/tree` are stored. They stay in the session file and record what was said.
- An entry's rows are numbered by part: 0 for its text, then 1, 2 and so on for its tool calls in order.
- A row's key is `<entry timestamp>:<entry ID>:<part>`. Entry IDs are 8 hex characters and unique only within one session; the timestamp makes the key unique across sessions. The key has no machine-local part, so it is the same on every machine.
- A forked session file copies the source session's entries with the same IDs and timestamps. Those copies are stored once and belong to the session that was indexed first. Sweeps read the oldest sessions first, so that is the original.

## Where it is stored

- The tables live in `repo.db`, the repository's spider database, which all worktrees of a repository share. Outside Git, spider uses the `repo.db` in the folder's `.spider` directory, as it already does for repo memory.
- The indexer and search reach the database only through db-core. The indexer resolves the project in read-only mode, which never registers projects, binds sessions or migrates, and opens the database with db-core's repository opener. Neither ever builds a store path: on a roaming box, db-core keeps stores in a private folder.
- The tables join repo databases at the current schema version, the way the decisions tables joined worktree databases. When db-core opens a repo database and the tables are missing, it creates them. The version doesn't change, so opening the new build doesn't trigger a backup of every database, and roaming machines keep the same schema version.
- `conversation_sessions` and `conversation_messages` are built for roaming: their keys are portable, and they hold no local paths and no local IDs in their portable columns. The first release keeps them on the hub. A later release, built with roaming's move changes, copies them to boxes (see "Roaming copies"). `conversation_meta`, `conversation_fts`, `conversation_progress` and `conversation_lease` stay local on every machine.
- The tables have no SQL triggers. Roaming treats any trigger it didn't create as drift and would stop syncing repo memory, so the indexer keeps the full-text index current with its own writes.
- Spider's backups include the tables: the copy spider makes of each database before a schema upgrade, and the copy `spider control migrate` makes.
- The stored copy takes about a tenth of the size of the session files. A 380 MB session file produced 39.5 MB of rows and index.

A session belongs to a repository when the `cwd` in its session file's first line is one of the repository's worktree directories. These are its current worktrees plus any worktree path spider's global registry has recorded for it, including removed worktrees. Outside Git, the only directory is the folder itself. Paths are compared whole, after resolving symbolic links when the directory still exists. A sibling path that starts with the same text, such as `/src/app-wt/x` next to `/src/app`, is a different directory. If another repository later reuses a removed worktree's path, that path counts for both repositories.

## Schema

These tables are added to `repo.db`:

```sql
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
```

- One counter per repository database orders every conversation change. Each new message takes the next value as its `seq`, and a session row takes the next value as its `rev` whenever its name or first words change. Rows are never deleted on the hub, so a value is never reused. Roaming copies will use this order as their stream.
- The indexer writes each `conversation_fts` row in the same transaction as its `conversation_messages` row. Messages are never updated or deleted on the hub, so the full-text index needs no delete handling there.
- A message doesn't depend on its session row. A message whose session row is missing shows as untitled.

## Reading a session file

The reader catches a session file up from its `read_bytes`:

1. It checks the first line against `header_sha256`, and the bytes before `read_bytes` against `tail_sha256`. If the file is shorter than `read_bytes` or either hash differs, pi rewrote the file; pi does this, for example, when it upgrades an old session format. The reader then reads the file again from byte 0. Rows already stored keep their place, and rows that are no longer in the file stay stored.
2. It streams the file from `read_bytes` in 4 MiB chunks and handles complete lines only. A partial last line waits for the next read.
3. It skips and counts any line that isn't valid JSON. It also skips and counts any line longer than 64 MiB, without holding that line in memory.
4. After every 500 rows, and at the end, it commits one short transaction, about 40 ms on a recent laptop. The transaction inserts rows with `INSERT OR IGNORE`, takes counter values for the rows it inserts, updates the session row, and moves `read_bytes` and `tail_sha256` forward. It commits only if `read_bytes` still holds the value the read started from. If another process got there first, the transaction rolls back and the reader starts again from the stored position.
5. Between transactions it yields, so that other writers of `repo.db`, such as roaming's move steps, never wait long for the lock.

A cancelled or crashed read loses at most one uncommitted transaction.

## When the store updates

The indexer runs on the hub and on machines that don't roam, and never on a roaming box. Roaming's machine role in db-core tells it which: the indexer runs unless the role is `box`, and any sign of box enrollment counts as `box`. It also doesn't run in subagent child processes (`PI_SUBAGENT_CHILD=1`), while a roaming move holds the session's work, or when `conversations.enabled` is false.

| pi event | Work |
| --- | --- |
| `session_compact` | Catch up this session's file. Pi saves the compaction entry before the event, so the read includes everything up to it. |
| `session_start`, with any reason except `reload` | Five seconds later, sweep the repository. The first sweep after installing builds the store from all existing session files. |
| `session_shutdown` | No indexing. A running catch-up or sweep is cancelled. |

Messages written after a session's last compaction become searchable at its next compaction, or at the next session start in the repository.

Sessions that run on a roaming box:
- While a session is away, its file on the hub doesn't change.
- When it returns, roaming replaces the file as a whole, through a temporary file and a rename. The path, the first line and all earlier bytes stay the same, and the box's entries follow. The hashes match, so the reader continues from `read_bytes` and stores the new entries. It never relies on the file's inode.
- A session created on a box becomes searchable when its file first reaches the hub.

### Sweeping a repository

1. Take the sweep lease: the `conversation_lease` row named `sweep`, held for 60 seconds and renewed after each transaction. If another process holds an unexpired lease, skip the sweep.
2. List the repository's worktree directories: the current worktrees from `git worktree list --porcelain`, plus the paths in spider's global registry for the repository.
3. Find session files with spider's existing session file selection in `packages/context/src/transcript.ts`, which follows pi's session directory settings. Keep the files whose first-line `cwd` is one of those directories. With pi's default layout, spider opens only those directories' session folders. With a custom session directory shared by every project, it lists that directory once and reads only the first line of other projects' files.
4. Catch up each kept file, oldest session first.
5. If the file at a stored path is gone, delete that `conversation_progress` row. The session's rows stay.

If a session ID turns up at a new path with the same first line, the indexer moves its `conversation_progress` row to the new path and continues from `read_bytes`.

### Background thread

- Reading and writing run in a worker thread, the same way spider's usage tracking works (`packages/host/src/usage/runtime.ts`). The main thread only posts requests.
- The worker starts on the first request and exits after 60 seconds without one. It never keeps pi running, and `session_shutdown` terminates it without waiting.
- The worker opens the database for each request and closes it afterwards.
- Repeated requests for the same file are combined.

## Searching

`spider search` gets a new result kind, `conversation`.

- With no `kinds`, a search includes at most three conversation hits, fused with the other kinds as today.
- With `kinds: ["conversation"]`, it returns up to `limit` conversation hits.
- With `session`, conversation hits come from that session only.
- The query uses the same sanitized terms as the other kinds, matched against `conversation_fts` and ranked by BM25.

A hit has these fields:
- **`kind`:** `conversation`.
- **`id`:** `conv:<session ID>:<seq>`.
- **`title`:** `<session name> · <date and time> · <speaker>`.
  - The name is the session's latest name, else its first words, else the first 8 characters of its ID.
  - The time is local, with its UTC offset, for example `2026-10-02 10:27 -07:00`.
  - The speaker is `you`, `agent`, the tool name, or the message label.
- **`snippet`:** FTS5 `snippet()` around the match, up to 32 tokens, with `…` where it cuts.

### Reading around a hit

A new search parameter, `around`, takes a hit ID. The result is the hit and its neighbours in the same session, in order and centred on the hit. `limit` sets the total number of messages: 11 by default, at most 41.

- Each line reads `<date and time> · <speaker>: <text>`, with the text cut to 2,000 characters.
- The hit is marked.
- When `around` is set, `query` is ignored.
- An unknown ID returns "No conversation message <id> in this repository."

### Scope

- A search reads the `repo.db` of the repository resolved for that search. This is the same resolution spider uses for memory: an explicit `cwd`, then the session's binding, then the session's cwd.
- On a box, that is the box's own copy of the repository's database, which is as current as its last sync with the hub. A box session's own recent turns become searchable after the session returns to the hub and the next sync reaches the box.
- Conversation results never come through roaming's catalog, even for `session` searches.
- Search only reads the tables. If the tables don't exist yet, or hold no rows, there are no conversation hits, and a conversations-only search says "No conversations stored for this repository yet."

## Roaming copies

A later release, built together with roaming's move changes, adds these copies. Until then, boxes have empty conversation tables.

- **The stream.** Roaming copies `conversation_sessions` and `conversation_messages` in their own stream, ordered by the hub's counter. It is separate from roaming's ordinary entities, so rows never enter roaming's change log and a move never carries them. A box's cursor is the last counter value it applied. A new box starts at 0, and a changed `generation` makes a box drop its copy and fetch it again. A machine that doesn't offer the stream's capability gets no conversation rows, and its ordinary sync carries on.
- **Which boxes.** Copies need three things: a per-box setting in the hub's roaming configuration, off by default; the box on the hub's private list of lab machines; and the box's own capability and policy.
- **Which repositories.** The hub offers a repository's stream to a box only after a placement of one of its sessions on that box has committed, and never another repository's. The box receives that repository's full history and catches up in the background. Until it has caught up, search on the box says so.
- **One-way.** The hub is the only writer. The stream has no direction from box to hub, and a box accepts batches only from its configured hub. Nothing a box does can remove rows from the hub's record.
- **Applying a batch.** The box checks the whole batch first: its range, its digest and the shape of every row. Then it scans each row with spider's shared secret detector, in memory, before anything reaches disk. A row that matches is dropped, and only its counter value is logged. The surviving rows, their `conversation_fts` entries and the cursor at the batch end commit in one transaction, even if every row was dropped. A malformed batch, a wrong sender, a missing setting, a storage error or low space never moves the cursor.
- **Storage.** A box keeps the rows in its private repository store under roaming's root, with directories `0700` and files `0600`. Every process that writes there sets umask `077`. The box's policy file lists the store.
- **Size.** Conversation data on a box is capped at 1 GiB (2^30 bytes), counted as its bytes on disk, including the write-ahead log and index files. A free-space floor stops writes before the disk runs low. The hub's offer carries the repository's total conversation rows and bytes, so the box checks both before the first batch, for the whole history, and again before every batch. If the history doesn't fit, the box refuses the repository and reports it, and never stores part of it silently. A later batch that doesn't fit waits with the cursor unchanged and is reported, while moves and ordinary sync carry on.
- **Removal.** A box records when the last session of each repository left it. Thirty days later it removes that repository's rows, their index entries and its cursor in one transaction; a new placement starts again from 0. Teardown removes all of them, and its preview lists the affected repositories. Removals on a box are never sent to the hub.
- **Freshness.** The hub syncs each box every two minutes by default, so new messages reach a reachable box within about two minutes plus transfer.
- **Status.** Roaming status shows each box's conversation data size from its last report, marked stale when old.

## Configuration

`conversations.enabled` is a boolean that defaults to true. It sits in a new "Conversations" group of the config schema and applies from the next compaction or session start. It is set globally only: spider's local settings belong to one checkout, not a whole repository, so a local setting couldn't keep a repository's other checkouts from storing its conversations.

When it's false, nothing is stored and searches return no conversation hits. Rows stored earlier stay in the database.

The per-box copy setting, cap and free-space floor are part of roaming's configuration and arrive with roaming copies.

## Failures

- Indexing never delays or fails compaction, typing or quitting. All the work runs in the worker, which catches every error.
- Errors go to spider's warnings log as "Conversation index: <reason>", at most once per reason per session.
- An unreadable session file is skipped until the next sweep.
- If the tables are missing, db-core creates them at the next open.
- If the disk is full or the database is read-only, spider logs a warning and stops indexing for that session.
- During a deploy, an older build that opens the same database ignores the new tables.

## Performance targets

- The main thread spends under 1 ms per event; it only posts a request.
- Each write transaction holds at most 500 rows. It also flushes when the pending row text reaches 4,194,304 characters. The target for the database lock is under 50 ms.
- After a compaction, its messages are searchable within 2 seconds.
- The first build reads at least 50 MB of session files per second on a recent laptop.
- A conversation query takes under 20 ms with 500,000 rows.
- Quitting does no indexing work.

Stored conversations add about 65 MB to `repo.db` per 40,000 rows of ordinary length. At the next schema version change, the schema backup copies the whole file. Roaming status and doctor commands also copy each repository's `repo.db` when they run.

## Security and privacy

- Credential shapes are removed before a row is stored. The hub's database, its backups and every box copy hold only the redacted text.
- `repo.db` holds the conversation text in plain form, with the file permissions it already has. Pi's session files hold the same text with the same permissions.
- Conversations are never committed or uploaded, and they never mix repositories.
- Copies go only to boxes with all three permissions, and only for repositories placed on them. Boxes also scan each row before writing, cap the data, remove old copies, and lose them at teardown.
- Copies on a box use owner-only modes. Every agent on a box runs as the same operating-system user, so other processes of that user can read them. Redaction is the main protection.
- Turning `conversations.enabled` off stops storing. Stored rows stay until the database is deleted.

## Components

| File | Change |
| --- | --- |
| `packages/db-core/src/schema.ts`, `packages/db-core/src/migrate.ts` | The conversation tables, created in repo databases at the current schema version when they're missing. |
| `packages/context/src/conversations/redact.ts` | New. Replaces credential shapes with `[redacted]`. Pure. |
| `packages/context/src/conversations/rows.ts` | New. Turns one session file entry into rows. Pure. |
| `packages/context/src/conversations/store.ts` | New. Transactions, the lease, reading positions and inserts. |
| `packages/context/src/conversations/catch-up.ts` | New. Catching up one file and sweeping a repository. |
| `packages/context/src/conversations/search.ts` | New. The query, hit shaping and read-around. |
| `packages/context/src/search.ts`, `packages/context/src/actions/search.ts` | Add the `conversation` kind, the default cap of three, `around` and the session filter. |
| `packages/host/src/conversations/runtime.ts`, `packages/host/src/conversations/worker-entry.ts` | New. The worker lifecycle, the three event hooks (parent sessions on the hub only) and warnings. |
| `packages/host/src/extension.ts` | Add `conversation` to the `kinds` enum and the `around` parameter. Start the runtime. |
| `packages/ui/src/screens/config-schema.ts` | Add `conversations.enabled`. |
| `packages/superpowers/src/agentsmd-content.ts` | Mention past conversations in the `spider search` line. |
| `docs/reference.md` | A "Conversation search" section: what is stored, where, the setting, and copies on boxes. |
| Bundle build | Ship the new worker entry, as the usage worker is shipped. |
| Roaming, later | The conversation stream (capability, cursor and apply step), the box-side scan, cap, floor and removal, and the size in roaming status. |

## Testing

All tests use synthetic session files and scratch databases, never real session files or live databases.

- **Redaction:**
  - each credential shape in the rules above is replaced;
  - ordinary prose and code without credentials is unchanged;
  - redaction runs before the 65,536-character cut.
- **Rows:**
  - each entry type and role in the table above;
  - skipped and unknown types, and empty text;
  - the 300-character and 65,536-character cuts;
  - tool call parts, row keys and `session_info` names.
- **Reading:**
  - appends across several reads, and a torn last line;
  - a rewritten file that is shorter, or the same length with different bytes, keeps every stored row;
  - a whole-file replacement that keeps the earlier bytes continues from the stored position;
  - invalid JSON, and a line over 64 MiB;
  - branches;
  - a fork whose copied entries are stored once, under the original session;
  - a deleted session file: its rows stay searchable and its reading position goes;
  - a file that returns after its reading position was dropped continues the session's sequence numbers.
- **Concurrency:**
  - two writers on one file: the compare-and-set loser reads again and nothing is stored twice;
  - the sweep lease;
  - no transaction holds more than 500 rows;
  - a cancelled read resumes at the last committed transaction.
- **Schema:**
  - opening an existing repo database at the current version adds the tables without changing the version or making a backup;
  - roaming's layout check still passes, the tables have no triggers, and roaming capture stays on;
  - the portable tables hold no local paths and no local IDs in their portable columns;
  - the counter never reuses a value, including across a returning file and a rename;
  - an older build ignores the tables.
- **Repository boundary:**
  - two repositories in one parent folder, one path a prefix of the other's;
  - neither repository's sessions appear in the other's database or search;
  - a removed worktree recorded in the registry still counts.
- **Where it runs:**
  - with `PI_SUBAGENT_CHILD=1`, no hooks register and no worker starts; parent-mode tests set the variable explicitly, because test workers inherit it;
  - on an enrolled box, no hooks register and no worker starts.
- **Hooks:**
  - `session_compact` posts one catch-up;
  - `session_start` posts a sweep, except on `reload`;
  - `session_shutdown` terminates the worker without waiting.
- **Search:**
  - the default cap of three, `kinds` and the `session` filter;
  - hit fields and the title format;
  - read-around at the start and end of a session, and an unknown hit ID;
  - missing tables, and the setting turned off.
- **Roaming copies**, with that release:
  - no copies to a box without all three permissions, or for a repository never placed there;
  - a box rejects a batch from a sender that isn't its hub, and no batch flows from box to hub;
  - a row that matches the secret scan is dropped, its counter value logged, and the cursor advances;
  - a malformed batch, a storage error or low space leaves the cursor unchanged;
  - a history over the cap is refused and reported, never stored in part;
  - removal on a box after 30 days is not sent to the hub;
  - roaming status shows the size.
- **Timing:** before release, a timing run on a copy of a large real session checks the first-build and query targets. It is not part of CI.

## Rollout

- The hub part ships first, in a normal deploy, with no setup step. The first session start in each repository after the deploy builds the store in the background.
- Roaming copies ship later, with roaming's move changes and a box release. A box gets copies only after its copy setting is enabled.
- After a rollback to an older build, the tables go unused and their rows stay.
