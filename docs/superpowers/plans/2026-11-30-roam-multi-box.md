# Roaming v0 multi-box implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans for inline work or superpowers:subagent-driven-development if separately approved. Steps use checkbox (`- [ ]`) syntax for tracking. This is a plan for later implementation, not authorization to start it.

**Goal:** Enroll independent Linux boxes on one Mac hub, remove a forgotten box, reuse its alias, and close finished installation operations in the journal. Deferred phase 2 adds rebind for a drained box.

**Architecture:** Keep `config.json` and `intercom-v0.json` as checked projections of journaled changes. Import reservations into an alias-keyed table in the private hub journal, and use the existing installer for every fresh root. Phase 1 uses forget and removal before a fresh enrollment. The deferred rebind design keeps the hub stopped and fences the old UUID before the new binding can serve.

**Tech stack:** TypeScript, SQLite, Vitest, the existing Herdr transport, launchd, and systemd user services.

**Spec:** [Enroll more boxes and rebind a box in roaming v0](../specs/2026-11-30-roam-multi-box-design.md).

## Global constraints

- Keep the existing enable refusal until old pair state is retired. There is no override.
- The home rule and epoch checks remain unchanged. Preserve one running owner and journal all effects.
- CLI codes are `0` complete, `1` refused, `2` invalid, and `3` pending. Keep schema 14, Node `22.23.4` or `26.4.0`, and Pi `1.2.0`. No new dependencies.
- Keep `0700` private directories, `0600` private files, bounded reads, the 64 KiB direct route file bound, and the 1 MiB hub config bound. On macOS, keep every full Unix socket path at or below 103 bytes. Use short, fixture-owned roots.
- Never weaken a test, raise a timeout, or add retries or skips. Remove old-path tests only in the same change that removes their code. Retain one-box, legacy refusal, destination-auth, and relay regressions.
- Use synthetic peers, sign-in files, and repositories. Never point a fixture at installed user state. The guide says "enrollment" and uses no machine names, hosts, personal paths, or old pairing discussion.

## Review focus

- An old provision success marker with the wrong child UUID must stay open. Task 1 tests both the positive repair and the negative control.
- The operation ID `trial-install` must not claim `trial`'s reserved child. Task 3 tries both orderings and an ordinary provision owner.
- A route written before its peer must not authorize the new alias, even if a different alias enrolls concurrently. Tasks 4 and 5 simulate the interruption and inspect the real reader.
- A stopped home, a hub-owned transfer with a box endpoint, and an unconfirmed displaced owner must all stop rebind. Task 6 seeds each independently.
- A lost retirement reply must not let enable, forget, or a stale route select either binding. Tasks 7 through 9 prove the reply is repeatable and the hub stays closed until commit.

## Work order and file ownership

| Ready after | Tasks that can run in parallel without editing the same files |
| --- | --- |
| Start | **1** journal completion, **2** route limits, **6** rebind evidence. |
| 1 | **3** reservation storage. It can overlap **2** and **6**. |
| 2 and 3 | **4** publication helper. It can overlap **6**. |
| 1 through 4 | **5** enrollment wiring. |
| 4 and 6 | **R** removal of a forgotten peer. |
| 5, 6, and R | **10** packed Herdr coverage and guide. |

Tasks **7**, **8**, and **9** are deferred to phase 2. Their design stays below for later implementation. Task 7 depends on 6. Task 8 depends on 4. Task 9 combines 5, 6, 7, and 8. Phase 1 does not add a rebind command or flags.

File lists are relative to the repository root. Unless a path starts with `packages/`, `docs/`, or `scripts/`, paths in tasks 1 through 9 are relative to `packages/roam/src/`. Later tasks may extend an earlier test file only after the earlier task is green.

### Test and commit procedure

For each assertion below, write the test, run its file and observe the named failure, then make the smallest change. Run the same command green. The assertion snippets name behavior; use the existing fixture helpers or build a local fixture around the same real files. Substitute only external boundaries such as Herdr subprocess or service-manager replies. For a new module, first write the test at its intended boundary. Use a typed stub that refuses all requests if the API does not exist yet, then observe the behavior assertion fail. Failures from missing imports, bad socket paths, or missing build output are not the required red.

