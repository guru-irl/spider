# Intercom between enrolled machines

## The problem

A box can finish a task while the session that needs the result is on the hub. The box should be able to send the result or ask a question without waiting for the hub session to ask first. The same should work between two boxes. `intercom list` should show which sessions are reachable and how to address them.

## Decisions

### The hub owns the connections

Any live roaming session can send to or ask another live roaming session on a present, enrolled machine. `reply` answers the matching live ask. The rule is the same in all three directions. Keep the existing session scope and running-home requirement. Sessions without roaming admission stay local. For the new intercom path, a machine is present when it has a current authenticated route to the running hub. A session must also have a live broker registration at its current home.

Use the existing hub-to-box roam transport. The hub opens every cross-machine connection and forwards every box-to-box message. Boxes do not dial the hub or each other for intercom. A reverse route would add permissions just to let a box initiate traffic. A separate messaging service or an offline mailbox would add state without helping a live exchange. Use neither.

Derive managed links from published enrollment. Keep enrollment and revocation as the authority, not a reach list or a machine alias. When enrollment or a route pin changes, retire the old link and recheck both machines before accepting new work. Leave the existing enrollment files readable during rollout. Negotiate the new capability on the link, not by changing the meaning of an existing route-file version.

### Authenticate every hop

The receiver derives the sending peer from the authenticated route. If a frame claims a sending relay ID or a sender machine ID, it must match that peer. Reject the frame before looking up or writing to a session if the peer is unknown, revoked, or does not match. Pass the verified peer to the receiver in the local connection context, separate from the decoded message. IDs, aliases, and correlation IDs are not credentials.

The hub takes the origin from the route that returned the box's submission. For a forward, the hub passes that origin and its enrolled label as authenticated relay metadata bound to the destination and operation. The receiving box verifies that its enrolled hub is the carrying relay and that the metadata belongs to this delivery. It displays the original box, not the hub. Caller-supplied message fields cannot set or override that origin. Keep the machine label in the incoming intercom header and the machine-qualified heading for an ask's reply.

The transport must provide receiver-verifiable peer identity on both ends. If a one-shot helper cannot obtain authenticated caller identity from the carrier, use machine keys pinned at enrollment or through a verified upgrade of an existing enrollment. Authenticate frames on the same connection. Do not trust keys offered by messages. Revoke the key's authorization with its route. Bind proof to the direction, destination, link generation, operation, and frame contents. Reject stale generations and replays within the acceptance window. Open no new listener or reverse route. If peer identity cannot be proved, do not enable the new path.

### List live, addressable sessions

`intercom list` merges the local roster with a fresh roster from the hub and each present box. Use the requesting session's registered scope for discovery. A box requests the roster over its current hub link. The hub asks the brokers over its authenticated routes. Use a bounded read-only request, with no message delivery and no durable directory. Return only the machine label, session ID, and explicit session name for remote rows. Do not list other scopes, closed sessions, or sessions whose home or broker registration is stale. Keep `list-cwd` and local connection status local.

Show a copyable, machine-qualified full session ID for every remote row, including unnamed sessions. Accept a full ID or a machine-qualified name or ID. For a bare name, prefer an unambiguous local match. Otherwise, check the permitted live rosters and refuse ambiguity. If a roster is unavailable, name the affected machine and reason. A partial list can still show verified rows, but an incomplete search must not guess a bare-name target. Bound discovery by the same frame and call budgets. Page per machine if needed and report incomplete results rather than silently dropping rows.

Listing does not grant delivery. Admit the sender at its local broker and derive scope from that registration. Resolve the exact target. Before handing over text, recheck the route, scope, running homes, and receiving broker endpoint. If the target moves, closes, or changes endpoint between lookup and delivery, refuse that attempt. Do not redirect it to a new endpoint or a local mailbox.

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

An expanded ask creates a waiter at the sender before handoff. Allow one outgoing ask per session. The receiving broker admits the question to the pinned endpoint and grants that endpoint a reply to the ask ID for the remaining wait. Release the outbox slot on the delivery result, not on the eventual answer. The reply returns along the route for the reverse direction. It completes only that live waiter, even if the ask's delivery acknowledgement was lost. A late or unmatched reply is refused.

