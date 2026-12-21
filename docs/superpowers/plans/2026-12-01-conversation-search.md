# Conversation Search (Hub) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store what was said and done in each top-level pi session in the repository's spider database, keep it current at compaction and session start, and return it from `spider search`.

**Architecture:** db-core adds the conversation tables to repo databases at the current schema version. `@spider/context` holds the pure row builder and redaction, the incremental session file reader, the repository sweep and the search functions. `@spider/host` runs the reader in a worker thread started from the running bundle, drives it from three pi events, and wires the search parameters and the setting.

**Tech Stack:** TypeScript (ESM), Node `worker_threads`, better-sqlite3 through db-core's `Db`, SQLite FTS5, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-01-conversation-search-design.md`. This plan covers the whole spec except "Roaming copies", which a later plan builds with roaming's move changes.

## Global Constraints

- `SCHEMA_VERSION` stays 14. The tables join repo databases through a same-version step. No conversation table gets an SQL trigger or a roaming descriptor.
- Stores are reached only through db-core. Resolve with `resolveProject(cwd, { mode: "read-only" })`, which never registers projects, binds sessions or migrates. Open with `openRepo(info)`, which migrates, or `openRepoReadOnly(info)`. Never build or join a store path.
- No indexing in a subagent child (`PI_SUBAGENT_CHILD=1`), when `readRoamMachineRole` returns `"box"` or fails, while `ordinaryWorkAllowed()` is false, or when `conversations.enabled` is false.
- Values:
  - reading: 1 MiB header read; 4 MiB chunks; 64 MiB line limit; 4,096-byte tail hash;
  - writing: 500 rows per transaction; 60 s sweep lease;
  - timing: 5 s sweep delay; 60 s worker idle exit;
  - text cuts: 300-character tool lines; 65,536-character row text; 60-character first words;
  - search: 3 conversation hits by default; 32-token snippets; `around` 11 by default and 41 at most; 2,000-character `around` lines.
- Exact text: `Conversation index: <reason>`; `No conversations stored for this repository yet.`; `No conversation message <id> in this repository.`
- Setting: `conversations.enabled`, boolean, default `true`, global only, in a "Conversations" group.
- Hit IDs are `conv:<session ID>:<seq>`. Row keys are `<entry_at>:<entry_id>:<part>`.
- No new dependencies. Don't edit `packages/roam/`, `packages/intercom/`, or Herdr's session and pane code.
- Tests use synthetic session files and scratch databases from the existing test helpers. Never read real session files or live databases.
- Run one test file at a time: `npx vitest run <file> --maxWorkers=1`. Run `pnpm run typecheck` once, before the final push.
- Write each commit message to a file and commit with `git commit -F <file>`, keeping lines to 72 characters or fewer.

## Review Focus

1. A multibyte UTF-8 character split across two read chunks is stored intact (Task 3).
2. A worktree or session path reached through a symbolic link, such as macOS `/tmp` and `/private/tmp`, counts as the same directory (Task 4).
3. A query made only of FTS operators, quotes or stopwords returns no conversation hits and never throws (Task 5).
4. `around` with a missing, zero, negative, fractional, non-numeric or huge `limit` uses 11 or clamps to 41 (Task 5).
5. A sweep whose `git worktree list` fails, for example because its starting directory was removed, still sweeps the registry's directories (Task 4).

## Dependencies

Tasks 1 to 6 build on `main` as it is. Task 7 needs two db-core changes from the roaming work:

- the linked-folder store change, which adds `ProjectInfo.repoDbPath`, `resolveProject(cwd, { mode: "read-only" })`, and `openRepo` and `openRepoReadOnly` that take a `ProjectInfo`;
- `readRoamMachineRole(globalDb: Db | undefined, globalRoot: string): "hub" | "box" | "neither"`.

Start Task 7 only after both are on `main`, and rebase onto them first.

## File Structure

| File | Responsibility |
| --- | --- |
| `packages/db-core/src/schema.ts`, `migrate.ts`, `index.ts` | `CONVERSATIONS_SCHEMA`, in fresh repo stores and added to existing ones |
| `packages/context/src/conversations/redact.ts` | `redactCredentials` |
| `packages/context/src/conversations/rows.ts` | One session entry to rows |
| `packages/context/src/conversations/session-file.ts` | The header and complete lines of a session file |
| `packages/context/src/conversations/store.ts` | Transactions: counter, inserts, reading positions, lease |
| `packages/context/src/conversations/catch-up.ts` | Catching up one file |
| `packages/context/src/conversations/repository.ts` | A repository's directories and membership |
| `packages/context/src/conversations/sweep.ts` | Sweeping a repository |
| `packages/context/src/conversations/search.ts` | Hits, read-around and the time format |
| `packages/context/src/conversations/index.ts` | The folder's public exports, re-exported from `packages/context/src/index.ts` |
| `packages/context/src/transcript.ts` | `listSessionFiles` for a set of directories |
| `packages/context/src/search.ts`, `actions/search.ts` | The `conversation` kind, `around` and the session filter |
| `packages/host/src/conversations/protocol.ts`, `worker-entry.ts`, `runtime.ts` | The worker and the three pi hooks |
| `packages/host/src/extension.ts`, `structured-results.ts`, `control.ts` | Wiring, the tool schema and the setting |
| `packages/ui/src/screens/config-schema.ts` | The setting's group |
| `packages/superpowers/src/agentsmd-content.ts`, `docs/reference.md` | Agent and user documentation |

---

### Task 1: Conversation tables in repo databases