Use `npm test -- <one-file> --maxWorkers=1` for the one permitted local test file at a time. If running in a child, unset `PI_SUBAGENT_CHILD`, `PI_SUBAGENT_RUN_ID`, `PI_SPIDER_DB_PATH`, and `PI_SPIDER_SESSION_ID` as in `CONTRIBUTING.md`. Run packed, story, and full gates on Linux CI, not on the Mac. Use fixture synchronization or injected write failures, not sleeps or new retries. Stage only the task files after green; commit each finished task with a message file and `git commit -F`. Do not change the test to hide a failure.

### Task 1: Finish provision and repair proven old success rows

**Files:** `journal.ts`, `provision-cli.ts`, `provision.ts`, `provision-contracts.ts`, `provision-adapter.ts`; `__tests__/journal.test.ts`, `__tests__/provision-cli.test.ts`, `__tests__/status-cli.test.ts`.

**Interface:** Add `ArtifactJournal.finishProvision(id: string, receipt: ProvisionTerminalReceipt): void`. Define the receipt in `provision-contracts.ts`: success holds `code: 0`, `reason: "installed" | "installed-hosting-disabled"`, `installOperationId`, `releaseHash`, and `contextDigest`; failure holds `code: 1`, safe `reason`, and `installOperationId`. Set the outer `operationId` from `id`. Expose the install disposition internally as `terminal` or `pending`, not as a new public JSON field. A successful child retains its existing `ProvisionResult` receipt.

- [ ] **Red:** In `provision-cli.test.ts`, drive ordinary and fresh provision. For success and denied consent, `expect(journal.lookupOperation("trial")?.state).toBe("done")`; check the child if it began. Add a validated `release-observe: failed` fixture and a lost reply fixture; failure records `done`, loss leaves the original outer and child pending. Keep ordinary returned install ID `trial-install`. Verify different arguments for `trial` leave its existing row untouched. Move the existing test's interruption before `provision-completed` to the new atomic finish boundary. After the same interrupted install, replay must still refuse old pair evidence without finishing the outer row or enabling the box.
- [ ] **Red:** In `journal.test.ts`, seed a historical `provision-completed` marker, matching `human-consent`, and stored successful child `done`. Reopen twice. `expect(actions.filter(a => a.action === "done")).toHaveLength(1)` and expect the original marker to remain. In separate rows vary the child UUID, child result, marker digests, marker agreement, operation kind, and consent hash. Check that each variant stays pending. In `status-cli.test.ts`, run status on the same legacy row before and after a writable open; `expect(incompleteIds).not.toContain("trial")` only after repair. Assert read-only status does not change file contents.
- [ ] **Run red:** Run each named file through the test procedure. The old outer row stays pending even after success, proven terminal refusal, or writable reopen.
- [ ] **Green:** In `journal.ts`, write marker and outer `done` in one SQLite transaction. Add the narrow backfill for open `provision-cli` rows on writable open. Validate marker, consent, child kind, machine and result before the update. Preserve all unrelated rows and retention references. In the CLI, perform existing replay validation first, and finish only the exact attempt after checked effects. In the installer, carry known terminal proof out of the verified failed-receipt or pre-effect refusal path; preserve code 3 and the row for unknown outcomes. Retry never reopens a terminal row. Remove release staging after the result is durable.
- [ ] **Accept:** Run `npm test -- packages/roam/src/__tests__/journal.test.ts --maxWorkers=1`, then the provision CLI and status files separately. Assert both the actual outer `result_json` and the public `status` behavior, not a status-only filter. Commit the task files.

### Task 2: Remove the fixed v1 direct hub route count

**Files:** `relocate/intercom-routes.ts`, `setup.ts`; `__tests__/relocate-intercom.test.ts`, `__tests__/setup.test.ts`.

**Interface:** Export `parseV0RouteFile(value: unknown, config: Pick<RoamConfig, "role" | "machineId" | "hubMachineId">): V0RouteFile` and `V0_ROUTE_MAX_BYTES = 64 * 1024`. `V0RouteFile` is the existing JSON shape before runtime `agentDir` is added. `readV0Routes(root, config): V0Routes` still enforces runtime participation and loads the Herdr agent directory.

