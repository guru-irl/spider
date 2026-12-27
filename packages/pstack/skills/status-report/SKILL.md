---
name: status-report
description: Use when drafting a current or milestone status report from a parent's bounded Ledger snapshot.
---

# Draft a status report

Answer the progress question directly. A short headline is not a complete report: the draft must cover unchanged blockers and paused work too.

## Work from the snapshot

Use only snapshot pages and draft submission. The host supplies the writing guidance. Do not read files, use other tools, ask questions, publish, or send notifications. Do not seek facts elsewhere.

Cover every workstream the host includes: all Next, Ongoing, Blocked and Paused work, plus up to the ten most recent deliveries since the last published report. Abandoned work does not get a section. The host counts closed items and deliveries without sections since the last report and appends the sentence to the overview. Do not write those counts or guess whether one workstream replaced another. Keep the provided owner, request, covered revision, previous published version, and any other host-supplied binding with the draft. Never invent a binding.

If a page is unavailable, a continuation token or snapshot is stale, or you cannot establish complete coverage or the review count, stop. Tell the host the draft is incomplete. Do not finalize a partial draft or treat a missing page as empty.

## Compose the draft

Use the host's draft format for bounded sections. Include:

1. **Overview.** Name the work in words the reader knows. Put the most important verified result or current problem first, with its number if supplied. The first sentence is bold in Status and must stand alone. Then say what is running now and what the reader needs to do, if anything. Use up to three short sentences and about 280 characters total.
2. **Sections.** Say what was achieved or found, with the number, version or PR number if supplied, and what is happening now. Use up to two short sentences and about 240 characters total. Do not count planned steps or say what was not recorded unless it matters to the reader. If Next work has no result, write one concrete plan. Otherwise avoid repeating the fields shown beside the section.
3. Identify each overdue pause or pause changed since the previous report individually. The host counts unchanged pauses that are not due. Copy `unresolvedReviewCount` from the snapshot.

| Avoid | Write when supported by the facts |
| --- | --- |
| Two fixes are merged but not live; cleanup made progress. | The sign-in and export fixes are merged but not installed. The cleanup has removed 12 duplicate files. |
| Known failures remain pending. The alert's disposition is unverified. | The export still drops dates. The dependency alert is open. |
| No results are recorded yet; five checks remain pending. | The export test is running on Windows. |

Distinguish planned, running, tested, merged, installed and verified in use. The Next label does not prove whether anyone has started. Use current facts over older evidence and state only the scope verified. Do not infer delivery or create commitments. Omit request IDs, hashes, run IDs and script names unless the reader needs them to act.

Apply the supplied `show-me-your-work` guidance to interpret decisions, reasons, evidence, and results. Apply the supplied `unslop` and `bro` guidance to make the final draft plain and concise. Do not create a decision log or publish intermediate rewrites.