**Files:**
- Modify: `packages/db-core/src/schema.ts` (add `CONVERSATIONS_SCHEMA`, and append it to `REPO_SCHEMA`)
- Modify: `packages/db-core/src/migrate.ts:213-235` (probe and `needsWrite`), `:248-254` (same-version write), `:309` (historical upgrade path)
- Modify: `packages/db-core/src/index.ts:10` (export `CONVERSATIONS_SCHEMA`)
- Test: `packages/db-core/src/__tests__/conversation-tables.test.ts`

**Interfaces:**
- Produces: `CONVERSATIONS_SCHEMA: string`. It holds the spec's DDL for `conversation_meta`, `conversation_sessions`, `conversation_messages`, `conversation_messages_by_session`, `conversation_fts`, `conversation_progress` and `conversation_lease`, every statement `IF NOT EXISTS`. It ends with `INSERT OR IGNORE INTO conversation_meta (id, next_seq, generation) VALUES (1, 1, lower(hex(randomblob(16))));`.

- [ ] **Step 1: Write the failing tests**

```ts
const OBJECTS = ["conversation_meta", "conversation_sessions", "conversation_messages",
  "conversation_messages_by_session", "conversation_fts", "conversation_progress", "conversation_lease"];

it("creates the conversation tables in a fresh repo store", () => {
  // db = openDbAt(scratchDbPath("conv-fresh"), "repo")
  expect(objectNames(db)).toEqual(expect.arrayContaining(OBJECTS));
  expect(db.prepare("SELECT next_seq, length(generation) AS g FROM conversation_meta").get()).toEqual({ next_seq: 1, g: 32 });
});

it("adds the tables to an existing v14 repo store without a version bump or backup", () => {
  // Drop the seven objects, insert one memory row, close. Snapshot the backups
  // folder as run-events-index.test.ts:27-29 does, then reopen.
  expect(objectNames(db)).toEqual(expect.arrayContaining(OBJECTS));
  expect(db.raw.pragma("user_version", { simple: true })).toBe(14);
  expect(backups()).toEqual(before);
  // The memory row is still there.
});

it("keeps worktree and global stores free of conversation tables", () => {
  expect(objectNames(worktreeDb).filter(name => name.startsWith("conversation_"))).toEqual([]);
  expect(objectNames(globalDb).filter(name => name.startsWith("conversation_"))).toEqual([]);
});

it("adds no triggers and keeps roam capture on", () => {
  // Adapt schema-migration-parity.test.ts:185-202 to scope "repo" with createReplica("repo", machineId).
  expect(validateRoamLayout(db, "repo", "inspect").triggerDrift).toEqual([]);
  expect(db.prepare("SELECT count(*) FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%conversation%'").pluck().get()).toBe(0);
  // roam_meta.capture_enabled is unchanged.
});

it("keeps only portable columns in the portable tables", () => {
  expect(columns(db, "conversation_sessions")).toEqual(["session_id", "rev", "started_at", "name", "first_words"]);
  expect(columns(db, "conversation_messages")).toEqual(["id", "seq", "row_key", "session_id", "entry_at", "entry_id", "part", "kind", "label", "text"]);
});
```

- [ ] **Step 2: Run the tests and check that they fail**

Run: `npx vitest run packages/db-core/src/__tests__/conversation-tables.test.ts --maxWorkers=1`
Expected: FAIL, because the conversation tables don't exist.

- [ ] **Step 3: Add the schema and the same-version step**

Add a repo-only probe `needsConversations` next to `needsDecisions`: true when fewer than all seven names exist in `sqlite_master`. Then:
- OR the probe into `needsWrite` at :228;
- run `db.exec(CONVERSATIONS_SCHEMA)` when it's needed, in the same-version write at :250;
- add `else if (actualScope === "repo") db.exec(CONVERSATIONS_SCHEMA);` on the historical upgrade path at :309.

Leave the backup gate at :240 unchanged.

- [ ] **Step 4: Run the tests and check that they pass**

Run the new file, then `packages/db-core/src/__tests__/schema-migration-parity.test.ts`, one at a time.
Expected: both PASS.

- [ ] **Step 5: Commit** `feat(db-core): add conversation tables to repo stores`

### Task 2: Rows and redaction

**Files:**
- Create: `packages/context/src/conversations/redact.ts`, `packages/context/src/conversations/rows.ts`
- Test: `packages/context/src/__tests__/conversation-redact.test.ts`, `packages/context/src/__tests__/conversation-rows.test.ts`

**Interfaces:**
- Consumes: `scrubSecrets(text): { text: string; flagged: string[] }` from `@spider/memory`.
- Produces:

```ts
export function redactCredentials(text: string): string;

export type ConversationKind = "user" | "assistant" | "tool" | "message";
export interface ConversationRow { entryAt: string; entryId: string; part: number; kind: ConversationKind; label: string | null; text: string }
export interface EntryRows { rows: ConversationRow[]; name?: string | null } // `name` only for session_info
export const MAX_ROW_TEXT = 65_536;
export const MAX_TOOL_LINE = 300;
export function entryRows(entry: unknown): EntryRows;
export function rowKey(row: Pick<ConversationRow, "entryAt" | "entryId" | "part">): string;
```

- [ ] **Step 1: Write the failing redaction tests**

Build every token-shaped fixture from parts at runtime, so no token-like literal lands in the source. Secret scanners and push protection would flag one, even a fake.

