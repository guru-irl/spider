# @spider/roam

Roaming replicates portable records and lets the Mac hub relocate a Pi session and its context to another machine. See the [roaming guide](../../docs/guide/roaming.md) for box commands and the [roaming architecture](../../docs/architecture/roaming.md) for store rules and session ownership.

## Roaming v0 service controls

Run `spider roam enable` on the Mac to enable its local v0 hub service. Run it
locally on each destination to enable that box's v0 supervisor. Read the
[legacy upgrade procedure](../../docs/guide/roaming-upgrade.md) before replacing
an old service. Enable refuses unfinished or unverified legacy work.
`spider roam disable` removes the local v0 service. It refuses if this machine
is the source or destination of a moving v0 home it knows about.

Run `spider roam upgrade <machine>` from the hub to install and verify the release. The upgrade does not write, reload, or toggle a roaming service. `installed`, `hostingReady`, and the `enabled` participation flag do not report service status. To start hosting, run `spider roam enable` locally on the box when it is ready.

To replace a core pin, finish or undo moves and move homes off the box first. Disable roaming on the hub and locally on the box. If an owned legacy supervisor is still active, follow the approved stop procedure before retrying `spider roam upgrade <machine> --replace-core-pin` on the hub with the same authentication options. See [Roaming core units](../../docs/guide/configuration.md#roaming-core-units) and [Replace an enrolled core pin](../../docs/architecture/roaming.md#replace-an-enrolled-core-pin). Re-enable v0 locally on the box when ready.

Run `spider roam relocate <session> <machine>` on the Mac with the source and destination reachable. Use `mac` as the destination to return a session. If a relocation is interrupted, rerun it with the same destination. Before the new home is committed, you can rerun it with the source to undo a partial move. After commit, a move back is a new relocation.

If a box disables roaming before it receives the moving home, re-enable the box locally and retry. A managed session can run only where its running home and session-ID lock allow it.

When the source is lost, verify the destination copy and make sure the old machine cannot run the session. Then run `spider roam set-home <session> <machine> --force` on the Mac and type the confirmation. The command assigns a home from a verified copy. It does not restore lost files or conversation. `spider roam forget` records revocation after you confirm the machine is destroyed. It does not change homes or restore files.

Relocation transfers the transcript and required Spider rows. It does not copy Git objects, checkout files, or project configuration. A box must have a release that supports context-only moves. For an unresolved hold from an older checkout move, follow [Resolve old holds](../../docs/guide/roaming-upgrade.md#resolve-old-holds) before relocating that session.

## Roaming v0 intercom

V0 intercom sends text between live sessions with running homes. Both
machines need up-to-date home records for the sender and recipient. If the Mac
is asleep and a box has not received a home change, intercom can refuse with
`changed` until the Mac wakes and syncs.

Intercom looks up names at the receiving broker. A successful send means the
broker accepted the socket write, not that the recipient read the message.
There is no remote mailbox or automatic retry. If delivery is unknown, check
the recipient before sending again.

Each participating machine reads `roam/intercom-v0.json` under its global root when roaming is enabled and legacy intercom is disabled. The file must be a regular file owned by the current user, with mode `0600`, one link, and at most 64 KiB. It cannot be a symlink. An invalid file refuses remote intercom requests but does not change move or sync behavior.

A version 1 file has `sendTo` and `acceptFrom` arrays. `sendTo` entries are provisioned peers with `machineId`, `alias`, absolute `node`, `pi`, `cli`, `core`, `globalRoot`, and `agentDir` paths, and an optional `coreUnit`. The target's `agentDir` must match its configured Herdr agent directory. `acceptFrom` entries contain only `machineId` and `alias`. Entries cannot name the local machine, and machine IDs and aliases must be unique within each list. An alias used in both lists must identify the same machine.

A version 1 hub has an empty `acceptFrom`; its `sendTo` is limited by the file size. Other lists have at most eight entries. A box cannot list its hub in `sendTo`. Routes are also subject to enrollment and peer policy; the file alone does not create credentials or a Herdr route.

For example, a hub's provisioned box entry has this shape:

```json
{
  "version": 1,
  "sendTo": [{
    "machineId": "22222222-2222-4222-8222-222222222222",
    "alias": "box-a",
    "node": "/path/to/node",
    "pi": "/path/to/pi",
    "cli": "/path/to/spider/dist/roam/cli.mjs",
    "core": "/path/to/hc",
    "globalRoot": "/path/to/box-global-root",
    "agentDir": "/path/to/box-agent-directory"
  }],
  "acceptFrom": []
}
```

A box can accept the hub with `{"version":1,"sendTo":[],"acceptFrom":[{"machineId":"11111111-1111-4111-8111-111111111111","alias":"mac"}]}`. Replace the example IDs and paths with provisioned values. `acceptFrom` trusts the listed machine's sender claims; the receiver checks replicated home records rather than independently authenticating the sending session.

## Pre-cut enable and broker readiness

This section describes the pre-cut release only. For current enable and disable, use the [v0 service controls](#roaming-v0-service-controls).

`production-controls.ts` completes read-only peer preflight before starting
services. The private box startup command runs doctor checks and resolves
settings before `spawnBrokerIfNeeded`, then validates broker health and returns
its doctor report. Enable validates the machine identity and report and uses
that observation without a second doctor call.

This ordering keeps slow settings resolution outside the sessionless broker's
idle lifetime. Startup still uses the existing deadlines. An unavailable broker,
invalid readiness evidence, or a startup error leaves enable pending before
capture and participation flags change. The response includes an allowlisted
`causeCode` without broker stderr, exception text, or private paths. A broker
that answers health but lacks federation support remains blocked.

In the pre-cut release, a repair after `intercom-pair-unit-unavailable` reconciled stopped, recorded active pair units after consent and identity checks. It refused mismatched or fenced units, skipped revoked pairs, and left foreign units alone. A later stop required a new operation because a completed operation replayed its saved result. Doctor remained read-only. With roaming disabled, pair connectors could restart, but the repair did not enable the box or start its broker, supervisor, or hosted sessions. For the current release, follow the [pair retirement steps](../../docs/guide/roaming-upgrade.md#retire-old-pair-connections-before-choosing-the-release) before upgrading.

## Packaged hub service

Mac enable resolves the installed `dist/roam/cli.mjs` and starts it with `roam hub-v0`. It does not execute the imported `cli-main.mjs` library. If the installed entry is unavailable, enable refuses without changing configuration. The box runs the packaged `supervisor.mjs` entry in v0 mode, including when a symlink points to the release.

Doctor gives the service metadata and its read-only readiness probe a combined two-second deadline. A socket file alone does not prove readiness. Doctor reports `hub-startup-pending` when the service is stopped or the running service does not answer before the deadline. Unknown service metadata produces a `hub-startup-unverified` warning. Check the service and its error log before retrying enable. Doctor does not change service state.

## Hub service selection

Enable captures the resolved `hc` socket and session before peer preflight.
Non-default selections are pinned in the hub service; the unconfigured default
keeps the existing environment. The service runs from the scoped global root.
Doctor compares the installed selection with the current environment. To repair
a mismatch, run `spider roam enable` again from the intended environment.
The startup diagnostic identifies the selection class without logging the path.

## Provisioning private agent modes

The settings preview checks the requested destination agent tree without
changing files. After consent, provisioning tightens same-uid regular files
and directories to private modes. Sign-in-created `0664` files become `0600`,
and `0775` directories become `0700`. Owner-executable files retain `0700`.
`--no-settings` omits the settings copy but still checks and repairs existing
files. Permission repair does not change their contents.

The JSON result lists each repair in `value.privateModeRepairs`, with its path,
uid, and numeric `before` and `after` modes. The destination stores a private
receipt so retries return the same repair evidence. Installer-tree changes
remain in the separate `value.permissionTightenings` count.

The walk never follows symlinks or repairs foreign-owned entries. It preserves
only the exact `intercom/broker.sock` socket when the socket is same-uid and
`0600` and its canonical parent is same-uid and `0700`. It does not open,
chmod, replace, unlink, or report a repair for that socket. Other special
files, hard links, and incompatible owner permissions refuse. Refusals name the
path, mode, uid, and repair advice. Shared parents outside the agent tree retain
their existing explicit repair requirement.

## Provisioning protected install paths

A same-uid directory with mode exactly `0700` at or below the install prefix
protects its descendants. Provisioning accepts a `0775` bin or executable
behind that directory without chmod. Every parent before protection starts
must remain same-uid, real, and not writable by group or others. A later private
directory does not excuse an earlier writable parent. Private directories
outside the prefix do not relax this rule.

The pi package and release trees use the same rule. Foreign owners, hard links,
unsafe types, special mode bits, and escaping symlinks still refuse. Internal
npm links keep their existing checked-target allowance. Install refusals name
the path, mode, uid, and exact repair advice. An unprotected writable path
reports `chmod go-w` for that path; owner and link failures require replacement.

Protected install entries add no JSON repairs because their modes do not change. Agent repairs and receipt-backed installer tightening remain unchanged. The inventory probe recognizes the same protection, so doctor's upgrade advice can reach an installed runtime instead of another bin-mode refusal.

## Stop and start

Run `spider roam stop <session>` on the Mac hub to stop a managed v0 session. Use `--now` to skip graceful shutdown. Stop stays pending until exit is confirmed. If a local background job holds Stop, wait for the job or end it by hand. Its PIDs are in the job's `job.json`.

Check cached `spider roam status`, then run `spider roam start <session>` after confirmation. A lost action reply leaves the result unknown. Check status before retrying. Neither command repairs legacy intent or old launch reservations. If doctor reports unfinished pre-cut work, follow the [upgrade procedure](../../docs/guide/roaming-upgrade.md#settle-old-work-only-after-approval).

## Store inventory

Doctor reports `store-machine-mismatch` when a registered or mapped store
belongs to another machine identity. The store remains ungathered, and first
homes stay withheld where its contents could matter. Use a matching machine
catalog or a fresh isolated catalog. Existing foreign stores have no supported
in-place adoption or prune command.

## Manual sync and retries

Run `spider roam sync [machine]` on the Mac with roaming enabled. The command asks the running v0 hub on `relocate.sock` to sync. Without a selector it syncs all eligible peers. With a selector it exchanges rows and artifacts only with the named peer, though the hub may read other peers' store inventories to check first-home safety. Use `--json` for per-peer outcomes. Sync never starts the hub or enables a peer.

Transport failures with code `1` or `3` back off after 30, 60, and then 120 seconds. A shorter `syncMs` cannot bypass the retry schedule. An answered round without a connectivity failure resets backoff even if a store is ungathered or refused. An identity mismatch cannot prove the enrolled peer answered. Disabled peers return a refusal. Forgotten peers are excluded.

An unreadable worktree or replica can prevent initial home assignment. Sync retains the responsible machine ID and store kind as read-only evidence. Restore the store, then sync and retry relocation. An ungathered store never counts as proof that no competing origin exists.

## Conversation history on a box

After a context move settles, the Mac hub shares the moved session's indexed conversation with the destination box. The box must support the feed and still hold the moved session in the same proved store. Pages run in background sync; relocation and `spider roam sync` do not wait for the conversation index to finish. The box does not index new conversation history locally. After a stopped return, the hub indexes the verified transcript without starting Pi.

To share every indexed conversation in the repo, set `"shareRepoConversations": true` in the hub's `roam/config.json`. This setting is off by default and is invalid on a box. It applies to repos with an eligible moved session, not to all repos on the hub. Redaction removes recognized secrets, not all confidential text.

Full rows cross the link even when the box already has a matching copy. Turning off repo-wide sharing stops new repo-wide pages. It does not delete existing copies. Copies also stay on the box after the session returns or moves elsewhere, or after the hub forgets the box.

`spider roam status [session]` reports cached conversation coverage: `syncing`, `ready`, `blocked`, or `not shared`. Search still returns available matches while the feed is behind or blocked. A conflicting row blocks its page and leaves the cursor at the last committed range. This can happen if a rebuilt hub index gives an existing row a different sequence. The box keeps its rows unchanged; the feed needs manual repair. Status shows the blocked range without printing either row.

Status reports store statistics for the global store only. It reports total peer backlog as unknown because it does not inspect every project store. JSON status marks `complete` as `false`. Run `spider roam doctor` to check project stores. A session-scoped status may read the project bound to that session.

## Intercom pair ID reuse

`intercom-registry.ts` permits a different endpoint identity pair to reuse a
completed revoked pair ID. Both endpoint fences must be null. Enrollment uses a
new operation, a new epoch, and fresh consent without inheriting the retired
fence or resources. The completed record has a revocation epoch and no cleanup
obligation. Resource metadata remains as a cleanup receipt.

`intercom-production.ts` reports `intercom-pair-revocation-incomplete` when the
completion epoch is missing, and `intercom-pair-fence-conflict` for conflicting
fences. Pending revocation keeps `revocation-pending`. Same-endpoint restores
still need consent to the recorded fence. `intercom-enrollment.ts` refreshes
refused observations on retry while retaining successful pairs' fence consent.

## Pair-unit readiness and repair

A missing recorded host or connect unit file reports
`intercom-pair-unit-missing`. The pair stays unready, but the machine helper and
bridge still publish on an existing hub route. Inspection does not recreate
resources or remove pair state. Unsafe files, symlinks, wrong ownership or
mode, mismatched contents, and other filesystem errors retain their refusals.

Doctor names the pair side and provides a command to run on the hub. For a
pending enrollment, set `GRAPH_FILE` to the original approved graph and rerun
the same enrollment operation. Connector setup republishes its missing unit.
A completed enrollment operation does not repeat setup. For an active pair,
complete fenced revoke before enrolling again with fresh consent.

Fenced cleanup treats an already-absent unit as removed only when systemd
reports it not found and inactive with no PID, control group, fragment,
drop-ins, or pending reload. The retained main process identity must have
exited, and its recorded control group must be empty. Missing files alone,
unknown process evidence, or a cached live unit cannot prove closure. Cleanup
keeps all fence checks and never recreates a unit. See
[Pair revocation](../../docs/architecture/roaming.md#pair-revocation).

## Intercom initialization

Failed machine-intercom setup retries after 1, 2, 5, 10, and then 30 seconds.
Readiness stays pending until setup succeeds. Success resets the initialization
backoff. Stop cancels the pending retry and drains setup before closing resources.

## Pair publication

A box in `hub-only` mode can start with only its direct hub edge. After the
exact pair consent and identity checks, `persistIntercomPairRoute` adds a
missing relay route to the approved peer through that hub edge. Publication
preserves the box's mode, unrelated routes, and the registry's approved direct
edge. A missing hub edge or an incompatible existing route remains a refusal.
The existing locked configuration write validates and durably stores the route
with private permissions. The live helper can then enroll the staged direct
edge. Only the hub's drain and switch control activate direct routing.

Endpoint enrollment checks the queue's fence through its identity-bound live
helper, including registration under the peer lifecycle lock. Unrelated queue
WAL publication cannot block an approved setup effect. A missing or mismatched
helper still refuses setup when a queue exists. Initial setup without a queue
creates no queue files. Diagnostic reads retain private snapshots and still
refuse unpublished WAL commits. Existing fences and unfinished revocation
cleanup continue to block enrollment.

After transport verification, `intercom-production.ts` publishes configuration
on both sides and enrolls both live helpers. A failure keeps the original
pending or precise refusal. Enrollment output and hub doctor name the step,
source or target side, and any allowlisted inner cause. Unknown errors keep the
`unexpected-publish-pair` fallback without exception text.

The local operation journal retains the latest failure for a pending pair.
Identical retries do not add duplicate diagnostic records. A successful
publication or a later failure at another step clears the evidence. Writes are
best effort and cannot change enrollment or its retry.
