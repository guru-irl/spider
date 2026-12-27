---
name: subagent-driven-development
description: Use when executing implementation plans with independent tasks in the current session
---

# Subagent-Driven Development

Implement each task with a fresh `spider run` worker, review that task for both spec compliance and code quality with a fresh read-only reviewer, then review the whole branch. The controller owns the plan workspace and `progress.md`; children receive brief, report and diff **paths**, not the entire plan or conversation. The Spider Ledger separately tracks the parent's promised outcomes.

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

Choose this skill for a plan with mostly independent tasks when per-task review is wanted. If the user chose **Inline**, follow [executing-plans](../executing-plans/SKILL.md) instead. Both methods share one plan-scoped `.superpowers/sdd/` workspace and progress file. The SDD ledger below means that `progress.md`, not the Spider Ledger workstream. Verify or create an isolated worktree with using-git-worktrees before starting; never implement on main without explicit consent.

## Setup and Recovery

Read the saved plan and relevant spec, then use the plan to identify the next task before workspace setup. Recover the existing plan ledger rather than recreating the plan.

Before the first edit, check `git branch --show-current` in the execution worktree. Approval to implement is not permission to commit on the default branch. Use the agreed feature branch unless the user explicitly chose the default branch. Run helpers by absolute path from the execution worktree, even when the saved plan is in another checkout. Use numeric `Task N:` headings. Stop on a failed extraction rather than reusing an old brief.

1. Run `bash scripts/sdd-workspace PLAN_FILE` via `spider exec`. The script
   returns an absolute workspace under `<repo>/.superpowers/sdd/`, creates
   a default `.gitignore` only if absent, and records the canonical plan path in
   `plan-path`. Same-basename plans get different workspaces. Use that
   returned path for briefs, reports, logs and review packages, not a
   guessed slug. The first line of a **new** `<workspace>/progress.md` is
   `# SDD ledger — plan: <canonical plan-path value>`. Append progress below
   it. Do not overwrite an existing ledger.
2. Read the ledger **before dispatching**. A first-line plan ID must match the selected plan. If it names another plan, stop; do not reset, reuse or delete it. Tasks marked `Task N: complete` are done; do not re-run them. A last line naming a fix round resumes at the next round after verifying its commits. After compaction, check `progress.md` and `git log` for plan recovery, then read the current workstream for outstanding delivery.
3. **Legacy rule:** Check the task titles and commit ranges against this plan
   before trusting any old ledger. An existing owned scoped workspace takes
   precedence over a flat ledger. For an old flat `.superpowers/sdd/progress.md`,
   `sdd-workspace` compares a `Plan:` or identity header against this plan.
   A foreign plan is refused; move its ledger aside, never silently adopt it.
   If the header contains no plan reference and no matching `plan-path`, the
   script refuses unless invoked with `--adopt-legacy` after explicit user
   confirmation (`ESCALATION[question]`). An adopted flat workspace retains
   its progress unchanged and is never removed by cleanup. To release it,
   get approval, create `.superpowers/sdd/legacy-<name>/`, then move the flat
   `progress.md`, `plan-path` and related task/review artifacts into it, not
   the entire `.superpowers/sdd/` directory. A markerless scoped ledger is
   readable but cannot be deleted by cleanup.
4. Read the plan, spec (if supplied), Global Constraints and Review Focus. With Spider, create one Ledger workstream per independently deliverable outcome, with `goal`, `doneWhen`, `next`, and the plan's required tasks as scoped steps. Record each stable work ID in `progress.md`. On resume, read the existing workstream for its current revision and next action rather than adding a replacement. If the ID is missing, search for existing work before deciding whether to add it. Use [pi-tools.md](../using-superpowers/references/pi-tools.md) for the add, revisions, dispositions, and non-Spider fallback. Scan shared files and producer/consumer interfaces for contradictions, plus each task's internal test/code consistency. Record a row in `progress.md` for each task and each pair sharing files or interfaces. Name what you checked, what each side expects, any disagreement and the local reversible ruling. If the plan has no reachable spec, note that there; rulings without a spec are provisional. Escalate outcome-changing conflicts before Task 1. If the workspace is lost to `git clean -fdx`, reconstruct from `git log`, not memory.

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
the worker generates `review-package` from BASE..HEAD, checks that the report
and package exist, and hands their absolute paths and HEAD to the reviewer.
Do not launch a pipeline when the worker cannot perform that handoff. Do not pipeline an unexamined finding into an automatic fix:
the controller must read the report and decide scope first.

