# Intercom between enrolled machines

## The problem

A box can finish a task while the session that needs the result is on the hub. The box should be able to send the result or ask a question without waiting for the hub session to ask first. The same should work between two boxes. Today the host's [`homeEpoch()`](../../../packages/host/src/extension.ts#L1060-L1064) returns an epoch only for an admitted running home. With no home row, an ordinary session can be live and still have no remote address. `intercom list` should show those sessions too.

## Decisions

### The hub owns the connections

Every live pi session with an eligible intercom registration, including managed children, can list, send, ask, and reply within its existing intercom scope, whether or not the session has ever roamed. The session must be on a present enrolled machine. A box is present when its link to the running hub is current and has negotiated this capability. A session must be allowed to do ordinary work locally. It does not need roaming admission or a home row to register as a resident.

Use the existing hub-to-box roam transport. The hub opens every cross-machine intercom connection and forwards every box-to-box message. The only relay on this path is the enrolled hub. Non-hub relays and routes between boxes are not part of this design. No box may have a route to the hub. The design assumes a hub-opened connection does not let a box issue requests back to the hub. The roaming transport already rests on the same assumption, and intercom adds no connection. No check covers it, so the implementation plan confirms it from Herdr's source or documentation. Open no listener or reverse route. Use neither a separate messaging service nor an offline mailbox.

Derive managed links from published enrollment. Keep enrollment and revocation as the authority, not a reach list or a machine alias. When enrollment or a route pin changes, retire the old link and recheck both machines before accepting new work. Leave the existing enrollment files readable during rollout. Negotiate the new capability on the link, not by changing the meaning of an existing route-file version.

### Trust model