```ts
const join = (...parts: string[]) => parts.join("");
const secrets: Array<[input: string, secret: string]> = [
  [`key ${join("sk", "-", "a".repeat(26))}`, "a".repeat(26)],
  [join("gh", "p_", "b".repeat(20)), "b".repeat(20)],
  [join("gh", "o_", "C".repeat(36)), "C".repeat(36)],
  [join("github", "_pat_", "11", "D".repeat(40)), "D".repeat(40)],
  [join("np", "m_", "e".repeat(36)), "e".repeat(36)],
  [join("AK", "IA", "F".repeat(16)), "F".repeat(16)],
  [`Authorization: Bearer ${"g".repeat(32)}`, "g".repeat(32)],
  [[join("ey", "J", "h".repeat(17)), join("ey", "J", "i".repeat(20)), "j".repeat(43)].join("."), "j".repeat(43)],
  [`-----BEGIN OPENSSH ${"PRIVATE"} KEY-----\n${"k".repeat(24)}\n-----END OPENSSH ${"PRIVATE"} KEY-----`, "k".repeat(24)],
  ["git clone https://me:hunter2pass@example.com/r.git", "hunter2pass"],
  ["GITHUB_TOKEN=abc123def456ghi789", "abc123def456ghi789"],
  ["AZURE_STORAGE_KEY=abcdef123456", "abcdef123456"],
  ["DB_CREDENTIALS=xyz789secret", "xyz789secret"],
  ['{"apiKey":"abcd1234efgh"}', "abcd1234efgh"],
  ['{"password": "hunter22"}', "hunter22"],
  ['{"clientSecret":"s3cr3tvalue"}', "s3cr3tvalue"],
  ['{"refresh_token":"rt-abcdefgh"}', "rt-abcdefgh"],
  ["mysql --password hunter22 -h db", "hunter22"],
];
const plain = [
  "The tokenizer splits words; the key idea is simple.",
  '{"key":"conversations.enabled","value":false}',
  'git commit -m "fix: rotate keys"',
  "const maxTokens = 4096;",
  "https://example.com/path?x=1",
];
it.each(secrets)("removes the secret from %s", (input, secret) => {
  const out = redactCredentials(input);
  expect(out).not.toContain(secret);
  expect(out).toMatch(/\[REDACTED:[a-z_]+\]/);
});
it.each(plain)("leaves %s unchanged", text => expect(redactCredentials(text)).toBe(text));
```

- [ ] **Step 2: Write the failing row tests**

Use `at = "2026-10-02T17:27:00.000Z"` and entry ID `a1b2c3d4`:
- A user message with content `[{ type: "text", text: " Fix CI " }, { type: "image", … }]` gives exactly `[{ entryAt: at, entryId: "a1b2c3d4", part: 0, kind: "user", label: null, text: "Fix CI" }]`. String content gives the same row.
- An assistant message with thinking, the text "Done.", and tool calls `bash {command:"ls"}` and `read {path:"a.ts"}` gives three rows:
  - part 0: `assistant`, "Done.";
  - part 1: `tool`, label `bash`, `bash {"command":"ls"}`;
  - part 2: `tool`, label `read`, `read {"path":"a.ts"}`.
- An assistant message with only tool calls gives parts 1 and 2, and no part 0.
- A `bashExecution` message gives part 0: `tool`, label `shell`, text `! npm test`. The output never appears.
- A shown `custom_message` with type `spider.subagent_done` gives kind `message`, label `subagent_done`. Its text blocks are joined with `\n`. With `display: false`, it gives no rows.
- `session_info` with name " Fix CI " gives `{ rows: [], name: "Fix CI" }`. A blank or missing name gives `{ rows: [], name: null }`.
- These give `{ rows: [] }`:
  - `toolResult` and `system` messages;
  - `compaction`, `branch_summary`, `custom`, `model_change`, `thinking_level_change`, `label`, `context_edit` and `usage` entries;
  - an unknown type;
  - an entry without `id` or `timestamp`;
  - text that is blank after trimming.
- Tool arguments longer than 300 characters give a 300-character line, and text longer than 65,536 characters is cut to 65,536.
- `rowKey({ entryAt: at, entryId: "a1b2c3d4", part: 2 })` is `` `${at}:a1b2c3d4:2` ``.
- Redaction comes before the cut: for `"a".repeat(65_530) + " gh" + "p_" + "x".repeat(30)`, the row's text is at most 65,536 characters and doesn't contain `p_xxxx`.
- A tool call with arguments `{ password: "hunter22" }` gives a line without `hunter22`.

- [ ] **Step 3: Run both files and check that they fail**, because neither module exists.

- [ ] **Step 4: Implement `redactCredentials` and `entryRows`**

**`redactCredentials`:**
- Test one combined trigger expression first, and return the input unchanged when nothing could match. Most rows hold no credentials, and the first build must still read 50 MB of session files per second.
- Remove whole private key blocks before calling `scrubSecrets`, which replaces only the BEGIN line.
- Then call `scrubSecrets`. After it, replace JSON web tokens, passwords in URLs (keep the scheme and the host), `gho_`, `ghs_`, `ghr_`, `github_pat_` and `npm_` tokens, assignments to names ending in `_KEY` or containing `CREDENTIAL`, and JSON string values whose names contain `token`, `secret`, `password`, `passwd`, `credential`, or `key` after another letter. A bare `key` is not a credential name.
- Every replacement reads `[REDACTED:<id>]`.

**`entryRows`:** trims each text, redacts it, then cuts it.

- [ ] **Step 5: Run both files and check that they pass.**

- [ ] **Step 6: Commit** `feat(context): turn session entries into redacted rows`

### Task 3: Catch up one session file

**Files:**
- Create: `packages/context/src/conversations/session-file.ts`, `store.ts`, `catch-up.ts`
- Create: `packages/context/src/__tests__/helpers/sessions.ts`
- Test: `packages/context/src/__tests__/conversation-catch-up.test.ts`

**Interfaces:**
- Consumes: `entryRows`, `rowKey` and `ConversationRow` (Task 2); `Db` (db-core).
- Produces:

```ts
// session-file.ts
export interface SessionHeader { id: string; cwd: string; timestamp: string; line: Buffer; end: number } // line excludes "\n"
export function readSessionHeader(file: string): SessionHeader | undefined;
export interface LineOptions { chunkBytes?: number; maxLineBytes?: number } // 4 MiB and 64 MiB
export function completeLines(file: string, start: number, options?: LineOptions): AsyncGenerator<{ line: Buffer | null; end: number }>;

// store.ts
export interface Progress { sessionId: string; path: string; headerSha256: string; readBytes: number; tailSha256: string }
export function readProgress(db: Db, sessionId: string): Progress | undefined;
export function deleteProgress(db: Db, sessionId: string): void;
export interface Batch {
  session: { id: string; startedAt: string };
  rows: ConversationRow[];
  name?: string | null;   // present when the batch saw a session_info entry
  firstWords?: string;    // from the batch's first user row
  expect: number | null;  // read_bytes the batch started from; null when no reading position should exist
  progress: Progress;
}
export function commitBatch(db: Db, batch: Batch): { inserted: number } | "conflict";

// catch-up.ts
export interface CatchUpOptions extends LineOptions {
  isMember(cwd: string): boolean;
  batchRows?: number;          // 500
  signal?: AbortSignal;        // checked between transactions
  pause?(): Promise<void>;     // between transactions; defaults to setImmediate
}
export interface CatchUpResult {
  status: "indexed" | "skipped" | "cancelled";
  reason?: "header" | "not-member" | "unreadable" | "busy";
  inserted: number; badLines: number; rewritten: boolean; conflicts: number;
}
export function catchUpFile(db: Db, file: string, options: CatchUpOptions): Promise<CatchUpResult>;

// helpers/sessions.ts (tests only)
export function sessionDir(): string; // a fresh folder under paths.scratch("worktree", process.cwd())
export function headerLine(id: string, cwd: string, timestamp?: string): object;
export function userEntry(id: string, text: string, timestamp: string, parentId?: string | null): object;
export function writeLines(file: string, lines: unknown[], torn?: string): void;
export function appendLines(file: string, lines: unknown[]): void;
export function stored(db: Db, sessionId?: string): Array<{ seq: number; row_key: string; session_id: string; text: string }>;
```

**Rules that the signatures don't settle:**
- `completeLines` splits on newline bytes before it decodes anything, so a character split between chunks survives. It never yields an unterminated last line. A line longer than `maxLineBytes` is never held in memory. It yields `{ line: null }` once that line's newline arrives.
- `commitBatch` runs one immediate transaction through `db.withRetry`.
  - It returns `"conflict"` without writing when the session's `read_bytes` isn't `expect`, or when a reading position exists although `expect` is null.
  - It deletes any other session's reading position that holds `progress.path`.
  - Counter values come from `conversation_meta.next_seq`, read and advanced inside the transaction. Each row inserted by `INSERT OR IGNORE` takes the next value as its `seq`. Its `conversation_fts` row (`rowid` = the new message `id`) is written in the same transaction.
  - A new session row takes the next value as its `rev`. So does a session row whose name changes, or whose `first_words` is set while still null.
  - The transaction ends by upserting the reading position, with `indexed_at` set to `Date.now()`.
- `catchUpFile` follows the spec's "Reading a session file":
  - An unreadable file is skipped with reason `unreadable`, an invalid header with `header`, and a cwd outside the repository with `not-member`.
  - If the session's reading position sits at another path, and the header hash matches, the read continues from `read_bytes` at the new path.
  - A file shorter than `read_bytes`, or a header or tail hash that doesn't match, means pi rewrote the file. The read starts at byte 0 and sets `rewritten`.
  - A `"conflict"` reloads the reading position and continues from it. After 5 conflicts the call stops with reason `busy`.
  - When a batch has no rows but `read_bytes` moved forward, it still commits.

- [ ] **Step 1: Write the failing tests**
  - "stores messages and continues after an append": 3 user entries give 3 rows, and an FTS `MATCH` finds one of them. After appending 2 more, there are 5 rows, with `seq` strictly increasing.
  - "leaves a torn last line for the next read": 2 lines plus a partial third give 2 rows. After the line is completed, there are 3 rows, and `read_bytes` equals the file size.
  - "re-reads a shorter rewritten file and keeps earlier rows": 4 rows, then a rewrite that keeps the header and holds 2 new entries, gives 6 rows and `rewritten: true`.
  - "re-reads a same-length rewrite with different bytes": changing one earlier entry's ID adds its row, keeps the old one, and sets `rewritten: true`.
  - "continues after a whole-file replacement that keeps the earlier bytes": write a temporary file with the old bytes plus 2 entries, then rename it over the original. The read inserts 2 rows with `rewritten: false`.
  - "skips invalid JSON and lines over the limit": with `maxLineBytes: 1024`, one invalid line and one 2,000-byte line give `badLines: 2`. The valid lines are stored.
  - "keeps multibyte characters across chunk boundaries": with `chunkBytes: 7`, the text `naïve 漢字 🙂 done` is stored exactly.
  - "stores entries on branches left with /tree": two entries with the same `parentId` are both stored.
  - "stores a fork's copied entries once, under the session read first": the original holds e1 and e2. The fork's header has `parentSession`, and the fork holds copies of e1 and e2 plus e3. Reading the original first gives 3 rows: e1 and e2 belong to the original, and e3 to the fork.
  - "never reuses a counter value when a file returns after its reading position was dropped": after `deleteProgress` and an appended e4, there are no duplicates, e4's `seq` is greater than every earlier value, and `next_seq` is greater than every `seq` and `rev`.
  - "the losing writer reads again and stores nothing twice": two connections to one database, `batchRows: 2` and 5 entries. Connection A's `pause` runs a whole catch-up on connection B on its first call. The rows are unique, and A reports `conflicts` of at least 1.
  - "commits at most 500 rows per transaction and resumes after cancellation": 1,200 entries. Aborting inside the first `pause` gives `status: "cancelled"` with 500 rows. A second call gives 1,200.
  - "skips a file whose header cwd isn't in the repository": reason `not-member`, no rows and no reading position.
  - "follows a session to a new path": renaming the file and appending inserts only the appended entries. The reading position's `path` is the new path.
  - "keeps the session's name, first words and revision current": the name follows the latest `session_info`. `first_words` is the first 60 characters of the first user text. `rev` grows on a rename and stays the same otherwise.
