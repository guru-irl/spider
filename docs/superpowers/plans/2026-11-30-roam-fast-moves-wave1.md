# Fast session moves, wave 1 implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking. Keep work for each lane in its own worktree.

**Goal:** Prove that a move can exchange only its required rows without losing first-prompt memory, home history, or normal sync catch-up, and add an indexed exact-ID catalog helper.

**Architecture:** Lane A builds a private scoped exchange in `db-core` and exercises it through isolated relocation ports against a full-sync control. Lane B adds a read-only exact-ID helper to the existing session catalog, with no change to CLI behavior. Neither lane wires a new production path.

**Tech Stack:** Node 26.4.0, TypeScript, SQLite via `better-sqlite3`, Vitest, and the existing Vite roaming bundle.

**Spec:** [Session relocation in 5 to 10 seconds](../specs/2026-11-30-roam-fast-moves-design.md), step 2a and the catalog helper from step 5. Code references use `62f020da4ba6af7d4712ec601bb98aad1080b20c`.

## Global constraints

- Keep `user_version` and the handshake schema at 14. Keep any performance indexes optional.
- Scoped apply does not write `roam_receipts` or `roam_cursors`. A move receipt is not peer sync health, `lastSyncAt`, backlog clearance, or first-home evidence.
- Export original envelopes in sequence order in `(cursor, cut]`, not the whole session history. Freeze the final session and memory cuts after source stop.
- Keep the nine hub checkpoints, source exit proof, away-home fence, durable install, and destination readiness proof. A successful scoped store apply is not a relocation checkpoint or permission to launch.
- The full inline request and reply cap is **256 KiB encoded**. Use 256 KiB as the ceiling for this wave's private row frames and honor lower limits. Checking the private format does not qualify any Herdr route or artifact framing for that cap.
- Do not wire production RPCs, `hello`, plan persistence, CLI, timing, progress, presentation, or fast launch. Leave normal replication, Start, Stop, `set-home`, stopped moves, and project-config holds on their current paths.
- Use the exact task file lists as an allowlist. Leave all multi-box files untouched, including `packages/roam/src/cli.ts`, `commands.ts`, `transport.ts`, `journal.ts`, `setup.ts`, `rebind-evidence.ts`, `relocate/intercom-routes.ts`, peer changes, box setup modules, and their tests. The reserved files also include `relocate/runtime.ts`, `relocate/remote.ts`, and hub service control. The only change to `relocate/adapters.ts` is an isolated type declaration.

## Review focus

- The receiver has the right cursor but the wrong DB at the old path. Require a store-instance match, including when a replacement has the same stream and cursor. See A3, `rejects a replaced store with the same stream and cursor`.
- Normal sync processed a prefix without preserving a required parent or home envelope. A cursor and even an exact current home are insufficient by themselves. See A3, `rejects a covered cursor with a missing run dependency` and `rejects a home prefix that omits an older epoch`.
- A delete has no body. A matching writer ID must not permit removal of a row owned by a different session. See A3, `rolls back a delete targeting another session`.
- The destination's effective repo binding changes between preparation and apply. Refuse the scoped path and require awaited full sync before the first prompt. See A4, `requires full sync when the effective repo binding changes`.
- A stale registration or location marker looks like an exact match. Keep the existing miss, ambiguity, and unsafe-path behavior instead of selecting that session from the hint. See B1, `misses a deleted or malformed location`, and B2, `falls back without changing store bytes or registry, allowing WAL side files`.

---

## Run the lanes and verify the merge

Start A and B at the same reviewed base in separate worktrees. A1 through A5 run in order; B1 precedes B2. Neither lane imports the other lane's new code or edits its files. Use the repository's existing dependencies and fixture roots. Do not run a real box, user DB, mounted fixture, or Herdr story in this wave.

For each test command below, set `CTL_RUN` to the controlled `ctl-run.sh` on the test machine. Run it from the lane's worktree. The runner takes one Vitest file followed by optional Vitest arguments. Keep a single worker. Run full gates on CI, not as local Vitest batches. Run each named test red before its implementation, then green. If a new export needs a stub to load the test, use a stub that returns the wrong result. A missing dependency, setup error, or timeout is not the expected red. Run each listed mutant in a private copy of that lane, confirm its named assertion fails, then restore and rerun green. Commit only the green edits using `git commit -F` with a prepared message.

Run the bundle gate at each lane's handoff for changes reached by the roaming bundle. A shares normal export and merge code even though the new operations are not wired. B changes a module the CLI already imports. `check-roam-bundle.mjs` exports a function. Running the module by itself does not check the bundle.

```bash
pnpm run build:roam
node --input-type=module -e 'import { assertRoamBundle } from "./scripts/check-roam-bundle.mjs"; assertRoamBundle(".", { requireHelper: true });'
```

Both commands must exit 0. Review and land **B, then A**. B has no dependency on the scoped protocol and can land first. On the combined result, repeat the bundle gate and run `pnpm run typecheck` in CI. Run the following direct typecheck **once** on the combined head in the controlled worktree, not after every task:

```bash
GOMAXPROCS=2 nice -n 10 npx tsgo -p tsconfig.json
```

Require exit 0 for both typechecks. Use CI for the broad test gate. Recheck the combined changed-file list against the task lists and the multi-box changes before landing A. Do not widen either lane to make a conflicted integration compile.

## Wiring wave notes

- The source-stop and frozen-membership proof exists only in the fixture port in `packages/roam/src/__tests__/relocate-scoped-transfer.test.ts`. The production port must enforce both.
- Persist the original transfer request and pass it on retry. `prepareScopedTransfer` validates a saved frame against the caller's cursors; cursors read again after a crash can produce `full-sync-required`.
- The production port must persist the receiver's instance pin before the first scoped row write.
- `fullSync` in `packages/roam/src/relocate/scoped-transfer.ts` maps unknown errors to `reason: "proof"` and drops the cause. Log the cause when the path is live.

## Lane A: Scoped DB exchange and isolated relocation ports

### A1. Validate the private scoped format