- [ ] **Red:** Give a v1 hub nine distinct synthetic outbound peers and an empty inbound list. `expect(readV0Routes(root, config).sendTo.map(p => p.alias)).toEqual(aliases)`. Repeat through `setupHub` against the matching published config and DB. Vary one v1 inbound entry, a box's non-hub inbound UUID, a duplicate case-folded alias, and bytes above 65,536. Keep box setup's exact one-hub receipt and version-2 cap tests.
- [ ] **Run red:** `npm test -- packages/roam/src/__tests__/relocate-intercom.test.ts --maxWorkers=1`. The valid ninth direct route fails with invalid config; run `setup.test.ts` separately for the same bound.
- [ ] **Green:** Split parsing from participation. Use the same byte constant in reader and setup validation. Remove the `sendTo.length > 8` branch only for a v1 hub. Do not silently relax the managed setup check that each hub route matches its configured peer.
- [ ] **Accept:** Both named tests pass without changing version-2 or single-hub box coverage. Commit the task files.

### Task 3: Store and import reservations by alias

**Files:** Create `peer-reservations.ts` and `__tests__/peer-reservations.test.ts`. Modify `journal.ts` for narrow transactions using its private DB connection. Reuse the version-1 reader and validators in `provision-first-box.ts` until Task 5 moves their callers.

**Interface:** `EnrollmentReservation` is the existing version-1 payload; `EnrollmentPaths` and `CoreFence` keep their shapes. `openPeerReservations(root: string): PeerReservations` exposes `get(alias: string): EnrollmentReservation | null` and `list(): readonly EnrollmentReservation[]`. Mutators run with the hub configuration lock already held: `importLegacy(): void`, `reserve(request: FreshEnrollmentRequest): EnrollmentReservation`, `bindAttempt(binding: ProvisionAttemptBinding): void`, `recordConsent(expected: EnrollmentReservation, record: () => void): void`, and `abandon(alias: string): string`. `ProvisionAttemptBinding` holds exact alias, UUID, mode (`ordinary`, `enroll`, or `rebind`), and the two operation IDs. Match binding on both keys and keep the import receipt and active reservation references out of pruning.

- [ ] **Red:** Start with a literal mode-`0600` `setup-peer.json` and matching hub UUID. Import twice. `expect(reservations.get("box-a")).toEqual(legacy)` and compare old payload bytes. Add `box-b`; it must have a different UUID and ID and leave A unchanged. Abandon A before consent, reopen, and check `expect(reservations.get("box-a")).toBeNull()` even though the old file remains. A malformed file, symlink, conflicting existing row, changed legacy digest, and wrong hub UUID must refuse without changing existing rows. Add a config-only interrupted legacy fixture with matching claim evidence, not a synthesized success.
- [ ] **Red:** Try `trial` and `trial-install` across two aliases in both orders and from ordinary mode. Refuse before staging; reread the first reservation, journal and saved release unchanged. Repeat D with changed paths, core or case spelling; refuse instead of minting another UUID. An abandoned-while-prompted reservation must not record a late yes.
- [ ] **Run red:** `npm test -- packages/roam/src/__tests__/peer-reservations.test.ts --maxWorkers=1`. At the old boundary a second monitored alias conflicts or import already abandoned data returns. Use the existing first-box path for the first red where possible.
- [ ] **Green:** Create `roam_peer_reservations`, an import receipt with digest or verified absence, and paired attempt-ID ownership. Validate cross-ID collisions against the old journal and staging before any write. Serialize only the short hub changes. Parse legacy data once and import it transactionally. Never look to the old file for replay after import. Keep exact spelling, UUID, core and ID checks. Verify terminal unpublished evidence before post-consent abandon, and preserve the candidate's files.
- [ ] **Accept:** The test file passes with real SQLite, including two opens and a simulated restart after import. Run `journal.test.ts` separately for completion and retention. Commit the task files.

### Task 4: Add checked direct peer publication

**Files:** Create `peer-publication.ts` and `__tests__/peer-publication.test.ts`. Do not edit the existing CLI callers in this task.

**Interface:** `publishDirectPeerLocked(root: string, intent: PeerPublicationIntent): Promise<void>` requires `roam-configuration`. `PeerPublicationIntent` records `operationId`, `alias`, `before: { peer: Peer | null; route: Peer | null }` and the corresponding `after` entries. Use `readPublishedDirectPeers(root: string, config: RoamConfig, routes: V0RouteFile): readonly Peer[]` from the reader in Task 5. The rebind runner supplies an already-durable intent and finishes its reservation and fence transaction separately.

