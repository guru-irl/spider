---
name: status-report
description: Use when drafting a current or milestone status report from a parent's bounded Ledger snapshot.
---

# Draft a status report

Answer the progress question directly. A short headline is not a complete report: the draft must cover unchanged blockers and paused work too.

## Work from the snapshot

Use only snapshot pages and draft submission. The host supplies the writing guidance. Do not read files, use other tools, ask questions, publish, or send notifications. Do not seek facts elsewhere.

Cover every workstream the host includes: all Next, Ongoing, Blocked and Paused work, plus up to the ten most recent deliveries since the last published report. Abandoned work does not get a section. The host counts closed items and deliveries without sections since the last report and appends the sentence to the overview. Do not write those counts or guess whether one workstream replaced another. Keep the provided owner, request, covered revision, previous published version, and any other host-supplied binding with the draft. Never invent a binding.

If a page is unavailable, a continuation token or snapshot is stale, or you cannot establish complete coverage or the review count, stop. Tell the host the draft is incomplete. Do not finalize a partial draft or treat a missing page as empty. If a complete snapshot lacks another fact, say it is unknown.

## Compose the draft

Use the host's draft format for bounded sections. Include:

1. Write one sentence that answers “where are we?” in about 90 characters. Add a second sentence only if something needs the reader's attention.
2. Give every included active or delivered workstream an individual entry. Write one or two short sentences on what changed or where the work stands. Include relevant worker results. Do not repeat the goal, state, blocker or next action in the prose; the screen shows those beside it.
3. Identify each overdue pause or pause changed since the previous report individually. The host counts unchanged pauses that are not due.
4. Copy `unresolvedReviewCount` from the snapshot, normally zero.

Omit request IDs, hashes, run IDs or script names unless the reader needs them to act.

Distinguish tested, merged, installed, and verified in use. A worker's completion claim, a passing test, a merge, or an installation does not by itself establish delivery. Use the snapshot's current state and evidence. State the verified scope and what remains unknown. Do not turn a worker suggestion or external observation into a new commitment.

Apply the supplied `show-me-your-work` guidance to interpret decisions, reasons, evidence, and results. Apply the supplied `unslop` and `bro` guidance to make the final draft plain and concise. Do not create a decision log or publish intermediate rewrites.