**Files:** Create `packages/db-core/src/roam/scoped-types.ts`, `packages/db-core/src/roam/scoped-codec.ts`, and `packages/db-core/src/__tests__/roam-scoped-codec.test.ts`. Reuse validators in `packages/db-core/src/roam/codec.ts` without changing the normal batch format.

**Interfaces:** Export these types from `scoped-types.ts`. `ScopedIntent` is built from trusted local plan and admission evidence, not copied from the frame header.

```ts
type ScopedPhase = "mark-moving" | "pull-source" | "push-destination" | "commit-home";
type ScopedRole = "home" | "worktree" | "outward-global" | "outward-repo";
type ScopedHome = Home & (
	| { state: "moving"; destination: MachineId; moveId: string }
	| { state: "running"; destination: null; moveId: string }
);
type ScopedStream = { storeKey: StoreKey; machineId: MachineId; stream: string };
type ScopedPresentReceiver = { kind: "present"; store: ScopedStream; instance: string };
type ScopedReceiver = ScopedPresentReceiver
	| { kind: "absent"; storeKey: StoreKey; machineId: MachineId; placement: string };
type ScopedCursor = { sender: ScopedStream; receiver: ScopedReceiver; after: number };
type ScopedIntent = {
	phase: ScopedPhase; role: ScopedRole; planDigest: string; operationId: string;
	sessionId: string; moveId: string; expectedHome: ScopedHome;
	hubMachine: MachineId; sourceMachine: MachineId; destinationMachine: MachineId;
	cursor: ScopedCursor;
};
type ScopedParent = {
	entity: "sessions" | "runs"; rowKey: string; originMachine: MachineId;
	changeId: string; sha256: string;
	evidence: "prefix" | "delta";
};
type ScopedPrefix = { home: { count: number; sha256: string } | null; parents: readonly ScopedParent[] };
type ScopedHeader = { version: 1; schema: 14; intent: ScopedIntent; cut: number; count: number; prefix: ScopedPrefix };
type ScopedFrame = { bytes: Buffer; byteLength: number; sha256: string };
```

`encodeScopedFrame(header: ScopedHeader, records: readonly RecordChange[], maxBytes: number): ScopedFrame` and `validateScopedFrame(frame: ScopedFrame, expected: ScopedIntent, maxBytes: number): ValidatedScopedExchange` live in `scoped-codec.ts`. `ValidatedScopedExchange` is an opaque readonly value with `header`, `records`, and `sha256`. The parser owns its records and does not retain a caller-writable buffer.

- [ ] **Write the failing tests.** Use whole, independently encoded fixture frames for invalid cases. Recompute the fixture digest for shape and scope failures so they reach the intended check.

| Test name | Required assertion |
|---|---|
| `accepts a scoped gap without accepting a normal batch gap` | With `after = 7`, `cut = 12`, original `seq` values `[8, 11]`, and matching worktree intent with a session parent proof, assert `expect(parsed.records.map(r => r.seq)).toEqual([8, 11])`. A normal batch with a gap still rejects. |
| `rejects the whole frame on a wrong plan or row scope` | Table cases include change of each identity field, another session's worktree put or delete, another session's home, a peer-authored home, and a memory frame on return. Assert the validator throws even when the first row is valid. |
| `rejects invalid bytes before returning a validated frame` | Cover length and digest mismatches, bad UTF-8, duplicate JSON keys, duplicate change IDs, unsafe integers, non-increasing sequence, `seq <= after`, `seq > cut`, and a count mismatch. Each case throws. A proof-only frame with `count = 0` can be valid. |
| `accepts the exact byte cap and rejects one byte more` | Assert `expect(frame.byteLength).toBe(262144)` for an exact-boundary fixture, then assert 262145 bytes or a smaller configured limit rejects without returning a prefix of the rows. |

- [ ] **Run red.** `bash "$CTL_RUN" packages/db-core/src/__tests__/roam-scoped-codec.test.ts`. Expect the sparse round trip to fail with no valid scoped result before the implementation.
- [ ] **Implement the scoped codec.** Encode one JSON header line and the original record lines in UTF-8 with a terminal newline. Bound the total bytes before parsing to `min(maxBytes, 262144)`, and reject nonpositive or noninteger limits. Check SHA-256, byte length, framing, exact object keys, safe integers, UUIDs, counts, and unique change IDs. Reuse `parseRoamJson` and `assertRecordChange`; require strictly increasing `seq` without requiring contiguity. Match every bound field to `expected`. Do not change `BatchHeader`, `validateBatch`, or their validation rules.
- [ ] **Validate the phase and scope together.** Return `mark-moving` is hub to remote source and home-only. Return `pull-source` is remote source to hub and worktree-only. Outward `push-destination` is hub to box and requires worktree, global homes plus `global_memory`, and the bound repo's `memory`. Outward `commit-home` is hub to box and home-only. Bind `expectedHome` to the session, move, phase, owner, and destination. Treat `session_homes` as hub-authored puts for only the named session. For worktree records match `writerSession` and the descriptor's session key. For memory require a null writer and explicit outward scope. Require a home proof exactly for the two global roles and parent proofs only for the worktree role. Require `after = 0` for an absent receiver. Check that the sender and receiver keys match. Reject duplicate parent keys and require a delta parent to name an actual put in the frame. Proof entries do not grant permission to write rows.
- [ ] **Run green and mutate.** Repeat the red command and require all cases to pass. Remove the worktree writer check from the scoped validator. `rejects the whole frame on a wrong plan or row scope` must fail on the other-session delete. Restore and rerun.

### A2. Export a bounded cut with prefix evidence

**Files:** Modify `packages/db-core/src/roam/export.ts`. Create `packages/db-core/src/roam/scoped-prefix.ts` and `packages/db-core/src/__tests__/roam-scoped-export.test.ts`. Reuse `packages/db-core/src/__tests__/roam-apply-fixture.ts` and `packages/db-core/src/__tests__/roam-fixture.ts` as fixtures without edits.