- [ ] **Red:** Publish B while A's two entries and reservation exist. Assert `expect(roster).toEqual([peerA, peerB])`, `expect(sendTo).toEqual([peerA, peerB])`, and A's serialized reservation is unchanged. Inject a failure after the route write; the live projection contains A but not B. Publish C, replay B, and assert A and C survived exactly. A third, conflicting B entry refuses without restoring an old copy of C. Repeat with a managed B release update and with an unmanaged v1 route preserved as-is.
- [ ] **Run red:** `npm test -- packages/roam/src/__tests__/peer-publication.test.ts --maxWorkers=1`. The old publisher rejects the second peer or changes only a config entry on upgrade. The old route reader treats a lone route as outward permission.
- [ ] **Green:** Validate bounded file snapshots and slot identity under lock. Record the expected and desired slots before writing. Write route then config, fsync both, and read back. Withhold an enrollment-managed outbound entry until the exact config slot exists. Preserve unrelated ordering, raw settings, and manual routes. Verify both before returning. Calculate capacity with the actual serialized bytes, including concurrent reservations' projected entries on preflight, and refuse a v2 mutation without touching the file.
- [ ] **Accept:** Both write-boundary failure cases converge after re-execution, even after an unrelated successful write. With a known mismatch, all bytes stay as found. Commit the task files.

### Task 5: Enroll and replay any alias through the existing installer

**Files:** `commands.ts`, `cli.ts`, `provision-cli.ts`, `production-provision.ts`, `provision-config.ts`, `provision-adapter.ts`, `provision-lock.ts`, `transport.ts`, and `relocate/intercom-routes.ts`. Move the shared private-file and argument validators out of `provision-first-box.ts` and remove its singleton writer with its callers. Tests: `__tests__/commands.test.ts`, `__tests__/provision-cli.test.ts`, `__tests__/provision-config.test.ts`, `__tests__/provision-adapter.test.ts`, `__tests__/provision-transport.test.ts`, and `__tests__/setup-cli.test.ts`.

**Interface:** Retain `runProvisionCli(input: ProvisionCliRequest, io: ProvisionCliIO, options?: ProvisionCliOptions): Promise<Outcome<ProvisionResult>>`. Pass the typed `EnrollmentReservation` to `createProductionProvisionPorts`, `createProvisionTransport`, and `createHcProvisionAdapter` for **each** fresh root. Extract the shared fresh installer call as `installFreshPeer(input: FreshInstallRequest, ports: FreshInstallPorts): Promise<Outcome<ProvisionResult>>`. The request binds reservation, release and selected core. The ports supply `persistPeer` and consent recording explicitly. Task 9 passes a no-publication port and records its own commit.

- [ ] **Red:** Start real CLI orchestration with A imported and published, and three independently pinned external transport fixtures B through D. Run real consent, journal, and config writes. Each successful envelope includes its bound `operationId` and `value.installedCli`; every box gets a matching `v0-setup` receipt while remaining disabled. Compare A's `Peer`, route and reservation before and after. `expect(new Set(boxIds).size).toBe(4)`. Replay B without an ID, with still-matching options, and compare the result and installation evidence. A changed path, changed release digest, core switch, revoked UUID, and attempt-ID collision never send a claim or overwrite another alias. An unreachable core after reservation returns 3 without rolling its identity. A genuine known destination conflict before reservation returns 1.
- [ ] **Red:** Retain the lost setup, failed route write, pending consent abandon, and forgotten-replay cases in `provision-cli.test.ts`. Extend the write failure cases to route-first and config-first **legacy recovery**. Invalid or missing setup receipt: no usable new route. Known conflicting route: preserve bytes and assert the new earlier refusal; separately inject a conflict after setup to preserve the original late-failure coverage. For the other-alias abandon test, preserve the old alias's bytes while proving an independently named enrollment can proceed. Replace first-box file assertions with the durable per-alias record plus a migration fixture; do not delete claim, refusal, replay, or no-auto-enable assertions.
- [ ] **Run red:** `npm test -- packages/roam/src/__tests__/provision-cli.test.ts --maxWorkers=1`. Existing code refuses B with `provision-first-box-conflict`, and does not run extra-box setup.
- [ ] **Green:** Use the alias store and checked publisher. Verify the approved core and exact setup receipt for each fresh root. Hold the alias lock for the install and replay, and recheck consent under the config lock so abandon can win before consent. Ordinary mode remains configured-peer-only, preserves copy-mode flags, and updates the managed direct route if the CLI path changes. Remove old singleton-only expectations only with that code. Use the direct reader projection for managed routes without changing version-2 relay parsing or manual direct route fixtures.
- [ ] **Accept:** Run each named targeted test file separately. Check a ninth route through the production parser and independent parallel enrollment in the CLI fixture. Check published replay never reinstalls or toggles participation. Commit the task files.

