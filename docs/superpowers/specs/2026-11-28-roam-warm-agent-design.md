# Warm roam agent on peers

Keep one roam agent running on each supported peer. The existing peer CLI forwards one
invocation to that agent and returns the command's stdout, stderr, and exit status
unchanged. The agent keeps code loaded, not an open roam runtime. The hub still calls
`hc exec` for each operation and makes every decision between calls.

This is option D. It does not batch operations, stream through Herdr, cache hub peer
resolutions, change reconnect timing (tracked separately), or change the launch gate in
#411. Source line references are at `origin/main` as of worktree creation
(`4e3912b2e8ca39e88658cea4600477f5fb46ded1`).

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
supervised unit. macOS peers and unmanaged installations stay one-shot. A future
macOS agent needs its own credential check, such as `getpeereid` or `LOCAL_PEERCRED`.
The v0 hub's local requests remain in-process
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

Choose the `node:net`-only JSON forwarder. Keep the one-shot entry lazy. Frame JSON
messages by length. Encode output chunks as base64 within the frames so arbitrary
stdout and stderr bytes round-trip without text conversion. The prototype sent plain
strings and did not verify a terminal frame. Measure the lossless framing in the
protected entry and do not copy the prototype's EOF-based admission.
The JSON variant beat the original spike forwarder in all five blocks. It saved a
median 101 ms in packaged sync and 40 ms outside the handler in the direct fixture,
using paired differences. Binary framing alone did not improve the result. The gap
between this run and the historical spike is not a forwarder saving: this run's cold
control was also faster, and its first cold-entry timer fired at about 15 ms per call
rather than 22 ms.

Fresh runtime opens are a second place to look for savings. The original warm
handlers took 207 ms per sync. In this run the selected arm spent 168 ms in handlers.
Legacy core and identity opens and journal opens together accounted for 47 ms
(43 to 50 ms). That is measured work, not a removable 47 ms. Keep fresh config,
identity, authorization, and stores. Measure any change to how they open before
crediting it with a saving. Do not cache the runtime or weaken freshness.

Set the protected packaged gate to a median of at most **1.25 s**, with every warm
sample below **1.30 s**. The chosen prototype leaves about 159 ms to the median gate
and at least 196 ms to the per-sample ceiling. It did not pay for the full admission,
release, cleanup, and reply verification checks, or measure a network hop. Rerun the
packaged gate with those checks before rolling out D. If it misses, stop and report
the timings rather than dropping a check.

A standalone Python, shell, or static executable would replace the enrolled Node
invocation or add a second process under it. Neither gives a comparison of a lighter
entry under the unchanged hub contract. Keep `node cli.mjs` as enrolled. Do not select
a native forwarder or change the hub protocol to pass the timing gate.

## Admit exactly one invocation over a private socket

The agent listens at `<enrolled-root>/roam/w.sock`, distinct from the participant
socket at `roam/s` (`packages/roam/src/relocate/local.ts:139-145`). The roaming
directory belongs to the account and has mode `0700`. The socket has mode `0600`.
Verify canonical paths, types, ownership, and permissions without following untrusted
symlinks. Reject path substitution and overlong paths. There is no global socket,
abstract name, TCP listener, or alternate root. The forwarder uses `lstat` to verify
that it is connecting to the account's socket in that private directory. No other
unprivileged UID can bind there. The agent checks the caller UID once per connection
with Linux `SO_PEERCRED`, before reading the offer. Never trust a UID in a message.
The unit runs as the same unprivileged user as `hc exec`. If any required check is
unavailable, warm admission is unavailable.

The local socket protocol is internal to one peer release. It carries the original argv
and stdin bytes, including the distinction between absent and empty stdin, and a bounded
invocation context. One connection carries one request. The server verifies the exact
CLI entry, root, release, and supported command before it offers to run anything. Bind
the listener to the root's filesystem identity and the machine ID at startup. Reread the
local identity before admission. Do not serve from a replaced root or under an identity
from another enrollment. A socket client cannot ask the agent to execute a shell
command or route an invocation to another root. It cannot select an executable beyond
what the same UID can already select through the one-shot environment.