**Interfaces:** Consume A1 types and codec. Export `readScopedStoreIdentity(db: Db): ScopedPresentReceiver` and `readScopedCursor(db: Db, sender: ScopedStream, receiver: ScopedPresentReceiver): ScopedCursor` from `scoped-prefix.ts`. Export `scopedChangeDigest(record: RecordChange): string` and `scopedHomeDigest(records: readonly RecordChange[]): { count: number; sha256: string }` there for A3. Export `exportScopedExchange(db: Db, intent: ScopedIntent, policy: ExportPolicy, maxBytes: number): ScopedFrame` from `export.ts`. A failure to prove a cut throws before any frame is available to send.

- [ ] **Write the failing tests.** Use seeded file-backed stores. Record expected sequence numbers and change IDs before invoking scoped export.

| Test name | Required assertion |
|---|---|
| `selects only the moved session above a near-current cursor` | Seed two sessions with 2,000 interleaved old `run_events`. Set `after` to the last old event for the moved session. Write a new moved event, an unrelated put, a delete of a different moved event, then an unrelated final change. Assert transmitted IDs equal `[movedPutId, movedDeleteId]`, use the original sequences, and `cut` is the unrelated final sequence. Assert the already present session and required run are represented by bounded prefix proofs, not old event bodies. |
| `exports the exact ordered home suffix and its prefix proof` | Use a prefix at `E`, then two hub transitions `E+1` and `E+2` interleaved with another home's update. Assert only the chosen session's two original IDs are sent in order and the prefix count is 1. |
| `uses the same portable envelope as a later full export` | Export a supported `run_events` history reference with scoped export first. Compare each chosen record to the corresponding ordinary export by change ID, clock, and body. Confirm the local-only path text is absent from both. Repeat with full export first. |
| `reads the exact stream cursor without opening a writable store` | Seed two cursor rows for the same sender but different streams, for example 7 and 9. On a read-only handle assert exact stream A gives 7. A cursor for B must not be used to export A. An unavailable or quarantined required store yields no proof. |
| `refuses an unprovable cut without truncating the exchange` | Cover wrong sender stream, cursor ahead of head or in a gap, missing required parent, and a long memory delta larger than the cap. Assert no frame is returned and no partial wire cache changes survive. |

- [ ] **Run red.** `bash "$CTL_RUN" packages/db-core/src/__tests__/roam-scoped-export.test.ts`. Expect the selected IDs or cursor proof to be missing before export exists.
- [ ] **Read and select in one snapshot.** Use `roam_meta` for the store key, machine, and stream. Bind the actual file instance to an opaque SHA-256 of canonical path, device, inode, and nonzero filesystem birth time. Read the metadata and exact sender-pair cursor in one read transaction, without creating or migrating a store. Default to zero only for a ready schema 14 store with no row for that pair. A verified absent store is the adapter's separate case. In the export transaction compare `roam_meta` to the pinned sender, verify that `after` is a real prefix, take `cut = max(seq)`, and select only by descriptors and the bound store role in `(after, cut]`. Use the sequence primary key and existing entity and row-key index. Do not add a required index or scan unrelated stores.
- [ ] **Use the ordinary portable projection.** Extract the per-row projection and cache handling from `exportBatch` for both exporters. Preserve original IDs, HLCs, writer fields, deletes, and sender sequence. Use `wire_json` when present. Materialize missing normal-wire bodies under the same SQLite transaction and policy as regular export. An oversized or unprovable scoped frame yields no partial frame and rolls back any newly filled cache. Do not rebase its sequence to make a normal batch.
- [ ] **Build prefix evidence from the same cut.** For homes include a count and SHA-256 of the ordered matching hub-authored prefix, ignoring the receiver-local sequence and using the normalized home projection. Use canonical JSON with sorted object keys for each digest. For worktrees include the surviving `sessions` row and the `runs` rows needed by live selected events or dependent runs, including their required same-session run ancestors. Identify each parent by original change ID, key, origin, and digest. A selected put can prove a parent in the delta. Otherwise resolve the matching portable put at or below `after` and require that evidence at the receiver. If a required parent is missing, untracked, or outside this session, refuse. Do not include an unrelated ancestor session or copy old run-event bodies into the proof. A tombstone is not a surviving parent.
- [ ] **Run green and mutate.** Repeat the red command and require all cases to pass. Change the lower-bound predicate from `seq > after` to `seq >= after` and seed the cursor on the moved session's own event. `selects only the moved session above a near-current cursor` must fail with an old event or an invalid frame instead of the two expected IDs. Restore and rerun. Run `bash "$CTL_RUN" packages/db-core/src/__tests__/roam-codec.test.ts` to confirm ordinary contiguous batches still pass.

### A3. Commit scoped rows, prefix proof, and a local receipt together

**Files:** Modify `packages/db-core/src/roam/apply.ts` and `packages/db-core/src/roam/scoped-prefix.ts`. Create `packages/db-core/src/roam/scoped-receipts.ts`, `packages/db-core/src/__tests__/roam-scoped-apply.test.ts`, and `packages/db-core/src/__tests__/fixtures/roam-v14-open.mjs`. No changes to migrations, required layout, or generated triggers.

**Interfaces:** Consume `ValidatedScopedExchange`, `readScopedStoreIdentity`, and A2 digest functions. In `apply.ts` export `applyScopedExchange(db: Db, exchange: ValidatedScopedExchange, options: ApplyOptions & ScopedAdmission): ScopedReceipt`. `ApplyOptions` is the existing hub identity, time, replica effects, and session-home lookup used by normal apply. `ScopedAdmission` is `{ receiver: ScopedPresentReceiver; assertCurrent: () => void }`. The callback is synchronous and side-effect-free. It throws if plan, placement, or required home is no longer admitted. The adapter must supply the actual admitted receiver identity even for a store that began absent. `ScopedReceipt` in `scoped-receipts.ts` is `{ intent: ScopedIntent; receiver: ScopedPresentReceiver; cut: number; sha256: string }`. Export `readScopedReceipt(db: Db, operationId: string): ScopedReceipt | null`. Export `proveScopedPrefix(db: Db, exchange: ValidatedScopedExchange): void` from `scoped-prefix.ts`; it runs inside the caller's write transaction. Export `assertScopedReadBack(db: Db, exchange: ValidatedScopedExchange, options: Pick<ApplyOptions, "hubMachine"> & ScopedAdmission): void` from `apply.ts`. It checks durable row and home proof without requiring a scoped receipt, so the replay and full-sync paths can use the same check.