### Task 6: Prove that a box can be retired

**Files:** Create `rebind-evidence.ts` and `__tests__/rebind-evidence.test.ts`. Read, but do not edit, `peer-state.ts`, `pending-moves.ts`, `legacy-upgrade.ts`, `relocate/journal.ts`, `relocate/home.ts`, and `relocate/session-stop-store.ts`.

**Interface:** `inspectRebindEvidence(input: RebindEvidenceInput): RebindEvidence` accepts validated, read-only global and journal snapshots, `oldMachineId`, and a scope (`hub` or `box`). For box scope take the matching authoritative hub move receipts. Return `kind: "clear"`, `kind: "blocked"` with the exact code-1 reason, or `kind: "unknown"` with `rebind-pending`. Keep paths and raw action JSON private. Export the typed evidence needed to prove an exact participant move is settled.

- [ ] **Red:** Use real schema-14 DB and journal rows. For an old UUID `B`, plant a running, stopped, then null-state home; each yields `{kind: "blocked", reason: "rebind-peer-has-homes"}`. Plant a clean local snapshot with a pending sync, a `sync-accept` attributed to B by its pending batch, and an unconfirmed displaced B after force-home. Each yields `rebind-operation-incomplete`. A known pending operation on C alone is clear. A moving source or destination or an open authoritative `relocate-v0` before CAS yields `rebind-move-in-flight`, even for C. Add a literal legacy `move` row. An unattributable hub-owned row or a corrupt snapshot yields `unknown`.
- [ ] **Red:** Simulate a participant `relocate-v0` row without `done`, with a matching completed hub checkpoint, settled new epoch on both sides, and no open local placement work or owner. Expect `clear`. Break its exact receipt, plan digest, local epoch, or local pointer proof independently; none can be clear. No test marks a move done or drops a home to make rebind pass.
- [ ] **Run red:** `npm test -- packages/roam/src/__tests__/rebind-evidence.test.ts --maxWorkers=1`. A safety check using `readPendingMoves` and only `readManagedHome` misses at least the v0 and null-state cases. Verify those failures before adding the new check.
- [ ] **Green:** Inspect the authoritative home and journal rows with existing decoders. Use the `sync-peer` batch, typed move records, and exact transition evidence to attribute work, not the digest or string search. Distinguish authoritative moves from settled participant copies. Require complete, stable evidence. Do not mutate DBs in this function.
- [ ] **Accept:** Every precondition fails for its own literal reason; fully drained evidence passes. The before and after logical DB snapshots match. Commit the task files.

### Task 7: Retire an exact old root without deleting it (phase 2, deferred)

**Files:** Create `rebind-source.ts` and `__tests__/rebind-source.test.ts`. Modify `config.ts` for the retired-state refusal. Task 9 owns remote dispatch and the packaged CLI entry points.

**Interface:** `inspectOldRoot(request: OldRootRequest, ports: RebindSourcePorts): Promise<OldRootEvidence>` is read-only. `retireOldRoot(request: OldRootRequest, ports: RebindSourcePorts): Promise<OldRootReceipt>` is the only writer. The request names `version: 1`, `operationId`, `hubMachineId`, `oldMachineId`, `machineId` (candidate), the two validated roots, and the approved core fence. Both replies bind the same IDs and core; retirement returns `kind: "v0-rebound-source"`. Use the Task 6 validator, existing core and owner probes, and exact systemd unit observations. Use existing scoped path and private-file helpers.

