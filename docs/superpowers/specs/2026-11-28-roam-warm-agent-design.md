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
ms on identity reads and other hub work. Another 611 ms covered fake `hc`, the
forwarder, socket I/O, and process teardown combined. The spike did not isolate those
costs. The 22 ms median before the cold entry's first timer is evidence of a Node
startup floor on this runner, not a pure startup sample or a savings estimate.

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
invoking old peers as before. Linux peers with the packaged helper and a supervised unit
can use the warm path. Other platforms, unmanaged installations, and installations
without a compatible helper keep one-shot behavior. The v0 hub's local requests remain
in-process (`packages/roam/src/relocate/adapters.ts:23-35`).

## Use a native socket helper inside the Node entry

| Forwarder | Startup and deployment |
| --- | --- |
| Minimal Node with built-in modules | Node is already installed on the boxes. This is close to the spike, which already imported only `node:fs` and `node:net` in the forwarder. A binary frame would remove the JSON conversion of stdout and stderr but keep Node and JavaScript socket setup. Node's public socket API does not expose Unix peer credentials, so this still needs native support. |
| Node entry with a small Node-API socket helper | Keeps the Node startup floor. The native helper handles socket validation, credentials, framing, and raw reads and writes in the same process, without loading the CLI bundle, `node:net`, or a second executable. Ship the helper in the tarball for managed Linux architectures. The box needs no compiler, new runtime, or replacement for its enrolled Node. |
| Standalone static helper | Avoids Node startup only if `hc` starts it instead of the enrolled Node. The hub does not do that today. Starting it from Node pays both launches. Replacing the enrolled Node with a command shim would also affect provisioning, which uses that executable as Node (`packages/roam/src/transport.ts:302-345`, `packages/roam/src/provision-remote-script.ts:775-782`). Do not change that contract. |

Choose the in-process Node-API helper. Keep the JavaScript entry to exact command
selection, the helper call, and a lazy import on the one-shot path. Use the same native
socket code on the agent end to check credentials and watch for cancellation. Build and
verify the native artifacts with the peer release, not on the destination at first use.
Check the service entry and helper in the tarball layout and release verification
alongside the current CLI and supervisor entries
(`packages/roam/src/provision-remote-script.ts:775-789`). A missing or incompatible
artifact selects one-shot before it sends any request.

The packaged sync gate is a **median of at most 1.20 s**, with no warm timing sample at
or above 1.30 s. The median has 100 ms of margin against the original target. Relative
to the spike median, this needs a net saving of about 153 ms, or 12 ms per invocation,
after paying for credentials, admission, and release checks. If the rest of the measured
work stays flat, the combined 611 ms bucket needs to shrink to about 460 ms. These are
budgets, not measured savings. Isolate Node entry, helper load, socket round trip, fake
`hc`, and process exit time on the same runner before assuming the helper can meet the
budget. The packaged gate is decisive. If the helper misses it, do not ship D on the
strength of the spike or change the hub to make the benchmark pass. If any safety gate
needs a change to the hub protocol or a weaker check, stop and report the conflict.

## Admit exactly one invocation over a private socket

The agent listens on a short Unix socket name under `<enrolled-root>/roam/`. The parent
directory is owned by the account and has mode `0700`. The socket has mode `0600`; the
listener creates it with a restrictive umask. Both ends verify canonical paths, types,
ownership, and permissions without following untrusted symlinks. Reject path
substitution and overlong paths. There is no global socket, abstract name, TCP listener,
or alternate root. Both ends check the other endpoint's effective UID using the kernel's
`SO_PEERCRED`, not an asserted UID in a message. The unit runs as the same unprivileged
user as `hc exec`.

The local socket protocol is internal to one peer release. It carries the original argv
and stdin bytes, including the distinction between absent and empty stdin, and a bounded
invocation context. One connection carries one request. The server verifies the exact
CLI entry, root, release, and supported command before it offers to run anything. Bind
the listener to the root's filesystem identity and the machine ID at startup. Reread the
local identity before admission. Do not serve from a replaced root or under an identity
from another enrollment. A socket client cannot select an executable, use a shell, or
route an invocation to another root.