## Task Loop

### 1. Prepare and implement

Before dispatch, record exact `BASE=$(git rev-parse HEAD)` in the ledger, not
`HEAD~1`. Run `bash scripts/task-brief PLAN_FILE N` through `spider exec` and
use the plan-scoped path it prints. Name a sibling `task-N-report.md` and
supply **absolute** brief and report paths, scene-setting context, relevant
interfaces, Global Constraints, and the [implementer template](implementer-prompt.md).
Never paste the whole plan or past conversation. A genuinely small batch of
independent same-shape edits may share one brief and review, but name every
file explicitly. Implementers must not dispatch nested workers or reviewers.

The brief opens with the shared plan header. Global Constraints bind the task; the rest of the header is context.

Dispatch `spider run` with `agent:"worker"`, `context:"fresh"` and a concrete task. For a required step, bind `ledger:{id,stepId,expectedRevision}` using the stable work ID, current revision, and step ID. The host appends the result or blocker and a run-event reference to history. The worker reports additional evidence for the parent to review and attach; it cannot change the promise or deliver it. Ask for TDD RED/GREEN evidence, covering tests, self-review and report status. No two workers edit this branch at once. After dispatch, continue local work; process its terminal message when it arrives.

### 2. Handle the report

- **DONE:** Verify a real report and test evidence exist. Generate
  `bash scripts/review-package PLAN_FILE BASE HEAD` with `spider exec`; the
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
Record Minor findings as `Task N: minor (deferred): <one-liner>` so the final
review can triage them. Park only at the breaker, with the format
`Task N: parked — <finding> — Ruling: <why code stands> — <cost if wrong>`.

One fix round is **one fresh worker** plus **one scoped re-review**, at most
five rounds per task. Send the open findings verbatim, the original brief,
report and diff paths, and the partial-tree state to the new worker. Name the
covering tests, require it to append its fix command/output to the report,
and capture `FIX_BASE` (the HEAD the previous reviewer saw) before the fix.
Rounds 4 and 5 may deliberately use the complex worker profile. Do not assume the original worker can be resumed, even
in rounds 1 through 3. Check fix test evidence before review. Generate
`bash scripts/review-package PLAN_FILE FIX_BASE HEAD`, then run a **fresh**
read-only reviewer with [re-review-prompt.md](re-review-prompt.md). It marks
each finding ADDRESSED or NOT ADDRESSED and checks the fix diff for new
breakage only. Out-of-scope observations become deferred minors, not new loop
work. Append `Task N: fix round R/5 (X addressed, Y open; commits A..B)` to
the ledger after each round. Do not repeat a broad review for every fix.

Adjudicate only at the cap. Doing so early to end a loop pre-judges findings. At round five, stop dispatching and adjudicate **each** remaining finding. Only local reversible non-load-bearing choices can be parked with a ledgered `Ruling:` including cost if wrong. Escalate outcome-changing or load-bearing ambiguity, blocked work and irreversible actions using the severity above; do not mark an unresolved load-bearing task complete. For an approved task, append `Task N: complete (commits BASE..HEAD, review clean)` (or the number parked after the breaker) to `progress.md`. Record the verified result and, when applicable, the completed step in the workstream using its current revision. Never advance with open unruled Critical/Important findings.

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

After all tasks, run `bash scripts/review-package PLAN_FILE MERGE_BASE HEAD`
using the recorded branch merge base (not the last task BASE). Run a **fresh**
read-only `spider run` reviewer with `context:"fresh"`, the
[whole-branch review template](../requesting-code-review/code-reviewer.md),
and absolute package/plan/spec/ledger paths. Give it deferred minors and
rulings to triage. Await the `spider.subagent_done` event, not a poll.

If findings remain, dispatch **one fresh fix worker** for the complete list,
with covering tests and report, then **one** scoped read-only re-review of
that fix wave using `FIX_BASE..HEAD`. No second final fix wave. Ledger each
residual finding and escalate unresolved load-bearing issues; do not declare
a dirty final review clean.

Before cleanup, copy **every** ledger `Ruling:` line to the final response
under "Rulings I made" with the cost if wrong, and list deferred minors.
Only after a **clean final review**, and only for a **plan-scoped workspace**,
consider running `bash scripts/sdd-cleanup PLAN_FILE` via `spider exec`.
Deletion is destructive: emit `ESCALATION[warning]` before doing it and follow
the user's approval requirements. The script refuses legacy and sibling ledgers;
never manually remove the flat workspace or siblings. Then use
finishing-a-development-branch.
