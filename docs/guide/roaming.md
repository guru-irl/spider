# Manage roaming boxes

Run enrollment, upgrades, and removal on the Mac hub. Run each box's enable and disable commands from a terminal on that box's Herdr core. See the [roaming reference](../reference.md#roaming-preview) for the shell command's location.

At every install and upgrade, Roam replaces the box's Pi `theme` and the Spider `ui.*` values carried from the hub. On upgrade, `--no-settings` keeps the box's own theme choice while still carrying the theme files and `ui.*` settings.

Roam copies only the hub's active theme file or the two files for its light/dark pair, if present. It replaces a same-named file after keeping a one-time `.spider-roam.bak` backup. Other theme files on the box stay in place. A theme from a pi package needs the same package on the box. If Roam cannot copy a theme file required by the theme setting, it leaves the box's theme choice unchanged.

When Roam writes the look, the agent folder, its `themes` folder, and the Spider root it writes to end at mode `700`.

## Enroll another box

1. For a new hub, run `spider roam setup` on the Mac. If there is no Herdr configuration, pass `--hc <absolute-path-to-hc>`. Run `spider roam doctor` and follow its instructions, then run `spider roam enable`. Choose an unused alias and check that its Herdr route reaches the intended Linux box. Use a separate Linux user service environment for each box.
2. Choose fresh paths for the Spider root, npm prefix, and Pi agent directory. Sign in to Pi in that agent directory before enrollment. Enrollment keeps the box's sign-in and other Pi agent settings.
3. Run `spider roam enroll <alias>` on the hub with the paths and authentication options shown in `spider --help`. Check the destination paths and release before confirming. If the result is pending, repeat the same request with the same operation ID, if one was assigned. Use the abandon form only for an unpublished attempt that the command confirms can be abandoned.
4. From a terminal on the enrolled box's Herdr core, run the enable command printed by enrollment. Enrollment leaves the box disabled until you run that command.
5. On the hub, use `spider roam doctor <alias>` to check the box. Use `spider roam sync <alias>` to sync it, or omit the alias to sync all enrolled boxes. You do not need a repository map or a destination checkout for an ordinary move.

If enrollment fails and the command says the attempt can be abandoned, run `spider roam enroll <alias> --abandon` without the other flags. Then enroll again with a fresh box root, npm prefix, and agent directory.

After the hub imports `setup-peer.json`, a missing file does not block changes. If the file is present but its digest differs from the imported copy, the hub refuses changes.

If you repeat a completed enrollment while the hub is disabled, the command returns the saved result without contacting Herdr. Doctor reports a journal fault as `intercom-journal-unavailable`.

## Update the hub's Node runtime

On macOS, you can opt in to a [stable Node path](herdr.md#use-a-stable-node-path-on-macos) for the hub and Herdr. The first enrollment needs a hub reinstall and setup. Later updates replace the link after validating the new Node and Pi pair. Restart affected processes before retiring the old runtime.

The link does not change a box's saved Node or Pi paths. If a box needs a replacement Node, validate its pair on that box, finish pending operations, and run `spider roam upgrade <machine> --node <absolute-box-node>` on the hub. Follow the printed instruction to enable roaming locally on the box. Check its saved paths and supervisor before retiring the old runtime.

## Upgrade a box

If you are moving from schema 14 to 15, [sync every machine and upgrade the Ledger offline](roaming-upgrade.md#upgrade-roaming-databases-offline). Installing a release on a box does not migrate its roaming databases.

Each Spider release specifies the exact pi version to install on boxes. When the pin changes, the upgrade replaces pi in place under the same npm prefix. It does not restart sessions or roll back pi.

1. On the box, follow the [disable procedure](#forget-and-remove-a-box) in step 2, without retiring the box. Close the enrollment's pi sessions and leave roaming disabled during the upgrade.
2. On the hub, run `spider roam upgrade <machine>` from the Spider build you want to install. Use `--use-destination-auth` to keep the box's sign-in; only the look is carried. If you pass `--release <tarball>`, the archive's roam bundle must carry the same pi pin as the running build.
3. If the upgrade succeeds, follow the printed instruction to run `spider roam enable` locally on the box.

If the upgrade reports `pi-in-use`, it did not replace pi. On that box, run its disable command as in step 1, close the enrollment's sessions, and start a new upgrade. A disable from the hub only clears the box's flag: the box's supervisor keeps running and can still start pi. Use `--allow-running-pi` only if you accept that replacing pi in place can break active sessions. The worker checks processes that identify the enrollment's agent directory and reports how many it could not inspect. Close manually started sessions too, even if they do not carry that identifier.

If the upgrade reports `pi <new> installed; the Spider release was not switched`, the box still uses the previous Spider release with the new pi. Fix the reported error and retry before enabling roaming. If the operation is pending, repeat it with the original options and operation ID. If the switch could not be confirmed, retry the same operation to establish which release is active.

## Deploy a release

See [Deploy Spider](minimal-deploy.md) for the fleet release command.

## Enable intercom on one box

1. Start with one box. If you use `--release <tarball>`, run `shasum -a 256 <tarball>` on the hub. Compare the result with the matching entry in `SHA256SUMS` on the approved GitHub release. See [verify the release](../release-process.md#install-or-verify-the-release). Stop if the hashes differ.
2. Install the same Spider release on the hub and the box. Follow the [hub update instructions](../reference.md#install-update-and-remove) and the [box upgrade procedure](#upgrade-a-box). Those installs include the CLI, hub service, broker, and Pi extension.
3. Keep the Herdr route on the hub. Remove any configured route from the box to the hub. Run `spider roam doctor` on the hub and check for `intercom-link: <box-alias> up`. Restart the Pi sessions that should use the link. Sessions that have not restarted keep local intercom only.
4. Test a send and an ask with a reply in each direction. From the hub, address the box session as `<box-alias>/<session>`. From the box, use `mac/<session>`, the hub alias written by setup, or `<hub-machine-id>/<session>`. Use the session's name or full ID. A bare name or ID stays local.

To discover sessions on an enrolled machine, call `intercom({ action: "list", to: "<machine-alias>" })`. The result lists live sessions in the caller's scope with their names, IDs, working directories, models, and states. Use the full machine-qualified ID in the result to send or ask. An unknown, unreachable, or oversized result is refused instead of returning a partial list. Calling `list` without `to` keeps its existing behavior.

Mixed releases cannot deliver remote intercom traffic to each other. Update both sides rather than trying another route. A session's first move requires the source machine to run the current roaming release. If the source broker cannot fence resident intercom delivery, roaming refuses the move before assigning the home.

### Control inbound intercom

Set `remoteInbound` in `intercom/config.json` under the receiving machine's Pi agent directory. The default, `all`, admits unsolicited sends and asks from enrolled machines subject to delivery limits. The machine label identifies the source, not whether the text is trustworthy. Set `remoteInbound` to `replies` to refuse unsolicited sends and asks while allowing replies to outstanding remote asks. This setting does not affect local intercom.

`inboundTrigger: never` prevents a message from starting a turn in an idle session. It does not keep admitted text out of the session's context. A busy interactive session can receive that text as a steer under any `inboundTrigger` setting. To block unsolicited remote text, use `remoteInbound: replies`.

To close a negotiated link, run `hc machine rm <box-alias> --json` on the hub's Herdr core. This also removes the route used for other roaming access to that box. Work that was not handed off is refused. Work handed off without a confirmed result may report `unknown`; it may already have arrived. Keep local intercom available and leave session homes unchanged. Do not restore the old direct path, which called the box's legacy intercom helper without negotiating a link. Do not replay unconfirmed messages.

## Move a session onto a box

Move one large conversation at a time per machine.

1. Ask the box owner to prepare and approve a parent folder in the [box move policy](#approve-a-box-move-policy). Roam uses the same path relative to the account home on both machines when it can. For example, a session in `~/src/example` needs an approved `~/src` on the box. Roam never takes over an existing folder it did not create.
2. From the hub, run `spider roam relocate <session> <alias>`. Roam moves the Pi transcript and eligible Spider context, including Ledger work, its evidence, published status, and repo memory. It does not move your checkout, Git index, or local file changes. Questions the agent asked you with `spider ask` and the pull requests in its status list stay on the old machine too. On arrival, the agent is told to ask any question you haven't answered yet again. Pi uses the box's own sign-in and agent settings.
3. Read the box owner's instructions in the local Pi agent directory's `AGENTS.md` before cloning, installing dependencies, or building. Set up the workspace yourself. The box keeps the linked Spider databases outside the launch folder so cloning there does not change which stores Pi uses.

On the destination, a moved session returns to its known Herdr space and tab. If it has no known place there, the Herdr app adopts it into a new space when the app is available, without changing the selected view.

Ask an agent running on the Mac to move itself. The agent calls the `spider` tool with `{"action":"control","command":"move-self","to":"<alias>"}`. Spider waits for the current turn to finish and refuses if the session has active subagents or background jobs.

If the session has never moved before, interactive Pi must be the program Herdr started in the pane. A Pi you started from a shell in the pane does not qualify. If your session does not qualify, close Pi and run `spider roam relocate <session> <machine>` from the Mac. Use the same command from the Mac to move a session that is already on a box.

A session started directly on a box joins roaming as a participant when its folder's stores were linked by an earlier arrival. From the Mac, you can move it to the Mac or to [another box](#move-between-boxes). A stopped box-born session must be started on its box before its first move. In any other folder, the session runs locally outside roaming and cannot move. For that local session, Pi shows one notice per start. To roam from an unlinked folder, start the session on the hub and move it to the box.

### Check a move first

From the hub, run `spider roam relocate <session> <machine> --check` to check one destination, or `spider roam relocate <session> --check` to check all configured machines. The result names the folder Roam would select or gives a reason and a next step. It also reports what it can establish about the source and lists the session's active subagents and background jobs as work to wait for.

The check reads the approved box policy, current parent space, folder claims, and known store identities. It does not claim or create a folder, join a store, take a move lock, change the home, stop the session, or start it. A first move may need to assign new store identities, so the exact folder can remain unknown until the move. The result is a snapshot, not a reservation: the final transfer size, install lock, synchronization, Stop, and Start are checked during the move.

### Move between boxes

Run `spider roam relocate <session> <destination>` from the Mac. Roam stops the source, lands the session on the Mac without starting it there, and then moves it to the destination. A running session starts only on the destination. A stopped session stays stopped. The Mac and both boxes must be reachable and support the move.

If a relay is interrupted, read the command's recovery message and retry the same relocation. Roam finishes any required undo before trying the original destination again. If the hub restarts after landing a formerly running session, the interrupted move notice names the exact command to continue. To keep it on the Mac instead, run `spider roam relocate <session> mac`. Roam starts it only after the usual Stop and admission checks; if Start remains pending, check `spider roam status <session>`. If you return it to the source box, it stays stopped: after Stop is confirmed, run `spider roam start <session>`.

Use `spider roam repo map <repo-key> <local-store>` only for an existing, verified repo DB. Pass the DB file, not a checkout directory. On the hub, the command links the native DB in place. If you later move that file, or restore a copy of it at the same path, run the same command with the current path to repair the link. It refuses while the original file is still at the old path. On a box, it imports a private snapshot unless the file is already that key's private store. Retry with the same key to finish an interrupted snapshot without reopening the original file.

## Approve a box move policy

The box owner writes `roam/move-policy.json` and `roam/move-policy.sha256` under the box's roaming root. Both files must be regular files owned by the box account, not symlinks, have mode `0600`, and be no larger than 1 MiB. The roaming root and its `roam` directory must be canonical, owned by that account, and inaccessible to group and other users. A missing, invalid, unsafe, or unapproved policy refuses a move with `destination-policy-missing`.

Prepare an approved parent directory under the box account's home. It must be owned by the box account, must not be writable by group or other users, and must not have the setgid bit set. On the box, obtain its decimal device and inode numbers with `stat -c 'dev=%d ino=%i' /home/example/src`. Replace the example values below with the observed values.

If the requested folder is occupied, protected, rejected by the name pattern, or matches `requireOverride`, Roam chooses a separate folder beside it. For example, `example` can become `example-roam-3fa2b1c0`. If that name is too long or the pattern rejects it, Roam tries `roam-3fa2b1c0`. A session working in the approved parent itself also uses the short name below that parent. The suffix is stable for the same pair of stores. A collision with a different pair is refused.

The separate folder must still be directly under an approved parent, match its name pattern, and be unprotected. It must be free or already claimed by the same pair of stores. Roam leaves the requested folder untouched. If the separate folder is not allowed, Roam names the rule that blocks it. A missing, changed, or unapproved policy still refuses the move.

Write the policy as UTF-8 JSON. This example allows one folder directly under `/home/example/src`, reserves 10 GiB of free space, and blocks incoming writes from 02:00 to 03:00 UTC on weekdays:

```json
{
  "version": 1,
  "approvedParents": [{"path": "/home/example/src", "dev": "2049", "ino": "812", "namePattern": "[A-Za-z0-9][A-Za-z0-9._-]{0,63}"}],
  "protectedEntries": ["/home/example/src/existing", "/home/example/src/environment.sh"],
  "overrides": [],
  "requireOverride": [],
  "freeBytesFloor": 10737418240,
  "blockedWindows": [{"days": [1, 2, 3, 4, 5], "start": "02:00", "end": "03:00", "offset": "+00:00"}]
}
```

The policy accepts these fields. All fields are required except `installLock`. Empty arrays are valid. Unknown fields and versions other than `1` are refused.

- `version`: the number `1`.
- `approvedParents`: an array of objects with `path`, `dev`, `ino`, and `namePattern`. The path is canonical, absolute, and below the box account's home. `dev` is a nonnegative decimal string and `ino` is a positive decimal string, without leading zeroes. The owner records the actual directory identity. The pattern is a nonempty Unicode JavaScript regular expression of at most 256 UTF-8 bytes and must match the entire new folder name. Roam chooses the most specific approved parent. The current release permits one level below it.
- `protectedEntries`: canonical absolute paths below the box account's home. Record existing entries, including files, when writing the policy. Roam never claims or changes a path at or below a protected entry, even if the entry later disappears. Comparison folds case and Unicode normalization. A separate folder must also be outside every protected entry.
- `overrides`: an array of objects with `match`, `referenceClone`, `worktreeParent`, and `removeWorktree`. `match` has exactly one of `repoKey` or `hubAnchor`. A `repoKey` contains 1 to 255 letters, digits, dots, underscores, or hyphens. A `hubAnchor` is a nonempty array of home-relative path components. Each reference and worktree parent is an object with canonical absolute `path`, decimal `dev`, and decimal `ino` under the box account's home. `removeWorktree` is a nonempty array whose first item is a canonical absolute executable path and remaining items are fixed arguments. The current release refuses a move that matches an override rather than using it.
- `requireOverride`: an array of `match` objects in the same form as `overrides`. For a match, Roam uses a separate folder instead of the requested folder.
- `freeBytesFloor`: a nonnegative safe integer in bytes. Roam checks available space after reserving the write against this floor.
- `blockedWindows`: an array of objects with `days`, `start`, `end`, and `offset`. Days are distinct integers from `0` for Sunday to `6` for Saturday. Times use `HH:MM` from `00:00` through `23:59`; the fixed UTC offset uses signed `HH:MM`. The interval includes its start and excludes its end. An earlier end means the next day; equal times are invalid.
- `installLock`: an optional canonical absolute path below the box account's home to an existing regular file owned by the box account. The file and its path must not use symlinks. Roam takes a nonblocking exclusive lock without writing to the file. It refuses the install if the lock is unavailable.

Duplicate approved parents or protected entries are invalid after case and Unicode folding. Duplicate repo matches and overlapping hub anchors are invalid within each override list. A hub anchor component must be valid UTF-8 in NFC, 1 to 255 bytes, and must not be `.`, `..`, start with `-`, or contain a slash, control or format character, or Unicode line or paragraph separator.

After the owner approves the exact policy bytes, run these commands on the box, replacing the root with the box's roaming root:

```sh
ROOT=/home/example/spider-root
umask 077
chmod 600 "$ROOT/roam/move-policy.json"
sha256sum "$ROOT/roam/move-policy.json" | cut -d ' ' -f 1 > "$ROOT/roam/move-policy.sha256"
chmod 600 "$ROOT/roam/move-policy.sha256"
```

The hash file contains one lowercase SHA-256 digest and a newline. After every policy edit, the owner must approve the new bytes and write a new hash. Run `spider roam doctor` on the box to inspect the approved hash and permitted parents.

## Move a session off a box

Run `spider roam relocate <session> mac` from the hub to return to the original folder. Changes made to files on the box stay there.

The hub trusts enrolled boxes to accept global and repo memory. Accepted memory syncs as active without a second review on the hub. Memory still pending review stays pending.

Upgrade boxes before the hub where possible. If a box upgrades later, it can still send memory to the hub. The hub holds outbound batches that contain repairs until the receiving box upgrades. After the hub repairs a row, another upgraded box may receive the repair on the next sync round.

A departure does not need an approved arrival policy and does not wait for the install lock. Roam still verifies the saved folder and transcript and requires at least 2 GiB free on the filesystem that holds the box's roaming root. Moves onto the box still use its arrival policy, including blocked times, the free-space floor, and the install lock.

Linux departure agents use nice 19 and idle I/O priority. If the configured install lock is held, Roam adds one line per departure step to `<box root>/roam/leave-events.log`. Each line contains the time, session ID, move ID, and lock path. If `ionice` is missing, Roam continues and records that in the same log. Only the box account can read the log.

## Forget and remove a box

1. Before you retire the box, move every session home off it, including stopped homes. Use `spider roam status` on the hub to check those homes and any unfinished work. Wait for any sync with the box to finish before forgetting it. Wait for in-flight relocations to finish before removal.
2. If the box is still reachable, take the enable command printed by enrollment and replace only `enable` with `disable`. Run the resulting command from a terminal on the box's Herdr core. Keep the same installed CLI and box root. Retire the box and make sure it can no longer run roaming services or sessions. Confirm destruction only after the old environment cannot run again.
3. On the hub, run `spider roam status` and copy the UUID next to the box's alias. In `spider roam status --json`, look for `machineId` on the matching entry in `peers`. Run `spider roam forget <box-uuid> --confirm "destroyed <box-uuid>"`. Forget revokes the UUID. It does not move sessions or remove the alias.
4. On the hub, run `spider roam remove <alias> --from <box-uuid>` and confirm the exact alias and UUID. Removal clears the alias, direct route, and enrollment record. It leaves the old UUID revoked. If removal is pending, follow the printed command to resume with the same operation ID.

If the box stops for good during a sync, you can forget it but cannot remove it. The hub cannot finish the sync after forget.

Removal does not delete files or stop services on the old box. Teardown remains a separate step.

## Enroll the alias again

Update the Herdr machine route for the alias so it reaches the replacement box before you enroll it. Follow the enrollment procedure with fresh roots and a new operation ID. The replacement gets a new UUID even though it uses the same alias. Enable roaming on the replacement and have its owner approve the folders it may receive. The old UUID stays revoked. A forgotten machine ID remains refused.
