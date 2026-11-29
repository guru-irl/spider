# Warm roam agent on peers

Keep one roam agent running on each supported peer. The existing peer CLI forwards one
invocation to that agent and returns the command's stdout, stderr, and exit status
unchanged. The agent keeps code loaded, not an open roam runtime. The hub still calls
`hc exec` for each operation and makes every decision between calls.

This is option D. It does not batch operations, stream through Herdr, cache hub peer
resolutions, change reconnect timing (tracked separately), or change the launch gate in
#411. Source line references are at `origin/main` as of worktree creation
(`4e3912b2e8ca39e88658cea4600477f5fb46ded1`).

## Goal: re-enable the packaged hub sync case at 5 s

Re-enable `packages/roam/src/__tests__/hub-entry.test.ts:629-671`, skipped by #379, at its unchanged 5 s limit. The case must pass all five `test-files.yml` repetitions and normal `force_full` sharding. Do not raise the timeout, retry failures, or skip the case. The restored case must exercise the warm path: today's one-shot code already passes it, so a pass on the one-shot path proves nothing (see evidence item 2). The earlier roughly 1.30 s sync target was a planning estimate, not the goal or a CI pass line.

## What the spike established

[CI run 46202476139](https://github.com/guru-irl/spider/actions/runs/46202476139)
measured five alternating pairs on Ubuntu with Node 26.13.1 and the three-worker fixture
load. Packaged sync fell from a median of **2.782 s** (2.715–3.032 s) to **1.353 s**
(1.313–1.396 s). Both arms made 13 operation calls and 109 `hc` calls. The packed hub
used Spider's transport with fake `hc`, not a network hop. All warm runs missed 1.30 s.
The spike did not measure relocation.

The warm sync spent about 207 ms in the handlers, 216 ms on execution brackets, and 320
ms on identity reads and other hub work. The packaged round trips spent another
611 ms outside the handlers. The direct fixture launched the same forwarder without
fake `hc`, `/usr/bin/env`, or the hub transport and spent 595 ms outside the handlers.
The 16 ms difference is an approximate split of the two measured totals. Most of the
cost is spawning the forwarder, starting Node, using the socket, and exiting. The
first cold-entry timer fired at about 22 ms per call, before importing the CLI. This
includes Node and entry setup, not just VM startup.

## Keep the existing peer invocation

`packages/roam/src/transport.ts:56-63` constructs the remote command with the enrolled
Node executable, the enrolled `cli.mjs`, and the same root, argv, and environment
overrides as today. The new fast path lives inside that CLI entry. The existing split
intercom entry is the packaging precedent (`packages/roam/src/cli-entry.ts:3-14`,
`scripts/roam-entries.json:1-7`).

The fast path covers private legacy row sync via `roam agent <operation>`,
`roam artifact receive <request>`, `roam observe hosting`, and ordinary
`roam agent --v0` requests, including v0 data, artifacts, and direct relocation RPCs.
Keep the legacy move bindings that depend on process exit one-shot
(`packages/host/src/roam/move-runtime.ts:245-253`, `packages/roam/src/power.ts:15-35`).
The v0 `intercom`, `link`, and `relay` modes, other observations, and public controls
also keep their current entries. The legacy hosting observation is not a cacheable read. It
can write stopped intent after a killed terminal
(`packages/roam/src/remote-observations.ts:14-25`,
`packages/roam/src/hosting.ts:81-100`).

Extract a shared one-request entry used by both the agent and the existing packaged
one-shot path. Keep the host bindings from `packages/host/src/roam/cli-main.ts:1-9`, the
legacy import restoration side effect, and the command-specific output paths in
`packages/roam/src/cli.ts:190-197,450-465,479-537`. Send per-command diagnostics to the
request's stderr, not the agent's service log. No extra stdout marker or stderr log
leaves the forwarder. A valid v0 refusal still exits zero with the unchanged refusal
envelope. Malformed input and actual command failures keep their original bytes and exit
codes.

No new capability or route is needed. Old hubs work with new peers, and hubs keep
invoking old peers as before. Scope the warm agent to managed Linux peers with the
supervised unit. macOS peers and unmanaged installations stay one-shot. The v0 hub's
local requests remain in-process
(`packages/roam/src/relocate/adapters.ts:23-35`). Base the implementation on the Stop
build. Include ordinary v0 `ensure-stopped`, `session-observation`, and the `hello`
reply with `sessionStopVersion` in the same parity tests as other v0 requests.

## Measure forwarders under the enrolled Node entry

[CI run 46211333088](https://github.com/guru-irl/spider/actions/runs/46211333088)
compared three forwarders that need only the enrolled Node executable. Each ran once
in each of five blocks on the same Ubuntu x64 runner, using Node 26.13.1 and the same
three-worker fixture load as the spike. The packed hub used fake `hc`, which ran the
enrolled `cli.mjs` unchanged. The direct fixture launched the same entry without `hc`.
Every sample completed the same 13 operations and the packaged samples made 109 `hc`
calls. The fixtures checked home, journal, and receipt; the packaged case also checked
cursor and restart. The cold packaged control was 1.983 s (1.814 to 2.244 s).

| Forwarder | Packaged sync, median (range) | Direct outside handler, per call | Direct outside handler, per sync |
| --- | ---: | ---: | ---: |
| Spike: `node:fs`, `node:net`, JSON reply | 1.192 s (1.172 to 1.218 s) | 33.6 ms (28.5 to 44.6 ms) | 446.4 ms (423.8 to 462.7 ms) |
| `node:net` only, input only when needed, JSON reply | **1.091 s** (1.023 to 1.104 s) | 31.4 ms (27.0 to 44.5 ms) | 420.7 ms (399.3 to 432.1 ms) |
| Same `node:net` entry with a binary reply | 1.146 s (1.013 to 1.173 s) | 33.0 ms (27.4 to 45.4 ms) | 448.4 ms (410.2 to 469.7 ms) |

Choose the JSON forwarder based on the `node:net` prototype. The guarded forwarder
also uses `node:fs` for path checks and spooling and `node:crypto` for the live launch
context digest. Keep the one-shot entry lazy. Frame JSON messages by length and encode
output chunks as base64 so arbitrary stdout and stderr bytes round-trip. The prototype
sent plain strings and did not verify a terminal frame. Do not copy its EOF-based
admission.

The JSON variant beat the original spike forwarder in all five packaged blocks. It
saved a median 101 ms in packaged sync and 40 ms outside the handler in the direct
fixture, using paired differences. Whole direct sync improved in three blocks. The
other two were within 2 ms. Binary framing alone did not improve the result. The later
runner was faster: on the same image and Node version, cold CLI import CPU time fell
38%, from 1,283 to 801 ms per sync. Vitest spent 25–33% less time transforming and
importing the same files. Neither run logged its CPU model. Compare forwarders
within a run, not across the two runners.

Fresh runtime opens are a second place to look for savings. The original warm
handlers took 207 ms per sync. In this run the selected arm spent 168 ms in handlers.
Legacy core and identity opens and journal opens together accounted for 47 ms
(43 to 50 ms). That is measured work, not a removable 47 ms. Keep fresh config,
identity, authorization, and stores. Measure any change to how they open before
crediting it with a saving. Do not cache the runtime or weaken freshness.

Budget about 30 ms per sync for the forwarder's added startup and check work before
the extra local round trip. The re-review's macOS probe added `node:fs`,
`node:crypto`, two `lstat` calls, and two SHA-256 digests to the prototype. That cost
about 2–2.5 ms per launch, or 26–33 ms across 13 launches. The design moves release
hashing and the agent's expected context digest to startup. The forwarder still
checks live paths and hashes its own invocation context. Keep the 30 ms allowance
until measured on Linux with Node 22. Measure the rest separately: 13 extra local
`READY` round trips, agent checks and worker handoffs, cleanup verification, base64
framing, full reply verification, and spooling when needed. The 30 ms estimate does
not include these costs or a network hop.

### Project the whole case on both CI runners

The skipped case makes **one** explicit sync request. It also sets up and seeds both
fixture stores, starts the hub and waits for status, checks the replicated home,
capture, receipt and cursor, stops and restarts the hub with the peer offline, checks
the persisted cursor and call log, and tears down the hub and fake server. The restart
does not run a second sync. Both prototype fixtures timed those steps but subtracted
their daemon readiness time. Add readiness back for a serial fixture setup. Neither
estimate includes changes to non-sync work, such as slower agent startup or teardown.

| CI runner, five blocks each | JSON prototype sync, median | Other case work, median, including readiness | Projected guarded case before unmeasured extras | Margin to 5 s before unmeasured extras |
| --- | ---: | ---: | ---: | ---: |
| Faster, [46211333088](https://github.com/guru-irl/spider/actions/runs/46211333088) | 1.091 s measured | 0.440 s | 1.56 s (1.47–1.60 s) | 3.44 s (at least 3.40 s across these blocks) |
| Slower, [46202476139](https://github.com/guru-irl/spider/actions/runs/46202476139) | 1.239 s projected | 0.641 s | 1.91 s (1.91–1.93 s) | 3.09 s (at least 3.07 s across these blocks) |

For each block, add the sync estimate, measured non-sync work, daemon readiness, and
the 30 ms allowance before taking medians. On the slower runner, scale the spike
forwarder's sync by the faster runner's JSON-to-spike ratio (`1.091 / 1.192`). Keep
the slower runner's own non-sync and readiness times. The independent component
estimate in the re-review gives 1.232 s instead of 1.239 s for the slower sync.
These are runner-specific estimates, not measurements of the guarded candidate.

D alone is expected to clear 5 s on the slower runner. If sync spends the full
per-block relative allowance of 1.19 × the reference, the slowest projected cases
are 1.78 s and 2.14 s, leaving 3.22 s and 2.86 s on the faster and slower runners,
respectively. This covers the guarded sync work within the allowance, not a change
to the measured non-sync work. Only the restored test under both CI mixes can prove
reliability. The relative sync gate is tighter: after the 30 ms allowance, the
remaining median sync budget is about 129 ms on the faster runner and 151 ms on the
slower one. If either gate fails, profile the failing blocks before changing the
design. First move any remaining repeated static setup to agent start where safe.
If starting the forwarder still dominates, measure a smaller peer entry under the
same enrolled Node before proposing more work.
Neither step may remove a validation or weaken the test.

A standalone Python, shell, or static executable would replace the enrolled Node
invocation or add a second process under it. Neither gives a comparison of a lighter
entry under the unchanged hub contract. Keep `node cli.mjs` as enrolled. Do not select
a native forwarder or change the hub protocol to pass the timing gate. The forwarder
and watchdog need no new native helper or addon.

## Admit exactly one invocation over a private socket

The agent listens at `<enrolled-root>/roam/w.sock`, distinct from the participant socket at `roam/s` (`packages/roam/src/relocate/local.ts:139-145`). The roaming directory belongs to the account and has mode `0700`. The socket has mode `0600`. Verify canonical paths, types, ownership, and permissions without following untrusted symlinks. `<enrolled-root>` and each of its ancestors must be a real directory, not a symlink, owned by the account or root and not writable by group or others. `makeDirectoryPrivate` (`packages/roam/src/journal.ts:21-38`) already rejects symlinked and non-directory components on its walk; add the owner and write-bit checks to that walk rather than writing a second one. Reject path substitution and overlong paths. There is no global socket, abstract name, TCP listener, or alternate root. The forwarder uses `lstat` to verify that it is connecting to the account's socket in that private directory. On Linux, connecting to a pathname stream socket requires search permission on the directories and write permission on the socket. The kernel admits only the owning UID or root. The unit runs as the same unprivileged user as `hc exec`. At startup, the agent uses `lstat` to verify the directory's owner, type, and exact mode before binding. Verify the socket the same way after setting its mode and before accepting requests. Repeat both checks before each request and compare the directory and socket device and inode with those recorded at startup. If any check fails or cannot run, do not admit the request. This does not authenticate a UID from the wire or distinguish `hc exec` from another process running as the same UID or as root. Those processes can connect and issue requests. The usual operation validators still apply.

The local socket protocol is internal to one peer release. It carries the original argv
and stdin bytes, including the distinction between absent and empty stdin, and a bounded
invocation context. One connection carries one request. The server verifies the exact
CLI entry, root, release, and supported command before it offers to run anything. Bind
the listener to the root's filesystem identity and the machine ID at startup. Reread the
local identity before admission. Do not serve from a replaced root or under an identity
from another enrollment. A socket client cannot ask the agent to execute a shell
command or route an invocation to another root. It cannot select an executable beyond
what the same UID can already select through the one-shot environment.

1. The forwarder sends a bounded offer. The agent checks the socket path as above and
   validates framing, route, release, and capacity. It responds `READY` or declines.
   `READY` reserves only a short-lived admission slot. It does not open a write
   transaction or start the command.
2. The forwarder sends `RUN` on the same connection only after a valid `READY`. It never
   falls back once it starts to send `RUN`, even if the write fails or it sees no
   acknowledgment. The agent accepts only a complete `RUN` for the offer on that
   connection. It rechecks release, root identity, and the admission switch before
   dispatch and admits the request at most once. If a recheck fails after `RUN`, the
   agent does not call the handler and the forwarder returns command loss. There is no
   post-`RUN` decline that permits fallback. EOF before `RUN` discards the offer. Keep
   the connection open through completion so EOF is cancellation, not request framing.
3. The agent calls the shared entry. It sends stdout and stderr bytes in length-delimited
   JSON frames and ends with an exit-status frame. The forwarder verifies the full reply
   before emitting any handler bytes, then copies the original bytes to their channels
   and returns the exit status. If the socket breaks mid-reply, the forwarder returns
   command loss without emitting partial handler output. Private frames and service
   diagnostics never reach `hc`.

Do not pass a new environment through the handlers or mutate the agent's process
state. Existing handlers and their children read `process.env`, `cwd`, and the umask
(`packages/roam/src/cli.ts:147,325,513`,
`packages/roam/src/relocate/local.ts:77-104,187-193`). The forwarder hashes a canonical,
sorted encoding of its live environment after the existing launch filters, canonical
working directory, umask, Node executable identity, and startup options. The agent
computes its expected digest once at startup. Before `READY`, check that the handler's
live inputs on the main thread still match that startup snapshot and that the offer's
digest equals the cached digest. Any mismatch or unverifiable startup hook selects
one-shot. The unit takes the same Pi, agent directory, `PATH`, and core settings as the
supervisor unit, but has its own verified `WorkingDirectory` and `UMask` matching the
one-shot launch. Use the same startup environment filters on both paths. Do not drop
variables from the comparison to make the gate pass unless both paths already remove
them before the handlers and their children can see them. Never log environment values
or the digest. Verify actual warm admissions under pinned `hc exec` and equivalent
workspace and transcript file modes. A profile that does not match stays one-shot.

## Keep runtime, authority, and work scoped to the request

Use the existing implementation for command parsing, authorization, store access, and
result formatting. Reopen current config, identity, journals, and stores on each
request. Preserve checks performed later inside the operation, including re-reads of
`enabled`. Close handles, release leases and locks, and clean up children on completion
or cancellation. `runV0Agent` already opens and closes a runtime for every request
(`packages/roam/src/relocate/runtime.ts:53-80,169-177`). Do not persist a runtime, peer
handle, writer, or operation lock between requests.

One-shot gets stale-owner cleanup when its PID exits. Keep the existing PID and start
identity on claims, and record each resource in the request that acquired it. Release
resources in `finally`. Before sending the reply or reopening admission, verify that
the agent owns no session ID lock, lease, or process-lock ticket in `<root>/herdr`,
`<root>/roam/v0-locks`, or `<root>/roam/intents`. Check the on-disk records against the
agent's identity, not just the request ledger. Drain request-owned children and clear
request entries from `activePeers`, `running`, and diagnostic snapshot cleanup state
instead of leaving cleanup for process exit. If cleanup cannot be verified or leaves a
record behind, stop admission and exit with failure without sending a completion. Do
the same on an uncaught exception or unhandled rejection. The unit reaps the agent and
its request children. A subsequent claimant can then use the existing stale-owner
checks. Never unlink another owner's claim to pass this check
(`packages/roam/src/relocate/transfer.ts:83-95`,
`packages/roam/src/relocate/local.ts:132-136`,
`packages/herdr/src/sessions/id-lock.ts:187-213`,
`packages/herdr/src/sessions/registry.ts:237-318`).

A successful socket check is not an authorization result for an operation. The existing
validators still check sender, target, request shape, and incoming worktree plan and
home as applicable (`packages/roam/src/relocate/remote.ts:77-97,139-183`). Keep the v0
forgotten-peer guard on resolve, exec, run, read, and write
(`packages/roam/src/relocate/runtime.ts:102-108`,
`packages/roam/src/relocate/remote.ts:204-213`). The hub still checks enrolled identity
and brackets each launch with core and route checks
(`packages/roam/src/transport.ts:119-218,248-254`). A warm reply never overrides a
failed outer check.

Keep the existing request, chunk, manifest, and reply limits. Bound the offer before
allocation: at most 64 KiB of invocation context, 1 MiB per legacy JSON argument, and
4 MiB of stdin. A custom legacy input limit above that capacity selects one-shot. It
does not gain a smaller public limit.

Share the one-shot input classifier. Only ordinary `roam agent --v0` and legacy
`roam artifact receive` `page` and `chunk` need stdin on the warm routes
(`packages/roam/src/cli.ts:126-138,190-197,512-537`). Hosting, legacy agent operations,
and other artifact actions send an absent-input tag and never read or wait on fd 0.
Classify the full argv and, for legacy input, apply the same parse, box-role, and
limit checks before reading. If classification is uncertain, go one-shot without
reading. Leave TTY rejection to the original path before reading. Distinguish an empty
non-TTY stream from absent input. If warm admission fails after a read, give one-shot
the bytes and original input state in the same invocation. If the read hit the warm
cap, replay only the consumed prefix to the one-shot input reader followed by the
unread tail, under its original limit. Never truncate input into a valid request.

The synchronous `io.out` and `io.err` callbacks never wait for the socket. Buffer each
channel in bounded memory and spill larger replies to request-private mode-`0600`
files opened without following symlinks. Unlink the spool files once open so a crash
does not leave output behind. The forwarder uses the same buffering rule while it
validates the reply. Do not add a smaller aggregate reply limit: `replyBytes` can be
configured above its default (`packages/roam/src/config.ts:34-59`). Send output in
frames of at most 64 KiB. Let Herdr enforce its existing limits and return
`reply-too-large`. A spool I/O failure is command loss, not an overflow reply or a
reason to replay.

Keep one admitted command and at most one offer, with no waiting queue. Allow at most
50 ms for local admission after the forwarder has read any required input. The limit
covers connection setup through `READY`, not command execution. A remote timeout or
abort still takes precedence.

The hub's deadline, cancellation, byte limits, and after-call checks still apply. The
peer does not receive a new deadline field. Herdr already gives the remote command
`--timeout` and the hub independently bounds the call
(`packages/herdr/src/client/argv-client.ts:36-54`,
`packages/herdr/src/client/cli-transport.ts:13-45`). The forwarder stays attached for
the lifetime of the command. Forwarder termination, socket loss, or a broken output pipe
must cancel the accepted command rather than let it run as a background job. Use a
request-local abort and the same child ownership boundaries as one-shot. A
`node:worker_threads` worker owns the listener, connections, framing, and watchdog.
Keep socket and spool I/O on the worker asynchronous. The handler runs on the main
thread. The worker sees premature EOF or socket loss even while the handler blocks
the main event loop. On loss, the worker signals the request's abort and starts a
1 s timer on its own event loop. Disarm it only after the handler has stopped and
cleanup is verified. Otherwise the worker calls
`process.kill(process.pid, "SIGKILL")`. The systemd unit's `KillMode=control-group`
reaps remaining request children. Allow up to 2 s to prove reap before readmitting work,
following the termination budget in `packages/herdr/src/client/cli-transport.ts:24-35`. Worker diagnostics must write straight to a file descriptor with `fs.writeSync`, never `console`: worker console output goes through the main thread, which is blocked in exactly the case the watchdog exists for.
Keep warm admission closed if reap is unproven. Never kill a Pi session owned by Herdr
as part of this cleanup. Prove cancellation and timeout behavior through real `hc`,
including a blocked handler event loop. Do not assume that killing the hub's local `hc`
always kills the remote child immediately.

## Start, drain, and stop the agent independently

Install a sibling systemd user unit on a managed Linux peer. Reuse the peer's existing
Node and release installation. Follow `packages/roam/src/systemd.ts:17-44` and
`packages/roam/src/relocate/service-install.ts:82-98`. Do not change the existing
supervisor unit's work, start order, or dependencies. The agent has its own cgroup,
no elevated privileges, and the verified one-shot umask. Bind inside the mode-`0700`
directory and apply mode `0600` explicitly before reporting readiness or serving any
offer. Keep inherited file and process limits. Use `Restart=on-failure`, `RestartSec=10s`, and
`StartLimitIntervalSec=0`, like the supervisor. After 1,000 handled requests, close
admission, finish the active reply, and exit with a logged recycle status that causes
restart. Clean up a stale socket only after proving the old listener is gone and the
socket belongs to this root and account. `spider roam doctor` reports service state,
loaded digest, opt-in state, and bounded admission or recycle reasons.

The peer operator creates the regular, owner-only mode-`0600` opt-in file
`<enrolled-root>/roam/warm-agent.enabled` as part of an approved rollout. Provisioning
never creates or reinstates that file. Missing or unsafe means one-shot. When the
operator removes it, new warm admissions stop. Drain already dispatched work within
its deadline before stopping the unit. Do not use the switch to interrupt or retry a
mutation. The switch does not change roaming `enabled` or any session intent.

Use the installed tarball digest and the verified packaged entry manifest as release
identity. Give each packaged CLI build an ID embedded in the executing `cli.mjs` and
bind that ID to the entry digest in the manifest. Provisioning verifies the tarball and
publishes the installed release under its digest without modifying a published release
in place. At startup, the agent verifies the manifest and hashes the CLI entry and
agent code against it before serving. It pins the release and entry identities.

The forwarder sends its embedded build ID, its executing entry's canonical path and
observed file identity, and the digest from the enclosing release path. It does not
rehash `cli.mjs` on every launch. The agent compares these values with the verified
startup values and checks the live release and entry metadata, including device,
inode, change time, owner, and mode. Recheck the pins at admission and after `RUN`.
Do not use `roam/active-release.json`: `switchover` writes that record for the Pi
extension, not for the CLI the hub calls
(`packages/roam/src/provision-remote-script.ts:768-789,915-947`). A mutable, missing,
replaced, or unverifiable install cannot serve warm commands. This check is not a
security boundary against the owning UID or root.

The new remote provisioning code installs or re-points the unit to the exact verified
release in the release-finish step, before returning the enrolled `cli` path. Reconcile
this step on provisioning retry as well. If the optional unit cannot start, retain
one-shot service and report the failure through doctor. Before changing the unit's
release, close admission, drain or cancel active work within its deadline, and reap
before starting the replacement. Do not take a session or request lock to drain. If a
hub using old provisioning rolls back, it cannot stop a unit it does not know about.
An old CLI still runs one-shot. A warm CLI from a different release gets a pre-`RUN`
decline or discovers the service unavailable. The leftover agent checks its directory while
idle too. It exits cleanly and stays stopped if its release disappears. An agent never serves another digest or
adopts another release's identity from a marker.

### Stop still belongs to the box supervisor

The v0 supervisor reads home and stops the local owner on its own passes when the home
is absent, away, or no longer running
(`packages/roam/src/relocate/supervisor.ts:32-59,81-105`). It never goes through the
warm socket. The agent does not cache home or owner evidence, own the supervisor lock,
or hold a session lock while it waits on the socket, sends its response, or drains. A
command keeps only the transaction and lock scopes that it has in the one-shot path.
Release them before writing the result to the socket. A failed, saturated, or disabled
agent cannot hold up the supervisor's scheduling. Admission, draining, and reply
delivery never run on the supervisor's event loop. Stress tests must also show that an
interrupted command releases its locks and that an independently enforced Stop still
wins the existing ownership races. Inject a leaked ID-lock claim with the agent's PID
and start identity. Require the agent to recycle without admitting another request,
the existing stale-owner check to reclaim the claim, and the supervisor to confirm Stop
without operator action. Stop itself never stops the agent or changes its eligibility
to serve other sessions.

## Handle a lost reply without running the request again

Fallback is an execution choice for the **same invocation** before any `RUN` byte
is sent. If the agent is absent, unavailable, incompatible, declines the offer, or
misses the admission deadline, run the existing one-shot CLI in the forwarder process.
Reject an unsafe socket before sending any bytes to it. One-shot still performs its
full validation and uses the original Herdr budget. Do not start it after cancellation.

Once the forwarder starts to send `RUN`, only a complete verified reply is an answer.
Nothing permits one-shot fallback, including a failed write, a rejected dispatch, or
loss before a journal update. The forwarder does not inspect journals or emit private
classifications. If diagnostics are useful, the agent can record a bounded phase and a
validated operation ID in its own service log. The hub's next normal attempt uses its
existing checkpoints, journals, and receipts to reconcile or resume. A missing row is
not evidence that a command did not run, and a prior action's row does not answer the
current action. Preserve exact owner, home, and launch checks for uncertain `stop` or
`start` (`packages/roam/src/relocate/adapters.ts:129-145,150-164`). Do not add a journal
ID, receipt, retry, or backoff.

| Event | What the hub receives |
| --- | --- |
| Pre-`RUN` warm path skipped or unavailable | Exactly the result of the one-shot path. The local warm refusal is not a peer health result. |
| Invalid request, application refusal, pending result, or command error with a complete reply | The original bytes and exit status. In particular, a valid refusal is not a disconnected route. |
| Recheck fails, socket breaks, framing fails, or the agent dies after `RUN` | If the forwarder can exit, return `Roaming command failed.\n` on stderr and exit 1, like a one-shot crash. Do not emit a fabricated Herdr `error.kind`. If Herdr loses the execution or times out, preserve that result instead. |
| Actual Herdr loss, timeout, abort, core or enrollment change, or reply limit failure | The existing transport class. No local recovery can make the hub accept a reply from an invalidated route or extend its deadline. |

Raw CLI exit and actual transport loss are different today. The caller uses raw mode
(`packages/herdr/src/client/bytes.ts:6-17`).
`packages/herdr/src/client/cli-transport.ts:37-69` distinguishes `reply-too-large`,
deadline errors, and nonzero command exit. `packages/roam/src/peer-errors.ts:63-97` and
`packages/roam/src/sync.ts:386-408,440-451` map those errors to the existing failure,
pending reconciliation, and backoff classes. Exit 1 from command loss becomes
`Peer command failed (exit 1)`. Sync counts it as a connectivity failure and schedules
30 s backoff after the first failure, then 60 s and 120 s. That is the same result as a
one-shot crash, not proof that the route is disconnected. Uncertain Herdr loss is not
converted into an answered refusal.

## Evidence required before rollout

Log the CPU model and `node --version` for the hub and box in every measurement.
On Linux CI, include the `lscpu` model in `SYNC_RUNNER` with both Node versions.

1. **Packaged sync on CI.** Run at least five rotated three-arm blocks in the same job:
   one-shot cold, the frozen `ff3576d8e` `sync-spike-forward-net.mjs` JSON entry with
   its prototype daemon, and the guarded candidate. Keep the hub build, worker mix,
   fake `hc`, and data fixed. Run the enrolled peer CLI in each arm, without a
   fake-`hc` redirect. Keep all 13 operations, 109 calls, successful hosting, the
   702-byte chunk, and the home, cursor, journal, receipt, and restart checks.

   Keep the hub on CI Node. For the box, verify the SHA-256 of the official
   `node-v22.23.4-linux-x64` tarball against the published checksum before extracting
   it. Use that binary for `SPIDER_TEST_HC_NODE`
   (`packages/roam/src/__tests__/hub-entry.test.ts:485`), the enrolled `peer.node`
   (`packages/roam/src/transport.ts:62`), and both warm daemons. Both fake-`hc`
   matchers must accept the enrolled Node path and its Pi override. Give the box a
   separate packaged dependency tree installed under Node 22, with a working
   `better-sqlite3` for that ABI. Do not share the hub's Node 26 addon. Verify that
   the actual peer CLI and both daemons use the pinned binary and can open the box
   database before taking timing samples. The cold peer uses that binary as well.

   The guarded sync median must be at most **1.146 ×** the reference median. In every block the guarded sync must be faster than that block's cold sync, and at most one block may exceed **1.19 ×** that block's reference. A cap on every block would be stricter than it looks: in run 46211333088 the paired spike-to-JSON ratios spread about ±0.06 around the median, so an every-block 1.19 × cap would hold the median to about 1.10–1.12 × and fail good candidates. Require 13 of 13 warm hits and no lost replies in every warm sample. In particular, the guarded arm must report zero post-`RUN` losses. Report absolute medians and ranges for sync, whole case, paired savings, and components. Keep 1.30 s as a reported target, not a pass line. Report daemon readiness separately without subtracting any startup that overlaps the sync. Keep failed or mismatched blocks visible as gate failures, not timing samples.
2. **Restore the skipped test.** Run `hub-entry.test.ts:629-671` at its unchanged 5 s limit. Keep the disabled box, the offline restart, and all fixture assertions. Start the warm agent inside the case's timed body, so the 5 s limit covers its startup, and assert 13 of 13 warm hits in the case itself. Today's one-shot code already passes the unchanged case, so without both the test shows no regression but can't show the fix. Report each repetition's case time. Require the restored case to pass in every `test-files.yml` repetition (`repeat=5`, with the regular four-file, three-worker mix) and in `ci.yml` with `force_full=true` under its normal shard mix. No timeout increases, retries, or skips. Check one-shot fallback separately so it cannot hide a missed warm admission. The margin holds at the observed tail: on the one-shot path, five main full-shard runs took 2.57–3.25 s for this case, and the failure in run 46134221839 took 5.04 s with three workers on a selected shard, about 1.55–1.96 × typical. That factor applied to the projected guarded case (1.56–1.91 s) gives about 2.4–3.7 s, under 5 s.
3. **Prove the boundaries.** Compare packed warm and cold argv, stdin, stdout, stderr,
   status, and durable state for legacy and v0. Exercise old hub/new peer, new hub/old
   peer, and mixed peers. Change config, identity, revocation, release, and core while
   the agent is live. Verify permissions, foreign UID rejection, wrong roots,
   replacement sockets, malformed frames, and saturation. Test output against a caller
   limit smaller than the peer's and require the same `reply-too-large` result. Cut the
   socket before `READY`, while sending `RUN`, after acceptance, during a write, after
   commit, and during reply. Check when one-shot ran, that no accepted command ran
   twice, that the next request resumes from durable evidence, and that canceled
   commands and children are gone. Inject agent crash, leaked claims, restart, upgrade, rollback, and
   switch removal while the supervisor enforces Stop. Count post-`RUN` losses and
   require zero outside injected faults. Compare with real `hc` on the pinned version.
   Block the handler's main thread and drop the connection. Require the worker to
   enforce the 1 s grace, and verify that systemd reaps children before readmission.
   Run hosting and a legacy agent operation without `--stdin`. They must finish
   without waiting for fd 0. Check an input-bearing request, empty stdin, TTY
   refusal, and the original size limits. Verify that the launch gate remains intact.
4. **Time packed relocation on CI.** Use the move measurement below. Report outward and
   return separately. Do not claim a move speedup unless the actual command timings show
   one. Preserve all existing owner, transcript, workspace, and Stop assertions.
5. **Measure on a real box in the next live run.** Pair one-shot and warm sync on the
   same box, using the same enrolled peer, fixture, and route. Record `node --version`
   from both the hub and the enrolled box executable, and report absolute command wall
   times, network route, warm hits or fallbacks, and phase breakdown. Require the warm
   sync median to beat the one-shot median on that box. Capture paired relocation
   timings where the run permits. Keep these results separate from fake-`hc` CI. Do not
   change a live unit or enrollment outside the approved run.

### Attribute move time to the phase that spends it

Start the monotonic wall timer immediately before invoking packed `roam relocate` and
stop it when the invocation returns, before saving evidence or starting follow-up
assertions (`packages/herdr/e2e/fixtures/roam-relocate.ts:204-217`). Keep the outward
and return story separate from later Stop and Start controls
(`packages/herdr/e2e/scenarios/roam-relocate.test.ts:15-64`). Use at least five
alternating pairs on the same packed CI story, with fresh fixtures and the same pins,
artifacts, worker load, and supervisor and sync intervals. Land an opt-in phase span
hook in its own PR before D. The hook is off by default and writes to a separate local
trace file, never to command output. Compare the packed base at main with Stop and the
hook against the packed candidate with D on the same base. Enable the same hook in
both arms. Run the candidate with the switch off as a control if one-shot performance
changes. Record both commits and package digests. Do not change the hub protocol to
attach trace IDs.

In the warm arm, `packages/herdr/e2e/fixtures/roam-relocate.ts` starts the packaged
agent for the remote box with `spawnOwned`, next to its existing owned supervisor. Use
the enrolled release and verified context of the box's real `hc exec`. Create the switch
in the fixture root, wait for the agent to be ready, and reap it through the fixture
ledger. Require warm hits on the remote destination during the outward move and on the
remote source during the return. Report local in-process calls separately. They do not
count as warm hits.

| Phase | Measure and distinguish |
| --- | --- |
| Preflight and mark moving | Source discovery, checks, home compare-and-swap, publication, exact readback, and checkpoint. Split out the publication's row sync. |
| Pi stop | From the source stop request to confirmed exit and a free ID lock. Separate signaling and wait from ordinary-source capture, which can run inside `stopSource`. Record whether a supervisor pass had already stopped the owner. |
| Capture | Time transcript snapshot, workspace capture or bundle, and capture journal write. Separate local and remote capture from subsequent artifact reads. |
| Transfer | Time source pulls and destination pushes for transcript and workspace separately. Record bytes, pages, missing chunks, reads, and retries. Source file reads are not agent calls (`packages/roam/src/artifacts.ts:596-638`). Track artifact work nested in row sync there, not a second time here. |
| Install and commit | Time workspace and transcript installation, placement and checkpoint writes, and the commit-home compare-and-swap. Separate final row sync and exact home readback. |
| Pi start and confirm | Time launch submission, wait for the live terminal and ID-lock owner, and exact confirmation. Note whether the supervisor or the command performed the launch. Separate readiness waits and repeat confirms. |
| Supervisor passes | Record each peer pass's start, end, observed home state, and stop or launch result. Separate wait for the next pass from work done during it. A pass that overlaps the move is not automatically time the move spent waiting. |
| Row sync waits | Time each move-triggered sync individually, including moving-home publication, the final source sync, the sync after destination authorization, and committed-home publication when those calls occur. Record background passes separately and note if the move waited for work already running. |

The normal move checkpoints are in `packages/roam/src/relocate/relocate.ts:275-317`. The
nested sync, stop, capture, and transfer boundaries are in
`packages/roam/src/relocate/adapters.ts:109-145,150-189`. Capture phase spans at those
boundaries and handler spans on the peer in diagnostic CI. Log phase, operation kind,
relative duration, correlation ID, counts, and bytes, not argv, request bodies, or
session content. Use existing move and operation IDs where available, and fixture-local
correlation for requests without IDs. Compute exclusive wall time from the hub-clock
spans by subtracting the union of their nested waits, and report unassigned wall time.
Report peer handler and supervisor durations as separate evidence. Never subtract
timestamps on different machine clocks or add overlapping spans to the move total.

Publish the before and after phase table with the packed command wall time, per-phase
spread, `hc` counts by operation, and source and destination warm hit counts. Keep
individual traces so the next optimization can be chosen from the longest measured wait.
The roughly 42 s R20-7 window in
[CI run 46193895334](https://github.com/guru-irl/spider/actions/runs/46193895334) is an
archive proxy that includes background sync. It is not the command baseline. The later
74 s window includes the subsequent Stop and Start and does not measure a move.
