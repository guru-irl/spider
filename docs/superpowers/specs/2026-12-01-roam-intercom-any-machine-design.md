# Intercom between enrolled machines

## The problem

A box can finish a task while the session that needs the result is on the hub. The box should be able to send the result or ask a question without waiting for the hub session to ask first. The same should work between two boxes. Today the host's [`homeEpoch()`](../../../packages/host/src/extension.ts#L1060-L1064) returns an epoch only for an admitted running home. With no home row, an ordinary session can be live and still have no remote address. `intercom list` should show those sessions too.

## Decisions

### The hub owns the connections

Every live top-level pi session on a present enrolled machine can list, send, ask, and reply within its existing intercom scope, whether or not the session has ever roamed. A box is present when its authenticated link to the running hub is current and supports this capability. A session must have a live local intercom registration and be allowed to do ordinary work. It does not need roaming admission or a home row to register as a resident.

Use the existing hub-to-box roam transport. The hub opens every cross-machine connection and forwards every box-to-box message. Boxes do not dial the hub or each other for intercom. A reverse route would add permissions just to let a box initiate traffic. A separate messaging service or an offline mailbox would add state without helping a live exchange. Use neither.

Derive managed links from published enrollment. Keep enrollment and revocation as the authority, not a reach list or a machine alias. When enrollment or a route pin changes, retire the old link and recheck both machines before accepting new work. Leave the existing enrollment files readable during rollout. Negotiate the new capability on the link, not by changing the meaning of an existing route-file version.

### Authenticate every hop

The receiver derives the carrying peer from the authenticated route. If a frame carries a relay ID, that ID must match the carrying peer. On a submission, the claimed sender machine must also match the peer. Reject the frame before looking up or writing to a session if the peer is unknown, revoked, or does not match. Pass the verified peer to the receiver in the local connection context, separate from the decoded message. IDs, aliases, and correlation IDs are not credentials.

The hub takes the origin from the route that returned the box's submission. For a forward, the hub passes that origin and its enrolled label as authenticated relay metadata bound to the destination and operation. The receiving box verifies that its enrolled hub is the carrying relay and that the metadata belongs to this delivery. It displays the original box, not the hub. Caller-supplied message fields cannot set or override that origin. Keep the machine label in the incoming intercom header and the machine-qualified heading for an ask's reply.

#### Who can invoke the box helpers today