**Schema decision.** Core tables needed on open normally belong to the base schema and numbered migrations (`packages/db-core/src/migrate.ts:258-303`). The parity test scans both DDL sources for fresh-only tables (`packages/db-core/src/__tests__/schema-migration-parity.test.ts:266-301`). The migration fixture compares the complete fresh and migrated layouts and pins version 14 (`packages/db-core/src/__tests__/roam-migration.test.ts:48-68`). There is precedent for a table created on use: `Db.loadVec` uses `CREATE VIRTUAL TABLE IF NOT EXISTS` outside `migrate` (`packages/db-core/src/db.ts:413-417`). There is also precedent for adding local tables without a version bump: `migrate` repairs decision tables on version 14 (`packages/db-core/src/migrate.ts:213-252`, with the test at `packages/db-core/src/__tests__/schema-migration-parity.test.ts:147-181`).

Keep version 14. The receipt is needed only by scoped apply and is created on first successful use, not needed on fresh or migrated open. It has no capture trigger, descriptor, sync message, or required-layout entry. The old layout checks required columns, keys, indexes, and triggers, not an exact table list (`packages/db-core/src/roam/layout.ts:115-152`). A probe using the unmodified pinned `openDbAt` reopened each tier with the optional table at version 14 and rejected a store stamped 15. The regression test below repeats that check on stores written by the real scoped apply. An older build ignores the table and can continue normal sync using the unchanged ledgers and cursors. Roll back through full-sync reconciliation, not by dropping the table or trusting an old move receipt. Bumping the version would block older opens (`packages/db-core/src/db.ts:355-358`) and break schema parity at the sync handshake (`packages/roam/src/sync.ts:127-133`), requiring all machines to upgrade before the first move.

- [ ] **Write the failing tests.** Use real SQLite files and `createReplicaEffects`. Compare committed base rows, ledger rows by original ID, `roam_cursors`, `roam_receipts`, and the scoped receipt after reopening. Throw at a selected write through a test wrapper around real replica effects, not by replacing SQLite with a fake.

| Test name | Required assertion |
|---|---|
| `commits rows and receipt without changing normal sync state` | Apply an authorized put and delete. Assert the winning rows, tombstones, original envelopes, and receipt after close and reopen. Assert `expect(normalCursorRows()).toEqual(beforeCursors)` and `expect(normalReceiptRows()).toEqual(beforeReceipts)`. Assert known foreign run process fields are null and derived rows reflect the change. |
| `does not leave a receipt when a later row fails` | Throw on the second winning write. Assert the prior SQL values and ledger are unchanged and `expect(readScopedReceipt(reopened, op)).toBeNull()`. Repeat successfully; then present the same operation with changed digest or cut and assert refusal, not replay. |
| `accepts same-stream cursor advance and rejects a lower cursor` | Advance normal sync from advertised 7 to 9 between validation and apply. Assert matching seen envelopes are accepted once and the normal cursor stays 9. With observed 6 instead, assert no writes and no scoped receipt. Repeat with a different sender stream. |
| `rejects a replaced store with the same stream and cursor` | Replace and reopen the mapped DB file with a copy that has the same metadata and same normal cursor. Apply against the saved `readScopedStoreIdentity` result. Assert refusal and no receipt or writes in either file. |
| `rejects a covered cursor with a missing run dependency` | Give the receiver cursor 7 but no matching run, then a different-origin run, then the correct historic envelope with the live run deleted. Also omit the parent proof from an otherwise valid frame. Each refuses before commit. The matching live dependency and envelope permit the event. |
| `rejects a home prefix that omits an older epoch` | At a cursor covering `E`, delete or change the corresponding old envelope but leave the current projection intact. Assert the ordered prefix check refuses `E+1`. In the valid case require original IDs and exact `E`, `E+1`, `E+2` history, including state, owner, destination, move ID, and timestamp. |
| `does not regress a newer home on delayed replay` | After exact restored `E+2` is present, retry saved `E+1` both with and without its receipt. Assert refusal and `expect(readHome()).toEqual(restoredHome)`. When normal sync already applied an identical suffix and the expected home still matches, the duplicate is safe. |
| `rolls back a delete targeting another session` | First row is allowed. A second delete names that writer but uses another session's existing or tombstoned key. Assert both row views, ledger, normal sync tables, and scoped receipt are unchanged. |
| `opens a receipted schema 14 store with the pre-change opener` | For `global`, `repo`, and `worktree`, apply a real frame, close the candidate, and use the pinned older `openDbAt` in a fresh Node process. Assert exit 0, `user_version = 14`, no trigger drift, and a known ordinary row readable by the old code. Assert the scoped receipt is still present when the candidate reopens. A copy stamped 15 must fail with `Cannot open future core schema 15`. |

