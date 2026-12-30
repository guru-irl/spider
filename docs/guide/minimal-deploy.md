# Deploy Spider from the Mac hub

Use the Mac checkout with its existing dependencies. This command uses the seven peers in the hub's roaming configuration. It reuses each installation's native dependencies, so use a release compatible with the installed Node and native modules. Run only one deployment at a time. Use a tarball you built and trust: its code runs on all eight machines.

## Build the tarball

From the checkout root:

```sh
npm_config_offline=true npm run build
out=$(mktemp -d "$HOME/spider-release.XXXXXXXX")
archive="$out/$(npm_config_offline=true npm pack --silent --ignore-scripts --pack-destination "$out")"
printf '%s\n' "$archive"
```

Save the printed absolute path. Use the checkout's CLI for the first deployment because the installed CLI may predate this command.

## Try the migration

Run from the controller Pi's Herdr terminal. If launching from a separate shell, set `SPIDER_DEPLOY_CONTROLLER` to the controller's Herdr terminal address so that it restarts last.

```sh
node dist/roam/cli.mjs roam deploy --release "$archive" --trial
```

The command submits a launchd job and prints its log path. Submission does not mean the deployment succeeded. The job stops the box supervisors, Pi, and Steamer's timers. It syncs roaming changes, retrying up to 20 times when a link to a box drops, stops the hub service, backs up the databases, and switches the release. The job migrates copies of the databases and switches back before restarting. A trial starts the hub service, then the box supervisors. The supervisors launch their local running homes. The job restores the previously active router timers, replays the other saved sessions, and restarts the controller last. One-shot children have up to 120 seconds to finish. The job lists interrupted children and their transcript paths in `children.json` next to the log. It does not replay their tasks.

The job attempts a sync before stopping agents. If it gets no reply or timeout and the hub socket stays absent or refuses connections for 10 seconds, it stops without stopping anyone and names the hub log. It logs sync timings and warns if changes still move in the last completed sync round; remaining changes will sync later. It also warns if a pane cannot be saved, a subagent supervisor is still running, or a Pi is not registered and must be restarted manually. Read the printed log after restart. Look for `Complete` and the run ID. If the original shell is gone, the default log location is `~/.pi/agent/spider/roam/deploy/<run-id>/deploy.log`. The trial removes its database copies after the restart attempts, even if the trial fails. It keeps logs and run metadata. A site with an earlier step still running keeps its copies and reports why cleanup did not run.

For schema-15 stores, inspect `already-migrated.json` in the hub's run directory. It lists each active store's machine, path, scope, open Ledger work, held rows, total Ledger events, and newest event time. The newest time is `null` when the store has no events. These counts describe the collection cut after the initial sync. Sync can deliver Ledger rows and update proofs before or after that cut. The migration steps do not change a migrated store. The runner verifies the trial copy against its stopped source and checks both files again during the conversion passes.

The report replaces the v14 todo-count checker for a v15 redeploy. The old checker compares legacy todos with converted work and cannot check a v15-to-v15 run. The report's counts are useful for comparison but do not replace a row-by-row or digest comparison of the Ledger, held, and proof tables.

## Deploy the same tarball

From the checkout root, use the saved path:

```sh
node dist/roam/cli.mjs roam deploy --release /absolute/path/to/the.tgz
```

This switches the release and migrates legacy databases. Stores already at schema 15 are checked and reported without re-conversion. Starting this command is the approval. Future runs can use `spider roam deploy --release /absolute/path/to/the.tgz`.

The runner stops the detached usage dashboard. If `usage.db` needs an upgrade, it checks for open files and available space, then backs up the database with its WAL and shared-memory files in the run directory before upgrading. A usage problem warns without stopping the deploy. A trial skips the usage upgrade. The backup stays in the run directory; you can delete it once usage works. If rollback cannot restore usage, the warning names the backup; stop Spider and repair usage before using the old release to collect it.

The runner stops before commit if it finds an unknown or incomplete store, a mismatched catalog binding, or a mixture of active legacy and migrated stores. It names the store in the error. A later schema release needs an explicit conversion path in the deploy runner before it can use this command.

After every site completes the repository pass, the runner commits the migration. It starts and checks the hub first, then starts the box supervisors. A box supervisor launches its local running homes as it starts. The runner starts both router timers once their service is active. The autostart timer launches the router. The runner waits up to five minutes for each supervisor-owned home to appear. A transient refusal permits one more wait. The runner checks that the same process remains live for at least 35 seconds, then restores its keep setting and saved pane labels. It warns if the supervisor's argv differs from the saved launch. The runner checks that the router's autostart timer is active but does not wait for or verify the router's return. After the deploy, check the named Steamer session and its timer and service status; inspect the last startup error if it is absent. The runner replays other saved sessions unless a live process already owns the session. The controller restarts last.