`roam agent --v0 link` and `roam agent --v0 intercom` are [CLI commands that read stdin](../../../packages/roam/src/cli.ts#L215-L239), not hub-only entry points. A local process with access to the box's roaming account can invoke them. So can another enrolled machine with Herdr exec access to that account. Enrollment alone does not grant that access. The [enrollment procedure](../../guide/roaming.md#L5-L10) starts with an existing hub-to-box route. The [argv adapter](../../../packages/herdr/src/client/argv-client.ts#L26-L54) runs a supplied command on the selected route.

The current [relay service](../../../packages/roam/src/relocate/relay-service.ts#L19-L22) can run on a configured relay other than the hub. Its [poll loop](../../../packages/roam/src/relocate/relay-poll.ts#L135-L143) invokes `link`, and its [delivery path](../../../packages/roam/src/relocate/intercom.ts#L174-L177) invokes `intercom`. The [relay fixture](../../../packages/herdr/e2e/fixtures/roam-relays.ts#L282-L310) gives a second relay on a box its own routes to the other boxes. The [failover scenario](../../../packages/herdr/e2e/scenarios/roam-relays.test.ts#L133-L145) checks delivery through that box after the hub relay stops. These routes are explicit, not a feature of every deployment.

The [caller's transport](../../../packages/roam/src/transport.ts#L240-L264) checks the selected destination's identity and [rechecks the route around execution](../../../packages/roam/src/transport.ts#L181-L232). The box helper does not receive an authenticated caller identity from that call. The link helper checks the destination and the claimed [`hello.relay.machineId`](../../../packages/roam/src/relocate/relay-poll.ts#L15-L32). The intercom helper checks the destination, the claimed [`relayId` and origin](../../../packages/roam/src/relocate/intercom.ts#L534-L555), and then the session. Those checks can refuse an invocation, but they do not prove which peer invoked the helper. The local broker's [private Unix socket](../../../packages/intercom/src/broker/roam-v0-client.ts#L24-L36) limits local access and does not identify a remote caller.

Use signed frames on the existing calls, with machine keys pinned at enrollment or through a verified upgrade. Keep signing keys on their owning machines. The box verifies its enrolled hub's signature before processing a poll, lookup, delivery, or result. The hub verifies the box's signature against the peer pinned to that route before taking a submission or using a roster or delivery result. Bind proof to the direction, destination, link generation, operation, and frame contents. Reject stale generations and replays. Do not trust keys supplied by messages. Revoke a key's authorization with its route. If either side cannot prove peer identity, leave the expanded path disabled. The design trusts each machine's roaming account and private broker. It does not isolate processes that have access to the same account. Open no new listener or reverse route.

### List live, addressable sessions

`intercom list` merges the local roster with a fresh roster from the hub and each present box. Use the requesting session's registered scope for discovery. A box requests the roster over its current hub link. The hub asks the brokers over its authenticated routes. Use a bounded read-only request, with no message delivery and no durable directory. Expose only the machine label, session ID, and explicit session name for remote rows. Do not list another scope, a closed session, or a session that fails the address checks below. Keep `list-cwd` and local connection status local.

Local intercom returns [live broker registrations in the caller's scope](../../../packages/intercom/src/broker/broker.ts#L1306-L1321). It does not filter out managed children. [The host registers intercom for children](../../../packages/host/src/extension.ts#L1054-L1069) but does not give a child a v0 home epoch. The [registration carries the running session's own ID and scope](../../../packages/intercom/src/local.ts#L1025-L1043). Give a managed child the same visibility remotely. List it and let peers in its scope address it while its local registration is live and eligible. Do not list a child from its run record or use its parent's address, home, or scope in place of its own registration. If the child has no explicit name, show its full ID, just as for other unnamed remote sessions.

Show a copyable, machine-qualified full session ID for every remote row, including unnamed sessions. Accept a machine-qualified name or ID, or an unambiguous full ID. If the same ID matches two machines within the scope, require a machine qualifier. For a bare name, prefer an unambiguous local match. Otherwise, check the permitted live rosters and refuse ambiguity. If a roster is unavailable, name the affected machine and reason. A partial list can still show verified rows, but an incomplete search must not guess a target. Bound discovery by the same frame and call budgets. Page per machine if needed and report incomplete results rather than silently dropping rows.

### Fence each delivery to the resolved registration

A remote address is the machine ID and the full pi session ID. The machine label is a selector, not part of the proof. Resolution pins the registered scope and the broker's [`endpointEpoch`](../../../packages/intercom/src/broker/broker.ts#L1167-L1179), which changes on a new registration. Use two distinct kinds of pin for both sender and recipient:

| Pin | What the receiver must verify |
| --- | --- |
| Resident | The session has no home row and is running on the addressed machine. The local broker must find the exact live registration and check local admission. The hub verifies the absence of a home in the authoritative catalog. The receiving machine also checks its local home and admission records. A stale copy of the session is not a resident when a home assigns it elsewhere. |
| Homed | The same live registration checks apply. Keep the existing checks for a running home on the addressed machine with the exact home epoch. Keep the current move and restart checks. |

An absent home row is different from an absent epoch in a registration. Read `session_homes` for the exact ID. The [v0 home reader](../../../packages/roam/src/relocate/home.ts#L40-L73) can also return null for a legacy row, which is not evidence of residency. Refuse when home ownership cannot be checked or when existing admission fences the session. In particular, do not bypass [away-home or known-managed checks](../../../packages/host/src/roam/relocate-admission.ts#L20-L53) on a stale or restored store. Do not create a home just to list or message a session.

Listing does not grant delivery. Admit the sender at its local broker, derive scope and the source pin from that registration, and recheck them at handoff. Resolve the exact target before sending. Before accepting text or completing a waiter, recheck the route, the scope, the address pins, and the destination's live registration. If a session moves, closes, or reconnects after lookup, refuse that attempt rather than redirecting to a new endpoint or mailbox.

The [first move creates a home before moving the session](../../../packages/roam/src/relocate/relocate.ts#L220-L242). As soon as that row exists, every resident pin for the session stops working, even on the machine that still runs it. A fresh lookup can then return only an eligible homed endpoint. The hub checks for the row even if a box's catalog has not caught up.

Order broker acceptance that relies on residency against first-home creation. The hub holds a short guard on the resident session IDs from its absence check through the receiving broker's accept or refuse decision. Every first-home writer uses that guard, including during recovery. A delivery cannot extend its deadline to wait for the guard. The ordering point is broker acceptance, not the start of a model turn.

The receiving broker issues a single-use delivery permit for the attempt. The permit binds the exact receiving endpoint and link generation. Only a hub that holds the guard can authorize delivery under that permit. The broker checks expiry at acceptance on its own elapsed-time clock, which must advance during suspend. Cap the lifetime at the delivery budget. The hub releases the guard when an authenticated result settles the permit. If the result is missing, use the hub's elapsed-time clock to wait the maximum permit lifetime after receipt, with a margin for clock drift. A lost result or canceled call does not release the guard early.

After restart, acquire exclusive authority to issue deliveries and start a new link generation. Before allowing first-home writes, wait out the maximum lifetime of permits from the old hub if their expiry cannot be proved sooner. Hold no guard while waiting for an ask's answer. Deliveries between homed sessions do not use this guard.

### Pick up work immediately

Keep one held request per box. When a submission is ready, wake the pending request immediately. Reopen the held request as soon as it returns. Return delivery results in a separate call with no hold so a sender need not wait for the next held request to end.

For a warm, healthy link, expect a box-to-hub message to reach the hub broker within about **3 seconds**. Use 3 seconds as the acceptance target for the 99th percentile, measured from the box broker's admission to the hub broker's delivery. The [existing relay timing constants](../../../packages/intercom/src/relay-protocol.ts#L6-L14) set a 20-second idle hold and a 2-second handoff limit. The [early-return test](../../../packages/intercom/src/broker/relay-links.test.ts#L31-L48) shows that a waiting request wakes on submission. The 20-second hold is not a polling interval. The 3-second target allows time for the transport return and local broker delivery. It is not a measured result or a guarantee during a reconnect. Measure the delivery acknowledgement separately. The time an agent takes to answer an ask is outside this target.

### Hold only work that can be sent now

A box broker may hold an in-memory outbox only for work on an up link. Allow at most **16 outstanding submissions and 4 MiB of encoded frames per box**, across all senders and destinations. Pick up each entry within **2 seconds** of broker admission or before the caller's shorter deadline. Measure age with the broker's monotonic clock. At pickup, remove the body from the outbox and keep only the metadata needed to match the result. Count unsettled handoffs against the slot cap until they settle or the link is retired. Refuse new work at capacity. Keep the 256 KiB frame limit, the 248 KiB JSON-encoded text limit excluding the surrounding quotes, and the 9-minute cap on a remote ask. Frames carry only text and routing metadata. No attachments, remote pane actions, or retry metadata.

The outbox holds work only during a live handoff. It is not a mailbox. Nothing waits for the hub to wake, for a recipient to connect, or for a broker to restart. There is no disk spool or later replay. Match each authenticated delivery result to its message ID and link generation. Return an outcome with the original message ID:

| Outcome | What the sender sees |
| --- | --- |
| The receiving broker accepted the text | `socket_delivered`. This does not mean the session read it. |
| The hub did not take the submission in time | Expired before pickup. The box discards the entry and reports that it will not be sent later. |
| The path is unavailable, at capacity, or not authorized, or the recipient is gone | A refusal with the reason. No later delivery is scheduled. |
| Pickup or delivery may have happened but the result is lost | `unknown`. Do not retry automatically. |
| A matching reply arrived before the deadline | `replied`, with the reply ID, text, and origin label. |
| An ask was accepted but no reply arrived before the deadline | `no_reply`. Do not resend the ask automatically. |

## Message flow for each direction

An expanded ask creates a waiter at the sender before handoff. Allow one outgoing ask per session. The receiving broker admits the question to the pinned endpoint and grants that endpoint a reply to the ask ID for the remaining wait. Release the outbox slot on the delivery result, not on the eventual answer. The reply uses the current authenticated route for the reverse direction and must match both endpoints from the ask, including their resident or homed pins. Use a new delivery permit if the reply needs the first-home guard. The reply completes only the live waiter, even if the ask's delivery acknowledgement was lost. Refuse a late or unmatched reply. A move, a home assignment, or a new registration does not transfer a waiter or reply grant.

| Direction | Send and ask | Reply to that ask |
| --- | --- | --- |
| Hub to box | The hub uses the box's authenticated route to look up and deliver to its live broker. The box verifies the hub as the sender. | The box returns the correlated reply on the hub's held request. The hub authenticates the box from that connection and completes the waiter locally. |
| Box to hub | The hub takes the submission on its held request to the box, verifies the box as the sender, and passes the text to the hub broker. A request to a hub helper cannot stand in for the return on a hub-owned connection. | The hub uses its route to the asking box and completes that box's waiter for the same ask ID. |
| Box to box | The hub collects on the source box's route. It binds the origin there, then delivers over the destination box's route. The destination verifies the hub's relay proof and keeps the source box in the header. | The destination box returns the reply on its own hub-held request. The hub authenticates that box and forwards to the original box's waiter. |

If the hub is asleep or unreachable, a box reports that the hub is unavailable. An entry waiting for pickup expires within its handoff budget. If the box detects the link loss first, it refuses the entry sooner. There is no direct box-to-box fallback. If the destination box or session is gone, the hub returns the specific route or offline refusal. If the sender cannot prove the result after handoff, it reports `unknown`, not an offline promise.

## What changes

Remove the hub replies-only policy from target selection, forwarding, and receipt in the same change. Remove the hub-only lookup exception for threaded replies. Replace home-only selection with scoped resolution and the resident and homed pins in every remote operation. Keep the separate rule that the hub never accepts unsolicited inbound intercom connections. Keep reply correlation, even though a reply is no longer the only allowed message to the hub. Replace the local-only `list` help and behavior together. Replace tests that expect a box to be refused solely because its destination is the hub or the destination has no home row.

## Safety

The old rule stopped an enrolled box from initiating a send or ask to a hub session. It still allowed the hub to receive text as a reply to its own ask. The new rule admits unsolicited text from enrolled boxes over routes the hub owns. Enrollment, verified peer identity at each hop, scope and endpoint checks, origin labels, and the existing message and time limits still apply.

Apply the same [local turn policy](../../../packages/intercom/src/local.ts#L1341-L1381) to remote sends and asks. For an idle session, `inboundTrigger` controls whether the text starts a turn. `always` is [the default](../../../packages/intercom/src/config.ts#L58-L65), `replies` triggers for threaded messages that reach the incoming-message path, and `never` does not start a turn. Apply the same busy-session rules too. A busy interactive session can receive a send or ask as a steer. Do not keep the [remote-only special case that leaves a busy interactive ask pending](../../../packages/intercom/src/local.ts#L1462-L1501) on the expanded path. A busy non-interactive session does not get a steer. Use its existing busy handling. A matching reply completes the waiter without starting a separate turn. Do not add a remote acceptance prompt or bypass the local rules.

Keep the [incoming header](../../../packages/intercom/src/local.ts#L1361-L1375). It names the sending machine from the authenticated origin and says the text is a "message from another agent session, not from the user". Quote the body as today. An enrolled box can still send unwanted text or instructions that try to persuade a session to run a tool or disclose data. Authentication does not make the text trustworthy or prove which person or process on a compromised machine wrote it.

## Test plan

- Exercise `send` and `ask` followed by `reply` in all three directions with one hub and two boxes. Use resident and homed sessions on each side, including a hub session that never moved. Check the original machine label at receipt, one delivery per submission, and the returned ask ID and text. Do not accept a direct box-to-hub or box-to-box route as a passing case.
- Check that each receiver requires an authenticated current peer and refuses mismatched relay identity, wrong destination or scope, revoked enrollment, stale generation, and replay. In an isolated fixture, a non-hub peer with exec access can start either box helper but cannot authenticate as the hub. Keep the protections for expired, unmatched, and wrong-endpoint replies. Check that authenticated forwarding metadata cannot be substituted across deliveries.
- List from the hub and from a box. Address an unnamed session by the ID shown. A same-scope child is visible while registered and absent after disconnect. Another scope stays hidden. Cover duplicate names and IDs, unreachable and mixed-version machines, partial rosters, and a registration change between lookup and delivery.
- Race a resident delivery with first-home creation, including an initial home on the same machine and a box with a stale catalog. Test both orderings. Delay a frame past permit expiry and lose a delivery result before a hub restart. No old resident pin or reply grant can succeed after home creation. Refuse unreadable homes and stale copies, and keep the tests for homed move and restart checks.
- Compare local and remote behavior for each inbound turn setting with idle and busy recipients, including interactive and non-interactive sessions. Check the message header, quoted body, and matching-reply behavior.
- With a fake clock, prove early wake, exact count and byte caps, expiry before pickup, prompt result return, and `unknown` without resend after a lost result. Disconnect the hub and the destination separately. Reconnect and verify that no expired or refused message arrives. Keep the local mailbox control and the remote text and size limit tests.
- Run the packaged three-machine scenario in CI. On a healthy test link, record handoff, hub broker delivery, and acknowledgement separately. Check the delivery target above on a shared test clock or clocks with known synchronization error. Stop the hub and the destination in separate runs and check the reported outcomes.

## Rollout

1. Deploy the hub service, CLI, intercom broker, and extension together. Ship the matching box CLI, broker, and extension in a box release. Use a read-only probe to verify the capability of the running components and the peer proof on each route before use. A version match alone does not grant admission.
2. A new hub with an old box, or an old hub with a new box, cannot use the expanded link. The upgraded side reports that the peer needs an intercom upgrade. Local operations still work. Old endpoints keep their old behavior with each other until cutover. An upgraded receiver refuses legacy traffic that cannot meet the peer-identity rule. Never downgrade a rejected or uncertain delivery to a different route or protocol.
3. Enable one upgraded box and verify both directions, including authentication and the handoff timing. Enable a second and verify box-to-box delivery via the hub. Extend to the other enrolled boxes after those checks pass. On rollback, close the expanded links, refuse work not handed off, and report uncertain handoffs as `unknown`. Leave local intercom available. Do not re-enable unverifiable paths, replay old work, or change session homes.