- [ ] **Run red.** `bash "$CTL_RUN" packages/db-core/src/__tests__/roam-scoped-apply.test.ts`. Expect the first apply to leave the requested rows and receipt absent. For the compatibility case use the archive command below. It must fail for lack of a real applied-and-receipted store, not because the baseline executable is missing.
- [ ] **Share the normal merger, not its cursor or receipt code.** In `apply.ts` extract the transactional merge loop and keep the normal call sites and outcomes unchanged. Reuse its authority, future-skew, envelope equality, immutable identity, HLC, version, tombstone, and derived-row handling. For scoped apply, check store metadata, file instance, and mapping fence in the `.immediate()` transaction before receipt lookup. Compare the observed identity to the admitted receiver and, if already present during observation, to the frame's receiver pin. Require the exact sender-pair cursor to be at least `after`. Re-prove admission, the stored home prefix, and required parents. Require the session parent and derive required run dependencies from the selected puts and their parent chain. An omitted or out-of-scope ancestor proof is a failure, even with a covering cursor. Check known ownership on scoped deletes. An inbound relayed worktree row on return may count only as a proven existing identical envelope. It cannot grant an independent write. A required row skipped by authority without equivalent evidence aborts. Keep the ordinary peer skip and first-home conflict writes in normal mode only. Those diagnostics also use `roam_cursors`.
- [ ] **Write exact proof and receipt in the same transaction.** Compare historical envelopes without receiver-local sequence numbers. Check stored parent evidence by change ID and digest. Use `assertScopedReadBack` after clearing the import flag inside the transaction and on replay. Outside apply, use a read-only snapshot for the proof. Require matching ledger envelopes. For each affected key require a valid winning projection or tombstone, and for each required parent require a live row with the expected key, session, and origin. For either global role, require the stored hub-authored chain to match the proved prefix followed by the exact frame suffix. Require exact expected home. Recheck admission before accepting a receipt. Create `roam_scoped_receipts(operation_id TEXT PRIMARY KEY NOT NULL, receipt_json TEXT NOT NULL)` on first write inside the same transaction. A missing table reads as no receipt. The operation key is stable, and the stored intent, actual receiver, cut, and digest must all match on replay. Do not make conflicting bytes a second entry for the same operation. Return only after commit. Run `effects.committed` after apply and retry the catalog refresh when replay verifies a store whose commit effect may have been lost. The receipt alone is not a home or placement proof.
- [ ] **Run green and mutate.** Repeat the red command with the baseline fixture and require all cases to pass. Mutate the path to assign `cut` to the normal cursor, to accept prefix proof without reading the parents, and to stamp `user_version = 15` on first receipt. The named tests `commits rows and receipt without changing normal sync state`, `rejects a covered cursor with a missing run dependency`, and `opens a receipted schema 14 store with the pre-change opener`, respectively, must fail. Restore each change before the next mutant. Run the following existing files separately and require all tests to pass:

```bash
bash "$CTL_RUN" packages/db-core/src/__tests__/roam-merge.test.ts
bash "$CTL_RUN" packages/db-core/src/__tests__/roam-replay.test.ts
bash "$CTL_RUN" packages/db-core/src/__tests__/roam-migration.test.ts
bash "$CTL_RUN" packages/db-core/src/__tests__/schema-migration-parity.test.ts
```

For the older-open fixture, archive the pre-change DB source from the local pinned commit into a fresh fixture directory under the current worktree. `WAVE1_WORK_DIR` is a private working directory in that worktree, not a second checkout or a user data root. The fixture entry uses the extensionless TypeScript import hook pattern in `roam-migration.test.ts:224-233` to load only archived `openDbAt` and `validateRoamLayout`. The baseline must not import current implementation files. Pass the fixture's global root to the child. Keep this case conditional on the supplied archive for shallow checkouts, but require a run with the archive and no skip for the lane handoff. Do not fetch a release during a test.

```bash
export ROAM_V14_SOURCE="$WAVE1_WORK_DIR/roam-v14-source"
mkdir -p "$ROAM_V14_SOURCE"
git archive 62f020da4ba6af7d4712ec601bb98aad1080b20c packages/db-core/package.json packages/db-core/src | tar -xf - -C "$ROAM_V14_SOURCE"
bash "$CTL_RUN" packages/db-core/src/__tests__/roam-scoped-apply.test.ts
```

### A4. Admit and replay the same transfer through isolated ports

**Files:** Modify `packages/roam/src/relocate/adapters.ts` next to `ExactRelocatePorts`. Create `packages/roam/src/relocate/scoped-transfer.ts` and `packages/roam/src/__tests__/relocate-scoped-transfer.test.ts`. Read the gate in `packages/roam/src/relocate/remote.ts:149-166` and the retry in `packages/roam/src/stores.ts:211-223`; do not change those files.

**Interfaces:** In `adapters.ts`, define `ScopedRelocatePorts` as a separate port, not a member of `RelocatePorts`, the factory result, or the runtime. In `scoped-transfer.ts` export `prepareScopedTransfer(request: ScopedTransferRequest, ports: ScopedRelocatePorts): Promise<ScopedTransferResult<PreparedScopedTransfer>>` and `receiveScopedTransfer(request: ScopedTransferRequest, frames: readonly ScopedFrame[], ports: ScopedRelocatePorts): Promise<ScopedTransferResult<readonly ScopedReceipt[]>>`. Use A1–A3 interfaces as written. Also export `assertScopedMemoryStores(globalDb: Db, placement: SessionPlacement, expected: { global: ScopedPresentReceiver; repo: ScopedPresentReceiver }): void` from `scoped-transfer.ts`. It is the local read-only memory binding check, shared by sender and receiver fixtures.

```ts
type ScopedTransferRequest = {
	plan: RelocatePlan; phase: ScopedPhase; expectedHome: ScopedHome;
	cursors: readonly ScopedCursor[]; maxBytes: number;
};
type PreparedScopedTransfer = { frames: readonly ScopedFrame[] };
type ScopedTransferResult<T> =
	| { kind: "verified"; value: T }
	| { kind: "full-sync-required"; reason: "bounds" | "proof" | "mapping" | "memory-binding" }
	| { kind: "uncertain"; reason: "apply" | "read-back" };
```

The port provides trusted `hubMachine: MachineId` and `now(): number`. Define the remaining methods as `inspect(request: ScopedTransferRequest, intent: ScopedIntent): Promise<ScopedStoreAccess>`, `assertMemoryStores(request: ScopedTransferRequest): void`, `saved(operationId: string): Promise<ScopedFrame | null>`, and `save(operationId: string, frame: ScopedFrame): Promise<void>`. `save` is write-once for that operation. For outward memory, the fixture's `assertMemoryStores` calls the actual binding check for both verified participants during preparation and for the box during receive. `ScopedStoreAccess` provides `sender: ScopedStream`, `openSender(): { db: Db; policy: ExportPolicy; close(): void }`, `openReceiver(): { db: Db; receiver: ScopedPresentReceiver; effects: ReplicaEffects; sessionHome(id: string): ReplicationHome; assertCurrent(): void; close(): void }`, and `assertReady(stage: "inspect" | "write" | "read-back"): void`. The access object is plan-bound and exposes no arbitrary SQL or path from a request. Ports have fixture implementations only. `inspect` and `assertReady("inspect")` verify read-only eligibility including the receiver pin and mapping. `assertReady("write")` additionally checks the phase home where required. `assertReady("read-back")` proves the applied home and placement are still exact.

