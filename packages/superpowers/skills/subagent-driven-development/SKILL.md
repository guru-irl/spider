---
name: subagent-driven-development
description: Use when executing implementation plans with independent tasks in the current session
---

# Subagent-Driven Development

Implement each task with a fresh `spider run` worker, review that task for both spec compliance and code quality with a fresh read-only reviewer, then review the whole branch. The parent records all progress in the Spider Ledger. Children receive brief, report and diff paths, not the entire plan or conversation.

**Continuous execution:** Do not ask whether to continue between tasks. Work
sequentially on a shared branch; do not run concurrent implementers there.

**Escalation overrides upstream's "only four stops" and "rulings, not stalls":**
Ledger only local, reversible decisions that cannot change the outcome, as
`Ruling: <decision> - <reason> - <cost if wrong>`. Emit `ESCALATION[question]`
for outcome-changing ambiguity, `ESCALATION[blocked]` if blocked, and
`ESCALATION[warning]` before destructive or irreversible action or if the
premise is wrong. Do not settle a plan/spec conflict that changes the result
by yourself. Questions from a headless child are handled by dispatching a
**fresh** child with the answer and partial-tree context, not messaging it.

## Choosing an Execution Method

Choose this skill for a plan with mostly independent tasks when per-task review is wanted. If the user chose **Inline**, follow [executing-plans](../executing-plans/SKILL.md) instead. Verify or create an isolated worktree with using-git-worktrees before starting; never implement on main without explicit consent.

## Setup and recovery