| Direction | Send and ask | Reply to that ask |
| --- | --- | --- |
| Hub to box | The hub uses the box's authenticated route to look up and deliver to its live broker. The box verifies the hub as the sender. | The box returns the correlated reply on the hub's held request. The hub authenticates the box from that connection and completes the waiter locally. |
| Box to hub | The hub takes the submission on its held request to the box, verifies the box as the sender, and passes the text to the hub broker. A request to a hub helper cannot stand in for the return on a hub-owned connection. | The hub uses its route to the asking box and completes that box's waiter for the same ask ID. |
| Box to box | The hub collects on the source box's route. It binds the origin there, then delivers over the destination box's route. The destination verifies the hub's relay proof and keeps the source box in the header. | The destination box returns the reply on its own hub-held request. The hub authenticates that box and forwards to the original box's waiter. |

If the hub is asleep or unreachable, a box reports that the hub is unavailable. An entry waiting for pickup expires within its handoff budget. If the box detects the link loss first, it refuses the entry sooner. There is no direct box-to-box fallback. If the destination box or session is gone, the hub returns the specific route or offline refusal. If the sender cannot prove the result after handoff, it reports `unknown`, not an offline promise.

## What changes

Remove the hub replies-only policy from target selection, forwarding, and receipt in the same change. Remove the hub-only lookup exception for threaded replies. Use the same scoped target validation for all operations after the hub authenticates the submitting connection. Keep the separate rule that the hub never accepts unsolicited inbound intercom connections. Keep reply correlation, even though a reply is no longer the only allowed message to the hub. Replace the local-only `list` help and behavior together. Replace tests that expect a box to be refused solely because its destination is the hub.

## Safety

The old rule stopped an enrolled box from initiating a send or ask to a hub session. It still allowed the hub to receive text as a reply to its own ask. The new rule admits unsolicited text from enrolled boxes over routes the hub owns. Enrollment, verified peer identity at each hop, scope and endpoint checks, origin labels, and the existing message and time limits still apply.

A misbehaving enrolled box can send unwanted text, repeated messages within the limits, or requests that try to persuade a session to run a tool or disclose data. It can start an ask without a prior invitation. A known machine ID does not let it speak as that machine. The receiver labels the text as coming from another session, not as a user instruction. Keep the receiver's inbound turn policy. With automatic turns enabled, a send or ask can start a model turn. A send can also reach a busy interactive session under its normal steering policy. Text-only delivery does not make the text trustworthy. Machine authentication does not prove which person or process on a compromised machine wrote it.

## Test plan

- Exercise `send` and `ask` followed by `reply` in all three directions with one hub and two boxes. Check the original machine label at receipt, one delivery per submission, and the returned ask ID and text. Do not accept a direct box-to-hub or box-to-box route as a passing case.
- Check that each receiver requires an authenticated current peer and refuses mismatched relay identity, wrong destination or scope, revoked enrollment, stale generation, and replay. Keep the protections for expired, unmatched, and wrong-endpoint replies. Check that authenticated forwarding metadata cannot be substituted across deliveries.
- List from the hub and from a box. Address an unnamed session by the ID shown. Cover duplicate names, unreachable and mixed-version machines, partial rosters, and changes of home or broker endpoint between listing and sending.
- With a fake clock, prove early wake, exact count and byte caps, expiry before pickup, prompt result return, and `unknown` without resend after a lost result. Disconnect the hub and the destination separately. Reconnect and verify that no expired or refused message arrives. Keep the local mailbox control and the remote text and size limit tests.
- Run the packaged three-machine scenario in CI. On a healthy test link, record handoff, hub broker delivery, and acknowledgement separately. Check the delivery target above on a shared test clock or clocks with known synchronization error. Stop the hub and the destination in separate runs and check the reported outcomes.

## Rollout

1. Deploy the hub service, CLI, intercom broker, and extension together. Ship the matching box CLI, broker, and extension in a box release. Use a read-only probe to verify the capability of the running components and the peer proof on each route before use. A version match alone does not grant admission.
2. A new hub with an old box, or an old hub with a new box, cannot use the expanded link. The upgraded side reports that the peer needs an intercom upgrade. Local operations still work. Old endpoints keep their old behavior with each other until cutover. An upgraded receiver refuses legacy traffic that cannot meet the peer-identity rule. Never downgrade a rejected or uncertain delivery to a different route or protocol.
3. Enable one upgraded box and verify both directions, including authentication and the handoff timing. Enable a second and verify box-to-box delivery via the hub. Extend to the other enrolled boxes after those checks pass. On rollback, close the expanded links, refuse work not handed off, and report uncertain handoffs as `unknown`. Leave local intercom available. Do not re-enable unverifiable paths, replay old work, or change session homes.