- [ ] **Write the failing tests.** Use actual fixture DBs, mapping fence rows, and captured frames. A fixture port can change the observed mapping or fail an acknowledgment at a specific boundary. Assert read-back and durable store state, not just call counts.

| Test name | Required assertion |
|---|---|
| `keeps frozen frame bytes across repeated preparation` | After export write a newer row, advance a cursor, and restart the fixture ports. Replay with the saved intent uses `expect(replay.frames.map(f => f.sha256)).toEqual(first.frames.map(f => f.sha256))` and byte-for-byte identical frames. Reusing the operation with a changed cut or proof refuses. A new move can start with the higher cursor. |
| `rejects a bad final frame before any store is written` | Give valid global and worktree frames and an invalid repo frame, then repeat with a quarantined required repo. Assert a refusal, no writable open or receipt, and all prior row views unchanged. An unrelated quarantined store outside the roster does not block the valid control. |
| `reopens once on a mapping fence and refuses a different target` | Fence the original receiver at apply. One reopen after the same admitted file becomes usable gives a receipt and correct rows. A different file, different incoming plan, or fence on the second attempt gives no acknowledged write. Assert both files' contents. |
| `requires full sync when the effective repo binding changes` | Observe the planned repo, then redirect the session binding to a different verified or unreadable store. Assert `expect(result).toEqual({kind: "full-sync-required", reason: "memory-binding"})` before any store is written. Do not use the cwd repo instead. |
| `does not create a store during absent cursor observation` | Observe a proved missing, authorized worktree. Assert `after = 0` and no file until receive. If a different DB appears at the same path before authorized initialization, assert refusal, no receipt, and that DB is unchanged. An unreadable path is not a proved absence. |
| `refreshes the hub catalog after a durable worktree receipt` | Receive a valid return delta. Assert `roam_locations` contains the exact store for the session, including after committed effect failure and replay. No `lastSyncAt` or normal cursor moves. |

- [ ] **Run red.** `bash "$CTL_RUN" packages/roam/src/__tests__/relocate-scoped-transfer.test.ts`. Expect no verified prepared exchange or durable read-back from the isolated helper.
- [ ] **Derive the exact roster and intent.** Use `parsePlan` and verified phase and participants. Require an originally running source. Derive moving `E+1` or committed running `E+2` with `updatedAt = plan.startedAt`, as in `relocate.ts:21-28`. Compute the plan digest from canonical JSON of the parsed plan and each operation ID as SHA-256 of `[moveId, phase, storeKey]`. No remote input chooses a store path. Outward push uses the planned `global`, `worktree:<repoKey>:<workspaceId>`, and effective `repo:<repoKey>` keys. In `assertScopedMemoryStores`, use the same `getBinding` and `repoRoot(target) ?? paths.projectRoot(target)` resolution that the host uses. Resolve `repo.db` for that target and compare the actual read-only DB identities to the planned global and repo stores. Do not copy or change bindings. If a different binding or a not-yet-created checkout makes the effective store unprovable, require full sync. Final row selection needs a verified stopped source and frozen worktree membership for this session at the plan's source epoch. A home-only publication needs the exact hub grant and, for `mark-moving`, does not require the later stop proof.
- [ ] **Separate preparation from effects.** Resolve verified cursor and placement evidence before exporting. Use `readScopedCursor` with A2's store identity for a present receiver. A missing worktree uses zero only for the exact admitted placement, checked without creation. At receive open it only through the exact incoming authorization. Require a fresh empty store on first initialization. Persist which actual receiving instance was created for that plan and operation so replay can prove the same instance even if normal sync advanced. Require a mapped store or an exact incoming plan, not just a valid key. A different DB at either path is a proof failure, not a reason to redirect writes.
- [ ] **Save frozen frames and validate together.** Persist each bounded frame before it can be delivered. A retry reads the saved frame and original intent and cut, not another export. Preserve the digest and scope when a normal cursor advances. Validate the exact roster, all frame bytes, total size, and read-only admission for all stores before any writable open. Larger exchanges require full sync, not partial truncation. Preflight against compatible home state and exact placement before opening any writable store. The box can still be at `E` at this point. Apply `global` first. Require exact `E+1` at the worktree and repo write boundaries. Recheck the outward binding before each write and read-back. Reopen once on `MappingFenceError` and repeat proof on the new handle. At the end re-read each scoped receipt and call `assertScopedReadBack` for every required store. After the first possible durable effect return `uncertain` on missing proof or reply. Only the exact replay or full sync plus exact read-back can settle it. Close handles and release resources on every return.
- [ ] **Run green and mutate.** Repeat the red command and require all cases to pass. Return immediately on the first `MappingFenceError` without reopening. `reopens once on a mapping fence and refuses a different target` must fail because the unchanged admitted store never gets its receipt. Also test the variant that accepts a changed repo binding by reading the cwd store; `requires full sync when the effective repo binding changes` must fail. Restore both. Run `bash "$CTL_RUN" packages/roam/src/__tests__/relocate-adapters.test.ts` to check the legacy ports, then the bundle gate.

### A5. Compare recovery and first prompts with full sync

**Files:** Create `packages/roam/src/__tests__/fixtures/relocate-scoped.ts`, `packages/roam/src/__tests__/relocate-scoped-recovery.test.ts`, and `packages/host/src/__tests__/roam-scoped-first-prompt.test.ts`. Modify `packages/roam/src/__tests__/relocate-transfer.test.ts` to reuse its existing local Git and transcript fixture. Do not edit production hooks, artifacts, installation, or sync.

**Interfaces:** Use A4's helpers and the unchanged legacy `exportBatch`, `validateBatch`, and `applyBatch`, or the existing `createSync` fixture transport around those APIs. The fixture exports `makeScopedComparison(): ScopedComparison`, creating independent file-backed receiver sets from equal baselines, one for scoped apply and one for normal replication. Expose both sets' global, repo, and worktree `Db`s, close and reopen operations, prepared frames, and the normal sync runner. `compareMovedState(scoped: ScopedComparison["scoped"], full: ScopedComparison["full"], sessionId: string): void` compares sorted stable row values, tombstones, and the original normalized home envelopes by sequence of application. Compare original IDs, schema, body, and clocks, not receiver-local sequence numbers, timestamps for diagnostics, or receipt table contents.