- [ ] **Red:** Retire a disabled, idle old root with a distinct prepared candidate. Check the original identity, DB, and example transcript still exist and are byte-identical. `expect(readLocalIdentity(oldRoot)).toThrow("roaming-root-retired")`. Drop the first reply and call again with the same request; the same receipt returns without changing config bytes. A different ID, mismatched core, overlapping or unsafe path, active old unit, and unknown process state must not write the marker. Simulate enable winning the old config lock before retirement; the action refuses the now-enabled state.
- [ ] **Run red:** `npm test -- packages/roam/src/__tests__/rebind-source.test.ts --maxWorkers=1`. A disabled root still parses as an ordinary box, and no retirement receipt can be replayed.
- [ ] **Green:** Under the old root's lock, verify no old unit or owner and recheck both identities and the pending work evidence. Write the exact `retiredBy` field and fsync. Make the existing active config parser reject that field specifically. Keep the existing refusal for unknown fields. Only the private retirement reader can accept and verify a previously retired preimage.
- [ ] **Accept:** No DB, identity, release, transcript, or unit file changes. The same receipt survives reopen and the old active readers refuse. Commit the task files.

### Task 8: Keep the hub stopped while a rebind is open (phase 2, deferred)

**Files:** Create `rebind-state.ts` and `__tests__/rebind-state.test.ts`. Modify `production-controls.ts`, `relocate/runtime.ts`, `local-diagnostics.ts`, and `packages/host/src/roam/disabled-forget.ts`. Tests: `__tests__/cli-controls.test.ts`, `__tests__/relocate-runtime.test.ts`, and `packages/host/src/roam/__tests__/roam-disabled-forget.test.ts`.

**Interface:** `readPendingRebind(root: string): RebindAttempt | null` uses read-only private journal evidence and fails closed on corrupt state. `beginRebindLocked(root, attempt: RebindAttempt): void` atomically begins the outer `rebind-v0` row and records `rebind-planned`. `recordRebindIntentLocked(root, attempt, intent: PeerPublicationIntent): void` records its point of no return. `withStoppedV0Hub<T>(root: string, work: () => Promise<T>): Promise<T>` uses the existing hub lifetime lock. The rebind path takes it inside `roam-configuration`, only for short local checks and writes. Other lifetime-lock holders do not acquire the hub config lock. `RebindAttempt` carries old and candidate reservations and paired operation IDs.

- [ ] **Red:** With a `rebind-planned` or `rebind-publish-intent` row in the journal, call enable, manual hub entry, offline Mac recovery, and disabled forget. Check code 3 or the existing private refusal type and absence of launchd, home, or revocation effects. The status data includes `rebind-pending` and the attempt ID. Task 9 wires the public doctor's pending check before its disabled-peer probing branch. After a clean terminal abandon, normal enable still runs the legacy guard; unsafe old state remains a refusal. Hold the hub lifetime lock through a competing rebind preflight; it must not write the intent.
- [ ] **Run red:** Run `npm test -- packages/roam/src/__tests__/cli-controls.test.ts --maxWorkers=1` and the runtime and disabled-forget tests separately. Recorded maintenance state currently does not stop these entry points.
- [ ] **Green:** Derive the maintenance gate from the unfinished journal attempt. Check it under the locks that protect each writer. Keep enable's old pair check, even after clearing the gate. While pending, status is cached and reports the attempt without treating either slot as active. No runtime automatically clears or resumes a rebind.
- [ ] **Accept:** A competing start, configuration change or offline home action cannot slip between a successful idle check and the durable intent. Confirm `roam-hub` is released before remote work. Run all owned files separately and commit the task files.

### Task 9: Wire rebind, permanent UUID fencing, and forward recovery (phase 2, deferred)

**Files:** Create `rebind-cli.ts` and `__tests__/rebind-cli.test.ts`. Modify `rebind-state.ts`, `journal.ts`, `revocation.ts`, `commands.ts`, `cli.ts`, `production-controls.ts`, `provision-cli.ts`, `provision-config.ts`, `transport.ts`, `bootstrap-script.ts`, `relocate/intercom-routes.ts`, and `relocate/remote.ts`. Tests also cover `__tests__/commands.test.ts`, `__tests__/cli-controls.test.ts`, `__tests__/provision-transport.test.ts`, `__tests__/relocate-runtime.test.ts`, and `__tests__/relocate-intercom.test.ts`.