1. The forwarder sends a bounded offer. The agent validates the socket caller, framing,
   route, release, and capacity. It responds `READY` or declines. `READY` reserves only
   a short-lived admission slot. It does not open a write transaction or start the
   command.
2. The forwarder sends `RUN` on the same connection only after a valid `READY`. It never
   falls back once it starts to send `RUN`, even if the write fails or it sees no
   acknowledgment. The agent accepts only a complete `RUN` for the offer on that
   connection, rechecks the release and local admission switch, and admits it at most
   once. EOF before `RUN` discards the offer. Keep the connection open through
   completion so EOF is cancellation, not request framing.
3. The agent calls the shared entry. It sends stdout and stderr in length-delimited byte
   frames with a terminal exit-status frame. The forwarder copies only the original
   bytes to the named channel. It exits with the returned status only after it verifies
   the terminal frame and the complete preceding frames. If the socket breaks
   mid-output, the forwarder fails the command rather than returning success with a
   partial reply. Private frames and service diagnostics never reach `hc`.

Forward only invocation context that the handlers use. Use request-scoped inputs for the
exact root, working directory, Pi executable and agent directory, pinned Herdr
selection, and inherited environment of child commands. Apply the same existing
environment filters. Do not edit the server's `process.env`, change its working
directory, or borrow the unit's defaults when they differ from the remote command. If
the entry cannot reproduce a process-level input, such as launch flags or startup hooks,
keep that invocation one-shot before `RUN`. Keep the context in memory and out of logs.
Tests must compare the production `hc exec` environment, not infer equivalence from the
fake transport. The existing local launch context is assembled in
`packages/roam/src/relocate/local.ts:77-104,187-193`.

## Keep runtime, authority, and work scoped to the request

Use the existing implementation for command parsing, authorization, store access, and
result formatting. Reopen current config, identity, journals, and stores on each
request. Preserve checks performed later inside the operation, including re-reads of
`enabled`. Close handles, release leases and locks, and clean up children on completion
or cancellation. `runV0Agent` already opens and closes a runtime for every request
(`packages/roam/src/relocate/runtime.ts:53-80,169-177`). Do not persist a runtime, peer
handle, writer, or operation lock between requests.

A successful socket check is not an authorization result for an operation. The existing
validators still check sender, target, request shape, and incoming worktree plan and
home as applicable (`packages/roam/src/relocate/remote.ts:77-97,139-183`). Keep the v0
forgotten-peer guard on resolve, exec, run, read, and write
(`packages/roam/src/relocate/runtime.ts:102-108`,
`packages/roam/src/relocate/remote.ts:204-213`). The hub still checks enrolled identity
and brackets each launch with core and route checks
(`packages/roam/src/transport.ts:119-218,248-254`). A warm reply never overrides a
failed outer check.

Keep the original request, chunk, manifest, and reply limits, including the 4 MiB v0
input cap and the legacy argv and stdin limits
(`packages/roam/src/cli.ts:126-138,190-197,479-537`). Bound argv, invocation context,
and input before allocation. The local protocol allows up to 64 KiB of invocation
context, 1 MiB per legacy JSON argument, and 4 MiB of stdin. A custom legacy input limit
above that capacity selects one-shot before `RUN`; it does not gain a smaller public
limit. A malformed request within the supported envelope reaches the original error
path. Never truncate an input into a valid request. If the forwarder reads stdin before
falling back, give the shared one-shot entry the original bytes and input state, with no
second read of consumed bytes.

Use output frames of at most 64 KiB and backpressure, not a local aggregate reply limit
that could be smaller than the hub's. Let the existing Herdr caller enforce its exact
stdout and stderr limits. Keep one admitted command and at most one offer, with no
waiting queue. Allow at most 50 ms for local admission after the forwarder has read the
input. The limit covers connection setup through `READY`, not command execution. A
remote timeout or abort still takes precedence.

