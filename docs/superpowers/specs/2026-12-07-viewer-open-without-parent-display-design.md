# Open a subagent viewer without opening its parent

## Goal

Click a roamed agent's subagent in the Mac Agents sidebar and get a working viewer, even if the parent has no usable Mac pane. If the viewer already has a pane, focus it. The click does not open, move, or close the parent. It does not start another agent or change the subagent run.

The placement and sidebar changes cover an explicit service-backed subagent open. Automatic views, consoles, native Mac viewer opens, and the parent row's action keep their current placement and actions. The pane service request, reply, and source endpoint protocol do not change.

## What happens today

An admitted source row supplies the parent and its children. The sidebar offers `open-auxiliary` for a child without an observed viewer pane. A viewer that already has a pane gets a focus action instead. The table assumes a current source row, a visible child in the expanded sidebar, and no existing viewer pane for that child. Finished children stay in the existing collapsed history.

| Condition | Parent in the sidebar today | Child and result today | Result after this change |
| --- | --- | --- | --- |
| No visible agent presentation | **Unplaced** by space, under the source by machine. The parent click can open it. | The child has an open action. `ownerPresentation` yields no address, so the service returns `view-unplaced`. | Open the child in a new local tab. Leave the parent unplaced. |
| Only a parked agent presentation | **Unplaced** by space. The parent has a reopen action. | The child has an open action. The parked presentation does not count, so the result is `view-unplaced`. | Open the child in a new local tab without reopening the parent. |
| Only a native remote pane in a remote-owned space | The admitted source row wins and remains **Unplaced** by space. With no source row, the native fallback can show a focusable parent in the remote space, but has no source children. | With a source row, the child has an open action. The native remote pane is not a Mac anchor, so the result is `view-unplaced`. | Open a Mac tab if a local space is selected. Leave the native remote pane alone. If the selected space is remote, ask the user to select a local space. |
| Parent proxy not acknowledged | A non-acknowledged presentation has no display in the projection. If the store still claims an acknowledged slot but the app no longer sees the pane, the row can show the recorded space without a focus action until reconciliation. | The child still has an open action. There is no usable address or app placement, so the result is `view-unplaced` when the app reports `owner-unplaced`. | Use the new local tab for a missing or unacknowledged slot. A failed or ambiguous app read is not proof of absence. |
| Parent pane below 60 columns or 8 rows | The parent stays in its space with its focus action. | The child has an open action. The size check in `reservePresented` returns no reservation. A parent at or above the minimum that cannot fit a split takes the existing adjacent-tab path instead. | Use a new local tab for a below-minimum parent. Keep the adjacent-tab path for a usable parent whose tab cannot fit a split. The viewer still has to meet the minimum. |
| Auxiliary limit reached | The parent and its actions do not change. | The child has an open action. A configured limit of zero returns `view-unplaced` before any launch. A full owner tab at a positive limit is not itself a refusal for an explicit open. It gets an adjacent tab. Automatic placement can return no reservation at capacity. | Keep zero disabled, keep the explicit adjacent-tab behavior at positive limits, and do not change automatic placement. A new standalone tab does not evict another pane. |
| `show` does not leave a usable viewer pane | The parent keeps its existing row and action. | The child has an open action. A null `show` result or a viewer below the minimum returns `view-unplaced`. A thrown app, focus, or acknowledgement error is a refusal or request failure, not `view-unplaced` by itself. | Report the failure on that child. Do not try another placement after a show failure. Launch no source viewer unless the local pane is acknowledged. |

`view-unplaced` is also the final `open-auxiliary` result if the actor returns no display, skips launch because the display cannot be observed, or returns a display without a matching visible acknowledged binding. The runtime returns it directly for automatic consoles. Missing, disabled, or stale source authority can instead prevent dispatch or return another reason. The current click writes errors to the sidebar-wide feed error, not to the child row.

The relevant paths are `projectPanePresentations` in `packages/herdr/assets/shared/presentations.js`, `presentedNavigation` in `packages/herdr/assets/shared/navigation.js`, `ownerPresentation` and `open-auxiliary` in `packages/host/src/herdr/pane-runtime.ts`, and `reservePresented` and `show` in `packages/herdr/src/jobs/placement.ts`.

## Options and choice

The three interaction sketches use the same starting point, a visible child beneath an unplaced parent.