- [ ] **Step 2: Run the file and check that it fails.**
- [ ] **Step 3: Implement the three modules and the test helper.**
- [ ] **Step 4: Run the file and check that it passes.**
- [ ] **Step 5: Commit** `feat(context): catch up session files into the conversation store`

### Task 4: Sweep a repository

**Files:**
- Create: `packages/context/src/conversations/repository.ts`, `packages/context/src/conversations/sweep.ts`
- Modify: `packages/context/src/transcript.ts` (export `listSessionFiles` next to `selectSessionFiles`, reusing `defaultProjectDir` and the custom-directory rule)
- Modify: `packages/context/src/conversations/store.ts` (lease)
- Test: `packages/context/src/__tests__/conversation-sweep.test.ts`

**Interfaces:**
- Consumes: `catchUpFile`, `CatchUpOptions`, `readSessionHeader` and `deleteProgress` (Task 3).
- Produces:

```ts
// repository.ts
export interface RepositoryTarget { cwd: string; projectKey: string; repoKey?: string }
export function registryDirectories(globalDb: Db | undefined, repoKey: string | undefined): string[];
export function repositoryDirectories(target: RepositoryTarget, registry: string[]): string[];
export function membership(directories: string[]): (cwd: string) => boolean;
// transcript.ts
export function listSessionFiles(directories: string[], options: { cwd: string; sessionDirectory?: string }): string[];
// store.ts
export function takeLease(db: Db, name: string, owner: string, now: number, ttlMs: number): boolean; // also renews
export function releaseLease(db: Db, name: string, owner: string): void;
// sweep.ts
export interface SweepInput { directories: string[]; sessions: { cwd: string; sessionDirectory?: string } }
export interface SweepOptions extends Omit<CatchUpOptions, "isMember"> { owner: string; now?(): number; leaseMs?: number } // 60_000
export interface SweepResult { status: "swept" | "busy" | "cancelled"; files: number; inserted: number; droppedPositions: number }
export function sweepRepository(db: Db, input: SweepInput, options: SweepOptions): Promise<SweepResult>;
```

**Rules:**
- `registryDirectories` reads `SELECT project_key FROM projects WHERE repo_key = ?`. A missing database or key gives `[]`.
- `repositoryDirectories` combines:
  - the `worktree` lines of `git -C <cwd> worktree list --porcelain`, run with a 2 s timeout, when `repoKey` is set;
  - the registry directories;
  - `projectKey`.

  If git fails, it continues without git's list. Each path is normalized to its real path when it exists, and resolved otherwise. Duplicates are removed.
- `membership` normalizes the same way and compares whole paths.
- `listSessionFiles` follows `selectSessionFiles`' rule for `sessionDirectory`. With pi's default layout, it lists each directory's own session folder. With a custom directory, it lists that directory once.
- `sweepRepository`:
  1. It takes the `sweep` lease, or returns `busy`.
  2. It catches up the listed files, oldest header `timestamp` first, and renews the lease in `pause`.
  3. It deletes the reading positions whose paths no longer exist.
  4. It releases the lease in `finally`.

- [ ] **Step 1: Write the failing tests.** Session files go in pi's default layout under the test agent directory that `vitest.setup.ts` isolates.
  - "indexes only sessions whose first-line cwd is one of the repository's directories": the repository is `<root>/app` with a second worktree at `<root>/app/wt`. Another repository sits at `<root>/app-wt`, and its pi folder name is the same as the worktree's. The sweep stores both of the repository's sessions and none of the other repository's.
  - "counts a removed worktree recorded in the registry": the registry lists `<root>/gone`, which doesn't exist, and a session there is stored.
  - "matches paths reached through a symbolic link": the directory list holds a link to the real folder whose path the header names, and the session is stored.
  - "skips the sweep while another owner holds the lease": the sweep returns `busy`. After `now()` passes the expiry, it returns `swept`.
  - "drops the reading position of a deleted file and keeps its rows".
  - "reads the oldest sessions first": a fork whose file name sorts first still gives the shared rows to the original.
  - "lists a shared custom session directory once and keeps only this repository's sessions".
  - "includes linked worktrees from git": copy the setup of `packages/db-core/src/__tests__/registry.test.ts:346-359`. Both paths come back.
  - "falls back to the registry when git fails": a removed `cwd` with `repoKey` set gives the registry directories and `projectKey`, without throwing.
- [ ] **Step 2: Run the file and check that it fails.**
- [ ] **Step 3: Implement the modules.**
- [ ] **Step 4: Run the file, then `packages/context/src/__tests__/transcript.test.ts`, one at a time. Both pass.**
- [ ] **Step 5: Commit** `feat(context): sweep a repository's session files`

### Task 5: Conversation search and read-around

**Files:**
- Create: `packages/context/src/conversations/search.ts`, `packages/context/src/conversations/index.ts`
- Modify: `packages/context/src/search.ts:19-29`, `:97-105`, `:205-270`
- Modify: `packages/context/src/actions/search.ts:19-44`
- Modify: `packages/context/src/index.ts` (re-export the conversations folder)
- Test: `packages/context/src/__tests__/conversation-search.test.ts`

