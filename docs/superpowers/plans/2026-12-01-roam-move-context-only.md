# Context-only roam move implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move a Pi session and its Spider context to an approved empty box folder and back without moving workspace files.

**Architecture:** Keep the hub's home fence and the existing batch and transcript transports. The destination proves its own folder and database locators, and db-core supplies those locators to Pi and replication. The move commits only after the actual receiving stores cover the frozen source cuts.

**Tech stack:** TypeScript, Node.js built-ins, SQLite, Pi JSONL, Herdr, Vitest, and Linux CI.

**Spec:** [Move the session and its context, not the workspace](../specs/2026-12-01-roam-move-context-only-design.md). Paths and symbols below refer to the implementation at `de9a59715a3b42a71ac83d7712f939099520701d` unless marked as new.

## Global constraints

- Preserve the session ID, history origin, exact transcript leaf, and prior body. Home epochs are `E+1` for the move and `E+2` for arrival. A stopped arrival stays stopped.
- Transfer one transcript and eligible project and repo rows. Keep ordinary home and global replication. Do not copy DB files during a move, Git data, other transcripts, agent settings, or credentials. Treat the transcript and batches as private, not redacted.
- Keep native hub stores in place and use the destination's sign-in. Only an approved directory creation may write outside the box roaming root during a move. Do not create any directory on the hub to receive a move.
- Use mode `0600` for the policy and `0700` for new arrival directories. Each path component must be valid UTF-8 in NFC and 1 to 255 bytes. Allow at most two levels below an approved parent. Do not follow symlinks or choose another name.
- Keep the helper limited to built-in dependencies. Use the existing hub route, owner-approved release hash and unit, and local enable procedure. Do not change Herdr core or copy a profile as part of this work.
- No Git fallback or parallel move protocols. Remove live workspace callers, their implementation, and their obsolete tests in the same PR that switches the protocol. Preserve non-move Start and Stop for old boxes with no unresolved holds.
- Run Vitest one file at a time through the local single-file runner with `--maxWorkers=1`. For each task, run the named RED test before editing production code, repeat it after the fix, and show that a targeted mutation fails before restoring the fix. Never mutate a shared checkout. Run `npm run typecheck` once at the end of the PR, and run `npm run build:roam` plus `node --input-type=module -e 'import {assertRoamBundle} from "./scripts/check-roam-bundle.mjs"; await assertRoamBundle(process.cwd(), { requireHelper: true })'` when box code changes. Run `packages/roam/src/__tests__/provision-legacy-inventory.test.ts` if you change the bootstrap script. Run packaged stories only in Linux CI.
- Each task lists the exact single-file inputs to the runner. Run its RED case with `-t '<test name>'`, expect the stated assertion to fail, then run each listed file without a filter and expect exit 0. Commit the task's explicit paths with `git commit -F <message-file>`, scope the subject, and keep each message line at most 72 characters. Add a `Release-note:` trailer to a user-facing fix.

## Acceptance edge cases

1. A newer export overtakes a frozen cut. Acceptance still requires the right stream and a committed cursor at or beyond the saved cut, not the newest export (Task 2).
2. A second process creates the leaf just before the reserved `mkdir`. The move refuses and does not adopt the leaf (Task 4).
3. A move commits and the note write succeeds, but the reply is lost. A supervisor or manual Start never appends the note again (Task 9).
4. A box worktree uses the right repo key but its DB file has been replaced. New Pi processes refuse without opening a native DB (Task 13).
5. A clone's checked-out branch is clean and pushed, but another branch has a local commit. Teardown names the folder and leaves it alone (Task 14).

### Two round-trip regressions required for Release A