| Option | What one click does | Trade-off |
| --- | --- | --- |
| A. Open the viewer in a new local tab | The parent stays unplaced. One new tab contains the viewer. With a usable parent pane, the viewer opens beside it as before. | Uses the app's existing new-tab and label adoption commands. The destination must be a proved local space, and failed adoption needs cleanup. |
| B. Open the parent, then open the viewer beside it | The parent becomes visible first. The child appears next to it, or the parent remains open by itself if the second step fails. | Uses the existing `openExistingPane` path, but adds a second layout mutation and another partial-failure case. It reverses a parent's parked state even though the user only asked for the child. |
| C. Disable the child and offer the parent action | The child says `Open the agent first`. The user then has to open the parent and click the child again. | Avoids new placement logic, but does not give the user the requested one-click open. |

Choose A. It opens only what the user clicked and gives the parent and viewer separate lifetimes. Do not fall back to B on an error. There is no new modal.

## Design

### Place a local display, not a remote terminal

The host still resolves a unique available source owner for the request's session and generation. An explicit pick of a known child of a nonlocal owner can opt into the independent tab. The existing owner-relative path still wins when the owner has a live, acknowledged local display at or above the minimum. A missing or parked presentation, an ineligible native remote pane, a missing app slot, or a below-minimum parent can take the independent path. A closing owner, ambiguous presentation, or failed layout read cannot take that path.

The placement actor uses the current focused placement in the Mac app as a local space reference, not as a split anchor. It checks that the space exists in `listSpaces`, has no machine owner, and has an unqualified local ID. A remote selection or no focused local pane gives `Select a local space and try again.` The first version does not select a different space for the user. Recheck the destination inside the existing app and local-core focus lock. If focus has moved to another space before the tab is allocated, refuse rather than switching destinations.

The actor uses `tab.new` with the explicit local space and the existing `pane` placeholder. The tab name is the child's display name without control characters, trimmed and limited to 120 characters. Use `Subagent` if the name is blank. The app supplies the tab and placeholder IDs. Write `herdr.space` and `herdr.tab` only on the verified local waiting proxy. Wait for that proxy to appear in the new tab, remove only the placeholder created for this request, and focus the proxy. A successful command receipt alone does not prove placement. Keep the existing 60-column and 8-row minimum for the acknowledged viewer pane. Only then may the actor launch or recover the viewer through the existing source endpoint and bind the proxy.

The store records the viewer's actual local slot as a `subagent` presentation. The Spaces list shows a normal tab in that local space. The viewer does not become a top-level agent. In space grouping the child stays beneath its parent, including under **Unplaced**. In machine grouping it stays with the source agent. The child can focus a pane in a different space because the focus action uses the observed viewer pane, not the parent's group. The viewer's pane header still identifies the execution source.

### Open, reopen, and close

A matching visible viewer with an observed pane gets the existing focus action. Concurrent opens of the same owner generation and run share the existing reservation and lease. After park or close, a later click uses the normal reservation path again. If the parent is still unplaced, a new placement uses the then-current local space. This change does not restore a historical standalone tab or delete an entire tab by name. The app handles the empty tab as it does for other terminal panes.

After a pane service restart, reuse a waiting display only if the existing durable claim and live app observation agree. An already visible proxy stays eligible for focus while its pane and binding are present. The service does not recover the actor's in-memory lease table or promise uninterrupted viewing. If an old lease is still active, the source's existing exclusivity check can require the user to reopen after the lease expires. A restart with an unproved launch or binding does not authorize creating or killing a second target.

### Handle an open that takes longer than the reply budget

The sidebar shows `Opening` as soon as it dispatches a child open and ignores another click on the same child while that action is pending. The 4-second reply `pending` with `operation-in-progress` means the service is still working. Do not show it as an error. Ask for a snapshot refresh and let the existing 5-second refresh cadence pick up the acknowledged viewer. Also refresh after a `complete` reply. The row is `Open` only after the current projection has both the matching binding and an actual local pane to focus. Viewer state does not replace the run's own status.

Use a 30-second observation limit measured from the click. An immediate refusal, a different pending reason such as `view-unplaced` or `inventory-unavailable`, or a transport failure shows a short reason on that row. If the service says it is still working but no pane appears by the limit, show `Viewer not confirmed. Try again.` This is a UI limit, not a cancellation or proof of failure. A later matching pane supersedes the message. Clear attempt state when the row is replaced by a new owner incarnation or the sidebar closes. Do not submit a second open automatically.

The service already reuses the queued or settled result for the same operation ID and same encoded request within a running helper. It refuses the same ID with different bytes. Entries persist while in flight and for 60 seconds after settlement, with a bounded table. The 4-second timer only races the reply. It does not cancel the work. The replay table for `open-auxiliary` is not durable across restart. Snapshot refresh is read-only and does not depend on that table. A new deliberate click may use a new operation ID under the existing actor and source checks.