**Interfaces:**
- Consumes: `commitBatch` (Task 3) to seed tests; `sanitizeQuery` (db-core).
- Produces:

```ts
export const DEFAULT_CONVERSATION_HITS = 3;
export function conversationHits(db: Db | undefined, opts: { query: string; limit: number; sessionId?: string }): SearchResultRow[];
export function readAround(db: Db | undefined, id: unknown, limit?: unknown): { text: string; details: SearchResultRow[] };
export function formatLocalTime(iso: string): string; // "2026-10-02 10:27 -07:00"
// search.ts
export type SearchKind = "memory" | "content" | "session" | "todo" | "run" | "conversation";
export function unifiedSearch(ctx: SearchCtx, opts: { query: string; limit?: number; kinds?: SearchKind[]; conversations?: boolean }): Promise<SearchResultRow[]>;
// actions/search.ts: SearchActionCtx gains `conversations?: boolean` (default true)
export function runSessionSearch(args: any, globalDb: Db | undefined, worktreeDb?: Db | (() => Db | undefined), repoDb?: Db | (() => Db | undefined)): { text: string; details: SearchResultRow[] };
```

**Rules:**
- **A hit:**
  - `key` is `conversation:<session>:<seq>`, `kind` is `conversation`, and `id` is `conv:<session>:<seq>`.
  - `title` is `<name> · <formatLocalTime(entry_at)> · <speaker>`. The name falls back to `first_words`, then to the first 8 characters of the session ID. The speaker is `you`, `agent`, or the row's label.
  - `snippet` is `snippet(conversation_fts, 0, '', '', '…', 32)`.
  - Hits are ordered by `bm25`.
  - Missing tables or no query terms give `[]`.
- **`unifiedSearch`:**
  - The default kinds add a conversation list capped at `DEFAULT_CONVERSATION_HITS`.
  - An explicit `conversation` kind caps the list at `limit`.
  - When `kinds` is exactly `["conversation"]`, it returns `conversationHits(ctx.repoDb, …)` without content refresh or vectors.
  - Conversation items join `rrfFuse` with `content` set to the snippet, so hydration passes them through.
  - When `conversations` is false, it builds no conversation list. `runSearch` passes the value from `SearchActionCtx`. `around` still reads stored rows.
- **`runSearch`:**
  - It checks `around` (a non-empty string) before anything else and returns `readAround(ctx.repoDb, args.around, args.limit)`.
  - A conversations-only search with nothing stored returns the spec's empty-store text.
- **`runSessionSearch`:**
  - When `kinds` is absent or includes `conversation`, it appends `conversationHits(repoDb, { query, limit: kinds ? limit : 3, sessionId })`.
  - When the existing path finds no such session but conversation hits exist, it returns those hits instead of "session not found".
- **`readAround`:**
  - It parses `conv:<session>:<seq>` at the last colon.
  - `limit` is `min(limit, 41)` for a positive integer, and 11 otherwise.
  - It takes `floor((limit - 1) / 2)` messages before the hit and the rest after, refilling from the other side at either end of the session.
  - The text starts with `<session title> · <session ID>`, then has one line per message: `> ` for the hit or two spaces for the others, then `<time> · <speaker>: <text>`. The text has its whitespace runs collapsed and is cut to 2,000 characters.

- [ ] **Step 1: Write the failing tests**, using `makeContentDb()` from `./helpers/tmpdb` and seeding with `commitBatch`:
  - "caps conversation hits at three in a default search": 5 matching messages give between 1 and 3 conversation results in `unifiedSearch`.
  - "returns up to limit hits for a conversations-only search": `limit: 4` gives 4.
  - "filters hits to one session".
  - "titles a hit with the name, local time and speaker": with `vi.stubEnv("TZ", "America/Los_Angeles")`, `2026-10-02T17:27:00.000Z` and the name "Fix CI" give `Fix CI · 2026-10-02 10:27 -07:00 · you`. Without a name, the title uses the first words; without either, the first 8 characters of the ID. A tool row's speaker is its label.
  - "reads around a hit and fills from the other side at the edges": a session of 20 messages. With `limit: 5`, around the 10th gives the 8th to the 12th, and the hit's line starts with `> `. Around the 1st gives the first 5, and around the last gives the last 5.
  - "clamps the read-around size": `undefined`, `0`, `-3`, `2.5` and `"x"` give 11 message lines; `100` gives 41.
  - "reports an unknown hit": `conv:nope:1` gives exactly `No conversation message conv:nope:1 in this repository.` So does a real `seq` paired with the wrong session.
  - "returns no hits for operator-only queries or missing tables": `'" AND OR NOT * "'` gives `[]`, and so does a worktree-scope database. Neither throws.
  - "says when nothing is stored": `runSearch({ query: "x", kinds: ["conversation"] }, ctx)` returns the empty-store text.
  - "finds a session that exists only in stored conversations": `runSessionSearch` for an unknown session with stored conversation rows returns those hits.
  - "around wins over query and session".
  - "returns no conversation hits when conversations are off": with `conversations: false`, a default search and a conversations-only search return no conversation rows.
- [ ] **Step 2: Run the file and check that it fails.**
- [ ] **Step 3: Implement the search module and wire the two search files.**
- [ ] **Step 4: Run the file, then `packages/context/src/__tests__/search.test.ts` and `packages/context/src/__tests__/roam-search.test.ts`, one at a time. All pass.**
- [ ] **Step 5: Commit** `feat(context): search stored conversations`

### Task 6: Worker and runtime

**Files:**
- Create: `packages/host/src/conversations/protocol.ts`, `worker-entry.ts`, `runtime.ts`
- Test: `packages/host/src/conversations/__tests__/worker-entry.test.ts`, `packages/host/src/conversations/__tests__/runtime.test.ts`

