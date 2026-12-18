# @spider/ledger

The Ledger stores a parent session's commitments, evidence, and published status in its authorized worktree database. A workstream has a goal, a completion condition, a next action, a revision, and optional required steps. The [Ledger guide](../../docs/guide/using-spider.md#ledger) gives tool-call examples.

## Ownership and changes

The host supplies the owner and current authority. A caller cannot obtain access by choosing a project, session, display number, or workstream ID. Only the owning parent can add or revise a commitment, change its state, or mark delivery. The host records qualifying results and blockers from an assigned run as run-event references. A worker cannot change the promise or deliver it.

Next, Ongoing, and Blocked are active states. Paused and ended work remains readable through filters. Delivery requires a verification reference and a disposition for every required step. A test, worker result, decision, or merge does not itself mark delivery. Historical references remain with the work after an open pull-request tracker drops a merged or closed request.

Changes use a work revision to reject stale writes. A retry of the same intent uses the same operation identity and input. Explicit additions go through duplicate review; an unavailable reviewer does not silently discard the commitment. The receipt or work item shows any skipped-review warning.

To request an urgent status update for an open decision in this session, add a reference such as `{"kind":"decision","destination":"D12","label":"Choose a date"}` to active work. Use the exact decision ID. Only the first link to that decision on the workstream triggers the update. Posting a decision alone still sends its own alert.

## Reads and status

Reads return at most five summaries by default, capped at 20, with an 8 KiB limit for the combined encoded tool text and details. Request a continuation only when needed and repeat the same selectors. A cursor is scoped to the reader and snapshot. Search can find Ledger work and published status; a dated search selects `ledger`, `status`, or both.

A status report is a dated publication based on a validated Ledger snapshot. A request to refresh is not a publication receipt. Passive reads do not start a reporter or send a notice. Earlier published versions and their evidence remain unchanged, and the latest report can lag newer facts. Pull-request tracking and decisions are separate from Ledger delivery.

## Database upgrade

Sync every replica before upgrading the machines together. On the first writable open, Spider upgrades the database to schema 15. It converts each open todo into a workstream for the owning parent session. Completed todos do not become verified deliveries. Existing reports remain readable as history.