**Interface:** `runRebindCli(input: RebindCliRequest, io: ProvisionCliIO, options?: RebindCliOptions): Promise<Outcome<RebindResult>>`. The request is a choice between `{ alias, from, operationId, paths, release?, yes }` and `{ alias, operationId, abandon: true }`, plus local root. `RebindResult` is `{alias, oldMachineId, machineId, installedCli}`. Add `finishRebindLocked(root, attempt, result): void` to commit the reservation, `revokeMachine` fence, and outer result with the same SQLite handle and transaction. Use Task 7's typed inspection and retirement receipts over bounded stdin and the approved core pair. The initial observation is a read-only bootstrap from the new hub and does not ask an old installed CLI to understand a new verb. Follow `BOOTSTRAP_LEGACY_PAIR_SCRIPT` in `bootstrap-script.ts`: run tested Node over the pinned Herdr route with private diagnostic snapshots and verify an exact bounded result, not raw journal output.

- [ ] **Red:** Use `main` for argument tests: invalid flags or missing `--from` return 2 with no remote calls or writes. A nonmatching old UUID returns `rebind-peer-mismatch`; old home, incomplete op, and moving destination return the codes in Task 6 with **no release staging or old-root change**. A stale live hub or uncertain source yields pending. Supply a valid drained box as a positive control. Explicitly cover a refused alias instead of a silent first-peer default.
- [ ] **Red:** Start with A and B. Rebind B with distinct paths. At return, `expect(code).toBe(0)`, `expect(value.oldMachineId).toBe(OLD)`, `expect(value.machineId).not.toBe(OLD)`, and `expect(reason).toBe("rebind-complete")`. Read config, route, reservation and revocations from disk. Expect exactly one B with the new UUID, an active permanent old fence, and unchanged A records. The old `enabled`/unit stays off; old data survives. Verify exact replay with hub already enabled. Old UUID and old transport handle cannot sync, serve incoming v0 artifact work, or route a direct message. Enable on the old root returns code 1 `roaming-root-retired` without contacting systemd. Repeat after pruning ordinary evidence. New UUID can resolve under the same alias after enable.
- [ ] **Red:** Inject a crash after `rebind-planned`, fresh setup, intent, remote retirement but before reply, each JSON rename, and the final SQLite commit but before the CLI reply. On restart require either unchanged old binding before intent or code 3 with enable blocked. On the exact replay require one new UUID, one committed replacement and one fence. Check abandon before consent and after proved unpublished preparation. On a verified terminal install failure after candidate claim, assert the old binding is unchanged, only the candidate is fenced, and the maintenance gate is closed. After intent and during a lost installer result, abandon cannot open the hub. A stale legacy-file replay, changed arguments, or later revocation cannot resurrect either UUID. Assert `doctor` reports `rebind-pending` without a remote probe even while the config has only one of the recorded replacements.
- [ ] **Run red:** `npm test -- packages/roam/src/__tests__/rebind-cli.test.ts --maxWorkers=1`. First prove the command fails on the existing parser. Drive the follow-up tests through the public runner as the plan, intent, and commit steps are added.
- [ ] **Green:** Wire the new verb, errors, and exact ID checks. Extend `safeControlOutcome` for the four allowlisted rebind value fields, and check one JSON outcome with diagnostics only on stderr; never serialize a raw receipt. Reuse the fresh setup with no publisher until the cutover. Record intent before remote retirement. Use the single hub configuration lock for checked writes and the final reservation/fence/result commit. Treat revocation as an identity fence in live transport, v0 ingress and direct Intercom, including stale handles, not just as a removed array entry. Safe replay matches the journal before resolving the current alias. Respect the terminal and abandon rules in the spec. No remote effect may run under the hub config lock.
- [ ] **Accept:** Run the named files separately; exercise 0, 1, 2, and 3 exit classes with real saved state. Check `roam status` no longer lists completed provision or rebind IDs, no home epochs change, and no early replacement is selectable. Commit the task files.

### Task R: Remove a forgotten peer

Run `spider roam remove <alias> --from <uuid> [--operation-id <id>] [--yes] [--json]` on the Mac hub. The hub may be enabled or disabled.

