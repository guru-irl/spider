---
name: status-report
description: Use when drafting a current or milestone status report from a parent's bounded Ledger snapshot.
---

# Draft a status report

Answer the progress question directly. A short headline is not a complete report: the draft must cover unchanged blockers and paused work too.

## Work from the snapshot

Use only snapshot pages and draft submission. The host supplies the writing guidance. Do not read files, use other tools, ask questions, publish, or send notifications. Do not seek facts elsewhere.

Page through the snapshot to account for every active workstream, every workstream whose state changed since the previous published report, and all paused work. Active means Next, Ongoing, or Blocked. Use the supplied change history or flags: a transition counts even if the state later returned to its previous value. Keep the provided owner, request, covered revision, previous published version, and any other host-supplied binding with the draft. Never invent a binding.

If a page is unavailable, a continuation token or snapshot is stale, or you cannot establish complete coverage or the review count, stop. Tell the host the draft is incomplete. Do not finalize a partial draft or treat a missing page as empty. If a complete snapshot lacks another fact, say it is unknown.

## Compose the draft

Use the host's draft format for bounded sections. Include:

1. A short overview that answers the question and leads with the changed outcome or blocker needing attention.
2. What happened and what remains ongoing. Give every active and state-changed workstream an individual entry with its ID and current state. Describe recent changes in more detail than unchanged work. Include relevant worker results under their workstreams.
3. Paused work. Identify each pause changed since the previous report individually, with its reason and resume condition. Unchanged pauses may each have a line or share a count. Attach every represented ID to the count for validation.
4. What happens next. Associate each required next action with its workstream ID. For a blocker or open decision, say who is waiting for whom, why, and the next safe action. For a pause, state the resume condition rather than implying it resumed.
5. Copy `unresolvedReviewCount` from the snapshot, normally zero.

Record each workstream once in coverage, even when it qualifies in multiple categories. A headline or next-action mention is not a second coverage entry. For each individual entry, carry its source revision, stored next action and blocker, all supplied decision IDs, and permitted reference keys with their revisions. Track each ID and source revision behind a paused count, and supply them as the host's format permits. Preserve evidence links and the scope of measurements. The host supplies final links, machine counts, decision references, and delivery states from the snapshot.

Distinguish tested, merged, installed, and verified in use. A worker's completion claim, a passing test, a merge, or an installation does not by itself establish delivery. Use the snapshot's current state and evidence. State the verified scope and what remains unknown. Do not turn a worker suggestion or external observation into a new commitment.

Reuse a previous section only when its covered IDs, source revisions, and any represented counts still match the snapshot. Otherwise draft it again. Submit sections in bounded groups with the snapshot identity and coverage needed by the host. The host validates and publishes; the draft is not a notification.

Apply the supplied `show-me-your-work` guidance to interpret decisions, reasons, evidence, and results. Apply the supplied `unslop` and `bro` guidance to make the final draft plain and concise. Do not create a decision log or publish intermediate rewrites.