Herdr exec runs a [supplied program and arguments](../../../packages/herdr/src/client/argv-client.ts#L26-L54) as the account it reaches. The caller can set the input, environment, and working folder. The remote end serves the Herdr API and cannot limit a route to the intercom helpers. A machine with a Herdr route to an account controls that account, including its files, keys, Spider install, private broker, and terminals. Enrollment alone does not grant a route.

- The hub has a route to every enrolled box. [Enrollment starts from that route](../../guide/roaming.md#L5-L10).
- No box has a route to the hub.
- A route from one box to another gives the first box control of the second box's account. This design neither needs nor uses that route.

The hub is the root of trust. A box helper does not receive a caller identity, and any caller already has access to the box account. The [link helper](../../../packages/roam/src/relocate/relay-poll.ts#L15-L32) and [intercom helper](../../../packages/roam/src/relocate/intercom.ts#L534-L555) check the destination and the claimed relay. On this path the helpers require the enrolled hub as relay. Check link generation and correlate each operation and result. These checks refuse misrouted, stale, and duplicate work. They do not authenticate the helper's caller.

The hub identifies a box by the route the hub opened. The transport [checks the machine ID when it resolves the route](../../../packages/roam/src/transport.ts#L240-L264) and [checks enrollment and the Herdr core before and after each call](../../../packages/roam/src/transport.ts#L181-L232). A submission or result counts only when it arrives in the output of that call. On a submission, the [claimed sender machine must match the polled box](../../../packages/roam/src/relocate/relay-poll.ts#L118-L150). Reject the frame before looking up or writing to a session if the box is unknown, revoked, or does not match. Pass the box to the forwarder in the local connection context, separate from the decoded message. IDs, aliases, and correlation IDs are not credentials.

For a forward, the hub sends the origin machine and its enrolled label with the delivery. The receiving box checks that the frame names this destination, this operation, and its enrolled hub. It displays the original box, not the hub. Caller-supplied message fields cannot set or override the origin set by the hub. Keep the machine label in the incoming intercom header and the machine-qualified heading for an ask's reply.

Subject to the receiving machine's policy and limits, a compromised box can list live sessions and submit sends, asks, and replies. It can claim a scope and a sender name on its own machine. The hub labels that text with the box's enrolled label. The box cannot use another machine's label for its own traffic or act for a session homed elsewhere. Intercom grants no ability to run commands on the hub or on boxes to which it has no route. Revocation stops new intercom work from that box at once. The hub retires its link and refuses further forwards from it.

The design trusts the hub's route for a box to reach that box. Protecting against route substitution is outside this design because it would require a transport check for every roaming operation, not just intercom.

### List live, addressable sessions

`intercom list` merges the local roster with rosters from the hub and each present box. Use the requesting session's registered scope for discovery. A box requests the roster over its current hub link. The hub asks the source brokers over its routes. Use a bounded read-only request, with no message delivery and no durable directory. The roster operation returns only the session ID, explicit name, and pin fields. The source broker builds each row, validates its exact fields, and applies the [identifier rules](../../../packages/intercom/src/roam-v0.ts#L116-L123) to the ID and name. The hub adds no fields to those rows. The caller displays only the machine label from enrollment, the session ID, and the explicit name. Session names on every machine become visible to every enrolled machine through scoped discovery. Do not return rows from another requested scope, closed sessions, or sessions that fail the address checks below. Keep `list-cwd` and local connection status local.

Local intercom returns [live broker registrations in the caller's scope](../../../packages/intercom/src/broker/broker.ts#L1306-L1321). It does not filter out managed children. [The host registers intercom for children](../../../packages/host/src/extension.ts#L1054-L1069) but does not give a child a v0 home epoch. The [registration carries the running session's own ID and scope](../../../packages/intercom/src/local.ts#L1025-L1043). Give a managed child the same visibility remotely. List it and let peers in its scope address it while its local registration is live and eligible. Do not list a child from its run record or use its parent's address, home, or scope in place of its own registration. If the child has no explicit name, show its full ID, just as for other unnamed remote sessions.

Show a copyable, machine-qualified full session ID for every remote row, including unnamed sessions. Accept a machine-qualified name or ID for a session on another machine. A bare name or ID resolves only on the sender's machine. If nothing matches there, refuse and list the machine-qualified candidates from the permitted rosters. A remote row never shadows or blocks a local match. This ends the hub's [bare-name lookup fan-out to boxes](../../../packages/roam/src/relocate/intercom.ts#L318-L340). If a roster is unavailable, name the affected machine and reason. A partial list can still show verified rows, but an incomplete search must not guess a target. Bound discovery by the same frame and call budgets. Page per machine if needed and report incomplete results rather than silently dropping rows.

### Fence each delivery to the resolved registration

A remote address is the machine ID and the full pi session ID. The machine label is a selector, not part of the proof. Resolution pins the registered scope and the broker's [`endpointEpoch`](../../../packages/intercom/src/broker/broker.ts#L1167-L1179), which changes on a new registration. Use two distinct kinds of pin for both sender and recipient:

| Pin | What the receiver must verify |
| --- | --- |
| Resident | The session has no home row and is running on the addressed machine. The local broker must find the exact live registration and check local admission. The hub verifies the absence of a home in the authoritative catalog. The receiving machine also checks its local home and admission records. A stale copy of the session is not a resident when a home assigns it elsewhere. |
| Homed | The same live registration checks apply. Keep the existing checks for a running home on the addressed machine with the exact home epoch. Keep the current move and restart checks. |

An absent home row is different from an absent epoch in a registration. Read `session_homes` for the exact ID. The [v0 home reader](../../../packages/roam/src/relocate/home.ts#L40-L73) can also return null for a legacy row, which is not evidence of residency. Refuse when home ownership cannot be checked or when existing admission fences the session. In particular, apply the [away-home and known-managed checks](../../../packages/host/src/roam/relocate-admission.ts#L20-L53) even on a stale or restored store. Do not create a home just to list or message a session.

Listing does not grant delivery. Admit the sender at its local broker, derive scope and the source pin from that registration, and recheck them at handoff. Resolve the exact target before sending. Before accepting text or completing a waiter, recheck the route, the scope, the address pins, and the destination's live registration. If a session moves, closes, or reconnects after lookup, refuse that attempt rather than redirecting to a new endpoint or mailbox.

The [first move creates a home before moving the session](../../../packages/roam/src/relocate/relocate.ts#L220-L242). As soon as that row exists, every resident pin for the session stops working, even on the machine that still runs it. A fresh lookup can then return only an eligible homed endpoint. The hub checks for the row even if a box's catalog has not caught up.

Before writing the first home, the hub uses the existing [`withSession` lock](../../../packages/roam/src/relocate/adapters.ts#L262-L264) to ask the receiving broker on the session's current machine to fence resident delivery to that session. The broker stops accepting resident deliveries and drops the registration's resident waiters and reply grants before acknowledging the fence. The broker serializes acceptance with the fence. A delivery either reaches broker acceptance before the fence or is refused. The ordering point is broker acceptance, not the start of a model turn.

If the hub cannot confirm the fence, stop the move without writing a home. If the move stops before the home row exists, lift the fence under `withSession` after checking that no row was written. While the fence is in effect, reconnecting must not restore resident admission, even after a broker restart. Re-registration also creates a new `endpointEpoch`, which invalidates old pins. Once the home exists, use only the homed checks. Do not copy waiters or grants to the new endpoint.

### Pick up work immediately

Keep one held request per box. When a submission is ready, wake the pending request immediately. Reopen the held request as soon as it returns. Return delivery results in a separate call with no hold so a sender need not wait for the next held request to end.

For a warm, healthy link, expect a box-to-hub message to reach the hub broker within about **3 seconds**. Use 3 seconds as the target for the 99th percentile, measured from the box broker's admission to the hub broker's delivery. The latency story records the measured times and the runner's load and doesn't fail on them; compare them with the target when you read a run. The [existing relay timing constants](../../../packages/intercom/src/relay-protocol.ts#L6-L14) set a 20-second idle hold and a 2-second handoff limit. The [early-return test](../../../packages/intercom/src/broker/relay-links.test.ts#L31-L48) shows that a waiting request wakes on submission. The 20-second hold is not a polling interval. The 3-second target allows time for the transport return and local broker delivery. It is not a measured result or a guarantee during a reconnect. Measure the delivery acknowledgement separately. The time an agent takes to answer an ask is outside this target. Measure box-to-box latency separately in the CI scenario. Set no box-to-box target until that path has been measured.

### Hold only work that can be sent now

A box broker may hold an in-memory outbox only for work on an up link. Allow at most **16 outstanding submissions and 4 MiB of encoded frames per box**, across all senders and destinations. Pick up each entry within **2 seconds** of broker admission or before the caller's shorter deadline. Measure age with the broker's monotonic clock. At pickup, remove the body from the outbox and keep only the metadata needed to match the result. Count unsettled handoffs against the slot cap until they settle or the link is retired. Refuse new work at capacity. Keep the 256 KiB frame limit, the 248 KiB JSON-encoded text limit excluding the surrounding quotes, and the 9-minute cap on a remote ask. Frames carry only text and routing metadata. No attachments, remote pane actions, or retry metadata.

The outbox holds work only during a live handoff. It is not a mailbox. Nothing waits for the hub to wake, for a recipient to connect, or for a broker to restart. There is no disk spool or later replay. Match each delivery result on the current route to its message ID and link generation. Return an outcome with the original message ID:

| Outcome | What the sender sees |
| --- | --- |
| The receiving broker accepted the text | `socket_delivered`. This does not mean the session read it. |
| The hub did not take the submission in time | Expired before pickup. The box discards the entry and reports that it will not be sent later. |
| The path is unavailable, the outbox is full, the request is not allowed, or the recipient is gone | A refusal with the reason. No later delivery is scheduled. |
| An origin exceeds a broker, forwarding, or roster limit | `rate-limited`. No work is queued. |
| Pickup or delivery may have happened but the result is lost | `unknown`. Do not retry automatically. |
| A matching reply arrived before the deadline | `replied`, with the reply ID, text, and origin label. |
| An ask was accepted but no reply arrived before the deadline | `no_reply`. Do not resend the ask automatically. |

### Limit work by origin machine

- For each pair of recipient session and origin machine, the receiving broker allows a burst of four unsolicited remote messages. It replenishes one slot every 15 seconds, up to four slots. The same pair can receive at most 256 KiB of remote text in any minute. The broker refuses excess sends or asks with `rate-limited` and queues nothing.
- At pickup the hub forwarder allows at most four deliveries in flight per origin box, four per destination machine, and eight in total. The hub refuses pickup above any cap with `rate-limited`.
- Each broker caps an origin machine at one quarter of each shared pool: 8 of 32 waiting remote asks and 1,024 of 4,096 relayed reply grants. The broker refuses new entries above the cap with `rate-limited`.
- The hub allows one roster fan-out in flight per requesting box. Serve repeats of the same request from that box from a cache no older than five seconds. If no such result is cached and a fan-out is already in flight for that box, refuse with `rate-limited`. Do not reuse a cache result across scopes or link generations, or after an enrollment change. Recheck a listed endpoint before delivery.

Key the origin share of each limit on the origin machine, not on the claimed sender session. For a submission from a box, use the machine from the polled route. A box broker can enforce one outgoing ask per actual local session. The hub does not rely on a remote claim of session identity for rate limits.

## Message flow for each direction

An expanded ask creates a waiter at the sender before handoff. Allow one outgoing ask per local session. The receiving broker admits the question to the pinned endpoint and grants that endpoint a reply to the ask ID for the remaining wait. Release the outbox slot on the delivery result, not on the eventual answer. The reply uses the current route for the reverse direction and must match both endpoints from the ask, including their resident or homed pins. The reply completes only the live waiter, even if the ask's delivery acknowledgement was lost. Refuse a late or unmatched reply. A move, a home assignment, or a new registration does not transfer a waiter or reply grant.

| Direction | Send and ask | Reply to that ask |
| --- | --- | --- |
| Hub to box | The hub uses its route to the box to look up and deliver to the live broker. The box checks that the frame names its enrolled hub. | The box returns the correlated reply on the hub's held request. The hub checks the origin against that route before completing the waiter locally. |
| Box to hub | The hub takes the submission on its held request to the box. It checks that the sender machine is the polled box before passing the text to the hub broker. A request to a hub helper cannot stand in for the return on a hub-owned connection. | The hub uses its route to the asking box and completes that box's waiter for the same ask ID. |
| Box to box | The hub takes the origin from the source box's route, then delivers over its route to the destination box. The destination checks that the frame names its enrolled hub and keeps the source box in the header. | The destination box returns the reply on its own hub-held request. The hub checks the origin against that route and forwards to the original box's waiter. |

If the hub is asleep or unreachable, a box reports that the hub is unavailable. An entry waiting for pickup expires within its handoff budget. If the box detects the link loss first, it refuses the entry sooner. There is no direct box-to-box fallback. If the destination box or session is gone, the hub returns the specific route or offline refusal. If the sender cannot prove the result after handoff, it reports `unknown`, not an offline promise.

## What changes

Remove the legacy hub replies-only policy from target selection, forwarding, and receipt only for links that negotiated this capability. At the [hub's helper entry](../../../packages/roam/src/relocate/intercom.ts#L534-L549), remove only the reply-kind condition for those links. Keep the enrolled hub relay check and refuse every request without the in-process handoff. The hub never accepts a direct inbound intercom request. Remove the hub-only lookup exception for threaded replies. Replace home-only selection with scoped resolution and resident and homed pins in every remote operation. Keep reply correlation. Replace the local-only `list` help and behavior together.

## Check the topology

Before enabling a link, the hub compares every Herdr core ID of the hub account with the core IDs in the box's `hc machine ls --json`. Each session namespace has its own core ID, and every such core counts as the hub. The existing transport uses [these IDs to identify the local and remote cores](../../../packages/roam/src/transport.ts#L106-L123). Recheck the topology when the route changes, whenever the hub reopens a link after a failure, and at least once a day while a link is up. If a check cannot run, or a machine row has no core ID, leave the link disabled. Report both checks in `roam doctor`:

| Check | Result |
| --- | --- |
| A box lists a hub core ID | The box has a route to the hub and can run commands as the hub account. Refuse the link for that box and report why. |
| A box lists the core ID of another enrolled box | Warn that the box has a route to another enrolled box. The hub does not use this route for intercom. |

The check covers one hop. The activation step refuses a box whose route leads to a box with a confirmed hub route (current or last seen). An unreachable, unreadable or unknown neighbour does not refuse it. These checks find Herdr machine entries on an honest box. They do not detect SSH access from a box to the hub account, a route added between checks, or a compromised box that hides a route.

## Safety

The old rule let a hub session receive remote text only as a reply to its own ask. On negotiated links, the new default admits unsolicited text from enrolled boxes over routes the hub owns. Enrollment, route and endpoint checks, origin labels, and message and time limits still apply. Scope separates honest traffic. A box chooses its sessions' scope, so scope does not limit what a compromised box can list or address.

Each machine has a `remoteInbound` setting. The default, `all`, allows unsolicited remote sends and asks subject to the receiver's limits. With `replies`, the receiving broker refuses unsolicited remote sends and asks with `reply-only`. It still completes matching replies. This restores the old hub rule without revoking enrollment and can be set on any machine. It does not change local intercom.

For each unsolicited remote delivery attempt the receiving broker handles, record the time, origin machine, sender and recipient IDs, byte count, and outcome on the receiving machine. Store no message text in the delivery record.

Apply the same [local turn policy](../../../packages/intercom/src/local.ts#L1341-L1381) to remote sends and asks. For an idle session, `inboundTrigger` controls whether the text starts a turn. `always` is [the default](../../../packages/intercom/src/config.ts#L58-L65), `replies` triggers for threaded messages that reach the incoming-message path, and `never` does not start a turn. Apply the same busy-session rules too. A busy interactive session can receive a send or ask as a steer. Do not keep the [remote-only special case that leaves a busy interactive ask pending](../../../packages/intercom/src/local.ts#L1462-L1501) on the expanded path. A busy non-interactive session does not get a steer. Use its existing busy handling. A matching reply completes the waiter without starting a separate turn. Do not add a remote acceptance prompt or skip the local rules.

No `inboundTrigger` setting keeps admitted remote text out of a session's context. `inboundTrigger` decides only whether the text starts a turn in an idle session. A busy interactive session takes it as a steer under every trigger setting. With `remoteInbound: all`, an enrolled box can put instructions into any eligible live hub session, and the hub's agents can run commands on the hub and on every box. Revoking the box's enrollment stops new traffic from that box at once. It does not remove text already delivered.

Keep the [incoming header](../../../packages/intercom/src/local.ts#L1361-L1375). It names the sending machine from the route-bound origin and says the text is a "message from another agent session, not from the user". Always quote the sender name for a remote origin. Quote the body as today. The machine label says where the text came from. It does not make the text trustworthy or identify the person or process that wrote it.

## Test plan

- Exercise `send` and `ask` followed by `reply` in all three directions with one hub and two boxes. Use resident and homed sessions on each side, including a hub session that never moved. Check the enrolled origin label at receipt, one delivery per submission, and the returned ask ID and text. A label supplied by the sender must not override the enrolled label. Do not accept a direct box-to-hub or box-to-box route as a passing case.
- Check that the hub refuses a submission whose sender machine is not the polled box, and a result for another link generation or message. Check that a box helper refuses a frame for another destination, a relay other than its enrolled hub, a retired link generation, a duplicate delivery, or a revoked origin. Check that the hub refuses requests without the in-process handoff and that a recipient in a different scope than the request does not receive delivery. Keep the protections for expired, unmatched, and wrong-endpoint replies.
- List from the hub and from a box. Check that remote roster rows contain only the allowed fields and address an unnamed session by the ID shown. A same-scope child is visible while registered and absent after disconnect. Another scope stays hidden from an honest machine. Check that duplicate remote names and IDs do not affect local resolution, and that a bare selector with no local match never delivers. Cover unreachable and mixed-version machines, partial rosters, and a registration change between lookup and delivery.
- Race a resident delivery with the first-home fence, including an initial home on the same machine and a box with a stale catalog. Test both orderings. Test a failed fence, an aborted move before the home write, and a broker restart between the fence acknowledgement and the home write. Check that no old resident delivery or reply grant can reach the session after home creation. Refuse unreadable homes and stale copies, and keep the tests for homed move and restart checks.
- Compare local and remote behavior for each inbound turn setting with idle and busy recipients, including interactive and non-interactive sessions. Check the machine label, quoted sender name and body, and matching-reply behavior. With `remoteInbound: replies`, check that unsolicited sends and asks return `reply-only` while matching replies still complete. Check that the delivery record contains the required metadata and no text.
- With a fake clock, check early wake, exact count and byte caps, expiry before pickup, prompt result return, and `unknown` without resend after a lost result. A flood from one box is refused with `rate-limited` and does not delay another box's delivery. Check broker pool shares and roster reuse and expiry. Disconnect the hub and the destination separately. Reconnect and check that no expired or refused message arrives. Keep the local mailbox control and the remote text and size limit tests.
- Check that topology checks refuse a box with a route to the hub and warn about a route to another box. Check negotiated and legacy links in the same deployment, both upgrade orders, and a session that has not restarted. Neither mixed-version pair should fall back to the old direct path.
- Run the packaged three-machine scenario in CI. On healthy links, record handoff, receiving broker delivery, and acknowledgement separately. Check the box-to-hub delivery target on a shared test clock or clocks with known synchronization error. Measure box-to-box latency separately. Stop the hub and the destination in separate runs and check the reported outcomes.

## Rollout

1. Deploy the hub service, CLI, intercom broker, and extension together. Ship the matching box CLI, broker, and extension in a box release. Use a read-only probe to verify the running components' capability on each route before use. A version match alone does not grant admission. List and deliver remote traffic only to registrations that advertise the capability. Older sessions stay local until they restart.
2. A new hub sends no intercom traffic to an old box and reports that the box needs an intercom upgrade. A new box accepts no intercom request from an old hub. Choose the protocol from the probed capability before the first attempt. Do not keep the old direct path for mixed versions, including for homed sessions. Never retry on another route or protocol. Local operations still work. Old endpoints keep their old behavior with each other until they upgrade.
3. Enable one upgraded link and check both directions, including the sender-machine check and handoff timing. Enable a second and check box-to-box delivery through the hub. Extend to the other enrolled boxes after those checks pass. On rollback, close the upgraded links, refuse work not handed off, and report uncertain handoffs as `unknown`. Leave local intercom available. Do not re-enable the old direct path, replay old work, or change session homes.