1. The forwarder sends a bounded offer. The agent validates the socket caller, framing,
   route, release, and capacity. It responds `READY` or declines. `READY` reserves only
   a short-lived admission slot. It does not open a write transaction or start the
   command.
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
`packages/roam/src/relocate/local.ts:77-104,187-193`). The offer carries a digest of a
canonical, sorted encoding of the effective environment after the existing launch
filters. Include the canonical working directory, umask, Node executable identity, and
startup options in the comparison. The agent compares those inputs against its own live
process inputs before `READY`. Any mismatch or unverifiable startup hook selects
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
request-local abort and the same child ownership boundaries as one-shot. A watchdog
independent of the handler event loop observes the active connection. On loss, request
cancellation immediately. If work has not stopped after 1 s, use `SIGKILL` for the agent
and remaining request children. Allow up to 2 s to prove reap before readmitting work,
following the termination budget in `packages/herdr/src/client/cli-transport.ts:24-35`.
Keep warm admission closed if reap is unproven. The user unit uses
`KillMode=control-group`. Never kill a Pi session owned by Herdr as part of this cleanup. Prove the cancel and timeout behavior through real `hc`, including a blocked
event loop. Do not assume that killing the hub's local `hc` always kills the remote
child immediately.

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

Use the immutable installed tarball digest and a verified packaged entry manifest as
release identity. The forwarder derives its digest from its own executing `cli.mjs`
under the verified install directory. The agent records the digest of the code it
loaded at startup and requires exact equality with the forwarder's digest. Pin the
agent's release directory identity and recheck it at admission, including after
`RUN`. Do not use `roam/active-release.json`: `switchover` writes that record for the
Pi extension, not for the CLI the hub calls
(`packages/roam/src/provision-remote-script.ts:768-789,915-947`). A mutable,
missing, replaced, or unverifiable install cannot serve warm commands.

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

1. **Packaged sync on CI.** Run at least five alternating cold/warm pairs on the same
   runner, using the same build, worker mix, fake `hc`, data, and existing hub entry.
   Cold selects the one-shot path. Warm uses the packaged forwarder and real agent, not
   a fake-`hc` redirect around the CLI. Keep the 13 operations, 109 calls including
   successful hosting, 702-byte chunk, and home, cursor, journal, receipt, and restart
   checks. Report medians and ranges for sync, paired savings, whole case, and the
   component times. Report daemon readiness separately and do not subtract overlapped
   startup from the measured sync window. Require a median at or below 1.25 s and
   every warm sample below 1.30 s. Require 13 of 13 warm
   hits and zero post-`RUN` losses per warm sample. Keep failed or mismatched runs
   visible as gate failures, not timing samples.
2. **Restore the skipped test.** Re-enable
   `packages/roam/src/__tests__/hub-entry.test.ts:629-671` at its unchanged 5 s limit.
   Keep the fixture semantics and assertions, including the disabled box and restart.
   Require every candidate invocation to pass. Check one-shot fallback separately; a
   warm benchmark full of silent fallbacks does not pass.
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
   Run hosting and a legacy agent operation without `--stdin`. They must finish
   without waiting for fd 0. Check an input-bearing request, empty stdin, TTY
   refusal, and the original size limits. Verify that the launch gate remains intact.
4. **Time packed relocation on CI.** Use the move measurement below. Report outward and
   return separately. Do not claim a move speedup unless the actual command timings show
   one. Preserve all existing owner, transcript, workspace, and Stop assertions.
5. **Measure on a real box in the next live run.** With the same enrolled peer, fixture,
   and route, capture one-shot and warm sync and relocation where the run permits.
   Report the actual command wall times, network route, warm hit or fallback, and phase
   breakdown. Keep this separate from fake-`hc` CI. Do not change a live unit or
   enrollment outside the approved run.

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