Read the saved plan and relevant spec, including Global Constraints and Review Focus. Follow the [Ledger plan execution protocol](../using-superpowers/references/pi-tools.md#plan-execution). Use the agreed branch (`git branch --show-current`); approval to implement is not permission to commit on main. Check shared producer and consumer interfaces and each task's test/code consistency. Record what you checked and any missing spec in the Ledger. Escalate conflicts that change the outcome; any ruling without a spec is provisional.

On resume, read the existing workstream for its revision, steps, relevant history and next action. Compare recorded ranges and partial work with `git status`, `git log`, `git diff` and `git merge-base --is-ancestor`. Skip verified tasks, rerun missing proof before completing pending tasks, and escalate contradictions rather than silently reopening steps. Regenerate missing briefs and diffs as needed.

Name the plan and Task N in each permitted task commit, and reopen the owning session first. If it is gone or the user chooses a new session, create that session's own workstream from the plan and complete only tasks whose branch commits prove the required changes and whose covering tests you rerun successfully. Recheck required gates. Do not infer approvals, rulings or review verdicts from commit subjects.

If you find an old `progress.md` for this plan, read it once, carry unfinished tasks into the Ledger and leave the file alone. It is not proof of task completion.

## Model Routing and Runtime

For eligible workers with automatic routing enabled, omit `profile`, `model` and `thinking`, even for harder tasks. Explicit `profile:"complex"` or `profile:"regular"`, model and thinking overrides are deliberate bypasses; reserve complex for deliberate manual selection or legacy operation. Honor explicit user overrides. Set any intended profile or override on each parallel task, chain step or pipeline stage. Use `spider control models` to inspect assignments; do not copy model names from memory.

`spider run` children start in the background and report via a
`spider.subagent_done` message. **There is no blocking wait or polling.**
Keep doing local ledger/report work and respond when the event arrives; never
sleep, poll a run, or claim a missing result is DONE. Headless children cannot
be messaged, redirected or resumed. `spider message` is peer delivery, **not**
a way to instruct an in-flight or finished headless child. A fix round
always runs a **fresh** child on the partial tree, supplied the brief, prior
report, findings and diff paths.

For phases fully specifiable up front, `spider run` supports
`pipeline:[worker, reviewer], handoff:"intercom"`. Each stage is a **new**
child with its own role and fresh context.
The controller supplies BASE and the absolute plan path to the worker stage;
the worker runs `bash /absolute/skills/subagent-driven-development/scripts/review-package PLAN_FILE BASE HEAD OUTFILE`, checks that the report and package exist, and hands their absolute paths and HEAD to the reviewer. The parent supplies the absolute destination. Do not advance a Ledger step based on a pipeline handoff.
Do not launch a pipeline when the worker cannot perform that handoff. Do not pipeline an unexamined finding into an automatic fix:
the controller must read the report and decide scope first.

## Task Loop

### 1. Prepare and implement

Before dispatch, record `BASE=$(git rev-parse --verify HEAD)` in the Ledger, not `HEAD~1`. Run `bash /absolute/skills/subagent-driven-development/scripts/task-brief PLAN_FILE N "$D/task-N-brief.md"` via `spider exec`. Stop on extraction failure rather than reusing an old brief. Supply the absolute brief and `"$D/task-N-report.md"` paths, scene-setting context, relevant interfaces, Global Constraints and the [implementer template](implementer-prompt.md). Never paste the whole plan or past conversation. A genuinely small batch of independent same-shape edits may share one brief and review; name every file explicitly. Workers must not dispatch nested workers or reviewers.

The brief opens with the shared plan header. Global Constraints bind the task; the rest of the header is context.

After recording BASE, refresh the workstream and check the step and any existing assignment before binding. Dispatch a single worker:

```json
{"action":"run","agent":"worker","context":"fresh","task":"Implement Task 1 from <absolute brief>; report to <absolute report>","ledger":{"id":"<work ID>","stepId":"<step ID>","expectedRevision":2}}
```

Use actual IDs and the latest revision. Run-event facts are evidence only. Wait for the completion notice, refresh the workstream and reconcile status before redispatching or completing a step. No two workers edit this branch at once.

### 2. Handle the report

- **DONE:** Verify the report, covering test evidence and commits. Generate
  `bash /absolute/skills/subagent-driven-development/scripts/review-package PLAN_FILE BASE HEAD OUTFILE` with `spider exec`; the
  script rejects empty and non-descendant ranges. Dispatch the task reviewer
  with its printed package path.
- **DONE_WITH_CONCERNS:** Read concerns. Correctness or scope concerns must
  be resolved before the review; observational concerns can be ledgered.
- **NEEDS_CONTEXT:** Supply context to a **fresh** worker, starting from the
  partial tree and prior report. Escalate if the ambiguity changes outcome.
- **BLOCKED**, missing report, or a clean exit with no result: not DONE.
  Diagnose context versus capability versus task size. Dispatch a fresh
  revised brief only if unblocked; otherwise `ESCALATION[blocked]`.

### 3. Review and fix

The task reviewer receives absolute brief, report and review-package paths
plus exact Global Constraints via [task-reviewer-prompt.md](task-reviewer-prompt.md).
Run with `agent:"reviewer"`, `context:"fresh"` and the configured reviewer model. Reviews are **read-only**: no source, index or
branch edits, no nested subagents. Require **two verdicts**, spec compliance
and task quality; resolve every `⚠️ Cannot verify from diff` yourself. Do not
pre-rate findings or ask reviewers to ignore a named defect. Reviewers read
test evidence rather than automatically re-running suites. For a batched
brief, they check every file's promised change. Ledger Minor findings for
the final review; Critical/Important and real spec gaps enter the fix loop.
A plan-mandated defect that changes the result needs `ESCALATION[question]`.

Never skip the task review; implementer self-review does not replace it.
Never fix findings yourself in the controller session: controller fixes skip
review and pollute the coordination context. Do not ignore escalations or
retry the same model without changing the brief, context or capability.
Record each deferred Minor in its own Ledger checkpoint with location and reason. At the cap, record each parked finding in its own `Ruling: <decision> - <reason> - <cost if wrong>` checkpoint.

One fix round is **one fresh worker** plus **one scoped re-review**, at most
five rounds per task. Send the open findings verbatim, the original brief,
report and diff paths, and the partial-tree state to the new worker. Name the
covering tests, require it to append its fix command/output to the report,
and capture `FIX_BASE` (the HEAD the previous reviewer saw) before the fix. Record `Task N: fix round R/5; FIX_BASE <full SHA>; open findings <list>` before dispatch. On resume, use history and git to reconcile an interrupted round before any new binding; missing files or a late worker result do not reset the cap.
Rounds 4 and 5 may deliberately use the complex worker profile. Do not assume the original worker can be resumed, even
in rounds 1 through 3. Check fix test evidence before review. Generate
`bash /absolute/skills/subagent-driven-development/scripts/review-package PLAN_FILE FIX_BASE HEAD OUTFILE`, then run a **fresh**
read-only reviewer with [re-review-prompt.md](re-review-prompt.md). It marks
each finding ADDRESSED or NOT ADDRESSED and checks the fix diff for new
breakage only. Out-of-scope observations become deferred minors, not new loop
work. Record the fix range, addressed and still-open findings, and next review in the Ledger after each round. Do not repeat a broad review for every fix.

Adjudicate only at the cap. Doing so early to end a loop pre-judges findings. At round five, stop dispatching and adjudicate **each** remaining finding. Only local reversible non-load-bearing choices can be parked with a ledgered `Ruling:` including cost if wrong. Escalate outcome-changing or load-bearing ambiguity, blocked work and irreversible actions using the severity above; do not mark an unresolved load-bearing task complete. For an approved task, record the verified range, covering test results and review verdict (including any parked findings), then complete its step at the current revision. Never advance with open unruled Critical/Important findings.

Task completion does not mean delivery. Keep the workstream active through review, merge, rollout, and any remaining checks required by `doneWhen`. The parent alone verifies the promised outcome and records delivery with a verification reference and dispositions for every required step.

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "Close enough on spec compliance" | Reviewer found gaps: fix them, or at the cap adjudicate with a ledger ruling. |
| "I'll fix it myself, dispatching is overhead" | Controller fixes pollute context and skip review. Dispatch a fresh fixer. |
| "One more round will converge" | The five-round cap is binding; adjudicate only at the cap. |
| "The reviewer will find something new anyway" | Scoped re-reviews verify fixes; untouched-code observations go to deferred minors. |
| "This finding is obviously wrong, I'll drop it" | Adjudicate only at the cap, with a ledger entry. No silent discard. |
| "The fix was small, skip the re-review" | Every fix round ends with a scoped review. |
| "Reviews slow the loop down" | Without the task review the loop is unverified churn. |
| "Ledger bookkeeping is overhead" | The ledger survives compaction and prevents redoing completed tasks. |
| "The worker spawned its own reviewer" | That duplicate is not the controller's required task-review gate. |
| "The worker escalated; retry the same brief" | Diagnose the blocker and change context or capability, or escalate. |

## Final Review and Finish

Read the plan again for closing sections outside the task briefs. Run the checks they name and compare each result with its expected outcome before preparing the final diff. Do not repeat plan authoring or handoff instructions.

After all tasks, run `bash /absolute/skills/subagent-driven-development/scripts/review-package PLAN_FILE MERGE_BASE HEAD OUTFILE`
using the recorded branch merge base (not the last task BASE). Run a **fresh**
read-only `spider run` reviewer with `context:"fresh"`, the
[whole-branch review template](../requesting-code-review/code-reviewer.md),
and absolute package, plan and spec paths. Read Ledger history and pass the reviewer the deferred Minor findings and rulings directly. Await the `spider.subagent_done` event, not a poll.

If findings remain, dispatch **one fresh fix worker** for the complete list,
with covering tests and report, then **one** scoped read-only re-review of
that fix wave using `bash /absolute/skills/subagent-driven-development/scripts/review-package PLAN_FILE FIX_BASE HEAD OUTFILE`. No second final fix wave. Ledger each
residual finding and escalate unresolved load-bearing issues; do not declare
a dirty final review clean.

Read Ledger history for every `Ruling:` and deferred Minor, not just the latest checkpoint. Report them under "Rulings I made" (with the cost if wrong) and "Deferred minors". Keep the evidence files. Then use finishing-a-development-branch.