The hub's deadline, cancellation, byte limits, and after-call checks still apply. The
peer does not receive a new deadline field. Herdr already gives the remote command
`--timeout` and the hub independently bounds the call
(`packages/herdr/src/client/argv-client.ts:36-54`,
`packages/herdr/src/client/cli-transport.ts:13-45`). The forwarder stays attached for
the lifetime of the command. Forwarder termination, socket loss, or a broken output pipe
must cancel the accepted command rather than let it run as a background job. Use a
request-local abort and the same child ownership boundaries as one-shot. An independent
native watchdog observes the active connection even if the Node event loop is blocked.
If the handler cannot stop within the existing termination grace, terminate the
single-flight agent and let its user unit reap the request's children before restart
(`KillMode=control-group`). Never kill a Pi session owned by Herdr as part of this
cleanup. Prove the cancel and timeout behavior through real `hc`, including a blocked
event loop. Do not assume that killing the hub's local `hc` always kills the remote
child immediately.

## Start, drain, and stop the agent independently

Install a sibling systemd user unit on a managed Linux peer. Reuse the peer's existing
Node and release installation; follow the user service pattern in
`packages/roam/src/systemd.ts:17-44` and
`packages/roam/src/relocate/service-install.ts:82-98`. Do not modify the existing
supervisor unit's work, start order, or dependencies. The agent unit has a separate
process and cgroup, no elevated privileges, and a restrictive umask. Keep inherited file
and process limits. Do not raise them to accommodate concurrent work. Limit warm
execution to one request with bounded buffers and no waiting queue. Restart on failure
after one second, at most five starts per minute. A crash loop leaves new invocations on
one-shot until the unit is repaired. Clean up a stale socket only after proving the old
listener is gone and the socket belongs to this root and account.

Use an owner-only peer-local opt-in switch at `<enrolled-root>/roam/warm-agent.enabled`.
Its absence, invalid ownership, or unsafe mode means one-shot. Removing the switch stops
new warm admissions without changing roaming `enabled` or any session intent. Drain
accepted work within its existing deadline before stopping the unit. Do not treat the
switch as a way to interrupt or retry a mutation that has already started. A box can be
disabled for v0 replication while the agent is present. The same handlers, not the unit
or switch, decide which commands the disabled box can run.

Use the immutable installed tarball digest and a packaged entry manifest as the release
identity. Provision already installs into a digest-named directory and publishes an
active release record (`packages/roam/src/provision-remote-script.ts:768-789,915-947`).
The forwarder derives its identity from the executing verified release, not a
caller-supplied environment variable. The agent captures the identity of the code it
loaded at startup and checks it against the offer and the current active release at
admission, including after `RUN` and before dispatch. Do not reread a new marker and
advertise it as the old process's identity. Installations without an immutable identity
stay one-shot.

Before switching or rolling back releases, stop admission and drain or cancel the old
agent. Reap it before starting a replacement or moving the active release record. Take
no request or session lock to drain. The switch and release checks still protect an
invocation that races the service change. If a new forwarder reaches a stale agent, the
old agent does not serve it. The new forwarder may run its own one-shot entry only
before `RUN`. A peer reached through an old enrolled CLI path continues to use that
release as it does today. A reply is never fetched from another release generation.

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
wins the existing ownership races. Stopping a session never stops the agent or changes
its eligibility to serve other sessions.

## Handle a lost reply without running the request again

Fallback is an execution choice for the **same invocation** before `RUN`, not a retry
policy. On a missing or dead agent, verified pre-dispatch decline, admission timeout, or
incompatible socket, use the existing one-shot CLI path in the forwarder's process.
Reject an unsafe socket before sending any bytes to it. One-shot still performs its full
validation and uses the original Herdr budget. Do not start it if the invocation was
already canceled.