- [ ] **Write the failing tests before building the comparison fixture.** Compare to both an independent full-sync control and literal expected state. Use fixed timestamps and per-store roots. Use a fresh `registerHooks` instance per receiver and call the actual `before_agent_start` hook with installed session ID, file, and cwd. Do not mock memory selection. Use the same fixture-transcript and Git input, not a fabricated install receipt.

| File and test name | Required assertion |
|---|---|
| `relocate-scoped-recovery.test.ts`: `normal sync fills the unrelated gap after scoped apply and a lost reply` | Seed both branches by normal sync at `E`, including the long interleaved session prefix. Apply scoped `E+1` and final worktree deltas, with puts and deletes on the moved session and at least one unrelated update between them. Drop each store reply in turn after commit, close and reopen, and reconcile with ordinary full sync using identical envelopes. Before catch-up the unrelated update is absent and the normal cursor is unchanged. After it, assert exact home history, expected tombstones, no duplicate IDs, all unrelated updates present, and normal cursor at the real full cut with normal receipts. Repeat with full sync advancing a cursor before scoped apply. |
| `relocate-scoped-recovery.test.ts`: `recovers on either side of every store commit` | For global, worktree, and repo in turn, fail before commit and drop reply after commit. Observe the exact committed prefix on reopen. A missing scoped receipt never satisfies scoped read-back. Replay the saved operation or run ordinary full sync and prove the same rows and home as the control without requiring a scoped receipt. Assert later unsent stores have no scoped receipt until they actually apply. |
| `relocate-scoped-recovery.test.ts`: `late moving publication cannot outrun undo` | Withhold restored `E+2` from the box, deliver old `E+1`, and assert a non-runnable moving home and no new membership grant. The hub's exact `E+2` check declines the stale acknowledgment. Reconcile under ordinary full sync, then send `E+1` again and assert exact restored `E+2` and unchanged history. This does not claim a live launch test. |
| `roam-scoped-first-prompt.test.ts`: `first prompt matches full sync after scoped global and bound repo deltas` | Start with `Delete this old fact` present on both receivers. Add `New global fact` and `New bound repo fact` and delete the old row. Bind to a different worktree of the same planned repo. Run scoped and full transfers, with background sync disabled until after the first hook. Assert `expect(scopedPrompt.sections.spider_memory).toBe(fullPrompt.sections.spider_memory)` and require both new facts present and the deleted fact absent. Confirm the effective binding resolves to the planned store. |
| `roam-scoped-first-prompt.test.ts`: `unproved or oversize repo delta waits for full sync before the first prompt` | A binding to a different mapped repo or an over-cap repo delta has no verified scoped prompt admission. Put `Wrong cwd fact` only in the cwd repo for the binding case. Run the unchanged awaited full sync for the effective store and assert the first prompt matches the control and omits the cwd fact. Return adds no memory barrier. On return normal replication leaves peer-authored active memory staged on the hub, not in the active prompt. |
| `relocate-transfer.test.ts`: `scoped rows preserve the saved transcript and workspace on full-sync recovery` | Use the same immutable capture IDs and real `resolveVerifiedArtifact` and `installLocalSession` on both branches. Drop a scoped row acknowledgment, recover rows with full sync and read-back, then continue through the existing artifact helpers. Assert transcript history digest and body bytes, HEAD, index tree, staged, unstaged, and untracked file bytes match the unchanged full-sync path. Do not compare destination-specific headers or paths as if they were portable. |

- [ ] **Run red.** Run each file on its own. Start with a full-sync-only candidate for the unrelated-gap check. It must expose the unrelated update before catch-up. For reply-loss recovery, withhold reconciliation and confirm the candidate differs from the control. For the prompt and transfer cases assert that the scoped branch obtains the required receipts before continuing. Existing transfer cases must remain runnable.

```bash
bash "$CTL_RUN" packages/roam/src/__tests__/relocate-scoped-recovery.test.ts
bash "$CTL_RUN" packages/host/src/__tests__/roam-scoped-first-prompt.test.ts
bash "$CTL_RUN" packages/roam/src/__tests__/relocate-transfer.test.ts
```

- [ ] **Build the comparator.** Use real legacy batches to create the shared initial cursor on both receiver sets. Read outputs from both sets after reopening. Run explicit full sync even when a scoped receipt exists. Call `assertScopedReadBack` on the saved frames after ordinary sync to prove recovery without manufacturing a scoped receipt. Do so before advancing the phase home. After undo, verify restored `E+2` instead of trying to acknowledge `E+1`. Include both directions: hub-authorized homes and outward memory, and box-authored worktree changes on return. If the test quarantines an unrelated store, repair or remove that fixture condition before testing normal catch-up. Do not make normal sync skip quarantined required stores. The fixtures can drive proof and read-back without a real launch or a new RPC. Keep existing capture, exact install, and config-hold checks on the control path.
- [ ] **Run green and mutate.** Repeat the three red commands separately. Remove the final ordinary sync after an uncertain row reply from the fixture's recovery path. `normal sync fills the unrelated gap after scoped apply and a lost reply` must fail on the missing unrelated update, not on setup. Exclude the bound repo delta from the isolated transfer roster. `first prompt matches full sync after scoped global and bound repo deltas` must fail at prompt admission or on the missing repo fact. Restore the code and rerun the three files green. Run `bash "$CTL_RUN" packages/roam/src/__tests__/sync.test.ts` and `bash "$CTL_RUN" packages/roam/src/__tests__/sync-row-authority.test.ts` separately. Lane A ends when these comparisons prove catch-up, exact home history, and first-prompt equivalence, not when a receipt alone exists.

## Lane B: Indexed exact-ID catalog lookup

### B1. Look up exact location evidence without opening the catalog