**Interfaces:**
- Consumes: `catchUpFile`, `sweepRepository` and `membership` (Tasks 3 and 4); `backgroundWarning` (`packages/host/src/warnings/index.ts:115`); `isSubagentChild` (`@spider/subagents`); `controlConfig` (`packages/host/src/control.ts:314`).
- Produces:

```ts
// protocol.ts
export type ConversationJob =
  | { type: "catch-up"; cwd: string; file: string }
  | { type: "sweep"; cwd: string; sessionDirectory?: string };
export type ConversationEvent = { type: "warning"; reason: string; stop?: true } | { type: "idle" };
export interface ConversationTarget { open(): Db; directories: string[] } // open() comes from db-core's repo opener
// worker-entry.ts
export interface ConversationWorkerDeps { resolveTarget(cwd: string): ConversationTarget }
export function bootConversationWorker(port: MessagePort, deps: ConversationWorkerDeps): void;
// runtime.ts
export type ConversationWorker = Pick<Worker, "on" | "postMessage" | "terminate" | "unref">;
export interface ConversationRuntimeOptions {
  bundleUrl: string | URL;
  admitted(): boolean;
  machineRole(): "hub" | "box" | "neither";
  enabled?(): boolean;                 // default: controlConfig("get", process.cwd(), "conversations.enabled") !== false
  workerFactory?(url: URL, options: WorkerOptions): ConversationWorker;
  warn?(ctx: WarningContext, text: string): void; // default: backgroundWarning(ctx, text, "conversations")
  sweepDelayMs?: number;               // 5_000
  idleMs?: number;                     // 60_000
}
export function registerConversations(pi: ExtensionAPI, options: ConversationRuntimeOptions): boolean;
```

**Worker rules:**
- Jobs run one at a time, in arrival order.
  - A job equal to a queued job (same type, `cwd` and `file`) is dropped.
  - A job equal to the running job runs once more after it.
- Each job resolves its target and opens the store with `target.open()`. It runs `catchUpFile` with `membership(target.directories)`, or `sweepRepository`. It closes the store in `finally`.
- Failures become `warning` events with fixed reasons. The events never carry paths or text.
  - Without `stop`: "unreadable session file", "database is busy", "unexpected error".
  - With `stop`: "database is read-only", "disk is full".
- When the queue drains, the worker posts `{ type: "idle" }`.

**Runtime rules:**
- `registerConversations` registers nothing and returns `false` in a subagent child, or when `machineRole()` returns `"box"` or throws.
- Every hook returns at once when `admitted()` or `enabled()` is false, or after a `stop` warning in that session.
- **`session_compact`:** posts `{ type: "catch-up", cwd: ctx.cwd, file }` when `ctx.sessionManager.getSessionFile()` returns a file.
- **`session_start`:** unless `event.reason` is `"reload"`, it replaces any pending sweep with an unref'd timer of `sweepDelayMs`. The timer posts `{ type: "sweep", cwd: ctx.cwd, sessionDirectory: ctx.sessionManager.getSessionDir?.() }`.
- **`session_shutdown`:** clears the timers, calls `terminate()` without awaiting it, and forgets the worker.
- **Worker lifecycle:**
  - The first post starts the worker: `workerFactory(new URL(bundleUrl), { workerData: { spiderConversationWorker: 1 }, execArgv: [], env })`, where `env` is `process.env` without `NODE_OPTIONS`. Then it calls `unref()`.
  - `idle` starts an unref'd `idleMs` timer that terminates the worker, and any post cancels that timer.
  - On `exit` or `error`, the runtime forgets the worker. An `error` also warns "worker failed".
- **Warnings:** `warn(ctx, "Conversation index: " + reason)` runs at most once per session ID and reason.

- [ ] **Step 1: Write the failing worker tests**, with `new MessageChannel()` and scratch paths:
  - "catches up a session file, then reports idle": 2 user entries give 2 rows once `idle` arrives.
  - "runs a repeated job once more, not once per message": 5 identical posts open the store at most twice.
  - "reports an unreadable file without its path": the reason is "unreadable session file", and the event's JSON doesn't contain the path.
  - "stops on a read-only database": with a target whose `open` returns `openDbReadOnly(path)!`, the warning has `stop: true` and the reason "database is read-only".
- [ ] **Step 2: Write the failing runtime tests**, with a fake `pi.on` and a fake worker:
  - "registers no hooks in a subagent child": use `vi.stubEnv("PI_SUBAGENT_CHILD", "1")`.
  - "registers no hooks on a roaming box, or when the role can't be read".
  - "posts one catch-up for the session file at compaction".
  - "posts nothing for a session without a file, or when disabled or not admitted".
  - "sweeps five seconds after session start, except on reload": with fake timers, nothing is posted at 4,999 ms and one sweep is posted at 5,000 ms.
  - "terminates the worker on shutdown without waiting": `terminate` returns a promise that never settles, and the handler still returns synchronously.
  - "stops an idle worker after 60 seconds and starts a new one on demand".
  - "warns once per session and reason, and stops after a stop warning".
  - "starts the worker from the running bundle with the conversation marker": check the URL, `workerData`, an empty `execArgv`, and no `NODE_OPTIONS` in `env`.
- [ ] **Step 3: Run both files and check that they fail.**
- [ ] **Step 4: Implement the three modules.**
- [ ] **Step 5: Run both files and check that they pass.**
- [ ] **Step 6: Commit** `feat(host): index conversations in a worker thread`

### Task 7: Wiring, setting and docs

Start this task only after the linked-folder store change and `readRoamMachineRole` are on `main`, and rebase onto them first.