Once `RUN` might have reached the agent, there is no fallback, even if the agent crashed
before it updated the journal. If the invocation is still live, reconcile using a
bounded, read-only inspection of the existing operation journal and durable evidence.
Open the journal read-only without initializing it or taking a writer lock. Inspect by
the original operation ID and expected identity, digest, and action. Report only a
bounded local classification of the evidence. Do not extend the invocation or block the
failure result to get a journal read. A transfer ID can cover several actions: a prior
action's row is not evidence that the missing action ran. Use the existing receipt and
staging checks for export, import, and transfer (`packages/roam/src/journal.ts:198-242`,
`packages/roam/src/sync.ts:200-238,241-281`). Use the move ID and captured or installed
evidence for relocation (`packages/roam/src/relocate/transfer.ts:47-79,130-200`,
`packages/roam/src/relocate/journal.ts:77-109`). For operations without a committed
journal result, preserve uncertainty. A missing row does not prove a mutation did not
run. In particular, keep the existing exact owner, home, and launch confirmation checks
for an uncertain `stop` or `start`
(`packages/roam/src/relocate/adapters.ts:129-145,150-164`).

Only a complete verified reply is an answered command. Do not turn evidence of a commit
into synthetic success or return earlier stdout bytes as a new reply. If there is no
complete reply, return command loss. The hub's next normal attempt uses its existing
checkpoints, journals, and receipts to reconcile or resume; the forwarder never
resubmits an accepted operation. Read-only calls also do not replay within the failed
invocation. No new journal ID, apply receipt, retry, or backoff is introduced.

| Event | What the hub receives |
| --- | --- |
| Pre-`RUN` warm path skipped or unavailable | Exactly the result of the one-shot path. The local warm refusal is not a peer health result. |
| Invalid request, application refusal, pending result, or command error with a complete reply | The original bytes and exit status. In particular, a valid refusal is not a disconnected route. |
| Local socket breaks, result framing fails, or the agent dies after `RUN` | The existing command-failure path if the forwarder can exit: `Roaming command failed.\n` on stderr and exit 1, never a successful reply even if some output already reached `hc`. If Herdr loses the execution or times out, preserve the actual Herdr result instead. Never emit a fabricated Herdr `error.kind` or report the peer as unreachable on the strength of a local socket failure. |
| Actual Herdr loss, timeout, abort, core or enrollment change, or reply limit failure | The existing transport class. No local recovery can make the hub accept a reply from an invalidated route or extend its deadline. |

Raw CLI exit and actual transport loss are different today. The caller uses raw mode
(`packages/herdr/src/client/bytes.ts:6-17`).
`packages/herdr/src/client/cli-transport.ts:37-69` distinguishes `reply-too-large`,
deadline errors, and nonzero command exit. `packages/roam/src/peer-errors.ts:63-97` and
`packages/roam/src/sync.ts:386-408,440-451` map those errors to the existing failure,
pending reconciliation, and backoff classes. Keep those mappings. A local command exit
maps as the same one-shot exit would. Uncertain Herdr loss is not converted into an
answered refusal.

## Evidence required before rollout

1. **Packaged sync on CI.** Run at least five alternating cold/warm pairs on the same
   runner, using the same build, worker mix, fake `hc`, data, and existing hub entry.
   Cold selects the one-shot path. Warm uses the packaged forwarder and real agent, not
   a fake-`hc` redirect around the CLI. Keep the 13 operations, 109 calls including
   successful hosting, 702-byte chunk, and home, cursor, journal, receipt, and restart
   checks. Report medians and ranges for sync, paired savings, whole case, and the
   component times. Report daemon readiness separately and do not subtract overlapped
   startup from the measured sync window. Require the 1.20 s median and every warm
   sample below 1.30 s. Keep failed or mismatched runs visible as gate failures, not
   timing samples.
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
   commit, and during reply. Check when one-shot ran, that no accepted command ran twice, that the
   next normal request resumes from durable evidence, and that canceled commands and
   children are gone. Inject agent crash, restart, upgrade, rollback, and switch removal
   while the supervisor enforces Stop. Compare with real `hc` on the pinned version and
   verify that the launch gate remains intact.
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
artifacts, worker load, and supervisor and sync intervals. Compare the packed base at
`origin/main` with the packed candidate using D. Run the candidate with the switch off
as a control if one-shot performance changes. Use the same fixture-only instrumentation
in both arms. Record both commits and package digests. Do not change the production hub
protocol to attach trace IDs.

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
