# Roaming replication

Roaming is disabled by default. When enabled, the Mac hub assigns session homes and replicates portable records. A destination supervisor runs sessions whose homes name that machine.

## Portable and local state

The global, repository, and worktree databases use schema 14 for portable
memory, sessions, todos, runs, run history, and session homes. Each replica has a
machine and stream identity. Capture uses SQLite triggers in the writer's
transaction, and import commits rows, versions, cursors, receipts, and derived
search state together. Imported run history is inert. Process identities are
not transferred, and consumers check run origin before operating or charging.

Usage databases, registries, bindings, routes, leases, ownership, broker state,
skills, indexed content, native indexes, journals, and backups remain local.
Transcript text is not continuously replicated. A session replica can match metadata, but transcript text stays on its origin unless a move or a separate import copies it.

The Herdr sidebar uses the owner feed for run activity. See the [Herdr guide](../guide/herdr.md#the-left-sidebar) for status and retention behavior.

A first foreign import creates retired membership. Ordinary writes to a frozen
or retired participant fail, including writes through function-free SQLite
connections. Admission blocks ordinary work on known non-owner or uncertain
copies. Third-party extensions are outside these fences and can bypass them or override cache warming.

## Compatibility and rollout

Every writer, including the SQLite CLI, needs SQLite 3.42 or newer. Even with
capture disabled, the sqlite3 command line must be 3.38 or newer to write a
migrated store. Compatible consumers use core schema 14. A newer core schema is refused before application
queries. Migration backs up each existing core database before changing it and
refuses migration if the backup fails.

Deploy schema and guard-compatible consumers with roaming disabled. Before enabling replication, reload every consumer, including detached usage workers. Enable refuses older or unmarked live top-level builds. Follow the [roaming upgrade procedure](../guide/roaming-upgrade.md) for a pre-cut installation. An interrupted upgrade must retain the admission and origin guards.

Before the v0 home migration, stop older hub and Pi processes that open the
same global store. Upgrade every peer before the first v0 home write, including
adoption of a legacy home. Older peers cannot import the v0 home format.

An older opener can disable global capture after mistaking the new home triggers
for drift. After stopping those openers, open the store with the upgraded Pi
extension. It clears the old warning only when the entire layout matches and
there are no other diagnostics. Run `spider roam enable` on the Mac to resume
capture. This does not replay writes made while capture was off.

### Optional session-row capture

Installing a compatible build does not turn on decision, status report, or tracked PR capture. The hub's release command separates a read-only plan, a receipted history restore, and apply. A digest identifies the approved work. It does not grant permission to run it.

Apply requires fresh proof of the installed and loaded fleet and the completed history restore. For each displaced decision, it checks the original archived row and delivery identity in the hub store against the current owner's winner. An archive on the destination alone is not enough. The hub holds new moves and affected sync while it prepares and seeds stores. After an interruption, it reads each store's receipt before sending another step. It opens traffic only after reading back all layouts and seed completions.

After activation, preparing a newly linked worktree is a background operation. The hub records the exact store and work ID before dispatch. It checks the optional trigger group and both startup indexes against the current receipt before reopening affected traffic. Preparation does not seed session rows. Deactivation includes these later worktrees without changing the original activation digest.

With separate controller approval, `activate-session-rows --deactivate` stops new seeds and removes only the optional triggers. The hub keeps moves and affected sync held until it reads back every removal receipt and verifies both startup indexes on each prepared store. If a removal is interrupted, the same command resumes from those receipts. Its `--json` output identifies pending stores. An older apply digest cannot reopen the retired activation.

The compatible build stays installed after deactivation. Ordinary sync continues from the existing cursors and exports the optional rows it already recorded. New decision, report, and tracked PR writes stay local. Deactivation preserves delivered answers and does not replay them.

Until the resident hub and enrolled receivers have these proof sources bound, `activate-session-rows` refuses without opening a store. Ordinary core replication and the separate conversation feed do not use this command.

## Recover a v0 home after global database loss

The Mac writes a private per-session fence under `roam/away-homes` before
assigning a running home to another machine. The fence stays outside
`spider.db` and outside the transcript. It prevents the Mac from starting
its backup if the database disappears or is replaced with an older copy.
Only a verified local running home at a newer epoch clears the fence.

Quit all pi sessions and stop the hub before restoring `spider.db`.

If the Mac cannot verify the home, restore the current `spider.db` or
re-sync it from a peer. To assign the Mac copy after recovery, run
`spider roam set-home <session> mac --force` and confirm that the old
machine will not run the session. A fence alone cannot recover a home.
If a relocation stopped before committing the home but left a fence, retry
that relocation with its original journal. Do not remove the fence to admit
a copy from an older database.

Only moves made by a version that writes fences leave them. Upgrading
does not add fences to earlier moves.

## Shell commands

Run `spider roam --help` for the installed commands. Add `--json` at the end for machine-readable output. On the Mac, use `relocate`, `set-home`, `sync`, `stop`, `start`, `provision`, and confirmed `forget`. Each machine controls its own service with `enable` and `disable`. Local `status`, `doctor`, and `stores prune` also work when roaming is disabled. Local repository mapping requires roaming to be enabled.

Run `spider roam sync` on the Mac to request a round through the running v0 hub's `relocate.sock`. Omit the machine to sync all eligible peers. With a machine alias or UUID, only that peer exchanges rows and artifacts. The hub may still read other peers' store inventories to check first-home safety. For a dash-prefixed alias, use `spider roam sync -- <alias>` or `spider roam sync --machine <alias>`. Doctor accepts the same forms. Sync does not enable roaming or start a service.

`spider roam forget <machine> --confirm "destroyed <machine UUID>"` records revocation. You can select the machine by alias, but the confirmation must name its UUID. It does not change homes or restore files. Use it only after confirming the machine is destroyed. If it can still run, stop its supervisor before reassigning any home. A running copy on the old machine can overlap with the new one.

On macOS, the installed `dist/roam/cli.mjs` starts the service with `roam hub-v0`. The default launchd label is `com.spider.roam.hub-v0`. Other roots use a suffix derived from the canonical root. Disable removes only a service definition it can prove belongs to that root. It does not clear captured data or change another machine's participation. Disable refuses if this machine is the source or destination of a known moving v0 home.

Enable resolves the current `hc` session and socket before contacting peers. It pins non-default selections in the hub service, including sockets selected by `HC_SOCKET`, `HC_SESSION`, XDG settings, or the core config. The service uses the scoped global root as its working directory. Doctor compares the installed selection with the current environment. If they differ, run `spider roam enable` from the environment that should select the hub's core.

An enabled flag does not prove that the hub started. Doctor gives service metadata and its read-only readiness probe a combined two-second deadline. A socket file alone does not prove readiness. `hub-startup-pending` means the service is stopped or a running service did not answer the probe within that bound. Unknown service metadata produces a `hub-startup-unverified` warning. Doctor does not start a service or change the enabled flag.

Enable refuses unfinished or unverified pre-cut work. Doctor retains pending operation IDs and steps without suggesting retired commands. Follow the [pre-cut release procedure](../guide/roaming-upgrade.md#settle-old-work-only-after-approval) before retrying enable. Status shows cached evidence and leaves unreadable evidence unknown.

Sync refusals can report a bounded cause and identify the operation kind and ID. `roaming-disabled` from an enrolled peer is a refusal, not a transport failure or a successful sync. Other eligible peers can still finish. Cause and operation-kind fields do not copy exception text or paths.

Pair enrollment retries a native `unreachable` route-add failure with bounded
backoff, at most eight attempts within a 40-second add deadline. A new attempt
starts only when at least five seconds remain. If the budget is too short, the
result retains the `unreachable` cause. Each attempt rechecks the existing route
and pinned peer identity. Other native failures are not retried, and the reported
cause contains no command stderr.

After transport verification, pair enrollment publishes configuration on the
source and target, then enrolls the target and source helpers. If a call fails,
`spider roam intercom enroll` keeps the existing refusal and names the failed
step and side. It also reports an allowlisted inner cause when one is known.
An unknown cause remains `unexpected-publish-pair`. Doctor on the hub reports
the latest unresolved publication failure for a pending pair, even while roaming
is disabled. A later successful publication or a failure at another step clears
that evidence. Repeated identical failures do not add duplicate diagnostic
records. Diagnostic storage is best
effort and never changes enrollment or its retry. Exception text is not retained.

Store inventory never treats an unreadable store as deleted. The agent's
`stores` reply includes readable keys and an `ungathered` list. Each ungathered
entry names its path, scope, known store key, and a code such as `missing`,
`unreadable`, `corrupt`, or `unsafe`. A registered store whose identity cannot be
read has a null key. A mapped key takes precedence when both entries name the
same path. Discovery remains successful for the other stores, including global.

Sync connectivity failures with code `1` or code `3` back off after 30, 60,
and then 120 seconds, even when `syncMs` is shorter. A round resets that
backoff when the enrolled peer answers and no result reports a connectivity
failure. Ungathered and refused stores keep their own diagnostics but do not
block the reset. An identity mismatch cannot prove the enrolled peer answered.

Sync gathers eligible enrolled boxes' inventories before transferring store batches.
An ungathered mapped key cannot receive imports, exports, or an initial session
home on any box. Other keys keep syncing. When a registered project store has no
readable identity, initial worktree homes wait conservatively until its identity
can be established. Existing homes do not become unassigned. Placement retains
unconfirmed session slots while any registered or mapped store is ungathered.

An unreadable worktree or replica can prevent first-home assignment. Cached evidence names the responsible machine ID and store kind, without recording the store path or key. Use the store inventory diagnostics to find and restore the store, then sync and retry relocation. A new inventory replaces stale evidence without changing the home assignment rule.

Enable succeeds with warnings that name each ungathered scope and path. Doctor
reports `store-missing:<scope>:enoent` or
`store-uninspectable:<scope>:<check>` as a warning with the path. Cached status
remains incomplete until every store is gathered. Restore or mount a missing
path, or repair its permissions or database. WAL diagnostics retain their
writer-open and recovery guidance. One broken project store does not block the
box's other stores. An unreadable global catalog still prevents discovery.

A registered or mapped store with a different machine identity reports
`store-uninspectable:<scope>:store-machine-mismatch`, without printing either
machine ID. It remains ungathered and retains the same first-home fence. Use a
matching machine catalog or a fresh isolated catalog; an existing foreign store
has no supported in-place adoption or prune command.

A mapped worktree can exist before capture creates its project database.
`mapWorkspace` accepts this state when no replica needs merging. Inventory does
not create a database to inspect it. Planned stores remain ungathered until
created. Pruning keeps an existing empty mapped directory, so its warning does
not mean that prune can remove it. Sync checks capture on readable memory stores
and enables it when a previously unavailable store returns. An unassigned mapped
store must first pass read-only layout inspection. Worktree capture
remains session-scoped and uses the existing admission and seeding rules.

Run `spider roam stores prune` on the affected machine to inspect candidates.
The default is a dry run. Add `--confirm` only after confirming deletion. The
command works while roaming is disabled. A candidate must have a missing leaf
and an existing, readable, canonical parent directory. Missing parents and
symlinked paths are `unavailable`, with mount-or-restore advice, not candidates.
Permission errors abort the transaction and report a bounded path and check.

Confirmed pruning deletes missing project registrations, clears missing
repository references on retained projects, and removes missing mapping
directories with their redirects. A workspace needed by a live session home or
an unfinished home action stays registered. Pruning never deletes store files,
replica data, or session locations. The registry edits and a `store-prune` audit
entry commit in one transaction. Repeating a completed prune changes nothing.

The audit is local, not replicated. In the affected machine's global database,
`roam_cursors` rows with `peer_machine = ''` and a `peer_stream` beginning with
`spider-local:store-prune:` retain the full original rows and redirect targets.
These include project paths, repository fingerprints and commands, and workspace
snapshots. The audit supports manual restoration after a mistaken prune.

Remote doctor reports `roaming-config-unavailable` if it cannot read the local
roaming configuration, and `machine-not-enrolled` if the requested machine is
not in that configuration. These checks run before any peer connection. The
text output names the reason code and says remote doctor is unavailable. JSON
returns the same code in `reason`.

Enable and remote doctor distinguish a proven remote transport failure from a
local transport failure or an answered agent refusal. Known remote connection
failures return `box-unreachable:<box>` with the existing forget advice. Local
`missing-hc`, `spawn-error`, `spawn_failed`, and `core-unavailable` failures return
`preflight-failed:<box>:local-herdr-unavailable`. Start Herdr or check `hc` on this
machine, then run `spider roam doctor`. Never forget a box to repair local Herdr.

A timeout or generic process exit does not prove that the box is unreachable.
These return `preflight-failed:<box>:peer-command-timeout` or
`peer-command-failed`, with doctor as the repair. A legacy incomplete-inventory
refusal retains `store-inventory-incomplete`. Malformed replies return
`peer-response-invalid`. Legacy agent refusal text maps to `agent-operation-failed`
or `capture-unsafe`. Arbitrary exception text is not copied into these codes.

Sync retains allowlisted agent codes in its per-peer outcomes. Unknown agent
refusals use `peer-<operation>-refused` rather than free text that the public
boundary would replace with `control-failed`. A move that fails before its
check completes retains a typed cause in its refusal blockers. Unknown
exceptions use `preflight-check-unavailable`; they never expose exception text.

For an already-signed-in destination, use destination auth:

```sh
spider roam upgrade box-1.invalid --use-destination-auth --yes --release "$RELEASE_FILE"
```

Set `RELEASE_FILE` to the release archive, or omit `--release` to use the bundled release. With destination auth, the box keeps its own auth, models, other settings, keybindings, instructions, and skills. Copy-selection flags do not add hub files in this mode.

For the look, the hub reads only the `theme` key from Pi's `settings.json`, the active theme files, and scalar `ui.*` keys from Spider's `config.json`. On the box, install and upgrade merge those keys and copy those theme files. On upgrade with `--no-settings`, they still copy the files but leave the box's `theme` key unchanged. The agent folder, its `themes` folder, and the Spider root that receive the look are set to mode `700`.

Provisioning checks the destination's own `auth.json` presence, readability,
ownership, and exact mode `0600` through the transport without reading its contents.
`destination-auth-missing` requires signing in on the destination before retrying.
`destination-auth-unsafe` requires fixing the file or its parent directories.
The post-install check uses the same mode requirement. Complete and verify
sign-in on the destination itself.

On the hub, edit the existing peer entry in `<hub-global-root>/roam/config.json`
to set `agentDir`. Keep the peer's other fields. For example:

```json
{
	"alias": "box-1.invalid",
	"pi": "/home/example/prefix/bin/pi",
	"agentDir": "/home/example/agent",
	"coreUnit": "hc-serve-0a1b2c3d.service"
}
```

The top-level `coreUnit` belongs to the machine whose roaming config contains
it. A hub's value never selects a destination's unit. Each hub peer can set its
own optional `coreUnit`, as shown for `box-1.invalid` above. A peer's unit must
name a concrete service, not a template such as `hc@.service`. The first
provision records the destination unit in the box's top-level `coreUnit`.
This name is diagnostic only. The supervisor has no dependency on the core's
systemd unit. Reprovisioning an enrolled box doesn't rewrite the recorded name,
and a transient unit's name can change after the core stops and starts.

When a peer omits `coreUnit`, the destination discovers existing `herdr`,
`herdr-core`, `hc`, or `hc-core` services, including their instance names, and
`hc-serve-<hex>.service` units. A candidate must have the same systemd main PID
as the peer's configured `core` reports. The reported core identity must also
match the transport's identity. Discovery includes persistent user unit files
and transient units. A transient unit must report `Transient=yes`, and its
`FragmentPath` must be exactly `/run/user/<uid>/systemd/transient/<name>`.
That file must be regular, owned by the user, and not a symlink. Its systemd
`MainPID` must match the core's reported PID. Explicit transient `coreUnit`
values pass the same checks. Malformed or conflicting systemd properties fail
closed. Doctor reports the observed unit and whether it is transient.

Discovery requires exactly one match and keeps the unit-name and safe-directory
checks. No match returns `peer-core-unit-required`. Several matches return
`peer-core-unit-ambiguous`. Set that peer's `coreUnit` before retrying either
refusal. A missing recorded unit does not block provisioning when the core's
socket is owned by the user.

The npm prefix comes from `<prefix>/bin/pi` and need not be named `.local`.
Provisioning runs npm lifecycle scripts but skips optional CUDA downloads.
The box-side process sets umask `022` before creating files or starting any
child, including version and verification probes. It handles one request and
exits, so it does not restore the login mask. Provisioning creates missing
staging, prefix, release, and agent directories, including missing ancestors,
with mode `0700`.

Before installing or reusing a tree, provisioning removes group and other write
bits from entries it owns in installer-created prefixes, release roots, and
staging. Private creation receipts bind each root to its path, device, inode,
and owner. A pre-existing tree without that proof remains user-owned.
The walk never follows symlinks. It permits internal npm links but refuses
outside links, foreign owners, and unsafe file types without chmodding them.
The private `permission-tightening.json` receipt records only a changed-entry
count, capped at 1,000,000, rather than changed paths. Successful provisioning
also reports the count in text and as `value.permissionTightenings` in JSON.
Zero means no entries were tightened. A count of 1,000,000 means at least that
many. If the count cannot be read, provisioning succeeds with a `null` count.
A completed operation saved before this count was reported also returns `null`
on replay. The public count never includes paths.

Pre-existing install paths also accept private ancestor protection. Every
component from the destination home to the prefix must be a same-uid real
directory without group or other write bits. A directory with mode exactly
`0700` at or below the prefix protects its descendants. Those descendants may
have group or other write bits because other users cannot traverse the private
ancestor. A writable component before that protection starts still refuses;
a later private directory cannot prevent replacement of an earlier component.
Private ancestors outside the prefix do not relax its checks.

This rule covers `bin`, the pi executable, pi package files, and release trees.
Foreign owners, hard-linked files, special mode bits, unsafe types, and escaping
symlinks still refuse. Internal npm links remain allowed without chmod or
traversal; their targets stay inside the checked package tree. The inventory
probe uses the same private-ancestor rule for runtime files, so doctor can find
a successfully provisioned executable under a `0775` bin.

Protected pre-existing install entries need no permission change. They add
nothing to `privateModeRepairs` or `permissionTightenings`. Installer-created
trees still use their existing receipt-backed tightening rule.

The requested agent tree has a separate private-mode rule. The settings
preview checks its existing files and directories without changing them,
even when no settings are selected. After consent and identity verification,
provisioning removes group and other access from same-uid regular entries.
Directories become `0700`; files become `0600`, or `0700` if the owner execute
bit was already set. This repairs `settings.json`, `auth.json`, and other files
created by sign-in under umask `0002`, without changing their contents.

The agent walk opens regular entries with `O_NOFOLLOW` and checks the descriptor's
owner, mode, device, and inode before chmod. It preserves the exact
`<agentDir>/intercom/broker.sock` socket when it is same-uid and `0600`, with a
canonical, same-uid `0700` parent. It checks the socket without opening,
changing, replacing, or unlinking it, and does not list it as a repair. An
invalid socket, a regular file at that path, or a socket elsewhere refuses.
Symlinks, hard-linked files, foreign owners, other special file types, special
mode bits, and incompatible owner permissions also refuse. A failed chmod
refuses. The refusal names the path, found mode, uid, and the repair needed
before another attempt. Display-control characters never appear in repair
evidence. The walk accepts at most 10,000 entries, and the repair receipt is
limited to 2 MiB.

`value.privateModeRepairs` lists each repaired path, uid, `before` mode, and
`after` mode in JSON. Modes are numeric permission bits. A private
`agent-private-modes.json` receipt preserves that list across retries, including
completed CLI retries. This list is separate from `permissionTightenings`,
which counts installer-tree changes. `--no-settings` omits the settings copy,
not the safety check or permission repair of an existing settings file.
Reprovisioning now repairs these modes, so doctor's reprovision advice no
longer repeats the sign-in permission refusal.

Automatic agent repair never extends to parents outside the requested agent
tree. Its read-only preview reports writable shared parents as
`destination-permissions-unsafe`, including a configured
`PI_CODING_AGENT_DIR` chain. The installer checks its shared parents again.
Install refusals use `unsafe-destination` with the exact path, found mode, uid,
and problem. An unprotected writable install path includes the shell-quoted
`chmod go-w '<path>'` command in its reason. Owner, link, and type refusals give
replacement advice rather than suggesting a chmod that cannot fix them.

Run the reported repair on the destination and retry with the same options.
Several unprotected writable paths can require separate repairs. Paths with
control or bidi characters never produce repair evidence. A later update under
umask `0002` can reintroduce writable entries. Protected paths remain safe to
reuse; installer-created trees are tightened on reuse. Creating a later private
directory never excuses an earlier writable shared parent.

Release evidence relies on the core's server-side label filters. Herdr 0.1.16
omits labels from terminal rows, so when a row has no labels, provisioning also
checks that the same machine filter with a random operation label returns no
rows. A nonempty result refuses the evidence with `release-evidence-unfiltered`.

`npm-not-found` means npm is missing next to the configured Node executable.
The error names the expected path. Install npm there or update the peer's Node
path to an installation with an adjacent npm executable.

`npm-install-failed` means an npm command could not start, failed, or timed out.
The CLI names the destination's private release receipt. Its `diagnostic` records
only the install step (`pi` or `release`), exit code or signal, an allowlisted
npm code such as `E404` or `1`, and a validated package name from a reported
`node_modules` path. A timeout also records `timedOut: true`, which is absent
for other failures. Unavailable fields are `null`. The receipt is mode `0600`;
it does not store npm output or URLs.
After fixing either error, retry without `--operation-id` or use a new operation
ID. The same operation ID does not retry a failed release installation.

The configured agent directory must already exist under the destination's home.
Set the box's core environment to export `PI_CODING_AGENT_DIR` with that
directory. The box's `agentDirectory` setting must agree too. Spider's units
and hosted-session launcher set the directory explicitly, so the systemd user
manager does not need an override. If the manager has a non-empty override,
it must resolve to the configured directory. Provisioning refuses a mismatch
with `agent-directory-mismatch` before installation. It does not change or restart
the core. Changing the core environment can require a restart that kills its
terminals, so arrange that separately before provisioning.

Remote agent operations, broker startup, doctor, and the supervisor all receive
the configured directory. Local box commands use the box environment.
Box doctor resolves the pi SDK from the active release's npm prefix.
Without `agentDir`, only the default `.local/bin/pi` layout is inferred. Other
layouts refuse with `provision-agent-directory-required` rather than guessing.

Anyone with the user's shell access can run provisioning. Enable refuses while a usage worker is starting or being replaced. Retry after it settles.

Exit code `0` means complete, `1` means refused, `2` means invalid arguments,
and `3` means durable pending work or reconciliation is needed.

## Cancel an unbound pending enrollment

If enrollment returns `core-changed`, do not replace the saved pins or reuse
its approval with a different operation. For an unbound pair, run on the hub:

```sh
spider roam intercom cancel pair-1
spider roam intercom enroll --graph "$GRAPH_FILE" --operation enrollment-2
```

For a partially completed graph, cancel only its unbound pending pairs.
Unchanged siblings can resume with the original graph and operation.
Include only cancelled pairs in the fresh graph, with fresh epochs when a
predecessor was revoked. Keep active pairs in place.

Approve the fresh graph at the prompt. Cancellation prevents only that pair
from restarting under the old operation and leaves a durable cancellation
receipt. Repeating cancel exits `0` without further effects. An already-absent
record also exits `0` with `intercom-pair-absent`. Cancellation does
not contact either destination or require the old core to be running.
Binding is durable before enrollment creates pair units, keys, routes, or live
fences, so an unbound operation has none of those resources to remove.
The receipt retains any inherited predecessor fence until live enrollment
clears it. After fresh consent is approved, the pair key can run commands before
the route is added and the transport is verified. Messaging stays fenced until
live enrollment succeeds.
Existing keys and other enrollments remain untouched.

A bound pair requires `spider roam intercom revoke pair-1` instead.
`intercom-pending-resources-present` means the unbound record contains unexpected
resource ownership metadata. Cancellation refuses rather than guessing which
resources to delete. `intercom-predecessor-cleanup-pending` means an earlier
revocation still needs cleanup. Run `spider roam doctor` to inspect it.
Do not remove the metadata by hand.

Retries with saved `unavailable` fence observations probe again and request
fresh approval before setup. A real fence change still requires fresh consent;
an unavailable observation never authorizes clearing a fence.

## Box hosting and recovery

Run `spider roam upgrade <machine>` on the Mac to install and verify the release without changing the box's roaming service or the running Herdr core. An installed release and an enabled participation flag do not prove the supervisor is running. Run `spider roam enable` locally on the destination to install and start `spider-roam-supervisor-v0.service`. If doctor reports disabled autostart, run enable on the box, not the hub. On a pre-cut installation, follow the [upgrade procedure](../guide/roaming-upgrade.md) first.

A managed session can run only on the machine named by its `running` home. The box supervisor and Mac admission both enforce that rule. The session-ID lock prevents a second owner on the same machine. An already running box home can continue when the Mac is unreachable. The Mac must be reachable for relocation and manual sync.

The v0 supervisor unit uses `Restart=on-failure`, `RestartSec=10s`, `StartLimitIntervalSec=0`, and a private umask. It does not declare `After=`, `Requires=`, or `PartOf=` dependencies on the core unit. Provisioning verifies and saves the peer's selected core executable, identity, socket, namespace, and state and config directories in `roam/core.json`. Doctor reports the configured core unit for inspection.

### Replace an enrolled core pin

Do not enable roaming or start a relocate on the hub or the box while a core
pin is being replaced.

1. Finish or undo moves involving the box. Move every home off the box with
   `spider roam relocate <session> mac` or relocate it to another ready box.
2. Run `spider roam disable` on the hub and locally on the box.
3. If an owned legacy supervisor remains active, follow the approved
   [legacy stop procedure](../guide/roaming-upgrade.md#stop-an-owned-legacy-supervisor).
4. On the hub, run `spider roam upgrade <machine> --replace-core-pin` with the same authentication options as before.
5. When the box is ready, run `spider roam enable` locally on the box to
   start its v0 supervisor.

Replacement refuses with `core-pin-in-use` if roaming is enabled, if a home
still names the box or is moving to it, or if either supervisor cannot be
verified as absent or stopped. The hub checks its authoritative homes. The
box checks its local homes and both units through its systemd user manager.
A missing unit file does not prove that the manager has stopped the service.

Replacement records both pins before changing the file. The hub journal
retains both core identities, but CLI output shows only their SHA-256 hashes.
Repeat the same operation ID and options after a lost reply. Ordinary
provisioning never replaces a conflicting pin. A changed identity is
`core-pin-changed`; changed pin settings are `core-pin-conflict`.

### Stop or start a managed session

Run `spider roam stop <session>` on the Mac to record a stopped home. Add `--now` to skip graceful shutdown. Stop stays pending until the home machine confirms that the session and its owned work have exited. If a local background job holds Stop, wait for the job or end it by hand. Its PIDs are in `job.json`. Quitting Pi does not record a stopped home.

Check cached `spider roam status`, then run `spider roam start <session>` after confirmation. A lost action reply leaves the result unknown. Check status before retrying. Neither command repairs legacy intent. Use the [pre-cut release procedure](../guide/roaming-upgrade.md#settle-old-work-only-after-approval) for unfinished pre-cut work.

## Relocate a session

1. Provision the destination and run `spider roam enable` locally there. The box needs its own Pi sign-in and an approved parent in its [move policy](../guide/roaming.md#approve-a-box-move-policy). An ordinary move needs no repository map or destination checkout.
2. On the Mac, run `spider roam relocate <session> <machine>`. Use the session ID or an unambiguous selector. Use `mac` to return the session to the Mac. Keep the source and destination reachable.
3. If interrupted, retry with the same destination. Before the new home is committed, retry with the source as the destination to undo the partial relocation. After commit, a move back is a new relocation. Do not start a copied transcript to bypass a moving or away home.

The hub records a moving home, stops the source, and waits for the source ID lock to be free. The move transfers the transcript and synchronizes eligible rows in the linked project and repo stores before committing the destination home. It does not transfer a checkout, Git objects, index, or local file changes. The box uses the same home-relative folder as the source, with private linked stores outside the working folder. The agent follows the box instructions and clones the repository itself if it needs one. A move back does not copy box file changes to the hub.

For a running home, completion confirms the destination owns the same session ID. Relocation of a stopped home leaves it stopped. A relocation leaves the source files in place. Replication does not continuously copy the transcript.

If the source cannot be recovered, verify the transcript and linked stores at the intended destination. Ensure the old machine cannot run the session. On the Mac, run `spider roam set-home <session> <machine> --force` and type the confirmation. The command verifies the destination copy before assigning home, but cannot restore files or conversation that existed only on the lost source. See [recover a v0 home after global database loss](#recover-a-v0-home-after-global-database-loss) if the current global database is missing.

### Isolated relocation and admission checks

| Story | Required observations |
| --- | --- |
| R10 | A copy of an away-homed session refuses prompts and tools while the box keeps the only owner. |
| R18 | A session relocates out and back with its ID and transcript preserved, workspace files left on each machine, and one ID-lock owner at each arrival. |

## Intercom across machines

Spider owns its intercom fork and keeps the local broker and offline mailbox.
The settings switchover removes the legacy extension entry, not its package
files. A second intercom extension is a conflict, not a second relay. The
`settings-unique` check covers global settings only; project-local settings are
not checked. It identifies `pi-intercom` and its scoped variants. Doctor lists
other enabled extensions without classifying them. Broker health is
protocol-validated within the private agent directory, not authenticated.
Sessions use scope and machine-qualified names to disambiguate recipients.

A durable acceptance means the bridge stored a message. It does not mean Pi
injected the message. The sender retains the payload until a receipt identifies
a physical entry in the recipient's own session or a matching reply waiter,
or until the payload expires. An uncertain delivery stays `unknown` across
reload. After a socket handoff, a same-ID retry requires an own-session entry scan
and proof that the old generation cannot inject. A copy with no dispatch
attempt can bind to the next local activation without that impossible scan. Later messages can advance while an earlier
outcome remains unknown, up to the original-stream window limit.

The delivery and reconciliation code is in `packages/roam/src/intercom-store.ts`,
`packages/roam/src/intercom-delivery.ts`, and
`packages/intercom/src/delivery-observation.ts`.

A link outage preserves peer names and queued mail. The first transient failure
keeps active asks waiting. If its retry fails, the bridge reports `link-down`
and emits one diagnostic for the outage. An ask to a known-down edge fails
immediately. A late reply remains a message after the original waiter ends.
The payload lifetime is capped at 24 hours. The store removes expired payloads
when it processes expiry. A backward clock step preserves ordinary mail and
expires only undelivered asks without elapsed-time proof. Already injected
asks keep their consumption evidence.

The queue limits each recipient to 256 retained payloads and 64 MiB. It also
limits each origin to 4,096 message records and 256 MiB of payload, and the
machine to 16,384 message records and 1 GiB. Message counts include terminal
history and tombstones. A full queue refuses before custody with `queue-full`.
Terminal history is eligible for pruning 24 hours after its original payload
deadline, once required receipts, tombstones, and local notices are acknowledged.
Unacknowledged evidence remains retained and counts against the limits. The
store keeps pair cursors after pruning so an old replay cannot become new mail.
Receipts carry the original message's `originMachineId` and `sequence` in the
authenticated pair envelope. Relays preserve both fields. They do not name the
receipt's sender or the session's birthplace. A retained message record with
different stream fields causes `receipt-stream-mismatch`.

A durable settled watermark is keyed by authenticated peer, original message
origin, sender address, and recipient address. Covered receipt slots are
acknowledged without applying their claimed outcomes. Old digests need no
retained hash below that watermark. Live messages still receive full validation.
Above the watermark, a pruned settled slot requires a matching message ID,
digest, and recipient owner hash. One hash per sparse slot is retained until
the watermark passes it. An unknown earlier slot stops that advance. The
outbound original-stream window uses the configured queue-message limit, 256
by default, and returns `queue-full` before sparse hashes can grow past it.

Expiry notices are durable and do not repeat after a bridge restart. Exited,
unreferenced generation and adoption records reduce to compact ownership
records. Live process evidence and queue references prevent that pruning.

Hub-only routing depends on the hub and cannot deliver between boxes while the
hub is off. Approved peer enrollment adds a dedicated connector, key, and route
for one box pair. Enrollment does not enable unrelated pairs. The bridge and
transport are implemented in `packages/roam/src/intercom-bridge.ts` and
`packages/roam/src/intercom-exchange.ts`.

Each machine's operator supplies a connector recipe with `check`, `host`, and
`connect` argument arrays and `localPort`. The optional `pairPorts` map overrides
`localPort` for individual pairs. Unit arguments can use `{pairId}`, `{tunnelId}`,
`{remotePort}`, and `{localPort}`. The host command must forward to IPv4
`127.0.0.1` at the pair's approved `remotePort`, not `localhost`. The hub
requests a scan on that port through the trusted machine channel. The target
pins a presented key only if it matches a root-owned system host public key in
`/etc/ssh`. Both the directory and key file must be root-owned and not writable
by other users. The key file must be a regular file, not a symlink. A scan alone does not prove
that the listener holds the corresponding private key. The later peer SSH
connection checks the server's signature against the pin. A listener that only
replays the public key cannot complete the key exchange. Machines that share a
host key cannot be distinguished by that key, so operators must give each
machine its own host key. A doctor run scans one port and pinned key type, then
reports any pairs it could not check as
`intercom-ssh-check-deferred`.

In the pre-cut release, a repair after `intercom-pair-unit-unavailable` reconciled stopped, recorded active pair units after consent and identity checks. It refused mismatched or fenced units, skipped revoked pairs, and left foreign units alone. A later stop required a new operation because a completed operation replayed its saved result. Doctor remained read-only. With roaming disabled, the repair could restart pair connectors, but it did not enable the box or start its broker, supervisor, or hosted sessions.

Before running `spider roam upgrade <machine>` for the current release, follow the [pair retirement steps](../guide/roaming-upgrade.md#retire-old-pair-connections-before-choosing-the-release). Upgrading no longer restarts pair units.

### Missing pair units

A missing recorded host or connect unit file leaves that pair unready with
`intercom-pair-unit-missing`. The machine helper and bridge still publish on
an existing hub route. The readiness check does not start a unit or discard
its pair record. Unsafe files, symlinks, wrong ownership or mode, mismatched
contents, and other filesystem errors keep their existing refusals.

Doctor names the pair and its missing side. For a pending enrollment, set
`GRAPH_FILE` to the same approved graph and run the reported enrollment command
on the hub with the original operation. Connector setup republishes the missing
unit without replacing consent or changing the graph. A completed enrollment
operation returns its saved result instead of repeating setup. For an active
pair, run the reported fenced revoke on the hub, then enroll again with fresh
consent after cleanup completes. Doctor only inspects these resources.

### Protocol versions

Replication batches use protocol 1. Intercom exchanges use federation
protocol 4, which requires original-stream fields on receipts and retains
`peer-revoked` refusals and revocation receipts.
The local broker feature `federation-v1` and the helper envelope version 1
are separate from the intercom exchange version. They do not make an older
exchange compatible with protocol 4. Protocol 4 predates cross-machine intercom
deployment, so old-format receipts have no compatibility path. Missing receipt
stream fields cause `receipt-stream-missing`. Store schema 7 migrates queued
receipts from retained original identities.

An exchange with a different safe integer protocol version is refused with
`peer-version-mismatch`. The bridge performs a version handshake before it
sends message frames on a new edge. The version and validation are defined in
`packages/roam/src/intercom-contracts.ts`, `packages/roam/src/intercom-codec.ts`,
`packages/roam/src/intercom-helper.ts`, and `packages/roam/src/intercom-bridge.ts`.
Replication batch validation is in `packages/db-core/src/roam/codec.ts`. Peers that advertise `bulkStoreV1` exchange large store backlogs as gzip artifacts through the resumable chunk transfer used for transcripts. `limits.bulkCutoffBytes` defaults to 8 MiB of encoded changes before compression. Each artifact carries at most one million changes. `limits.bulkMaxBytes` defaults to 512 MiB of decoded data per artifact. Store inventory and receive cursor replies lower the advertised cap when staging space is limited. The private hello reports the configured cap for diagnostics only. If a peer withdraws or lowers its offer while an artifact is pending, sync falls back to adaptive batches at the committed cursor.

The exporter pins a ledger prefix and releases the database write lock between spool steps. Background sync releases the peer lock between chunk slices and reconstructs and validates the artifact without that lock. The receiver checks both SHA-256 digests, rejects expansion above 256:1, and validates all records before applying any rows. If only clock skew prevents an import, the receiver keeps the staged artifact so it can retry once its clock catches up. Each apply transaction commits up to `limits.bulkApplyRows` records, at most 20,000, and releases the peer lock before the next transaction. If a retry uses the same artifact, it skips the committed prefix. A replacement artifact at the same cursor merges that prefix again without duplicating changes. The receive cursor and receipt advance together after the final transaction.

Proved `machine-mismatch` and `peer-revoked` errors stop retries for the current
edge epoch. `machine-not-enrolled`, helper startup, authorization, protocol-version,
and reply errors keep queued mail and retry with backoff,
including after a restart. Fresh durable pair approval clears transient
backoff. Replaying the same approval does not.

### Origin authentication

`originMachineId` identifies the machine that first accepted a message. The
store retains it when forwarding the message or replacing it with a tombstone,
and rejects a conflicting origin for the same message ID. The transport
checks the enrolled peer. The receiving bridge also checks that the origin is
allowed on that edge. A direct edge accepts its peer as origin. In hub-only
mode, a box can also accept a configured relay origin through the hub. A
missing origin is refused with `missing-origin`, and an unauthorized origin
fails with `machine-not-enrolled`. This check trusts the authorized edge and
route configuration; it is not an end-to-end signature.

The checks are in `packages/roam/src/intercom-runtime.ts`,
`packages/roam/src/intercom-bridge.ts`, `packages/roam/src/intercom-codec.ts`,
and `packages/roam/src/intercom-store.ts`.

### Pair revocation

Revocation first writes a durable pair fence and failure receipts in one local
transaction. The bridge rejects the fenced edge with `peer-revoked`, aborts its
active exchanges, and waits for them to close before resource cleanup. Queued
and uncertain copies for that peer are marked cancelled, and open asks fail
with `peer-revoked`. An uncertain copy can already have been transmitted, so
cancellation does not prove that the recipient did not inject it. The bridge
retains local failure notices until the addressed session confirms them and
routes relay receipts back toward the origin.

The revocation process fences the other endpoint when reachable and checks
pair-owned access and connection cleanup. If the pair host is unreachable or
required closure evidence is missing, cleanup remains unconfirmed. The pair
host can remove its key even when the connecting box is unreachable, but other
cleanup can remain pending. Missing key-removal evidence returns exit code 3
and `intercom-revocation-unconfirmed`; recovery retries the same cleanup.
Any live terminal on the target's core leaves route cleanup pending with
`intercom-revocation-shared-jobs`, because terminal rows do not identify their
owner. Revocation does not stop or delete those terminals. They must all finish
before route cleanup can complete, even if they are unrelated to the pair.
Doctor names the target box and explains this requirement.

Finished rows retained in `ls --all --json` do not block cleanup. The terminal
check accepts label-free rows with a non-empty `reason` string. Each of
`exit_code` and `signal` can be absent, null, or an integer. This includes killed
terminals with a signal but no exit code, and terminals whose holder was lost.
Only the target core's own terminals decide whether it is idle. Rows routed
from other cores still need valid, unique addresses, but their state does not
block cleanup. The fallback listing through the source checks state only for
rows prefixed with the pair's route. Terminal IDs use lowercase base-36 in both
paths. Unknown states or malformed metadata on relevant rows, invalid or
duplicate addresses, and incomplete listings still leave cleanup pending.
Revocation does not delete terminal history.

An already-absent unit does not need another stop or disable command. Cleanup
still requires systemd to report `LoadState=not-found`, an inactive unit, no
main PID, no control group, no fragment or drop-ins, and no pending reload.
The recorded main process must have exited, and every descendant of its
recorded control group must be absent. A missing file alone proves neither
process exit nor connection closure. Unknown process or control-group evidence,
a missing recorded process identity, and a cached live unit keep cleanup
unconfirmed. Cleanup never recreates a unit and still checks the pair fence
before each effect.

Enrollment can stop before generating a pair key. In that case, cleanup checks
that the target has no authorization bearing the pair's marker. No recorded key
is not proof of absent authorization. Unsafe authorization files or any retained
pair marker keep cleanup unconfirmed. Cleanup generates no credentials and
checks authorization absence again before closing the target record.

After a peer upgrade, revoke and background reconciliation use the configured
CLI for the recorded machine ID. The configured global root and agent directory
must still match enrollment. Only the executable changes; the recorded pair,
resource names, fence, and consent remain unchanged. Without a configured peer,
cleanup uses the recorded executable. A stored identity pin never substitutes
for a live endpoint's cleanup proof.

With both boxes reachable and no live terminals, a plain revoke from the hub
stops and disables any remaining pair units, removes the target key and source route,
and closes all three pair records. Repeated revokes have no further effects.
Pending results and doctor diagnostics provide
`spider roam intercom revoke pair-1` as the retry command. Run it from the hub
once live terminals finish or the unavailable box returns. The hub uses its
management routes, since stopping a pair host closes the pair's own route.
The CLI and doctor on a box tell you to run the repair command on the hub.
An unmatched fence has no repair command until its pair record is restored.
Keep both boxes reachable during recovery.
Unconfirmed cleanup means closure evidence is missing, not that the target
is necessarily offline. The revoke output and doctor show the last recorded gate
and its source or target side. A caught error may also have a bounded cause code.
Older pair records may not have a gate. Add `--json` to the revoke command for a
JSON reply on standard output. An unconfirmed reply includes the top-level
`reason`, `repairCommand`, and `revocationGates` fields. A completed revoke
permits fresh enrollment with a new epoch and fresh consent.

A completed pair record can release its pair ID for a different endpoint
identity pair when both new endpoint fences are null. At least one machine ID
must differ. The new enrollment needs a new operation, a new epoch, and fresh
consent. Its registry row does not inherit the retired pair's fence or resources.
Completion requires `state: "revoked"`, a recorded `revocationEpoch`, and a null
`cleanupReason`. Resource metadata remains in completed rows as cleanup receipts;
its presence does not mean cleanup is pending.

A revoked row without its completion epoch returns
`intercom-pair-revocation-incomplete`. A conflicting central fence or unequal
endpoint fences return `intercom-pair-fence-conflict`. Pending revocation still
returns `revocation-pending`. These refusals prevent pair setup. A retry refreshes
only refused fence observations and asks for consent again without losing
successful pairs' recorded fence consent. The same-operation pending fence can
still be recovered after recorded command approval. Restoring the same endpoint
identities still requires consent to the recorded fence, even when both endpoint
observations return null.

Endpoint enrollment reads fences through the identity-bound live queue helper,
not a diagnostic snapshot of the actively written queue. Registration repeats
that check under the peer lifecycle lock, which also serializes revocation.
Unrelated WAL publication does not block setup. If a queue exists but its
helper is unavailable or reports another identity, setup remains refused.
Initial setup without a queue creates no queue files. Diagnostic registry reads
still use private snapshots and refuse unpublished WAL commits. Completed
predecessor fences and unfinished cleanup keep the same enrollment rules.

Enrollment grants command access as the peer user, including access through
that peer's enrolled pairs. SSH ignores user configuration with `-F /dev/null`.
Each key has a forced command that verifies its pair, edge epoch, and current
registration before executing the approved user's command. This is not a
physical tunnel boundary. A key can reach the same loopback SSH service through
another open tunnel, and deleting a key does not close an existing connection.
Consent states this remaining reach. Pair revocation stops its owned host and
removes its key rather than claiming closure from key deletion alone.
Re-enrollment needs fresh consent for the recorded fence and a new edge epoch.
After fresh consent is approved, the pair key can run commands before the route
is added and the transport is verified, even if the restore remains pending.
Adding the route connects through the pair key, so approval comes first.
Messaging stays fenced until live enrollment succeeds.

To close a pending restore after approval, run
`spider roam intercom revoke pair-1`. Plain revocation uses the inherited fence's
epoch when its identity matches the recorded fence. For explicit historical
recovery on the hub, use
`spider roam intercom revoke pair-1 --fence-epoch edge-1` with the epoch reported
by doctor. A retry command preserves an explicit `--fence-epoch`, even if the
first attempt fails before recording revocation. Both paths close fresh-epoch
command access and leave messaging fenced.

The implementation is in `packages/roam/src/intercom-store.ts`,
`packages/roam/src/intercom-bridge.ts`, and
`packages/roam/src/intercom-enrollment.ts`.

### Fork parity and declared divergences

Spider checks its intercom fork against the recorded upstream baseline to keep
unintended runtime changes and lost upstream test assertions visible. The check
uses `packages/intercom/upstream-assertions.json` and the provenance hashes in
`packages/intercom/ORIGIN.md`. Run `node scripts/check-intercom-parity.mjs --manifest`
to compare the fork with those records.

For an intentional runtime difference, add an entry to
`packages/intercom/DIVERGENCE.json` with the path relative to
`packages/intercom/src`, a task identifier such as `3.6a`, a nonempty one-line
reason, and the upstream SHA-256. Use `null` for a new file without an upstream
baseline. The fork's `local.ts` uses the upstream hash for `index.ts`, while the
fork's new `index.ts` uses `null`. The check rejects missing, duplicate, stale,
and incorrectly hashed entries, as well as unlisted new runtime files. A
declaration does not waive the upstream test case and assertion checks. The
rules are implemented in `scripts/check-intercom-parity.mjs`.

### Explicit hub-only to peers transition

Pair enrollment stages the approved direct edges without changing a box's mode.
Activating peer mode requires the hub, the recorded enrollment consent, and the
same machine identities and access graph. Retries derive the same transition ID
from that approval. They do not append to a completed enrollment operation.

A hub-only box needs no preconfigured route to its first approved peer.
After exact consent and identity checks, publication creates the missing relay
route through the box's existing direct hub edge. The locked configuration
write validates and durably stores that route with private permissions. It
preserves unrelated routes and hub-only mode. A matching relay is unchanged
on retry. A missing hub edge or an incompatible existing route is refused.
The pair registry retains the approved direct edge for live enrollment and
the later switch.

The private queue database records a transition with `draining`, `switching`,
and `complete` states and a pending or switched status for each box.

1. The hub durably fences new relay custody. It returns retryable
   `intercom-topology-changing` before accepting a new relay frame. Hub-origin
   traffic and direct box-to-hub traffic continue.
2. The hub drains existing relay custody under hub-only rules, including the
   receipt back to its origin. Normal expiry and failure receipts also settle
   custody. Every receiver stays hub-only during this drain.
3. The hub sends a switch control to each box. In one local transaction, the box
   changes to peers mode and rebinds source-held relay copies to enrolled direct
   edges. Only never-transmitted copies or copies durably refused before hub
   custody qualify. Each change writes a `topology-transition` audit row with
   the transition ID, old and new next hops, and timestamp. Message IDs,
   endpoints, authored content, and `originMachineId` do not change.
4. After every box acknowledges, the hub changes to peers mode and marks the
   transition complete. Hub presence stops advertising relayed sessions when
   switching begins. Completed hub edges advertise only the hub's own sessions.

The source rebind is separate from endpoint-move reconciliation. Hub custody
refuses with `intercom-topology-hub-custody`. An uncertain transmission refuses
with `intercom-topology-outcome-unknown`. Neither refusal changes the mode,
routes, or audit. Missing enrolled routes leave mail queued and report
`intercom-route-missing <peer>` rather than relaying in peers mode. Later
enrollment retries those source rebinds under the original transition ID and
writes one audit row per copy. Stranded relay copies do not wake the old hub
route. Receipts fenced by a revoked pair do not block the topology drain.

An unreachable box remains pending with `intercom-transition-pending <box>`.
A hub restart resumes the durable transition. A box restart restores its mode
and audit from the queue, and replaying the same switch adds no route changes
or audit rows. Already-switched boxes continue directly while the hub is down.
Unswitched boxes keep source mail queued behind the hub's intake fence.
The reverse transition refuses with `intercom-transition-unsupported`.

The transition is implemented in `packages/roam/src/intercom-topology.ts`,
`packages/roam/src/intercom-bridge.ts`, and
`packages/roam/src/intercom-runtime.ts`.

### Edge initiation and responder queues

Each pair has one bidirectional edge. The hub initiates its box edges; the
lower persistent machine UUID initiates a box-to-box edge. Only the initiator
has an enrolled outbound route and opens exchanges, including long polls and
short batches.
The responder never opens a reverse call. Its sends, asks, replies, receipts,
and controls wake the held poll, or join the initiator's immediately reopened
poll if work arrives between calls. They do not wait for a 25-second poll timer.

A missing reverse route is normal, not a recovering link. If the initiator
stops polling, the responder's 35-second last-success lease expires. It keeps
ordinary mail queued, exposes one outage diagnostic, and issues no reverse
probes. Pending asks keep their original deadlines and fail with `link-down`
when those deadlines expire. A valid incoming exchange restores live health.
The edge selection and lease are implemented in
`packages/roam/src/intercom-runtime.ts` and `packages/roam/src/intercom-bridge.ts`.

### First-home adoption and retained mail

First sync can assign the first home to an already-running local-origin
session. The original process refreshes its advertisement through admission
and ownership readiness, without a reload, a new activation, or another lock.
Foreign homes, epoch bumps, freezes, and unsafe capture do not qualify.

A home-less remote presence claim requires a synced session origin record
that names the claiming machine. Without that record, or when it names another
machine, the receiver refuses with `presence-origin-unknown` and doctor reports
`intercom-presence-origin-unknown`. The claim is retried after the next sync.
This applies in hub-only and peers modes, including when the hub link is down.
A box-native session therefore stays unreachable from other machines until
its origin record syncs, but its local work continues.

A matching origin does not override other ownership evidence. No other current
claim may exist, including hub-local sessions. No durable home, session origin,
first-home adoption, or past-presence record may name another machine. This
includes offline local sessions. The first accepted machine and activation
persist across restarts. A later different-machine claim makes the address
ambiguous, even after the first machine goes offline. Ambiguous addresses
refuse sends with `presence-ambiguous`, and doctor reports
`intercom-presence-ambiguous`. A known home requires an exact machine and epoch
match. Cached rosters undergo these checks again before publication after a
restart. Display fields have per-field length limits, and the codec removes
ANSI and C0/C1 escapes before broker publication.

Before advertising the first epoch, the owner persists a machine-local
adoption record with the session ID, activation, machine, null previous epoch,
new epoch, and adoption time. It uses the global database's existing local
metadata, not replicated home rows or a second home authority. Replaying the
same adoption preserves its original timestamp. A failed write leaves the
registration unchanged and can be retried.

Delivery matches pre-adoption mail only when that record and the current
registration identify the same session, scope, machine, activation, and
recorded new epoch. It dispatches the retained copy without rebinding its
endpoint. The broker still checks the exact live registration before socket
delivery. Normal injection evidence settles the original receipt owner and
routes the receipt to the persisted origin, even if the sender has left.

A bridge restart reads the durable record and current registration again.
A missing or mismatched record, another machine or activation, a later epoch,
or a non-null previous epoch is not equivalent. Ending the activation ends
this match. Never-dispatched mail can rebind to the next activation on the same
machine, including a null-to-first-home epoch change. A prior socket handoff
still requires complete old-generation exclusion and absence evidence.
Consumption evidence from the replacement activation settles the same message
at its original source. Bounded endpoint aliases acknowledge lost-link-ack
replays without changing the new endpoint or dispatching twice. Adoption is
not a general move permission.

Concurrent readiness calls share one in-flight drain per address. New inbound
mail or a later readiness transition requests another serialized pass. Only a
client connection preflight failure, before any socket write, restores the
matching endpoint and dispatch attempt to queued state for a later readiness
event. Write errors, disconnects after a write and timeouts remain unknown;
they never authorize a retry without physical exclusion evidence.

For subsequent sends and asks, the recipient rebuilds a first-home attestation
from that durable record: `{ activation: A, fromEpoch: null, toEpoch: N }`.
Presence accepts it only in this exact form, bound to the advertised activation
and epoch, from an edge authorized for the recipient machine. The persisted attestation
remains usable while that edge is down. Malformed
attestations fail with `invalid-presence`; dispatch arguments cannot supply
this authority.

When a pair's previous recipient endpoint is null-epoch on the same machine
and activation, the source can accept the attested epoch-N endpoint. It writes
a local pair-resume record with reason `first-home-adoption`, the prior endpoint,
and the attestation in the same transaction as the new message. A quota refusal
writes neither. Sequence numbers continue without a gap, and old retained
copies keep their original endpoints and receipt owners. This local record is
not sent as an exclusion proof and cannot authorize a cursor jump elsewhere.
Other endpoint changes require authoritative rebind proof, except the
never-dispatched local activation change described above. `stale-home-epoch`
and strict post-handoff exclusion checks remain intact.
The adoption and delivery checks are in `packages/roam/src/intercom-first-home.ts`,
`packages/roam/src/intercom-store.ts`, and `packages/roam/src/intercom-delivery.ts`.

## Isolated intercom acceptance

The headless stories use the packaged extension, broker, helper, hub, supervisor,
and bridges with separate roots and real isolated Herdr cores. They use a
scripted model provider, an intercom clock, and per-edge transport faults.
The box service manager, process-start ports, SSH command, and pair connector
are fixture-owned OS boundaries. They do not prove systemd, SSH, or real-box
behavior.

| Story | Evidence and limit |
| --- | --- |
| R11 | Three-machine actions, collisions, local mailbox replay, unknown delivery, ordered progress, and same-ID retry after process exclusion. A separate local RPC case keeps Pi's queued message across an abort and reload. The rolling-adoption fixture is fork-derived, not the installed upstream package. |
| R12 | A ten-minute simulated link outage, a separate box-supervisor restart, queued and cancelled mail, an expired undelivered ask, same-ID reconciliation after a lost reply, sender return, and a late answer after reload. |
| R13 | Operator-approved pair enrollment, hub-custody drain before switching, and source-held mail rebound with its original ID, origin, receipt, audit, and exactly one injection. Original sessions adopt their first home without reload and consume pre-adoption mail. Original and fresh sessions send and ask in both directions with the hub stopped. Each ask/reply finishes within five seconds, responder health stays live, and its reverse exchange count is zero. Returning hub edges are live in both directions without relay presence. |
| R14 | An RPC child receives owner steering across the fork switchover, while peer steering follows the child's admission rules. The separate installed-upstream rolling-reload case is optional and is not evidence from R14 alone. |

The reload case aborts the active turn before reload. Pi refuses reload during
streaming, so that unreachable sequence is not counted as passed. Queue and
first-home units also verify restart and replay, original receipt ownership,
missing records, changed machines, activations and epochs, attested outbound
pair continuity, malformed presence, and unauthorized edges.

Task 4.7 still owns actual SSH, systemd, connector connectivity, and Mac-off
receipts on real machines. Keep peer mode disabled until phase 4 acceptance succeeds. The stories are in
`packages/herdr/e2e/scenarios/roam-intercom.test.ts` and
`packages/herdr/e2e/scenarios/intercom-fork.test.ts`.

## Diagnosed duplicate todos

Migration detects duplicate `(session_id, seq)` values and records the
conflicting row IDs. The worktree remains usable for ordinary work but is not
roamable until the duplicates are deliberately resolved. Do not silently
renumber tracked todos or delete accepted rows to enable replication. After an
operator resolves the conflict, the next seed attempt checks the rows, creates
the unique index, and clears the duplicate diagnostic. Trigger-shape drift is
a separate diagnostic and disables capture without preventing the database
from opening.