These sketches show the extra viewer status separately from the run's status and the parent's location.

```text
Unplaced
  Writer
    Researcher                     [click to open]
```

```text
Unplaced
  Writer
    Researcher  Opening
```

```text
Unplaced
  Writer
    Researcher  Open               [click to focus]
```

```text
Unplaced
  Writer
    Researcher  Select a local space and try again.
```

## Failure and edge cases

- If app placement fails after a tab or label write, clean up only the verified waiting proxy placement and this request's placeholder. Reuse the existing placement repair path for a partly adopted proxy. If a command result is unknown, do not guess which tab or pane to close. Keep the waiting claim for safe recovery. Never turn an ambiguous or failed show into another automatic tab allocation.
- After source launch, distinguish a verified target from a completed bind. A failed bind must not enter the renewal batch. On a subsequent open or lease tick, retry binding the same verified live target to the same observed proxy with the same lease. Return success and renew only after the bind finishes. If the source proves the target ended, use the existing stop and relaunch path. If identity or liveness is unknown, wait without renewing the unbound view or starting another target. A source viewer the Mac cannot bind expires on the source.
- The local binding is not a cross-process transaction. If the store write succeeded but the final proxy label write failed, retry that exact binding without changing the presentation revision again. Do not re-publish a parked, closing, or ended binding under the same claim. If a restart leaves the claim and binding inconsistent, fail closed and let the lease expire. Automatic repair of that crash window is separate work.
- The first change opens the viewer without the parent display. The follow-up bind change prevents a failed bind from renewing indefinitely. Defer interpreting the aggregate `renew-viewers` reply. The reply does not identify each refused lease. Also defer distinguishing a missing target from an unavailable probe in `targetIsLive`. Neither error proves that a new launch or a destructive action is safe.
- Defer native Mac and service viewer deduplication. A roamed owner has no native Mac viewer from its owner IPC path. The selected change still uses the source lease and the existing waiting-claim and per-run deduplication rules. Do not merge rows from old and new owner generations or change retained history.

The fallback changes only how the local display gets a slot. It does not grant source authority. Keep source selection, current inventory, owner session and generation, source core and terminal incarnation, and source-side run ownership checks. Keep endpoint admission, qualified target verification, proxy claim and operation identity, pane observation before launch and bind, and attach-time input gating. An independent tab introduces no permission to manipulate the focused terminal or a remote space. Stale or ambiguous inputs fail closed.

Closing, parking, and lease expiry use the existing viewer lifecycle, with the separate viewer close and source lease clock changes required before enabling this path for roamed agents. The close rule protects an unverified source terminal from a kill. The lease clock lets an abandoned viewer expire on the source even if the Mac loses contact. Neither rule belongs in placement or the sidebar.

## Tests

- Exercise a source child with an unplaced, parked, native-only, and unacknowledged parent. Check the actual local proxy slot and the source viewer identity. Verify that the parent has the same binding and layout after the click. Check that a visible viewer focuses rather than opening again.
- Use app fakes to exercise below-minimum panes, zero and positive limits, a remote selection, focus changing, wrong or late acknowledgement, and cleanup. Check that only an observed local proxy can start a source viewer.
- Fail binding after source launch. Check that the same live target can bind without another launch, that an incomplete bind does not renew, and that unknown liveness or a hidden display never authorizes fresh work.
- Replay the shipped sidebar patches against supported app fixtures. Hold an open past the 4-second reply. Check `Opening`, no sidebar-wide error, and a later focusable `Open` row. Cover timeout, an immediate reason, a late success, a second click, and a successor generation. Keep native and console actions unchanged.
- CI covers the packaged pane service and source viewer through the isolated cross-machine view story. Use the in-process sidebar fixture for the click and the packaged story for actual placement, attach, close, and child survival. Neither fixture proves a live move across installed releases.

## Rollout

Land the explicit placement first. Finish the bind and sidebar behavior before promoting the feature for other machines. Verify the close rule and source lease clock before that promotion. Rebuild and stage the normal package with unchanged endpoint admission rules. An older sidebar keeps issuing the same request and can use the new placement. It may still report the existing pending message for a slow reply. The newer sidebar can show waiting or a reason against an older helper without a wire version change. Roll back the Mac placement and sidebar changes through the usual release procedure. No source state migration is required by this change.