- **Rows arrive after the home.** Today [`checkLaunchReady`](../../../packages/roam/src/relocate/local.ts#L637-L690) queries a mapped checkout DB after the running home can commit. [`pushDestination`](../../../packages/roam/src/relocate/adapters.ts#L299-L309) calls general sync, not a proof of the required row in the DB launch opens. Task 8 makes destination read-back of the exact session row and its `origin_machine` a precondition for commit, in addition to the two cursor checks. Task 9 keeps that proof through Start and retries transient DB contention within the same readiness budget. Periodic sync is never what makes a committed arrival launchable.
- **Return races the arrival's state lock.** [`withSessionState`](../../../packages/roam/src/relocate/local.ts#L570-L577) does not pass a lock timeout. [`withProcessLock`](../../../packages/herdr/src/sessions/registry.ts#L236-L265) defaults to five seconds, and [`stop`](../../../packages/roam/src/relocate/local.ts#L811-L836) turns `lock-occupied` into `session-busy`. This proves the short acquisition budget, not who held the lock in the incident. Task 9 waits on the existing state lock using the Stop readiness deadline, then rechecks the exact home and owner under the lock. The lifetime Pi ID and file leases are separate and must not be released to make this pass.

## PRs and release boundaries

| PR to `main` | Tasks and dependency | What runs on a box | What the trial needs and how to verify it |
| --- | --- | --- | --- |
| 1. Prepare transcript, batch, and folder operations | 1–4. Land them before the protocol switch. | No new behavior. Add tested, uncalled operations. No box installation. | In CI, exercise a frozen transcript and two-store transfer between fixture databases, then prove a single permitted empty leaf. Existing move, Start, and Stop still pass. |
| 2. Switch to context-only moves | 5–12. Land as one complete change after PR 1. | **Release A: trial cutover.** Changes helper, CLI, supervisor, and extension on both participants. Remove the workspace move in this release. | This is the first deployable trial. Pass R18 on Linux and verify an existing migrated home separately. On an approved box, move a running session into the matching empty folder, read its todo and memory, clone as the agent, send a message on the installed intercom path, add a todo, and return. Verify the continued transcript, unchanged hub files and index, the new todo, and pending returned repo memory. No box file edit appears on the hub. |
| 3. Add nested paths, overrides, and teardown | 13–15. Land after PR 2. | **Release B: extended box policy.** Batch these changes into one approved box install. | Not required for the first trial. In CI prove two-level allocation, a private start folder, private stores in linked worktrees, and safe teardown. Repeat the simple round trip with the new release before expanding enrollment. |

Release A does not enable nested or override placement. Refuse an over-depth path or a matching or required override before Stop, with no ordinary-folder fallback. Release B enables the full schema. Do not deploy PR 1 or intermediate PR 2 commits to boxes. If expanded intercom is ready before the trial, include its final artifacts in Release A by agreement. Otherwise test the currently supported direction on Release A, from the hub to the moved session and back as a threaded reply, and include expanded intercom with Release B if ready. Do not add a direct route or a temporary protocol for the trial.

### File ownership and parallel work

| Concern | Owner |
| --- | --- |
| Exact Pi bytes and one arrival record | `packages/roam/src/session-file.ts` (1); move/install and all Start entry points (9) |
| Frozen cuts on production batch transport | `packages/roam/src/sync.ts` (2); authorization and production move wiring (8) |
| Logical path, policy, and folder identity | New `packages/roam/src/relocate/{logical-path,move-policy,folder-registry}.ts` (3–4); nested paths and overrides (13); teardown (14) |
| Store catalog and native or private paths | `packages/db-core/src/{paths,registry,private-worktree-files}.ts` and `packages/db-core/src/roam/{store-links,reads,repo-map,schema}.ts` (5–6, 10, 13) |
| Host and agent file routing | Host, context, organism, and subagent callers listed under db-core (7); packaged fixtures (12, 15) |
| Protocol switch and retained data | Move ports and helper (8–9); cutover and legacy deletion (10–11); guide and CLI acceptance (12, 15) |

Tasks 1, 2, and 3 can start independently. Task 4 follows Task 3. After Task 5 publishes the db-core interfaces, Tasks 6 and 7 can work in separate checkouts (replication inventory versus Pi consumers). Tasks 8–11 share runtime files: integrate in numeric order. Task 12 can prepare fixture commits separately after the interface in Task 5 is fixed, but integrate its stopped fixture after Task 8. Task 13 owns the folder and resolver code before Task 14 enables removal. Task 15's packaged fixtures can be written against Tasks 13 and 14's contracts in a separate checkout.

### Coordination with intercom

The companion plan, `docs/superpowers/plans/2026-12-01-roam-intercom-any-machine.md`, names shared files. The expected intersection is `packages/roam/src/{cli,local-diagnostics}.ts`, `packages/roam/src/relocate/{adapters,relocate,runtime,service,types}.ts`, `packages/roam/src/__tests__/{relocate-fakes.ts,relocate.test.ts}`, `packages/host/src/extension.ts`, `packages/host/src/roam/relocate-admission.ts`, `packages/herdr/e2e/controls/roam-story-gate.json`, and `docs/guide/roaming.md`. Compare changed paths again before assigning work. Also verify the shared behavior across `relocate/home.ts`, the helper negotiation, and the R19 fixture, even if only one PR edits those files.

Land or carry the intercom first-home fence port and its race tests before Task 8 changes first contact. Preserve the fence under `withSession` immediately before first-home initialization, after capability checks. Release it only by the intercom plan's no-home rule after a failure. Integrate the remaining intercom admission and registration edits after Task 7 fixes the resolver. Keep capability checks independent and keep the new intercom story separate from R19. Combine releases only if the delivered artifact passes both sets of checks.

## Wire and local data contracts

The contracts below are shared between tasks. Use `StoreKey`, `MachineId`, and the existing session and move ID types. Define `FolderIdentity` and `LogicalPath` in `logical-path.ts` in Task 3, then `MoveStores`, `NativeOrigin`, and `MoveTargetRequest` in `folder-registry.ts` in Task 4. Task 2 defines `StoreCut`. Task 8 defines the placement in `relocate/types.ts`.

```ts
type FolderIdentity = { path: string; dev: string; ino: string }; // decimal bigint strings
// Ordered, exactly one worktree key and one repo key. Global is not a move-store key.
type MoveStores = readonly [
  worktree: Extract<StoreKey, `worktree:${string}:${string}`>,
  repo: Extract<StoreKey, `repo:${string}`>,
];
type LogicalPath = readonly [string, ...string[]];
type NativeOrigin = { machineId: MachineId; folder: FolderIdentity; file: string };
type PlacementV1 = {
  version: 1; sessionId: SessionId; machineId: MachineId; historyMachine: MachineId;
  logicalPath: LogicalPath | null; // null only for a converted settled legacy home
  cwd: string; file: string; stores: MoveStores; nativeOrigin: NativeOrigin | null;
};
type StoreCut = { key: StoreKey; sender: MachineId; streamId: string; through: number };
type MoveTargetRequest = {
  moveId: RelocateId; sessionId: SessionId; sourceMachine: MachineId;
  expectedEpoch: number; logicalPath: LogicalPath; stores: MoveStores;
  verifiedHubProject?: LogicalPath; // relative native project root for override matching only
};
```

Persist `PlacementV1` in `relocate-managed`. Keep the original native proof on the hub, keyed by session ID. Do not send the hub's absolute folder, file path, or directory identity to the box to resolve a target. `MoveTargetRequest` is the input to destination selection. Return a locally proved `PlacementV1` and bind it to the saved plan. A helper accepts later transfer phases only against its saved local decision and the enrolled hub and epoch, not against an unverified path supplied in a plan. Keep `RelocatePlan` as `{ version: 1, moveId, source, sourcePlacement, destinationPlacement, startedAt }`. Keep `RelocateCheckpoint` as `{ version: 1, plan, completed, captured, installed, terminal, result, destinationCuts }`. `destinationCuts` is `readonly StoreCut[]` and is empty until pinned. `CapturedSession` is `{ session: SessionManifest; transcriptArtifact: ArtifactManifest; sourceCuts: readonly StoreCut[] }`. The install receipt stores the exact locator and cursor read-back. Do not put workspace fields in these records.

### Box policy v1

Read `roam/move-policy.json` and `roam/move-policy.sha256` relative to the roaming root. The latter is a local owner approval record: one lowercase 64-digit SHA-256 plus a newline, mode `0600`. Check the digest of the exact JSON bytes from the verified file handle. Require both files to be regular files owned by the account with mode `0600`, in the private root. Do not persist approvals through enrollment or accept a digest sent by the hub. The person coordinating installation assembles the per-box values and obtains the owner's approval before anything is written to that box.

```ts
type ApprovedParent = FolderIdentity & { namePattern: string };
type OverrideMatch = { repoKey: string } | { hubAnchor: LogicalPath };
type OverrideRule = {
  match: OverrideMatch; referenceClone: FolderIdentity; worktreeParent: FolderIdentity;
  removeWorktree: readonly [absoluteExecutable: string, ...fixedArgs: string[]];
};
type MovePolicyV1 = {
  version: 1;
  approvedParents: readonly ApprovedParent[];
  protectedEntries: readonly string[];
  overrides: readonly OverrideRule[];
  requireOverride: readonly OverrideMatch[];
  freeBytesFloor: number;
  blockedWindows: readonly { days: readonly number[]; start: string; end: string; offset: string }[];
  installLock?: string;
};
```

Reject unknown fields at every level, duplicate or ambiguous rules, ill-formed IDs, noncanonical absolute paths, invalid patterns, and unsupported versions. All named directories are under the account home. Patterns match the entire name with Unicode semantics; cap pattern length at 256 bytes. Protected entries list absolute names as captured by the owner at policy creation, including entries that are not directories. Compare them by component, including case-folded NFC, even after the entries disappear. Choose the most specific approved parent rather than retrying under a less specific parent after a refusal. `requireOverride` uses the same match forms as `overrides`. Empty arrays are valid. A match with no proved rule refuses. `freeBytesFloor` is a nonnegative safe integer in bytes; use `statfs` available blocks times block size and account for the write reservation. A window uses `days` 0 for Sunday through 6 for Saturday, `HH:MM` from `00:00` through `23:59`, and a fixed signed `±HH:MM` UTC offset. The interval includes its start and excludes its end. If the end is earlier, it ends the next day; equal endpoints are invalid. `installLock`, if present, is an existing absolute regular file under home. Never create it. Acquire a nonblocking exclusive lock without writing to the file. `removeWorktree` receives the exact verified path as one final argument. Use argv, not shell interpolation.

Complete example with synthetic paths and inode values. Replace them with values observed by the owner on the destination. The free-space floor in this example is 10 GiB.

```json
{
  "version": 1,
  "approvedParents": [{"path": "/home/example/src", "dev": "2049", "ino": "812", "namePattern": "[A-Za-z0-9][A-Za-z0-9._-]{0,63}"}],
  "protectedEntries": ["/home/example/src/existing", "/home/example/src/environment.sh"],
  "overrides": [{
    "match": {"hubAnchor": ["src", "example-suite"]},
    "referenceClone": {"path": "/home/example/example-suite", "dev": "2049", "ino": "913"},
    "worktreeParent": {"path": "/home/example/example-suite-wt", "dev": "2049", "ino": "914"},
    "removeWorktree": ["/home/example/bin/remove-example-worktree"]
  }],
  "requireOverride": [{"hubAnchor": ["src", "example-suite"]}],
  "freeBytesFloor": 10737418240,
  "blockedWindows": [{"days": [1, 2, 3, 4, 5], "start": "02:00", "end": "03:00", "offset": "+00:00"}],
  "installLock": "/home/example/locks/install.lock"
}
```

## PR 1: Prepare the operations without changing live moves

### Task 1: Prepare exact transcript arrival

**Files:** `packages/roam/src/session-file.ts`, `packages/roam/src/__tests__/session-file.test.ts`.

**Interfaces:** Keep `stageSession` and `installSession`. Add `finalizeArrivalNote(input: { manifest: SessionManifest; file: string; cwd: string; moveId: string; sessionId: string; epoch: number; timestamp: string; text: string }, ports: SessionInstallPorts): Promise<void>` and `arrivalNoteBytes(input: { moveId: string; sessionId: string; epoch: number; timestamp: string; text: string }): number`. Persist the timestamp and text before CAS so retry and byte accounting use the same serialized JSONL.

- [ ] Write `finalizes exactly one arrival entry after a lost reply`. Assert `expect(bodyBeforeNote.equals(sourceBody)).toBe(true)`, `expect(customEntries).toHaveLength(1)`, and `expect(turnCountAfter).toBe(turnCountBefore)`. Also reject a divergent previous transcript, an unrelated entry with the same note identity, and a note that would exceed the session byte limit.
- [ ] Run `packages/roam/src/__tests__/session-file.test.ts`; expect the new entry assertion to fail.
- [ ] Implement the Pi custom message with a deterministic entry ID, bound to move, session, and committed epoch. Keep the prior JSONL body bytes and rewrite only header `cwd` at install. In finalization, hold the existing two locks, verify the exact leaf and installed bytes, and atomically publish the same bytes plus the saved entry. Verify the exact entry after a lost reply. Use the same entry type as `appendCustomMessage`, not a hidden custom state record. Budget identical serialized bytes before CAS, including separators and the encoded UTF-8 message. Leave this operation uncalled in PR 1.
- [ ] Run the same file. Mutate the retry check to append again and expect the count assertion to fail. Commit `test(roam): pin arrival transcript bytes` and `fix(roam): prepare a durable arrival note`.

### Task 2: Limit production batch exchange to pinned cuts

**Files:** `packages/roam/src/sync.ts`, `packages/roam/src/__tests__/sync.test.ts`, and new `packages/roam/src/move-store-cuts.ts`. Keep the current `SyncService.sync` contract unchanged in this PR.

**Interfaces:** Add to `SyncAdapter` `syncMoveCuts(peer: Peer, direction: "pull" | "push", cuts: readonly StoreCut[]): Promise<readonly StoreCut[]>`. Return only cuts confirmed by the actual committed receiver cursor. Export `StoreCut` from `move-store-cuts.ts`. Task 8 supplies plan admission, freezes membership, and saves the cuts.

- [ ] Write `syncs only the two admitted cuts without advancing the peer watermark`. In a fixture with an unrelated store, assert `expect(exchangedKeys).toEqual([worktreeKey, repoKey])`, `expect(peerDoneAfter).toEqual(peerDoneBefore)`, and `expect(confirmed).toEqual(savedCuts)`. Add a later export, a wrong stream with the same sequence, a read-back below the cut, and a lost transfer reply.
- [ ] Run `packages/roam/src/__tests__/sync.test.ts`; expect the scoped exchange assertion to fail.
- [ ] Reuse production inventory, batch staging, apply, row authority, and durable receipts for the exact keys and direction. Keep contiguous cursors and loop bounded batches until both cuts are covered or the existing budget expires. Read back the committed cursor for the same stream and actual linked file. A later export never changes the saved target or justifies skipping a sequence. Do not call peer-wide completion, and do not send a separate global DB. Keep periodic replication behavior unchanged.
- [ ] Run the same file. Mutate the stream check and expect the wrong-stream case to fail. Commit the regression and fix as `test(roam): pin move batch receipts` and `fix(roam): exchange only the requested store cuts`.

### Task 3: Parse the logical path and local policy

**Files:** New `packages/roam/src/relocate/{logical-path,move-policy}.ts` and `packages/roam/src/__tests__/move-policy.test.ts`.

**Interfaces:** `nativeLogicalPath(cwd: string, accountHome: string): LogicalPath`; `parseLogicalPath(input: unknown): LogicalPath`; `readMovePolicy(root: string, accountHome: string): { policy: MovePolicyV1; sha256: string }`; `withPolicyWrite<T>(policy: MovePolicyV1, bytes: bigint, target: string, run: () => Promise<T>): Promise<T>`. These functions do not select a destination.

- [ ] Write `rejects invalid names and unapproved policy before any write`. Assert that a native non-Git folder resolves to `['src', 'fixture']`. Assert `source-outside-home` for a source outside real home and `destination-name-unsafe` for malformed UTF-8, decomposed Unicode, `.`, `..`, empty, leading `-`, slash, a control character, and 256-byte components. Assert `destination-policy-missing` for unsupported version, unknown field, missing hash, wrong hash, or unsafe modes. Assert no callback ran for a held lock, blocked window, or write that breaches the floor.
- [ ] Run `packages/roam/src/__tests__/move-policy.test.ts`; expect the new path or policy assertions to fail.
- [ ] Use the real path and enumeration spelling from raw directory entry bytes before decoding. Validate path components at both ends. Check the opened policy inode, bytes, owner, mode, and local digest; retain the digest for the decision receipt. Use a single `withPolicyWrite` to enforce time, free space on the affected filesystem, and lock duration. Use the platform's nonblocking `flock` on admitted Linux boxes without adding a package dependency. Treat unavailable validation, a lock failure, or an unknown file identity as refusal, never permission. Include midnight, exact floor, and missing install-lock fixtures.
- [ ] Run the same file. Mutate policy hash validation and expect the wrong-hash case to fail. Commit the regression and fix as `test(roam): cover box policy refusal` and `fix(roam): validate the local move policy`.

### Task 4: Reserve and prove one permitted leaf

**Files:** New `packages/roam/src/relocate/folder-registry.ts` and `packages/roam/src/__tests__/move-folders.test.ts`.

**Interfaces:** `claimMoveFolder(input: { root: string; box: MachineId; home: string; request: MoveTargetRequest; policy: MovePolicyV1 }): Promise<FolderIdentity>`; `verifyNativeReturn(origin: NativeOrigin): FolderIdentity`. Put the registry and its locks under `roam/`. Reserve a path with `{ box, path, moveId, sessionId, stores, createdAt, state: 'reserved' }`. Publish `state: 'proven'` with device and inode. Retain the old record as `retired` when recreating a missing proven directory.

- [ ] Write `does not adopt a competing mkdir after reservation`. Simulate `EEXIST`, assert `expect(refusal.code).toBe('destination-folder-exists')`, `expect(record.state).toBe('reserved')`, and `expect(foreignEntriesAfter).toEqual(foreignEntriesBefore)`. Add simultaneous same-key and different-key claims, same-key retry after undo, crash before `mkdir` with no leaf, crash after it with an unproved leaf, missing proven leaf, and replaced proven leaf. Assert `return-folder-missing` for a missing or replaced native directory.
- [ ] Run `packages/roam/src/__tests__/move-folders.test.ts`; expect the ownership assertions to fail.
- [ ] Serialize by canonical box path. Check ancestor directories without following symlinks and pin the approved parent. Use descriptor-relative operations on Linux via the pinned directory handle, with identity and filesystem rechecks before publication. Refuse a missing or unpinned parent, a protected entry, a case-folded NFC lookalike, an unregistered leaf, or different keys. Reserve durably before one non-recursive `mkdir(0700)` and `lstat`. Never rename or mark the folder. An unproved existing folder remains blocked for the owner. Reclaim a stale reservation only under the lock after proving the path absent. Release A permits one level; reserve the two-level implementation for Task 13. `verifyNativeReturn` compares both canonical path and directory identity and does not create anything.
- [ ] Run the same file. Mutate `EEXIST` handling to permit adoption and expect the identity assertion to fail. Commit as `test(roam): pin folder ownership across retries` and `fix(roam): reserve an exact box folder`.

## PR 2: Ship the whole trial path

### Task 5: Resolve effective stores in db-core

**Files:** `packages/db-core/src/{paths,registry,index}.ts`, `packages/db-core/src/roam/schema.ts`, new `packages/db-core/src/roam/store-links.ts`, and `packages/db-core/src/__tests__/{registry,paths,project-resolution-cache,roam-catalog,roam-migration}.test.ts`.

**Interfaces:** Export these types from db-core. Put pure native Git discovery below the catalog resolver so it cannot recurse through the public wrappers.

```ts
interface ProjectInfo {
  projectKey: string;        // canonical local project root, not a replication key
  realPath: string;          // effective context directory, as before
  cwd: string;              // canonical actual working directory before binding
  worktreeRoot: string;     // effective working tree or associated project root
  gitCommonDir?: string;    // native discovery result, never a DB locator
  repoKey?: string;         // local repo identity: opaque linked key or native Git key
  dbPath: string;           // resolved project DB
  repoDbPath: string;       // resolved repo DB, including standalone folders
  stateRoot: string;        // resolved config, log, job, and skill directory
  storage: "native" | "private";
  storeKeys?: { worktree: StoreKey; repo: StoreKey };
  name?: string;
}
interface ResolveProjectOptions {
  sessionId?: string;
  explicitCwd?: boolean;    // default true, as today
  mode?: "register" | "read-only"; // default register
}
resolveProject(cwd: string, opts?: ResolveProjectOptions): ProjectInfo;
worktreeRoot(cwd: string): string;
projectRoot(cwd: string): string; // project state directory, not its parent
repoRoot(cwd: string): string | undefined; // dirname(repoDbPath) for git or linked stores
openProject(projectKey: string): Db;
openProjectByPath(cwd: string): Db;
openRepo(repo: ProjectInfo | string): Db;
openRepoReadOnly(repo: ProjectInfo | string): Db | undefined;
```

In `store-links.ts`, export `readStoreLink(catalog: Db, key: StoreKey): StoreLink | undefined`, `verifyStoreLink(catalog: Db, key: StoreKey): StoreLink`, `linkVerifiedStore(catalog: Db, link: StoreLink): void`, `associateFolder(catalog: Db, association: FolderAssociation): void`, and `readFolderAssociation(catalog: Db, cwd: string, gitCommonDir?: string): FolderAssociation | undefined`. A `StoreLink` carries `{ key, file, storage, machineId, streamId, dev, ino }`. A `FolderAssociation` carries `{ path, dev, ino, gitCommonDir?, worktreeKey, repoKey }`. Associations and placements are separate from creation records. Keep the catalog local under `SPIDER_GLOBAL_ROOT`. Use the existing replica filename convention `roam/stores/<store-key-hash>.db` and `roam/state/<worktree-key-hash>` for private state. Place the agent temporary directory at `agent-tmp` under that state directory.

- [ ] Write `does not switch the associated DB after a clone`. Resolve a registered empty folder, initialize a local fixture repo there, and resolve again. Assert `expect(after.dbPath).toBe(before.dbPath)`, `expect(after.repoDbPath).toBe(before.repoDbPath)`, and `expect(readdirOutsideGit(cwd)).toEqual([])`. Resolve a descendant. Remove or replace the private DB and assert refusal, no checkout-local DB, and no catalog mutation on a read-only resolve. For a stale native link, assert native resolution still works while strict move proof fails.
- [ ] Run `packages/db-core/src/__tests__/registry.test.ts`; expect the private path assertions to fail.
- [ ] Resolve a managed session's implicit cwd through its local placement, before considering a native session binding. Explicit cwd is a folder lookup only and cannot relink a session. Match exact or ancestor associations before Git fallback, then check the canonical Git common directory. For PR 2 support common-directory lookup for verified native hub links and reuse the repo already associated with the arrival root. Task 13 adds private project allocation for sibling worktrees. Before exposing any path for a matched box folder, verify both store identities. Keep ordinary Git and non-Git behavior for unmatched folders. Serialize locator publication with open readers and writers using the existing mapping fence; recheck locators at open, not only when reading a stale `projects` row. `mode: 'read-only'` never registers, binds, creates, or migrates. `openRepo` with a `ProjectInfo` uses its resolved path with verification. A string resolves a catalog identity or a validated native Git identity, never an opaque key joined as a path. Make `openProject` re-prove the locator before opening for writes.
- [ ] Run the five named db-core test files separately. Mutate the lookup order to discover Git paths before the association; expect the post-clone test to fail. Commit `test(roam): pin paths after cloning` and `fix(roam): resolve linked stores in db-core`.

### Db-core caller inventory for Tasks 6–11 and 13

Regenerate both lists before deleting a path. The second search catches state writers and consumers that never called `resolveProject`. Repeat without the exclusions to update tests and fixture builders.

```sh
git grep -nE 'ProjectInfo|resolveProject|worktreeRoot\(|projectRoot\(|repoRoot\(|openRepo(ReadOnly)?\(|openProjectByPath\(' -- packages/ ':!**/__tests__/**' ':!**/*.test.ts' ':!**/*.md' ':!**/e2e/**'
git grep -nE 'repo\.db|project\.db|\.spider|roam_(repo|workspace)_maps|mapWorkspace|mappingRedirect|roamStorePath' -- packages/ ':!**/__tests__/**' ':!**/*.test.ts' ':!**/*.md' ':!**/e2e/**'
```

| Prefix | Files and required change |
| --- | --- |
| `packages/db-core/src/` | `paths.ts`, `registry.ts`, `index.ts`, and `roam/schema.ts`: central contract in Task 5. `roam/{layout,reads,repo-map}.ts`: locator enumeration, opens, explicit links, and pending intent reproof in Tasks 6 and 10. `private-worktree-files.ts`: resolve the private state directory in Task 7. `migrate.ts`: preserve native and test paths. It has no application path join to migrate. |
| `packages/host/src/` | `extension.ts`, `hooks.ts`, `injection-snapshot.ts`, `session-run-db.ts`, `dispatch.ts`, `decisions/session.ts`, and `notifications/action.ts`: use resolved project paths for startup, shutdown, tool routing, first prompt, decisions, notifications, and history. `embedding-runtime.ts` and `organism-runtime.ts`: use the same `repoDbPath` for maintenance. No reconstructed repo filename. `control.ts`, `config-reload.ts`, `control/{models-cmd,migrate-cmd}.ts`, `agents/mount.ts`: resolve config at `stateRoot`, display that config path, and use `worktreeRoot` for a native migration's cwd. Refuse native migrations on private locators. `usage/discovery.ts`: enumerate registered DBs with resolved state paths instead of assuming checkout layout. |
| `packages/host/src/herdr/` | `memory-review.ts`, `mount.ts`, and `run-transcript.ts`: verify repo opens and route transcript history through resolved state. `pane-folders.ts` verifies explicit local launch-folder associations without treating a store filename as a cwd. |
| `packages/host/src/roam/` | `admission.ts`, `relocate-admission.ts`, and `readiness.ts`: require the exact project and repo stores, no path fallback. `move-activation.ts`, `move-runtime.ts`: remove checkout lookups and retain writer, admission, and readiness proofs. |
| `packages/context/src/` | `executor.ts`, `fetch.ts`, and `actions/exec.ts`: use state for logs, fetch cache, and job receipts; use `cwd` or `worktreeRoot` for command execution and job grouping. Report the actual private temporary directory in generated guidance. |
| `packages/organism/src/` | `actions.ts`, `skill-usage.ts`, `curator.ts`, `apply.ts`, and `worker.ts`: pass the resolved state directory for skill materialization, archive, and maintenance. Keep the verified state-directory containment guard; do not infer `.spider` from cwd. |
| `packages/subagents/src/` | `actions/run.ts`, `runner.ts`, `child-registry.ts`, `spawn-direct.ts`, and `pi-args.ts`: state and transcript directories come from the parent resolver; the child gets its own cwd and the proper `SPIDER_GLOBAL_ROOT`. `child-reporter.ts` and `packages/host/src/usage-accounting.ts` keep `PI_SPIDER_DB_PATH` for parent run bookkeeping, not project identity. |
| `packages/roam/src/` | `stores.ts`, `store-inventory.ts`, `store-prune.ts`, `local-diagnostics.ts`, `intercom-helper.ts`, and `bootstrap-script.ts`: enumerate and verify locators rather than checkout maps, including the locators in bootstrap inventory. `relocate/{ordinary-source,local,local-stop-work,local-writers,session-catalog,adapters,remote,runtime,scoped-transfer,transfer}.ts`: use the same catalog for source proof, writer discovery, scope, placement, and receiver opens. Delete obsolete workspace paths in `move-checkout.ts`, `move-ports.ts`, `move-recovery.ts`, and `legacy-upgrade.ts` as specified in Tasks 10–11. |
| `packages/intercom/src/` | `project-agent.ts` resolves a Git worktree to choose an actual pane cwd. Keep it a directory lookup, not a state path. Verify that the pane inherits the intended global root rather than adding store-link logic here. |

### Task 6: Link native and private stores by verified identity

**Files:** `packages/db-core/src/roam/{layout,reads,repo-map}.ts`, `packages/roam/src/{stores,store-inventory,store-prune,local-diagnostics,intercom-helper}.ts`, and `packages/db-core/src/__tests__/roam-mapping.test.ts`. Edit `packages/roam/src/cli.ts` for `repo map` only and the focused related tests below.

**Interfaces:** `ensureNativeStoreLinks(catalog: Db, project: ProjectInfo, machineId: MachineId): { worktree: StoreKey; repo: StoreKey }`; `ensurePrivateStoreLink(catalog: Db, key: StoreKey, machineId: MachineId): StoreLink` in `repo-map.ts`. Change `mapRepository` to `mapRepository(catalog: Db, input: { repoKey: string; dbFile: string; role: 'hub' | 'box' }): Promise<void>`. `roamStorePath` and `openRoamStoreReadOnly` keep their signatures, but resolve verified links rather than derived mapped checkout paths for linked stores.

- [ ] Write `links existing native files and rejects a conflicting writable locator`. Assert `expect(link.file).toBe(nativeDbFile)`, `expect(secondWorktree.repoKey).toBe(firstWorktree.repoKey)`, and `expect(secondWorktree.worktreeKey).not.toBe(firstWorktree.worktreeKey)`. Rerun after reopening to prove key stability. Assert that an approved box DB link points into the roaming root and the original file is not reopened as another roaming writer. Assert that a directory argument emits `Pass a repo DB file: spider roam repo map <repo-key> <local-store>.`.
- [ ] Run `packages/db-core/src/__tests__/roam-mapping.test.ts`; expect the locator or DB-file argument assertion to fail.
- [ ] Preserve assigned keys and streams, including old mapped identities. Allocate opaque keys transactionally when absent, keyed by verified native DB identity so linked worktrees share the repo. Link native source DBs in place without draining unrelated writers. Reuse an existing verified private replica. For an explicit box map outside the root, use an owner-approved consistent snapshot and the existing mapping fence and pending-intent recovery; do not grant any folder rights. No two writable locators for one key. Never reuse an opaque key based on folder name. Keyed intercom replica reads keep their row and epoch rules and use only the verified locator.
- [ ] Run `packages/db-core/src/__tests__/roam-mapping.test.ts` and `packages/roam/src/__tests__/{stores,store-inventory,store-prune,cli-package}.test.ts` separately. Mutate the uniqueness check and expect the second writable locator test to fail. Commit `test(roam): verify one locator per store key` and `fix(roam): link verified local store files`.

### Task 7: Move Pi's writers and state out of the arrival folder

**Files:** Task 5's caller table, host, context, organism, and subagent rows, except the Herdr pane-folder and host roaming admission changes in Task 8. Also `packages/db-core/src/private-worktree-files.ts`. Add `packages/host/src/__tests__/roam-private-project.test.ts`.

**Interfaces:** Consume `resolveProject(cwd, { sessionId, explicitCwd, mode })`, `openRepo(ProjectInfo)` and the read-only counterpart. In `packages/host/src/injection-snapshot.ts`, keep the snapshot entry point, but resolve the same placement and repo path as the session run DB with `mode: 'read-only'`. Pass `ProjectInfo` to the host's config, tool, and maintenance entry points when they have a session identity.

- [ ] Write `runs session producers without writing into the arrival directory`. Use a fixture with private links, a stale native binding, and distinct rows in both locations. Assert `expect(historyFile).toBe(project.dbPath)`, `expect(prompt).toContain(join(project.stateRoot, 'agent-tmp'))`, `expect(prompt).not.toContain(staleRepoMemory)`, and `expect(readdirSync(launchFolder)).toEqual([])` after startup, a config write, background-job bookkeeping, a fetch, one organism pass, one embedding pass, and shutdown. Test explicit cwd routing independently of placement. Reopen after a fixture clone and repeat the DB assertions.
- [ ] Run `packages/host/src/__tests__/roam-private-project.test.ts`; expect at least one path assertion to fail.
- [ ] Replace direct DB and state joins with `ProjectInfo` and the resolved path accessors. Use the actual cwd for commands. Keep absence and inability to verify distinct for privacy-sensitive reads. The prompt points managed agents to `agent-tmp` inside private state instead of the checkout-local temporary directory. Route child tools and first-prompt memory by the child's resolved cwd, not the parent's run DB. Pass or verify `SPIDER_GLOBAL_ROOT` for native Pi launches, direct children, and panes started by the Herdr server. Test a real `hc run` pane in Linux CI rather than assuming it inherits the caller's environment.
- [ ] Run `packages/host/src/__tests__/{roam-private-project,roam-injection-snapshot,roam-scoped-first-prompt,embedding-shutdown,organism-host-integration,config-reload,roam-run-history}.test.ts`, `packages/context/src/__tests__/executor-background-scope.test.ts`, and `packages/organism/src/__tests__/{skill-approval,curator}.test.ts` separately. Mutate first-prompt resolution to read cwd's native repo; the placement test must fail. Commit `test(roam): exercise linked Pi producers` and `fix(roam): use resolved state for Pi producers`.

### Task 8: Complete a context-only move in both directions

**Files:** `packages/roam/src/relocate/{types,journal,adapters,remote,runtime,ordinary-source,local,local-stop-work,local-writers,session-catalog,scoped-transfer,transfer,relocate}.ts`, `packages/roam/src/contracts.ts`, `packages/roam/src/stores.ts`, `packages/host/src/roam/{admission,relocate-admission,readiness}.ts`, and `packages/host/src/herdr/pane-folders.ts`. Use `packages/roam/src/__tests__/{relocate-fakes.ts,fixtures/relocate-scoped.ts,fixtures/stopped-relocate.ts}` plus the tests below.

**Interfaces:** Replace the move-specific `SessionPlacement`, `CapturedSession`, and `RelocatePlan` fields with the version 1 contracts above. Negotiate `contextOnlyMove: 1` on `hello` without changing the general hello envelope or `sessionStopVersion`. Move RPCs parse only the new move records. Use `MoveTargetRequest` for the `destination` method, `SyncAdapter.syncMoveCuts` in production wiring, and `authorize` for the exact two keys in the pinned plan. Extend the production sync adapter with a move option that passes the expected enrolled hub, moving epoch, and move ID to keyed batch admission. Keep ordinary home publication separate. Add `verifyArrivalStores(plan: RelocatePlan, cuts: readonly StoreCut[], options: RelocateAdapterOptions): ArrivalStoreProof` in `transfer.ts`. `ArrivalStoreProof` contains each receiver file, its machine, store key and device and inode, its confirmed sender stream and sequence, and the proved session ID and origin. Run it on the receiver, not against the sender's catalog.

- [ ] Write `moves a bound non-Git session out and back without a checkout map or bundle` in `packages/roam/src/__tests__/relocate-stopped.test.ts` and reuse its store fixture for a running case in `relocate-adapters.test.ts`. Assert the home epochs, original native directory identity and transcript leaf, `expect(artifactKinds).toEqual(['session'])`, `expect(stoppedArrival.state).toBe('stopped')`, and `expect(returnedRepoMemory.status).toBe('pending')`. Check reads and writes in the actual linked DBs. Add an enrolled old-box refusal with zero Stop and folder claims, an unproved binding, unrelated key authorization, wrong epoch, and a return when the hub folder is missing or replaced. Assert no unrelated writer stops.
- [ ] Write `does not commit or start while the linked store lacks the session row` in `packages/roam/src/__tests__/relocate-adapters.test.ts`. Hold the last row batch while all other receipts and the destination transcript are ready. Assert `expect(home.state).toBe('moving')` and `expect(launches).toBe(0)`. Release the batch and finish the **same** public relocate call with periodic sync disabled. Assert `expect(home.epoch).toBe(sourceEpoch + 2)` and `expect(launches).toBe(1)`. Seed a same-ID row in a decoy DB and a wrong-origin row in the real DB, in separate cases. Neither lets the home commit, even if a reported cursor covers the saved cut.
- [ ] Run those two test files separately. Expect the no-map round trip or no-bundle assertion, and the premature-commit assertion, to fail on the old path.
- [ ] Under `withSession`, check capability for both participants before folder claims, first home, or Stop. An old destination returns `destination-upgrade-required` with `Upgrade the destination box to a release that supports context-only moves, then retry.` A return from an old source identifies the source that needs the upgrade. Prove the registered source by exact transcript and one effective pair of DBs, including its binding. Link its existing files and record the original native directory and transcript on the hub. Preserve the logical path in subsequent plans. A box resolves and proves the exact leaf locally before Stop. Persist the plan; revalidate its policy hash, directory identity, and lock at effects. The return proves the original native target and uses its original transcript when available.
- [ ] Publish moving home at `E+1`. Confirm the source owner and writer locks are clear and membership is frozen before taking the transcript and store cuts. For a remote source, pull both cuts to the hub and confirm the committed receipts before owner change. Send the exact transcript and push required cuts when the destination is remote. Authorize only the requested project and repo for the precise enrolled hub and move epoch. Before CAS, read both committed cursors and the exact session row from the actual handles Pi will open. Require `sessions.id` and `origin_machine` to match the plan. Save the verified locator identities and read-back with the install receipt. Await a delayed required batch within the move budget, rather than committing a home that needs a later sync. Never accept a stale receipt for a different DB or a correct cursor without the row. Reuse normal row authority, including pending status on returned repo memory. Block writes below the floor at staging, store creation and apply, transcript publish, and note publish. Keep local launch on the destination's Pi agent directory beneath its roaming root. Install without activating a destination writer. Keep `Stop`, `Start`, `set-home`, expiry, and home protection independent of the move capability.
- [ ] Run `packages/roam/src/__tests__/{relocate-stopped,relocate-adapters,relocate-ordinary-source,relocate-transfer,relocate-runtime,relocate-set-home,relocate-scoped-transfer,relocate-scoped-recovery}.test.ts`, `packages/host/src/__tests__/{roam-admission-ports,herdr-pane-folders}.test.ts`, and `packages/db-core/src/__tests__/roam-row-authority.test.ts` separately. Mutate authorization to accept an unrelated repo key; the rogue-key test must fail. Commit `test(roam): cover a move without a checkout map` and `fix(roam): move the transcript and linked context`.

### Task 9: Make every committed arrival finish once

**Files:** `packages/roam/src/relocate/{relocate,types,adapters,remote,transfer,local,local-stop,journal,service,session-start,session-reconcile}.ts`, `packages/host/src/roam/relocate-admission.ts`, and `packages/roam/src/__tests__/{relocate,relocate-adapters,relocate-stopped,relocate-supervisor,session-start}.test.ts`. Reuse the process lock in `packages/herdr/src/sessions/registry.ts`; do not change its defaults for other callers.

**Interfaces:** Add `finalizeArrival(home: SettledHome, placement: SessionPlacement): Promise<V0Result<void>>` to the move and destination Start ports. The finalized record is keyed by move, session, and committed epoch. It carries the verified leaf and expected note bytes from Task 1. `start` and the supervisor consume the same destination-local proof, including when a manually started stopped home still has an arrival pending.

- [ ] Write `retries a committed arrival without a second note or source restart`. Fault before and after transcript publish, home CAS, and note publish. After a successful note write with a lost reply, assert `expect(arrivalNotes).toHaveLength(1)`. When the note cannot be saved, assert `expect(destinationStarts).toBe(0)`, `expect(sourceStarts).toBe(0)`, and `expect(home).toMatchObject({ machineId: destination, epoch: before + 2 })`. Retry through public Start, restart the supervisor, and repeat for a stopped arrival and undo. Assert no note for undo or a later ordinary Start.
- [ ] Write `returns immediately after arrival while Stop waits for the state lock` in `packages/roam/src/__tests__/relocate-adapters.test.ts`. Start a return with no delay after the outbound reply. Hold the box's real `v0-state:<sessionId>` lock via a second owner for longer than the old five-second limit, using a controlled clock or a test acquisition budget. Assert no signal, freeze, or second launch while held. Release the lock within `readyMs` and assert the **same** return completes (`expect(home.epoch).toBe(originalEpoch + 4)`), with one stop and one hub launch. Also test deadline expiry and a changed home while queued. Assert neither case signals an owner after losing authority.
- [ ] Run `packages/roam/src/__tests__/relocate.test.ts` and `packages/roam/src/__tests__/relocate-adapters.test.ts` separately. Expect the pending-arrival and first-attempt return tests to fail.
- [ ] Budget the exact note before committing. After CAS at `E+2`, publish home and finalize on the exact destination. Use the spec's full note text. Append the box agent instruction only on a box. Task 13 supplies the override note suffix. No added turn. On failure keep the destination pending, including through supervisor, public Start, native reopen admission, and resume of either home state. Publish a successful stopped-move reply only after note read-back. If the move is still uncommitted, undo only to the proved source under the home fence and keep the created folder record. For a running arrival, activate only on the exact committed home, then confirm the expected file, ID-lock owner, PID, and cwd. Remove the destination activation allowance for a merely moving predecessor.
- [ ] Replace checkout-derived `checkLaunchReady` with the exact install proof from Task 8. Recheck the locator and row immediately before spawn. Retry transient SQLite busy or locked reads inside the existing Start readiness deadline, with a home check on each retry. A missing or wrong row after verified commit is integrity failure, not a wait for periodic sync. Shorten state-lock scope to launch effects. Release it before waiting for Pi admission or returning confirmed success.
- [ ] For relocation Stop, create one deadline when the remote handler enters. Pass the remaining `readyMs` as `timeoutMs` and its abort signal to `withProcessLock` through `withSessionState`. Give `stopLocalSession` the remaining budget after acquisition, not another full deadline. For this Stop RPC only, bound transport by `readyMs + controlMs` so the default `controlMs` cannot expire before the source's full readiness budget and reply. Await acquisition, not a fixed grace delay, and recheck moving epoch, exact owner, and remaining time under the lock before signalling. Do not retry unknown ownership or steal locks. On expiry return a retryable Stop timeout, preserving the recoverable moving home and its checkpoint. Do not grant destination launch.
- [ ] Run the five named files separately and `packages/roam/src/__tests__/session-file.test.ts`. Mutate pending Start to skip finalization and reset Stop to the old lock budget. Both regressions must fail. Commit `test(roam): fault committed arrivals and immediate returns` and `fix(roam): finish arrival and bound Stop by readiness`.

### Task 10: Convert old records before strict reads

**Files:** New `packages/roam/src/relocate/context-cutover.ts`; `packages/roam/src/{bootstrap-script,cli,config,hub,legacy-upgrade,rebind-evidence,stores,staging}.ts`; `packages/roam/src/relocate/{journal,local-records,local,runtime,session-stop-store}.ts`; `packages/db-core/src/roam/{reads,repo-map,schema}.ts`; `packages/host/src/roam/relocate-admission.ts`; and the tests below.

**Interfaces:** `inspectContextCutover(root: string): Promise<CutoverInventory>` for read-only mode; `cutoverContextRecords(root: string): Promise<CutoverInventory>` for restartable conversion with local writer quiescence. `CutoverInventory` reports global blockers, per-session blockers, converted session IDs, and terminal records eligible for private archival. Route `roam doctor` through the same inventory and include policy hash, permitted paths, and stale native links. Warn on reading old `limits.workspaceBytes`; save the cleaned config in cutover. Report `legacy-record-unconverted` per session, not a catalog-wide parse exception.

- [ ] Write `cuts over a verified stopped home and isolates an unconverted neighbor` in new `packages/roam/src/__tests__/context-cutover.test.ts`. Seed an old running home as well, `limits.workspaceBytes`, old `relocate-managed` data, a stale map, a checkout-local authoritative box DB, an unused map, and an old workspace artifact row. Assert `expect(converted).toMatchObject({ epoch: oldEpoch, state: oldState, file: oldFile, cwd: oldCwd })`, native hub file identity unchanged, private box copy with keys and streams unchanged, and an individual refusal for the unconverted session. Force a failure after private copy and repeat. Add a pending old move and unresolved import hold; assert they block switching the affected participants without clearing rows.
- [ ] Run `packages/roam/src/__tests__/context-cutover.test.ts`; expect the inventory and conversion assertions to fail.
- [ ] Close move admission, inventory active and terminal records for both legacy and `relocate-v0`, and require the old release to settle or undo active work and resolve holds. Refuse when an owner is unreachable or authority is ambiguous. With consistent backups and writers quiescent, convert verified locators and placements before strict reads in CLI, hub, helper, supervisor, and Pi startup. Preserve data, epochs, state, and transcript path. Do not copy native hub DBs. Replace a checkout-local box writer only after proving the authoritative DB and fencing it. Leave an unused map key unlinked if there is no verified DB. Infer logical path only from the earliest proved native history, never from a generated checkout. A converted settled placement with no logical proof retains Start and Stop and refuses a move. Do not infer folder ownership from an old map. Archive only terminal workspace evidence with no live references. The bootstrap verifier checks actual locators without Git path derivation. For older upgrade data with workspace snapshots, refuse with instructions to finish or undo with the old release and archive obsolete records outside active journals and transfer inventory.
- [ ] Run `packages/roam/src/__tests__/{context-cutover,legacy-upgrade,provision-legacy-inventory,bootstrap-script,rebind-evidence,session-stop-store,store-inventory}.test.ts`, `packages/db-core/src/__tests__/roam-migration.test.ts`, and `packages/host/src/roam/__tests__/relocate-admission.test.ts` separately. Mutate the version reader to fail the whole scan for one old row; the isolation test must fail. Commit `test(roam): preserve home state during cutover` and `fix(roam): convert local move records before use`.

### Task 11: Remove the obsolete workspace protocol in this PR

**Files:** Delete the files in the table. Remove obsolete paths from `packages/roam/src/{cli,config,contracts,legacy-upgrade,machine-forget,move-ports,move-recovery,move-runtime-service,rebind-evidence,staging}.ts`, `packages/roam/src/relocate/{adapters,cli,journal,local,local-records,remote,relocate,runtime,service,session-operations,session-start,session-stop-store,session-stop-types,transfer,types}.ts`, `packages/host/src/roam/{move-activation,move-runtime,readiness,relocate-admission}.ts`, `packages/db-core/src/roam/repo-map.ts`, `packages/herdr/assets/shared/move-progress.js`, and `packages/roam/README.md`. Update the test inventory references in `scripts/{test-durations.json,selection/pr-timings.json}` when they name deleted files. Task 12 owns the guide.

| Delete production file | Delete whole test files in `packages/roam/src/__tests__/` | Replacement coverage |
| --- | --- | --- |
| `packages/roam/src/workspace.ts` | `workspace.test.ts` | Native files and Git state unchanged in Task 12; transcript-only artifacts in Task 8. |
| `packages/roam/src/git-bundle.ts` | `git-bundle.test.ts` | Verified transcript artifact and receipt. Keep the legacy inventory refusal test in Task 10. |
| `packages/roam/src/workspace-import.ts` | `workspace-import.test.ts`, `sparse-inspection.test.ts`, `workspace-recovery.test.ts` | Folder registry proof, linked DB admission, and transcript crash recovery in Tasks 4, 8, and 9. |
| `packages/roam/src/relocate/project-config.ts` | `relocate-project-config.test.ts` | Ordinary local path approval, unchanged Start and Stop without imported-config holds, and cutover refusal for an unresolved old hold. |
| `packages/roam/src/move-checkout.ts` | `move-checkout.test.ts` | Exact destination choice and refusal before Stop in Tasks 4 and 8. Keep non-checkout home and launch tests from `packages/host/src/roam/__tests__/roam-move-checkout.test.ts` with the retained admission tests; delete that file after moving them. |

**Interfaces:** Delete `mapWorkspace`, `resolveWorkspace`, workspace restore and abort hooks, `WorkspaceSnapshot` and importer ports, bundle transfer, `destinationPrerequisites`, dirty-checkout and detached-branch presentation, imported-config acknowledgement, the workspace artifact variant, and the workspace byte limit except the read-only migration recognizer. Use verified links plus folder associations for readiness and pending maps. Extract forget into a workspace-free adapter that still checks revocation, exact home, and non-workspace evidence.

- [ ] Write `starts and stops an old peer without enabling old relocation` in `packages/roam/src/__tests__/relocate-service-controls.test.ts`. Assert `expect(oldControlCalls).toEqual(['stop', 'start'])` and `expect(moveEffects).toEqual([])`. Extend `packages/roam/src/__tests__/artifacts.test.ts` to assert workspace artifacts refuse even with a valid old manifest, while session, release, and batch still stage and clean up normally.
- [ ] Run those test files separately. Expect at least the obsolete artifact acceptance assertion to fail.
- [ ] Migrate every caller before deleting its implementation. Keep the old control envelope or a narrow old placement projection only for Start and Stop; it cannot authorize a move, a store, an owner, or a bundle. Drop the imported-config hold only after Task 10's check. For `set-home`, retained recovery, and machine forget, keep transcript proof, membership, home receipts, revocation, and non-workspace recovery. Remove workspace-specific assertions from mixed tests rather than deleting home, transcript, store, or recovery coverage. Keep the old public `move` refusal. Search for remaining code and obsolete CLI copy before committing:

```sh
git grep -nE 'mapWorkspace|resolveWorkspace|snapshotWorkspace|snapshotPrivateRefs|WorkspaceSnapshot|WorkspaceImportPorts|destinationPrerequisites|destination-dirty|branchDetached|branchRecovery|workspaceBytes|review-config' -- packages/ scripts/ docs/guide/
```

- [ ] Only compatibility and migration rejection fixtures and the config reader should refer to retired data. Run `packages/roam/src/__tests__/{artifacts,artifacts-transport,cli-controls,cli-package,commands,forget,hub,legacy-upgrade,local-session-stop,local-stop-corrupt-records,local-stop-work,move-ports,move-runtime-service,move,relocate-cli,relocate-service-controls,relocate-set-home,session-start}.test.ts`, `packages/host/src/__tests__/{herdr-pane-endpoint,roam-move-activation}.test.ts`, and `packages/host/src/roam/__tests__/{roam-move-composition,roam-disabled-forget,roam-readiness}.test.ts` separately. Mutate the old-box move capability gate; the no-effect case must fail. Commit `test(roam): retain old non-move controls` and `fix(roam): remove workspace move support`.

### Task 12: Prove the trial with packaged Pi and the existing relays

**Files:** `packages/herdr/e2e/harness/{suite,environment}.ts`, `packages/herdr/e2e/fixtures/{roam-relocate,relocate-transcript,relocate-assertions,roam-destination,roam-hosting,roam-intercom,roam-relays,roam-setup,roam-multi-box}.ts`, `packages/herdr/e2e/scenarios/{roam-relocate,roam-relays,roam-v0-intercom,roam-admission,roam-hosting,roam-intercom,roam-multi-box}.test.ts`, `packages/herdr/e2e/controls/roam-story-gate.json`, and `docs/guide/roaming.md`.

**Interfaces:** Add `projectInHome(home: string, relative: LogicalPath): Promise<string>` to the fixture setup. Reuse `linkVerifiedStore`, `associateFolder`, and versioned placements when a story seeds a home. A cast or raw fixture insert cannot substitute for proving the actual DB that packaged Pi opens.

- [ ] Write `starts and enrolls without a repo map` in `packages/herdr/e2e/harness/__tests__/roam-relocate-startup.test.ts`. Replace the two setup map expectations and the roster map expectation with `expect(calls.filter(isRepoMap)).toEqual([])`. In `roam-relocate-no-diagnostics.test.ts` remove the map mock and assert that the public relocate command still runs without diagnostics. In R18 assert that the leaf does not exist before the move and is empty after native startup, then that `expect(hubGitAfter).toEqual(hubGitBefore)` and `expect(returnedTodo).toBe(boxTodo)` after return.
- [ ] Run the two harness tests separately. Expect the no-map assertion to fail on the old setup. Show R18 RED in Linux CI before switching its fixture.
- [ ] Give R18 separate fixture homes, an approved box parent with no leaf, and no maps or destination checkout. Start under hub home, compare hub tracked and untracked bytes, index and Git state, and read seeded todos and repo memory on arrival. Clone a synthetic fixture repo as the agent and reopen against the same DBs. Add a todo, change a box-only file, and return. In a separate R18 case, request return immediately after the outbound success, with no sleep or retry. Assert the exact history prefix, one note per leg, PID cwd, ID lock, full transcript path, replicated homes, and no returned box file. Use R19 and the direct-delivery scenario to seed private stores on plain directories. Preserve relay and direct delivery, failover, duplicate, refusal, and recovery cases. Prove the actual linked stores and no writes into the launch folder.
- [ ] In R10, link the received replica and keep home commit and away fencing. Convert the hosting fixture to private stores. In `roam-intercom.ts`, link native captures in place and receiving replicas by key. Remove checkout-only inputs and all map calls from enrollment and multi-box setup. Update the guide: no checkout map for an ordinary move, manual map takes a DB file, sign-in stays local, and point to owner instructions before clone or build.
- [ ] Run `packages/herdr/e2e/harness/__tests__/{roam-relocate-startup,roam-relocate-no-diagnostics}.test.ts` and `packages/herdr/e2e/fixtures/{relocate-transcript,relocate-assertions,roam-destination,roam-hosting}.test.ts` separately. In Linux CI, run `npm run test:herdr:e2e:ci -- --built --task roam` using the built artifacts and confirm R10, R18, R19, and affected setup and hosting stories ran. If the default selection omits R10, R18, or R19, select them with `--story R10,R18,R19`. Mutate a fixture to open a checkout-local DB; actual-path assertions must fail in CI. Commit `test(roam): prove the round trip in packaged Pi` and `docs(roam): describe moves without checkout setup`.

## PR 3: Add the remaining folder and teardown policy

### Task 13: Resolve nested folders and explicit override worktrees

**Files:** `packages/roam/src/relocate/{folder-registry,logical-path,move-policy,local,remote,transfer,adapters}.ts`, new `packages/roam/src/relocate/move-overrides.ts`, `packages/db-core/src/{paths,registry}.ts`, `packages/db-core/src/roam/{store-links,repo-map}.ts`, and the tests below.

**Interfaces:** Extend `claimMoveFolder` to two components and keep its identity return. `resolveMoveOverride(input: { root: string; home: string; policy: MovePolicyV1; request: MoveTargetRequest }): VerifiedOverride | undefined`. `VerifiedOverride` carries the pinned repo key, reference and worktree-parent identities, and removal argv. Use `MoveTargetRequest.verifiedHubProject` only after the hub verifies the native project root, including the verified common directory for linked worktrees under that anchor. Give each privately linked worktree a stable local project key and DB keyed to its own verified worktree identity, backed by `ensurePrivateStoreLink`.

- [ ] Write `creates only two approved levels and refuses a foreign intermediate` in `packages/roam/src/__tests__/move-folders.test.ts`. Assert `expect(provenPaths).toEqual([intermediate, leaf])`, `expect(modeBits).toBe(0o700)`, and `destination-parent-foreign` for an unregistered intermediate. Check `destination-parent-missing` for both a missing approved parent and excess depth, with the exact spec copy. Simulate symlink substitution and a normalized lookalike. Write `keeps a linked repo and isolates each private worktree` in `packages/host/src/__tests__/roam-private-project.test.ts`. For a child and a new Pi session in a linked worktree, assert `expect(worktree.repoDbPath).toBe(arrival.repoDbPath)`, `expect(worktree.dbPath).not.toBe(arrival.dbPath)`, and no checkout-local state. Repeat for an override reference clone. Replace the linked repo DB on disk and assert refusal, not fallback.
- [ ] Run those two test files separately. Expect the two-level and separate-worktree tests to fail.
- [ ] Serialize shared intermediate and leaf claims in ancestor order. Verify each component, the parent pin, and existing intermediate ownership before continuing. Use the spec's exact refusal messages for missing parent, excessive depth, foreign parent, occupied leaf, key conflict, and missing return folder. A similar-name refusal reports the existing entry. Release the two-level path only with the full guards.
- [ ] Match an override by exact key or the proved hub anchor and pin that rule to the first repo key. An anchor match requires a component boundary. Refuse ambiguous, changed, or missing proof before Stop. Verify the reference clone and worktree parent locally. Create a private `roam/start/` directory keyed by session ID and keep that cwd after worktree setup and on later moves. Never start in the reference clone or create a worktree during a move. Add the exact override arrival suffix from the spec. Record a common-directory association for the reference clone without implying permission to write there. For both reference and arrival clones, db-core checks that association for sibling worktrees. Grant a verified private project DB per worktree and refuse unknown or changed locators. Do not open a native DB in a matching worktree, even on child startup. Run producer assertions after startup, not only before launch.
- [ ] Run `packages/roam/src/__tests__/{move-folders,move-policy,relocate-adapters}.test.ts`, `packages/db-core/src/__tests__/{registry,paths,project-resolution-cache,roam-mapping}.test.ts`, and `packages/host/src/__tests__/roam-private-project.test.ts` separately. Mutate common-directory lookup to fall back to native paths and expect the replaced-locator test to fail. Commit `test(roam): pin nested and override folder ownership` and `fix(roam): support pinned project overrides`.

### Task 14: Preview and remove only proved box folders

**Files:** New `packages/roam/src/relocate/teardown.ts`; `packages/roam/src/{cli,machine-forget}.ts`; `packages/roam/src/relocate/{remote,folder-registry,move-overrides,local-writers}.ts`; new `packages/roam/src/__tests__/move-teardown.test.ts`.

**Interfaces:** `inspectTeardown(box: MachineId): Promise<readonly TeardownItem[]>`; `teardownBox(box: MachineId, confirmation: string): Promise<readonly TeardownItem[]>`; item `{ path, status: 'live' | 'missing' | 'replaced' | 'unproved' | 'removed' | 'blocked', sessions: readonly SessionId[], reason?: string }`. The public preview is `spider roam teardown <box>`. Destruction requires `--confirm "teardown <box>"` and verified local ownership records. The box helper executes removals under local locks, not shell fragments sent by the hub.

- [ ] Write `teardown refuses an unpushed commit on a branch that is not checked out`. On a real fixture repo with a read-only local remote for proof, assert `expect(blocked.path).toBe(clonePath)` and `expect(leafExists).toBe(true)`. Add dirty, untracked, ignored foreign contents, stash, unavailable remote proof, active writer, stopped-but-placed session, symlink, other-device, protected, replaced, and unproved cases. Assert that an empty verified nested directory is removed deepest first, missing entries are retired, and a clean fully pushed placed-session clone can be removed with recorded provenance. Check a registered override worktree removal leaves the reference clone, shared worktree parent, and unregistered siblings unchanged. Record Git invocations and assert no `push` or `stash` mutation.
- [ ] Run `packages/roam/src/__tests__/move-teardown.test.ts`; expect the preview and refusal assertions to fail.
- [ ] Show deterministic preview of registry paths. Require exact confirmation. Serialize confirmed teardown against folder claims and placement publication. Recheck authoritative moving and settled homes, local writer and session locks, current policy, and canonical path and descriptor identities before removing anything. A stopped placement still blocks. Fail closed if placement or writer proof is unavailable. Walk only registered device boundaries, never follow symlinks, and never remove approved parents. Remove deepest first. Retire missing records and report replaced or unproved paths without touching them.
- [ ] Record override worktree creation under the owner procedure, with a creation receipt from the placed session, validated folder identity, exact reference common directory, and registered parent. Keep evidence in the roaming root. Do not register an existing unproved worktree just because Git lists it. For nonempty directories, require recorded provenance for the entries, or refuse and name the folder. A clean repo alone is not provenance. Check the index, working tree, untracked files, `refs/stash`, and all local branch tips using read-only Git operations. Prove branch tips are covered by published refs, not by an unverified stale upstream ref or just the current branch. If the evidence is unavailable or changes before removal, refuse. For a registered override worktree, invoke only the policy's removal argv on the verified leaf and check the result. Do not delete the reference clone, parent, or a foreign worktree. `forget` and `remove` never remove these paths. The CLI directs the owner to preview teardown first. The private start folders go with the roaming root, not with the set of workspace folders removed by teardown.
- [ ] Run `packages/roam/src/__tests__/{move-teardown,move-folders,cli-controls,forget}.test.ts` separately. Mutate branch proof to check only HEAD and expect the other-branch test to fail. Commit `test(roam): protect unproved or unpublished work` and `fix(roam): remove only verified box folders`.

### Task 15: Verify the full policy with packaged workers

**Files:** `packages/herdr/e2e/{fixtures/roam-relocate.ts,scenarios/roam-relocate.test.ts,controls/roam-story-gate.json}`, `packages/herdr/e2e/harness/__tests__/roam-relocate-startup.test.ts`, and `docs/guide/roaming.md`.

**Interfaces:** Use the existing packaged fixture and Task 13's policy. Give the fixture an owner procedure that creates and registers a new linked worktree. Use a synthetic reference repo. Do not turn that example into a runtime dependency on a particular repo or worktree utility.

- [ ] Add a Linux CI case `spawns a child in a linked worktree without writing local state` to R18. Assert the launch starts in `roam/start/` for the override, the reference clone has unchanged files and Git metadata except expected Git worktree bookkeeping, and a real `hc run` pane reports the intended `SPIDER_GLOBAL_ROOT`. After exercising child and independent session startup, a tool call, organism, and embeddings, assert both worktree project stores are isolated and both use the linked repo DB. Check that the only private temporary path used appears in the prompt. Add the same assertions for a worktree of the ordinary arrival clone. Add a harness assertion that the fixture seeds no destination Git data for the simple path.
- [ ] Run `packages/herdr/e2e/harness/__tests__/roam-relocate-startup.test.ts` and show the new packaged assertions failing in Linux CI before wiring their fixture.
- [ ] Extend the fixture to exercise approved nesting, overriding, worktree setup, returning, and confirmed teardown on synthetic repositories. Keep the Release A path as a separate case. Document the two exact teardown commands, placement blocking, what to push or remove before retry, and teardown before forget or remove. Keep the actual owner rules and special-repository commands in the box's own Pi instructions. Do not make a box-specific example public.
- [ ] Run the same harness test, then in Linux CI run `npm run test:herdr:e2e:ci -- --built --story R18,R19`. Include a known-bad fixture that removes the roaming-root environment from the Herdr server and expect the pane proof to fail. Commit `test(roam): verify linked worktrees in packaged Pi` and `docs(roam): document safe box teardown`.

## Release A and B acceptance procedure

1. Close new move admission before Release A. Ask each owner to confirm no pending legacy or `relocate-v0` moves, installs, mappings, or imported-config Start holds. Resolve them with the saved release. Take consistent private backups after quiescing writers. Do not edit rows or erase locks to make a box eligible. Defer any box or affected session that cannot be proved.
2. Build the matching hub extension, CLI, and bundle. Check the exact release hash, unit definition, and installation order with the box owner. The owner prepares approved parents and keeps operating limits, local sign-in, and any project procedure in the box's own Pi agent directory. Confirm a fixed policy hash for the target before touching the box. A box without its `src` parent is not ready for the first trial.
3. Run `spider roam upgrade <machine> --use-destination-auth --no-settings --release <tarball>` with the approved artifact. The upgrade does not restart hosting. Follow the box's enable procedure, confirm Pi loads the installed extension, inspect `roam doctor`, and read back both move capabilities. Do not change Herdr core. Do not reopen admissions for unmatched peers. Verify a migrated running and a migrated stopped home separately from a new move.
4. First move a synthetic project in a permitted, unused home-relative leaf out and back. Verify the same-session row and repo memory can be read on arrival without a later sync, and request a return immediately after a separate arrival. Then run the trial described in the PR 2 table. Capture status, epochs, store keys and cursor proof, transcript entry counts, the unchanged workspace comparison, and message delivery status. Do not include transcript bodies or private paths in public evidence.
5. For Release B, repeat the bundle and owner checks with the new hash. Re-run the simple path and verify a separately approved override and teardown fixture before expanding. A rollback to a saved release and its matching backup is allowed only before accepting new placements or writes. After that point, close move admission if needed and repair forward without letting the old release reopen new state.

## Spec corrections

- The box transcript and its install backup belong in the box's enrollment-owned agent directory, which can be a sibling of the roaming root. They do not have to be inside the roaming root.
- The references to `packages/roam/src/relocate/session-file.ts` name the wrong file. [`session-file.ts`](../../../packages/roam/src/session-file.ts#L621-L675) lives directly under `packages/roam/src/`. Task 1 extends its existing locks and publisher.
- `worktreeRoot` currently promises a nonthrowing Git lookup. For associated box folders, that promise cannot include falling back on a failed DB proof. [`paths.ts`](../../../packages/db-core/src/paths.ts#L73-L101) currently does not use a catalog and [`openRepo`](../../../packages/db-core/src/registry.ts#L169-L178) takes a Git common-directory string, not a cwd. Task 5 matches folders before Git discovery, checks common-directory associations on discovery, and makes `openRepo` consume resolved info or resolve its string through the catalog. Only unmatched native lookups keep the old fallback.
- The current `scoped-transfer.ts` is not a suitable direct replacement for production move sync: its [intent roster](../../../packages/roam/src/relocate/scoped-transfer.ts#L70-L110) rejects stopped sources, includes a global frame on push, and omits the repo on return. Tasks 2 and 8 use the production batch transport with exactly two store cuts. Preserve normal global home publication separately.
- A legacy placement or Git cleanliness cannot prove who created a directory or its contents. [`ordinary-source.ts`](../../../packages/roam/src/relocate/ordinary-source.ts#L29-L59) currently recovers a checkout and its maps, not creation evidence, and [`executor.ts`](../../../packages/context/src/executor.ts#L567-L617) tracks jobs, not per-file authorship. Tasks 10 and 14 retain those folders without inventing ownership. Teardown accepts measured creation and provenance evidence, not an old map or an inference from Git status.
- Task 10 must not convert old records during Pi startup. By admission time Pi can hold the session ID lock and transcript lease, so converting there could let a producer change stores it has not admitted. Pi checks the records read-only and refuses with `legacy-record-unconverted`, naming `spider roam start <session>` on the hub. Start converts them with writers stopped, and refuses with a doctor cause when it cannot prove them.
- Task 11 removes the old workspace protocol's code in a follow-up pull request. After its first part, nothing reaches that protocol: boxes accept only batch uploads outside a move, and pane folders and readiness need verified links. Deleting the code and its tests here would add many files this change does not otherwise need.
