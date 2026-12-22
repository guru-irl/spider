# Upgrade Spider databases and roaming

Schema 15 replaces todos with the Ledger. If a machine has never used roaming, [open its databases normally](#upgrade-without-roaming). If you use roaming, [sync every machine before upgrading](#upgrade-roaming-databases-offline). The [legacy service upgrade](#upgrading-legacy-roaming-to-v0) is a separate procedure.

## Upgrade without roaming

On a machine with no roaming configuration or history, Spider upgrades each v14 database the first time it opens the database for writing. Spider checks the original machine identity, registered databases, and Pi transcripts. It must trace every session, including child sessions, to one top-level session and its project. Spider verifies a backup under `roam/backups` in the Spider global root before it converts open todos. Keep those backups. Spider checks them again when it upgrades related databases.

A **hold** means Spider cannot verify that the upgrade is safe. One unverified session can block the whole database. Spider leaves the original rows intact rather than converting only the sessions it recognizes. A held Ledger is unavailable, not empty.

In Pi, run `/doctor`. Look for `Ledger (<scope>) held; run spider roam doctor`. Without a roaming configuration, `spider roam doctor` can report `Roaming is disabled.` That message does not clear the hold. Disabling roaming or removing its configuration does not prove that a machine has never roamed.

## Coordinate a fleet upgrade

Use this path only with a release that exposes the Ledger migration in `spider roam deploy`. Otherwise, use the [standalone offline procedure](#upgrade-roaming-databases-offline). Do not combine the two procedures in one run.

1. On the hub, use `spider roam deploy --approve <archive> --migration ledger-v15` to inspect and approve the exact release and cohort. For non-interactive approval, pass either an answered Decision with `--decision <id>` or `--controller <session-uuid> --archive-code <code>`. Use the first 12 lowercase hex digits of the archive SHA-256. In Pi, the UUID must match the controlling session.
2. Select a trial and start it with the approved release. The trial stops at the first zero-hold plan and restores the old release. It does not convert databases or install the new release. Keep its receipt and verify that the prior sessions returned.
3. For conversion, obtain a separate approval and a successful trial for the same final release and scope. The conversion starts from preflight again. If a bound release or policy changes, run a new trial.
4. When status reports `waiting-for-plan-decision`, check the repeated plan and its window. Run the saved `roam deploy --approve-plan <id>` command to open the approval screen, or append `--plan-sha256 <digest>` to approve the exact `plan` digest without a terminal. The initial approval and the trial receipt do not approve database writes.
5. Keep the run's private evidence and backups. On each machine, run evidence is under `roam/deploy/runs/<id>` in its Spider global root. Use `spider roam deploy --status <id>` for status and the saved CLI's `roam deploy --resume <id>` to reconcile an interrupted run.

A local commit does not release a Ledger. Before sessions resume, every installed site must use a compatible reader, every planned holder must provide a receipt, and every required root must be released. Empty stores also require holder receipts. The command checks delivery and doctor holds after the permitted services sync. A missing receipt or an unknown process keeps admission closed.

After the first apply intent, do not restore the old release, clear locks, or run a late manual `apply` to repair sync. Preserve the evidence and backups, and use the saved resume command to observe and continue the same approved conversion. An expired window holds new writes until the same cut receives an approved renewal.

## Upgrade roaming databases offline

Use the shell commands below. The `migrate` action in Pi handles legacy repo data and cannot clear a Ledger hold.

1. On the hub, run `spider roam sync` with the old release while roaming is enabled. Verify that every machine has synced. If any copy is behind or unreachable, stop here.
2. Stop all sessions and services that write to the databases. Keep them stopped until `apply` finishes on every machine. Use the same new Spider release on every machine for the offline commands.
3. Choose one name for the group of machines, called the cohort. On each machine, prepare a private directory outside all source directories. Use normalized absolute paths for every file and directory. Keep JSON files private with mode `600` and use a new path for each `--out`.

### Collect one part on each machine

Create a JSON source list for the local machine. Use the machine UUID from `roam/machine.json` and the Spider global root that contains `roam`. Include the directories that contain the original Pi and child session transcripts. Keep empty arrays for lists with no entries.

```json
{
	"version": 1,
	"machine": "<uuid>",
	"globalRoot": "<directory>",
	"projects": [{"path": "<project database>", "project": "<worktree>"}],
	"repos": [{"path": "<repo database>", "project": "<worktree>"}],
	"transcriptRoots": ["<directory>"],
	"additional": []
}
```

For each additional database, add an object with `path` and `scope` to `additional`. Use `worktree`, `repo`, or `global` as the scope. Run this command locally on the hub and each peer:

```text
spider control migrate collect --cohort <name> --sources <source-list> --out <part> --format 2
```

Use `--format 2` for large journal or event histories. Every part in a cohort must use the same format. Format 1 remains the default if you omit the flag.

Save each part and the SHA-256 that `collect` prints. Check the reported holds before continuing.

### Inspect the combined manifest

Assemble one private JSON manifest. Include every machine that holds a copy or has written to a store, including former writers. Use these fields:

- Set `version` to `1` and `cohort` to the name you used for collection.
- In `parts`, add one object per machine. Set `sha256` to the digest from `collect` and `content` to the exact collected JSON object, not a filename.
- In both `writers` and `stores`, include `{"part":"<part digest>","file":"<absolute database path>"}` for each database in each part.
- In `holders`, include `{"key":"<store key>","parts":["<part digest>"]}` for each store key. List all part digests for machines that hold that store.
- Set `resolutions` to `[]`.

```text
spider control migrate inspect --manifest <manifest>
```

Review `verdicts` for session ownership and `impacts` for affected files. If any file has status `hold`, stop. Only `candidate` and `context` files can proceed to planning. A repo with a recognized todo layout is context, but its rows still need verified owners and open rows need a committed home proof. Inspection does not change a database or confirm delivery of every change.

### Review and confirm the plan

Choose a positive whole number of bytes large enough for the upgrade proofs. The limit must not exceed `limits.replyBytes` on any participating machine.

```text
spider control migrate plan --manifest <manifest> --limit <bytes> --out <plan>
```

Check the plan's `bundleSha256` against the `sha256` from `inspect`. Review the hub, release, and size limit. Use the 64 lowercase hexadecimal characters printed by `plan` for `--confirm`. This digest covers the plan's canonical JSON without the final newline. It differs from the manifest digest and the hash of the file with its newline.

### Check readiness on each machine

Copy the unchanged manifest and plan to each machine. Run the read-only preflight locally while all writers remain stopped.

```text
spider control migrate preflight --manifest <manifest> --plan <plan> --cohort <name> --confirm <plan-sha256>
```

For a machine that needs a home proof, add `--home-proof <proof>`. Preflight checks current local evidence but does not reserve it; keep writers stopped through apply.

### Apply the same plan locally on each machine

Copy the unchanged manifest and plan to each machine. Start with the machine that owns the session. Only the proven home converts open todos into Ledger items. Other copies wait for the home's seed, the initial set of Ledger items for that session.

```text
spider control migrate apply --manifest <manifest> --plan <plan> --cohort <name> --confirm <plan-sha256>
```

A repo database with open todos needs proof that the home converted those rows. If the home and repo are on the same machine, `apply` can commit the home and then refuse the repo because the proof is not yet available. After the home is committed, export the proof there. Pass the absolute path of the upgraded home database to `--committed-home`. If this command refuses, the home is not verified for proof export; stop and investigate.

```text
spider control migrate inspect --manifest <manifest> --plan <plan> --committed-home <database> --out <proof>
```

A home proof covers a peer repo row only when the repo key, row ID, and all row values match an original selected at the home. Spider verifies each store's stream against the cohort. If a peer row differs, stop and investigate; do not edit the original row to make it match.

Copy the proof privately to the machine that needs it. On that machine, use this form of `apply`:

```text
spider control migrate apply --manifest <manifest> --plan <plan> --cohort <name> --confirm <plan-sha256> --home-proof <proof>
```

`Local Ledger upgrade applied.` confirms only the local database changes. After all machines upgrade, resume roaming and sync. Run `spider roam doctor` locally on each machine. Look for `Ledger held:` followed by the store, the machine, and the missing evidence. Doctor includes the session ID when available. Even a result with no open items needs verification and receipts.

## Check what remains held

- If a transcript is missing or more than one transcript could identify the session, Spider cannot prove who owns its work.
- If a todo from before v14 lacks its original UUID, Spider cannot identify it by its row number alone.
- If a copy is stale or its history disagrees with the home, Spider cannot use it to reconstruct the home's work.

Keep the original databases, transcripts, and backups. Do not edit rows or force a home. This release refuses `spider control migrate resolve` with `LEDGER_RESOLUTIONS_UNSUPPORTED`. You cannot override a hold by adding a resolution to the manifest or plan.

## Restrict which peers the hub can contact

To limit outbound connections without removing enrolled peers, create `roam/peer-policy.json` under the hub's Spider global root. Use a regular file you own with mode `600`. Do not use a symlink or hard link. Set `version` to `1`, `hubMachineId` to the hub's machine UUID, and `peers` to an array of objects. Each object pairs an exact enrolled `peer` record with its Herdr `coreId`. List each peer and core ID at most once.

Set `peerPolicySha256` in the hub's `roam/config.json` to the lowercase SHA-256 of the policy file's exact bytes, including any final newline. Without this setting, the file has no effect. With the setting, the hub contacts only the listed peers on their specified cores. A missing, invalid, or changed file blocks outbound peer connections. The policy does not change which machines must supply upgrade evidence or receipts.

## Upgrading legacy roaming to v0

The v0 service cannot finish work left by the old roaming service. Do not replace a service while that work is pending or its state cannot be verified. This procedure does not authorize a rollout or a repair.

### Retire old pair connections before choosing the release

Use the saved pre-cut release and each machine owner to inventory the affected endpoints and roots before selecting the new release.

1. Quiesce old pair work. Account for pending messages, unknown outcomes, and revoked generations on every affected endpoint.
2. Verify that no old pair routes, pair-owned units or processes, or authorized pair keys remain. A process, route, or key on another machine can outlive the local files.
3. Record closure before any approved archive. Preserve the old queue, route ledger, operation journal, and SQLite sidecars in an owned offline backup. Use a consistent storage snapshot after the writers are quiescent.
4. If you cannot prove retirement on either endpoint or verify its host resources, defer the affected set. Recheck every affected root before a later cut.

The new release blocks on retained pair state even when the old flag is disabled or the queue is empty or contains only terminal records. The upgrade guard does not open the queue, erase the state, or migrate it. Existing doctor diagnostics may read a private queue snapshot. An unverified inventory is not clearance. Do not clear a flag, move files, start an old service, or use `forget` to make the check pass. Archive work requires separate approval.

`spider roam enroll` and `spider roam upgrade` report `legacy-pair-present` when they find old pair state and `legacy-pair-unverified` when they cannot verify the destination. They do not restart pair units. Follow the retirement steps above and recheck both endpoints before retrying.

Enrollment and upgrades carry the hub's Pi theme and merge its Spider `ui.*` settings in every authentication mode. Roam copies only the hub's active theme files (one theme or a light/dark pair). It backs up and replaces same-named files and leaves other theme files in place. On upgrade, `--no-settings` keeps the box's own theme choice while still carrying the active theme files and `ui.*` settings.

### Inspect every affected machine

1. Keep the Mac and affected peers reachable. Keep a copy of the pre-cut release and its configuration. Do not start the old hub for inspection.
2. On the Mac **and locally on each affected peer**, run the candidate release's `spider roam doctor --json` to check the current roaming setup. Doctor no longer reports a legacy upgrade verdict. Use the saved pre-cut release to inventory old work before switching services.
3. Stop new legacy work and quiesce its writers. With the affected roots quiescent, take and verify a consistent backup of the global database, registered project and replica databases, operation journal, transcripts, configuration and machine identity, intents, locks, leases, and away-home fences. Use a consistent SQLite backup or a storage snapshot; do not copy live databases and WAL files piecemeal. Protect backups as private data.
4. After any approved repair, inspect every affected root again. Quiesce legacy work and repeat the inventory immediately before switching services. Do not treat an inventory that changes during inspection as clearance.

An unreadable global database or journal, or an unavailable store needed by unfinished work, prevents clearance. A missing or corrupt project store that no unfinished record names remains a warning; investigate it separately.

Leave recognized local mailbox proofs in place so Pi can deliver proved local mail when the recipient returns. A proof with no corresponding mail row cannot authorize delivery.

A bridge proof, a record that does not match its row, changing evidence, or a nonempty ledger beside a non-global store still prevents clearance. There is no supported command to purge a live ledger. If you find real old pair state, use the saved pre-cut release's authorized pair revocation where applicable, prove closure on every affected endpoint, and follow the approved offline archive procedure above.

If roaming has a configuration but doctor cannot read it or verify the local identity, JSON reports `enabled: null`. This means **unknown**, not disabled. `spider roam status` reports unavailable in that case. If the root has no roaming configuration, both commands print `Roaming is disabled.`. An `enabled` flag alone does not prove that a service is running.

If any affected root is blocked or unverified, defer the cut for that root and its affected peers. Quarantine means exclude them from the cut, retain the old release and evidence, and do not run the affected copies. It does not mean moving data to a clean root, clearing flags, rewriting rows, or skipping a fence. Do not use `spider roam disable` as a cleanup tool.

### Resolve old holds

An older checkout move could import changes to project configuration that Pi loads automatically. It recorded a hold with the affected paths so the owner could inspect them before starting the stopped session. Context-only moves do not import checkout configuration, but an unresolved old hold still blocks conversion of the affected session.

Run the candidate release's `spider roam doctor --json` on each affected machine. Doctor reports `legacy-record-unconverted` with the session ID for a blocked placement. Other unresolved records can produce the same diagnostic. If Pi refuses a session with `legacy-record-unconverted`, close that Pi session and run `spider roam start <session>` on the hub. Start converts the saved records while no writer runs. If it still refuses, doctor names the cause. If doctor cannot attribute a hold to a worktree, it reports `unattributed-config-hold` as a global blocker.

1. Keep the saved release that created the hold and its configuration on the hub and the affected home machine. Do not start an old hub for inspection without approval for its possible effects.
2. With the saved release and its authorized hub, check `spider roam status` for the stopped session. Inspect the listed paths in the destination checkout and approve the configuration before starting it.
3. When the exact stopped home and its owner are verified, run the saved release's `spider roam start <session>` on the hub. Start acknowledges the matching hold and starts the session. Check status for confirmation. If the hold changed or Start is pending, check status before retrying.
4. Stop and quiesce the affected session again before upgrading. Run the candidate release's doctor on the affected machines and confirm the blocker is gone.

If the old release, the listed paths, or the exact home cannot be verified, defer the affected session. Do not edit the database, remove the hold, or force a home to clear the diagnostic.

### Stop an owned legacy supervisor

On the box, inspect the legacy unit with `systemctl --user cat spider-roam-supervisor.service`. Before stopping it, verify that its definition contains both `Description=Spider roaming supervisor` and `Environment="SPIDER_GLOBAL_ROOT=<this root>"`, with the actual roaming root in place of `<this root>`. Verify that it has exactly one `ExecStart=` line, that the line ends in `supervisor.mjs"`, and that it has no `--v0` argument. If the definition does not match, do not stop it as an owned unit.

After verifying ownership, stop it on the box:

```sh
systemctl --user stop spider-roam-supervisor.service
```

This leaves the unit enabled, so it returns at the next login until `spider roam enable` run locally on the destination removes it.

### Settle old work only after approval

Review the reported session, operation, and store IDs and obtain approval for specific actions. Use the saved **pre-cut release** and its already-authorized legacy hub; the old controls target `roam/hub.sock`, not the v0 socket. Do not start the old hub just to inspect an operation: startup can resume mappings and reconcile other moves. If the hub is not already authorized and running, defer until the effects of starting it have been reviewed and approved.

- **Move or source cleanup:** On the Mac, use old `spider roam cancel <operation-id>` only for a proved pre-commit abort, or old `spider roam recover <operation-id>` to finish a committed move and its source cleanup. Do not guess the phase or start recovery for another move.
- **Pending box launch:** Verify the recorded PID, boot and process-start identity, terminal and core, and file lease. Shut down the owner and prove its exit. Only then run old `spider roam stop <session-id>` **on the Mac**. A missing or unreadable observation is not proof of exit.
- **Repository map:** On the machine that owns the map, retry old `spider roam repo map <repo-key> <same-path>`.
- **Workspace map:** Use the old operation that owns the map. If no operation owns it, leave the root quarantined. Do not start the old hub just to resume a map.

Do not hand-edit SQLite, intents, mappings, locks, or fences. Do not prescribe `set-home --force` for a legacy claim. If the old path cannot prove completion, leave the root and affected peers quarantined.

Before removing a quarantine, verify the authoritative home and confirm that no competing owner exists. Check the terminal receipts, completed source cleanup, and cleared map intents. Keep historical non-null move IDs. Repeat the local inventories on the Mac and every affected peer; switch services only when all are ready and the legacy writers remain quiescent.