- [ ] **Red:** Drive the public remove command against real hub state. Require the exact alias and UUIDv4, an existing revocation from forget with destroyed confirmation, no homes on that UUID including stopped or legacy rows, no incomplete operation involving that UUID, and no move in flight on the hub. Treat unknown operation attribution as involved.
- [ ] **Green:** Use Task 6's durable evidence and Task 4's checked publication. Record the removal intent before removing the exact peer and direct route. Commit the reservation removal with the completed outcome. Replay with the same operation ID. The revocation is permanent, and removal does not contact the box or change homes.
- [ ] **Accept:** Verify the removal exit codes below. Verify that fresh enrollment can reuse the alias but cannot reuse the revoked UUID.

| Code | Removal outcome |
| --- | --- |
| `0` | `peer-removed`, including completed replay. |
| `1` | `roaming-config-unavailable`, `mac-hub-required`, `peer-route-unsupported`, `peer-mismatch`, `peer-not-revoked`, `peer-has-homes`, `peer-operation-incomplete`, or `peer-move-in-flight` for a failed prerequisite. `remove-consent-required` if there is no terminal or `--yes`. `consent-refused` if the user declines. |
| `2` | `invalid-arguments` for invalid syntax. |
| `3` | `remove-pending` for a busy lock, unreadable evidence, or interrupted publication. |

### Task 10: Exercise packed enrollment and removal, then write the guide

**Files:** `packages/herdr/e2e/fixtures/roam-setup.ts`, `packages/herdr/e2e/fixtures/roam-relays.ts`, new `packages/herdr/e2e/fixtures/roam-multi-box.ts`, new `packages/herdr/e2e/scenarios/roam-multi-box.test.ts`, `packages/herdr/e2e/harness/__tests__/roam-relocate-startup.test.ts`, the runner contract, and `scripts/herdr-e2e.mjs` for story `R23`. Guide: new `docs/guide/roaming.md` and the link in `docs/guide/herdr.md`.

**Interface:** Add `runRoamEnrollmentCommands(input: RoamRosterInputs, ports: RosterCommandPorts): Promise<{ hubId: string; boxes: ReadonlyMap<string, RoamingFixtureMachine> }>` with setup and hub enable once, then per-alias enrollment, enable, and repository mapping. Keep `runRoamSetupCommands` as the one-box fixture wrapper for R18 and R20. Reuse the packed executable and service-manager ports with isolated directories, one core socket and one unit directory per box. Use each box's owned `env` for direct `suite.invoke` calls. Keep the two-valued `Side` API for legacy fixtures and give the roster inputs an explicit alias.

- [ ] **Red:** Give the setup driver test four aliases. Assert one hub enable and four distinct public enrollment commands, each with its own operation ID. The first accepted result must not end the loop. Preserve both repository mappings in the existing one-box regression.
- [ ] **Packed red:** Run R23 on pre-feature Linux CI with its fixture and registration present. Enroll A, then B. Expect the first-box conflict at B, not a fixture or socket error.
- [ ] **Packed green:** Enroll A and B on separate owned cores. Assert distinct UUIDs, real per-box schema and Herdr routes, and the same hub PID and socket across enrollment. Stop B's services, use forget with the destroyed confirmation, and remove B by exact UUID. Assert that B's config, route, and reservation entries are gone and that A's entries are byte-identical. Enroll B again with fresh roots on a fresh owned core. Assert a new UUID and named revocation refusals for the old UUID. Relocate a session from the hub to the new B and back. Verify one owner at each observed step.
- [ ] **Accept:** Supply only external prerequisites in R23. Keep R18, R20, and all story timeouts unchanged. Register R23 for serial explicit selection without changing any default tier. Run `npm run test:herdr:e2e -- --built --tier headless --story R23,R18,R20,R22` on Linux CI with the usual fixture guard. Run the build, root and Herdr end-to-end typechecks, and repository guards. The fixture leaves no services, sockets, or files outside its owned directories.
- [ ] **Guide:** Explain how to enroll another box, forget and remove a box, and enroll its alias again. Use placeholders and point to `spider --help` for enrollment syntax. Check the guide and the new Herdr link for public text. Real boxes require a separate approved rollout window.