**Files:** Modify `packages/roam/src/relocate/session-catalog.ts`. Create `packages/roam/src/__tests__/relocate-session-catalog.test.ts`. Read `packages/roam/src/commands.ts:110-115`, but do not modify it or the CLI.

**Interfaces:** Export `lookupExactRelocateSession(globalDb: Db, target: string): { sessionId: string } | null`. A hit is an ID for selection, not source ownership or permission to move. A miss means the caller must use `v0SessionCatalog` and `resolveControlSession` unchanged; never treat a miss as a command refusal by itself.

- [ ] **Write the failing tests.** Use migrated SQLite fixtures and real location rows. Count project and worktree DB opens at the read boundary, not the number of registered rows returned by a mock.

| Test name | Required assertion |
|---|---|
| `selects exact location evidence ahead of a colliding name without opening stores` | `roam_locations` contains `session-alpha`. Another registered session has name `session-alpha`. Assert `expect(lookupExactRelocateSession(db, "session-alpha")).toEqual({sessionId: "session-alpha"})` and zero project or worktree opens. The full catalog resolves the same exact ID. |
| `misses a deleted or malformed location` | For empty and invalid `stores_json`, assert the helper returns `null`. The unchanged fallback sees whatever the existing catalog sees. Do not assert the shortcut repairs or deletes the location. |
| `leaves prefix ambiguity and not-found to the catalog` | `session-a` is a prefix for `session-alpha` and `session-alt`, but not a stored ID. Assert `expect(hit).toBeNull()` and legacy resolution returns `ambiguous-session` with both IDs in order. A full-looking unregistered ID yields `session-not-found` from the fallback. |

- [ ] **Run red.** `bash "$CTL_RUN" packages/roam/src/__tests__/relocate-session-catalog.test.ts`. Expect the exact location hit to come back null until the helper exists.
- [ ] **Implement the indexed read.** Query `roam_locations` with `WHERE session_id = ?` using its primary key. Use `parseLocationStores` for the nonempty list evidence. An absent, deleted, or malformed location is not a fast hit. Do not infer existence from spelling, a name, or a prefix. Do not open project DBs or change `v0SessionCatalog` behavior on a miss. Use `EXPLAIN QUERY PLAN` to check a primary-key search, without pinning a specific SQLite index name in the test.
- [ ] **Run green and mutate.** Repeat the red command and require all cases to pass. Change the lookup to match an ID prefix. `leaves prefix ambiguity and not-found to the catalog` must fail because `session-a` becomes a hit. Restore and rerun.

### B2. Verify one registered local hint and prove the open bound

**Files:** Modify `packages/roam/src/relocate/session-catalog.ts` and `packages/roam/src/__tests__/relocate-session-catalog.test.ts`. Do not add a table, index, registry writer, or CLI connection.

**Interfaces:** Keep B1's signature. Use `getBinding(globalDb, target)` as an optional indexed hint into `projects.project_key`. A binding is not session evidence. Use the existing `readAvailableProjectDb` and the `sessions.id` primary key to verify it. Use the local machine ID from the global store's `roam_meta` for the origin check. Do not require a seeded worktree key.

- [ ] **Write the failing tests.** Register a real local project session that has no `roam_locations` row. Include a large synthetic catalog with at least 256 project registrations and representative worktree replicas. Use real stores for the bound path, one conflicting name, and a few readable and unavailable neighbors. Count opens so the test does not depend on host speed.

| Test name | Required assertion |
|---|---|
| `finds an unhomed exact ID using one verified registered project` | A binding names the project, whose schema 14 DB has matching local metadata and `sessions.id` plus `origin_machine`. Assert exact ID and one read-only open. The ordinary full catalog resolves the same ID. |
| `falls back without changing store bytes or registry, allowing WAL side files` | Try a missing DB, wrong local metadata, path refused by the existing safe reader, row with only a matching name, and a registered project with no exact ID. Assert no fast hit, no change to the main store bytes, and no registry writes. A read-only open of a closed WAL-mode store can create `-wal` and `-shm` side files; the full catalog can do so too. Then exercise the unchanged fallback. It must retain its skip count, ambiguity result, or unsafe-path refusal as appropriate. |
| `keeps exact hits bounded as the catalog grows` | Assert `expect(locationOpens).toBe(0)` and `expect(hintOpens).toBe(1)` on both small and large catalogs. Add an unindexed registered session with no binding and a colliding name. Assert the helper misses and the legacy fallback still finds the ID or reports the original ambiguity. Record query plans and opens, not a timing assertion in Vitest. |

- [ ] **Run red.** `bash "$CTL_RUN" packages/roam/src/__tests__/relocate-session-catalog.test.ts`. Expect the unhomed exact ID to miss while B1 tests pass.
- [ ] **Implement the verified hint.** After a location miss, use `session_bindings.session_id` and `projects.project_key` equality lookups. Obtain the registered `db_path`, not a path built from the target string. Open the one path read-only and check schema 14, local machine metadata, and `SELECT id, origin_machine FROM sessions WHERE id = ?`. Allow an unset store key or a worktree key. Treat no binding, no registration, expected read errors, and a stale hint as misses. Treat a `STORE_PATH_SYMLINK`, `STORE_PATH_TYPE`, `STORE_PATH_NONCANONICAL`, or `STORE_PATH_OWNER` from the exact hint as a miss, never as proof. Leave the existing slow path to report any unreadable DB notice or unsafe-path refusal when used. Close the handle on success and failure. Do not use `resolveProject`, which may register a project, or inventory other stores. Keep format, notices, and command behavior unchanged because nothing calls this helper in production yet.
- [ ] **Run green and mutate.** Repeat the red command and require all cases to pass. Treat the binding itself as proof and return `target` without reading the exact local session row. `falls back without changing store bytes or registry, allowing WAL side files` must fail. Restore and rerun. Run `bash "$CTL_RUN" packages/roam/src/__tests__/relocate-cli.test.ts` to check the existing CLI behavior, then run the bundle gate. Lane B ends when the synthetic catalog proves zero opens for a location hit, one for a verified hint, and no loss of existing resolution behavior on a miss. The full 0.55 s CLI envelope still needs measurement after wiring.
