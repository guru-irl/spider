# Upgrading legacy roaming to v0

The v0 service cannot finish work left by the old roaming service. Do not
replace a service while that work is pending or its state cannot be verified.
This procedure does not authorize a rollout or a repair.

## Retire old pair connections before choosing the release

Use the saved pre-cut release and each machine owner to inventory the affected
endpoints and roots before selecting the new release.

1. Quiesce old pair work. Account for pending messages, unknown outcomes, and
   revoked generations on every affected endpoint.
2. Verify that no old pair routes, pair-owned units or processes, or authorized
   pair keys remain. A process, route, or key on another machine can outlive the
   local files.
3. Record closure before any approved archive. Preserve the old queue, route
   ledger, operation journal, and SQLite sidecars in an owned offline backup.
   Use a consistent storage snapshot after the writers are quiescent.
4. If you cannot prove retirement on either endpoint or verify its host
   resources, defer the affected set. Recheck every affected root before a
   later cut.

The new release blocks on retained pair state even when the old flag is disabled
or the queue is empty or contains only terminal records. The upgrade guard does
not open the queue, erase the state, or migrate it. Existing doctor diagnostics
may read a private queue snapshot. An unverified inventory is not clearance.
Do not clear a flag, move files, start an old service, or use `forget` to make the
check pass. Archive work requires separate approval.

`spider roam enroll` and `spider roam upgrade` report `legacy-pair-present` when they find old pair state and `legacy-pair-unverified` when they cannot verify the destination. They do not restart pair units. Follow the retirement steps above and recheck both endpoints before retrying.

Enrollment and upgrades carry the hub's Pi theme and merge its Spider `ui.*` settings in every authentication mode. Roam copies only the hub's active theme files (one theme or a light/dark pair). It backs up and replaces same-named files and leaves other theme files in place. On upgrade, `--no-settings` keeps the box's own theme choice while still carrying the active theme files and `ui.*` settings.

## Inspect every affected machine

1. Keep the Mac and affected peers reachable. Keep a copy of the pre-cut
   release and its configuration. Do not start the old hub for inspection.
2. On the Mac **and locally on each affected peer**, run the candidate release's `spider roam doctor --json` to check the current roaming setup. Doctor no longer reports a legacy upgrade verdict. Use the saved pre-cut release to inventory old work before switching services.
3. Stop new legacy work and quiesce its writers. With the affected roots
   quiescent, take and verify a consistent backup of the global database,
   registered project and replica databases, operation journal, transcripts,
   configuration and machine identity, intents, locks, leases, and away-home
   fences. Use a consistent SQLite backup or a storage snapshot; do not copy
   live databases and WAL files piecemeal. Protect backups as private data.
4. After any approved repair, inspect every affected root again. Quiesce legacy
   work and repeat the inventory immediately before switching services. Do not
   treat an inventory that changes during inspection as clearance.

An unreadable global database or journal, or an unavailable store needed by
unfinished work, prevents clearance. A missing or corrupt project store that no
unfinished record names remains a warning; investigate it separately.

Leave recognized local mailbox proofs in place so Pi can deliver proved local mail when the recipient returns. A proof with no corresponding mail row cannot authorize delivery.

A bridge proof, a record that does not match its row, changing evidence, or a nonempty ledger beside a non-global store still prevents clearance. There is no supported command to purge a live ledger. If you find real old pair state, use the saved pre-cut release's authorized pair revocation where applicable, prove closure on every affected endpoint, and follow the approved offline archive procedure above.

If roaming has a configuration but doctor cannot read it or verify the local identity, JSON reports `enabled: null`. This means **unknown**, not disabled. `spider roam status` reports unavailable in that case. If the root has no roaming configuration, both commands print `Roaming is disabled.`. An `enabled` flag alone does not prove that a service is running.

If any affected root is blocked or unverified, defer the cut for that root and
its affected peers. Quarantine means exclude them from the cut, retain the old
release and evidence, and do not run the affected copies. It does not mean
moving data to a clean root, clearing flags, rewriting rows, or skipping a
fence. Do not use `spider roam disable` as a cleanup tool.