**Files:**
- Modify: `packages/host/src/extension.ts:124-133` (boot guard), `:220-250` (tool parameters), `:785-810` (search context), `:923-935` (session-filtered search), and after `:1562` (register the runtime)
- Modify: `packages/host/src/structured-results.ts:10-43`
- Modify: `packages/host/src/control.ts` (`DEFAULTS`, `GLOBAL_ONLY_CONFIG_KEYS` at :71)
- Modify: `packages/ui/src/screens/config-schema.ts` (new group)
- Modify: `packages/superpowers/src/agentsmd-content.ts:46`, and test `packages/superpowers/src/__tests__/agentsmd-content.test.ts`
- Modify: `docs/reference.md:155-179`
- Modify: `docs/superpowers/specs/2026-11-27-tool-card-consistency-design.md:93-94` (replace the two absolute home-folder paths with `~/src/app/...` placeholders)
- Test: `packages/host/src/__tests__/conversation-wiring.test.ts`

**Interfaces:**
- Consumes: `resolveProject(cwd, { mode: "read-only" })`, `openRepo`, `openRepoReadOnly`, `openGlobalReadOnly`, `paths.globalRoot` and `readRoamMachineRole` (db-core); `bootConversationWorker` and `registerConversations` (Task 6); the fourth parameter of `runSessionSearch` (Task 5); `repositoryDirectories` and `registryDirectories` (Task 4).
- Produces: the `spider` tool's `kinds` enum includes `conversation`; a string `around` parameter; the global-only setting.

**Changes:**
- **Boot guard:** next to the usage guard, `if (!isMainThread && workerData?.spiderConversationWorker === 1 && parentPort) bootConversationWorker(parentPort, { resolveTarget })`.
  - `resolveTarget(cwd)` calls `resolveProject(cwd, { mode: "read-only" })` and returns `{ open: () => openRepo(info), directories: repositoryDirectories({ cwd, projectKey: info.projectKey, repoKey: info.repoKey }, registry) }`.
  - `registry` is `registryDirectories(handle, info.repoKey)`, where `handle` is `openGlobalReadOnly()`. Close the handle after reading.
- **Runtime:** after `registerUsage`, call `registerConversations(pi, { bundleUrl: loadedBundle.url, admitted: ordinaryWorkAllowed, machineRole })`. `machineRole` returns `readRoamMachineRole(handle, paths.globalRoot)`, where `handle` is `openGlobalReadOnly()`, and then closes the handle. Without a global database, pass `undefined`. Never map that case to `"neither"` yourself: the role check still reports a box from its roaming configuration.
- **Tool schema:**
  - Add `conversation` to the `kinds` enum. Its description says that `conversation` searches earlier messages in this repository.
  - Add `around: { type: "string", description: "search: a conversation hit ID; returns the messages around it. limit sets how many (11 by default, 41 at most)." }`.
- **Session-filtered search:** when `params.around` is set, skip the branch so that normal dispatch handles it. Otherwise pass a fourth argument, `() => openRepoReadOnly(resolveProject(bound || cwd, { mode: "read-only" }))`, and close that handle in the same `finally`. Pass no fourth argument while the setting is off.
- **Search context:** the action context that `buildActionCtx` builds sets `conversations: controlConfig("get", cwd, "conversations.enabled") !== false`.
- **Structured results:** add `conversation` to the hit kind union, to `Hit` and to the `kinds` set.
- **Setting:** in `control.ts`, `DEFAULTS["conversations.enabled"] = true`, with the key added to `GLOBAL_ONLY_CONFIG_KEYS`. In `config-schema.ts`, add:

```ts
{ id: "conversations", label: "Conversations", fields: [
  { key: "conversations.enabled", label: "Store conversations", type: "boolean", default: true, scope: "global",
    description: "Store what was said in top-level sessions in the repository's database so spider search can find it. Stored rows stay when this is off." },
] },
```

- **Managed AGENTS.md line:** ``- \`spider search\` — search memory, content, sessions, todos and past conversations before re-reading files.`` It must stay within the block budget test.
- **`docs/reference.md`:**
  - Add "past conversations" to the `search` row.
  - Add a `### Conversation search` section before ``### `spider control` commands``. It covers what is stored and what isn't, credential removal, where the rows live (the repository's database, which backups include), when they update, `around`, the global setting, and that roaming boxes don't get copies yet.

- [ ] **Step 1: Write the failing tests**
  - "offers conversation and around in the spider tool schema": `SPIDER_PARAMETERS.kinds.items.enum` contains `"conversation"`, and `SPIDER_PARAMETERS.around.type` is `"string"`.
  - "accepts conversation hits in structured search results": extend the test file that covers `structured-results.ts`.
  - "rejects a local conversations.enabled": `controlConfig("set", cwd, "conversations.enabled", false, "local")` throws `conversations.enabled is global-only; use scope:"global"`. `controlConfig("get", cwd, "conversations.enabled")` is `true` by default.
  - In `agentsmd-content.test.ts`: `expect(SPIDER_BLOCK_BODY).toMatch(/spider search` — .*past conversations/)`.
- [ ] **Step 2: Run each file and check that it fails.**
- [ ] **Step 3: Make the changes.**
- [ ] **Step 4: Run each file again and check that it passes.** Then run `pnpm run typecheck` once.
- [ ] **Step 5: Commit** `feat(host): wire conversation search and its setting`, and a separate `docs: describe conversation search`.

### Task 8: Timing check (controller, not committed)

- [ ] Build a store from copies of a large real session file and a repository database, kept outside tracked files, with one process at normal priority. Report:
  - the session megabytes read per second (target: at least 50);
  - the longest `commitBatch` (target: under 50 ms);
  - the 95th-percentile conversation query with 500,000 synthetic rows (target: under 20 ms).
- [ ] After the deploy, compact a session and search with `kinds: ["conversation"]` for a phrase from before the compaction.