On apply and rollback, each site stops its verified pane service after the package swap and before starting agents. The next pane request starts the installed version. Deploy continues if shutdown cannot be confirmed within 10 seconds, with a warning in the deploy log for the hub or the user service journal for a peer. Trials leave the pane service alone.

## Switch Pi with a release

To switch Pi in the same deployment, use a release that supports `--pi` and a trusted archive containing a single `pi-coding-agent/` directory with its dependencies. Before submitting, compare this hash with an independently obtained trusted value:

```sh
shasum -a 256 /absolute/path/to/pi.tgz
```

Only if the hashes match, submit the trial:

```sh
node dist/roam/cli.mjs roam deploy --release "$archive" --pi /absolute/path/to/pi.tgz --trial
```

Remove `--trial` to apply. The runner copies the archive into the private run directory, logs its SHA-256, transfers and checks it on every site, and extracts it beside each active Pi package before stopping anyone. Compare the logged hash with the trusted value too. The archive is trusted input: its code runs on every site. Modes and relative links are retained. The runner uses each site's configured Pi path, not a `pi` found on `PATH`.

Each site logs `Pi <old> -> <new>` after an exchange. A trial switches back before starting sessions, so it does not prove that restarted sessions run the new Pi. After restart attempts, it removes its own staged Pi folder and archive; a cleanup failure warns in the log. Unregistered Pi processes are not stopped; they may fail on a later import and their owners must restart them by hand. Check running processes separately after an apply. Keep provisioning and repair on hold until their version pin matches the installed Pi.

The original package stays beside each active package as `<pi-package>.before-<run-id>`, with its own local dependencies. Keep it and the private run receipts until recovery is no longer needed. Build a matching older Spider release that supports `--pi` before the first apply. To return to that package, use that release and a fresh full deploy:

```sh
node dist/roam/cli.mjs roam deploy --release /absolute/path/to/older-spider.tgz --pi previous:<apply-run-id>
```

This selects each site's own original package, not the most recent folder, and does not rewind settings or conversations. Check that the older Pi can read the current conversations before returning. Do not start a second deployment while one is running or recovery is incomplete. If an exchange is interrupted between renames, keep the affected site stopped and inspect the run receipt and commit state before attempting recovery; do not guess which directory to move.

## If the job fails

Before live migration, the runner reverts the installation and restarts the original sessions. If live migration fails before every site has finished the repository pass, no session has restarted, so the runner restores eligible legacy database copies, including WAL and shared memory, and reverts the installation. It does not restore schema-15 or newer backups, unversioned backups, or older backups that already contain Ledger migration tables. A site whose restore or revert fails stays stopped, and the restore refuses to run while an earlier step on that site is still running. After the repository pass completes everywhere, the runner never restores or reverts over newer writes. If a session exits with a known transient refusal while the service is active, the runner retries a deploy-launched session once or waits for its supervisor to retry. It reports each remaining failure as `committed; restart incomplete for <site>/<session>: <reason>` after attempting the other sites and the controller. If the router service fails, the report names the stopped timers. Start those timers after repairing the service. A failed recovery is reported separately. Do not start a second deployment over an incomplete recovery.

The controller is not reopened while the hub service is down. Repair and start the hub service, then verify that no live process owns the controller session. Reopen the session in a Herdr terminal using its saved working directory, arguments, and environment from the controller record in `agents.json`. Restore its keep setting and pane labels as needed.

Each site keeps its own private `<global-root>/roam/deploy/<run-id>/` directory. `stores.json` maps database paths to files in `backup/`. `agents.json` contains private launch arguments and environment values. `restart-launched/` records each launch attempt so a later recovery pass waits for it instead of launching again. A launch with an unknown terminal address is not replayed within the same run. Keep these directories private. The old installation stays beside the active package as `<package>.before-<run-id>` after a successful apply.

## Existing native Ledger work

If two catalog entries point to the same native database, Ledger keeps the project label already stored with the work. Sessions can read and edit their own work without rewriting it. If a native conversion was interrupted after commit, opening the database retries readback before Ledger accepts edits. A `Ledger conversion unfinished` error names the database that could not complete readback.