## Resolve old holds

An older checkout move could import changes to project configuration that Pi loads automatically. It recorded a hold with the affected paths so the owner could inspect them before starting the stopped session. Context-only moves do not import checkout configuration, but an unresolved old hold still blocks conversion of the affected session.

Run the candidate release's `spider roam doctor --json` on each affected machine. Doctor reports `legacy-record-unconverted` with the session ID for a blocked placement. Other unresolved records can produce the same diagnostic. If Pi refuses a session with `legacy-record-unconverted`, close that Pi session and run `spider roam start <session>` on the hub. Start converts the saved records while no writer runs. If it still refuses, doctor names the cause. If doctor cannot attribute a hold to a worktree, it reports `unattributed-config-hold` as a global blocker.

1. Keep the saved release that created the hold and its configuration on the hub and the affected home machine. Do not start an old hub for inspection without approval for its possible effects.
2. With the saved release and its authorized hub, check `spider roam status` for the stopped session. Inspect the listed paths in the destination checkout and approve the configuration before starting it.
3. When the exact stopped home and its owner are verified, run the saved release's `spider roam start <session>` on the hub. Start acknowledges the matching hold and starts the session. Check status for confirmation. If the hold changed or Start is pending, check status before retrying.
4. Stop and quiesce the affected session again before upgrading. Run the candidate release's doctor on the affected machines and confirm the blocker is gone.

If the old release, the listed paths, or the exact home cannot be verified, defer the affected session. Do not edit the database, remove the hold, or force a home to clear the diagnostic.

## Stop an owned legacy supervisor

On the box, inspect the legacy unit with `systemctl --user cat spider-roam-supervisor.service`.
Before stopping it, verify that its definition contains both
`Description=Spider roaming supervisor` and
`Environment="SPIDER_GLOBAL_ROOT=<this root>"`, with the actual roaming root
in place of `<this root>`. Verify that it has exactly one `ExecStart=` line,
that the line ends in `supervisor.mjs"`, and that it has no `--v0` argument.
If the definition does not match, do not stop it as an owned unit.

After verifying ownership, stop it on the box:

```sh
systemctl --user stop spider-roam-supervisor.service
```

This leaves the unit enabled, so it returns at the next login until
`spider roam enable` run locally on the destination removes it.

## Settle old work only after approval

Review the reported session, operation, and store IDs and obtain approval for
specific actions. Use the saved **pre-cut release** and its already-authorized
legacy hub; the old controls target `roam/hub.sock`, not the v0 socket. Do not
start the old hub just to inspect an operation: startup can resume mappings and
reconcile other moves. If the hub is not already authorized and running, defer
until the effects of starting it have been reviewed and approved.

- **Move or source cleanup:** On the Mac, use old
  `spider roam cancel <operation-id>` only for a proved pre-commit abort, or
  old `spider roam recover <operation-id>` to finish a committed move and its
  source cleanup. Do not guess the phase or start recovery for another move.
- **Pending box launch:** Verify the recorded PID, boot and process-start
  identity, terminal and core, and file lease. Shut down the owner and prove
  its exit. Only then run old `spider roam stop <session-id>` **on the Mac**.
  A missing or unreadable observation is not proof of exit.
- **Repository map:** On the machine that owns the map, retry old
  `spider roam repo map <repo-key> <same-path>`.
- **Workspace map:** Use the old operation that owns the map. If no operation
  owns it, leave the root quarantined. Do not start the old hub just to resume
  a map.

Do not hand-edit SQLite, intents, mappings, locks, or fences. Do not prescribe
`set-home --force` for a legacy claim. If the old path cannot prove completion,
leave the root and affected peers quarantined.

Before removing a quarantine, verify the authoritative home and confirm that no
competing owner exists. Check the terminal receipts, completed source cleanup,
and cleared map intents. Keep historical non-null move IDs. Repeat the local
inventories on the Mac and every affected peer; switch services only when all
are ready and the legacy writers remain quiescent.
