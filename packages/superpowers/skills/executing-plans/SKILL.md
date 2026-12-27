---
name: executing-plans
description: Use when implementing a written plan inline in this session, with a fresh final review
---

# Executing Plans

Implement the plan yourself, task by task, in this session. No worker or reviewer per task; one fresh-context whole-branch review at the end. The plan's briefs are requirements, RED then GREEN is each task's test gate, and the Spider Ledger and git support recovery after compaction. Announce that you are implementing the plan inline. Do not pause for permission between ordinary tasks.

**Escalation takes priority over upstream's "rulings, not stalls" and "only
four stops":** Ledger only local, reversible decisions that cannot change
the outcome as `Ruling: <decision> - <reason> - <cost if wrong>`. Emit
`ESCALATION[question]` for outcome-changing ambiguity,
`ESCALATION[blocked]` when blocked, and `ESCALATION[warning]` before
destructive or irreversible action or when the premise is wrong. A plan that
contradicts the spec on the shipped outcome is a question, not a silent
ruling. Continue without an unnecessary check-in only when none applies.

## When to Use

Choose Inline when the user selected it, or when per-task subagents are not available. For per-task independent review use [subagent-driven-development](../subagent-driven-development/SKILL.md). Verify an isolated worktree with using-git-worktrees first. Never start implementation on main without explicit consent. Load test-driven-development before Task 1, and use verification-before-completion for each completion claim.

## Setup and recovery

Follow the [Ledger plan execution protocol](../using-superpowers/references/pi-tools.md#plan-execution).

A child executing inline gets the absolute evidence directory from its parent and reports commits, tests, log paths, decisions and unfinished work back; no Ledger writes, nested review dispatch or separate progress record. The parent reviews and records the result.

## Per-Task Loop

### Take the task

Capture `BASE=$(git rev-parse --verify HEAD)` before extraction and record it in the Ledger if you own the workstream. `$D` is the evidence directory from the shared protocol or supplied by the parent. Via `spider exec`, run `bash /absolute/skills/subagent-driven-development/scripts/task-brief PLAN_FILE N "$D/task-N-brief.md"` from the execution worktree, substituting the installed script path, saved plan path and task number. Read the successful brief; stop on extraction failure instead of reusing an old brief. Global Constraints in its shared plan header bind the task; the rest is context.

### Follow and verify each step

Follow the plan's steps in order under test-driven-development. For every
code or test change, start with a test actually run and observed failing for
the expected reason; then implement the minimal fix, rerun and see it pass.
Compare each command's actual output with the plan's `Expected:` result. If
the code is wrong, use systematic-debugging before fixing. If the plan is
wrong, apply only a local reversible ruling with its cost recorded, or emit
`ESCALATION[question]` for outcome-changing choices. Do not hide deviations.

The completion contract is evidence, not an impression: all brief-named
tests exist and ran, expected outputs were checked, the last full-task test
run passed, and every local deviation has a ledger `Ruling:` line. Follow
the plan's commit steps where permitted by the user's instructions. BASE
remains the SHA captured at task start, not `HEAD~1`, even for multi-commit
tasks. Never claim a task complete if the test failed or is missing.

### Complete the task

Verify `git merge-base --is-ancestor <recorded-BASE-SHA> HEAD` with the recorded SHA and inspect that SHA through HEAD. Run the full covering test command via `spider exec`, with `log` set to a fresh absolute log path:

```bash
rc=0; command args >"$log" 2>&1 || rc=$?; tail -n 5 "$log"; exit "$rc"
```

Substitute the actual command and inspect its output. The parent records the full commit range, exact command, exit code, summary and log reference. Only a verified success gets a completed disposition. A failure gets its next fix without completing the step.

Task completion is not delivery; follow the shared protocol.

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I remember what Task N says" | The brief has exact values; read it. |
| "The plan's code is right, skip watching the test fail" | A test never seen failing proves nothing. |
| "I'll run the full suite at the end instead of per step" | Per-step RED/GREEN identifies which step broke; the final run is not a substitute. |
| "The plan is wrong, I'll just do the right thing" | Ledger the ruling, or escalate if the decision changes the outcome. |
| "I'll write ledger lines after a few tasks" | Compaction does not wait; record each task promptly. |
| "Let me check in before the next task" | Ordinary tasks continue without a progress prompt; escalation still takes precedence. |
| "I read my own diff; the final reviewer is redundant" | Author and reviewer have different blind spots. Never skip the fresh final review. |
| "Tests should pass, the change was trivial" | Run them and inspect the real result. |
| "Inline means I can skip the final review" | Inline removes per-task review, not the final review. |
| "The reviewer said Minor, so it's Minor" | Re-grade by impact on a reasonable user. |
| "The fix is obvious, no need for a failing test" | RED then GREEN is the evidence it was fixed. |
| "I'll fix minors too" | Ledger deferred minors instead of expanding scope without approval. |

## Final Review and Rulings

This is the parent's gate. A child returns its evidence to the parent instead of dispatching a reviewer or delivering the work.

Read the plan again for closing sections outside the task briefs. Run the checks they name and compare each result with its expected outcome before preparing the final diff. Do not repeat plan authoring or handoff instructions.

After all tasks, generate
`bash /absolute/skills/subagent-driven-development/scripts/review-package PLAN_FILE MERGE_BASE HEAD OUTFILE`
with the recorded branch merge base and `$D/final-BASE..HEAD.diff` as OUTFILE, replacing BASE and HEAD with actual SHAs. The script refuses empty or
non-descendant ranges. Retrieve all rulings and deferred Minors using the shared protocol. Run a **fresh** review-only `spider run` with
`agent:"reviewer"`, `context:"fresh"`, a concrete task and the configured reviewer defaults. Supply the absolute review-package,
plan and spec paths, deferred Minor findings and rulings, Review Focus and Global Constraints, and
[code-reviewer.md](../requesting-code-review/code-reviewer.md). Reviewers
must not edit source, index, HEAD or branch, or dispatch nested subagents.
Children run in the background and report via `spider.subagent_done`; do
not poll or block on a nonexistent wait command. A pipeline handoff starts
a fresh child, not a resumed one. `spider message` cannot redirect a
headless reviewer already running.

Never skip the fresh final review or replace it with your own read of the
branch diff. Read its findings and its "Declined to judge" list. Re-grade
by impact on a reasonable user, not by whether the spec named that input.
Record each deferred Minor with location and reason and each `Ruling:` in its own checkpoint. Fix Critical and Important
findings in **one** inline wave, each with a test you actually saw RED then
GREEN and a green full suite afterwards. Before fixing, record `Final fix wave; FIX_BASE <full SHA>; findings <list>` with the current HEAD and findings. Record each test name and outcome
in the ledger. Any remaining load-bearing finding or outcome-changing
"Declined to judge" item requires `ESCALATION[question]` or
`ESCALATION[blocked]`, not an unreviewed success claim. There is no second
fix wave; do not claim the final review clean while its gate is open.

Retrieve the final rulings and deferred Minors using the shared protocol. Report them under "Rulings I made" (with the cost if wrong) and "Deferred minors". Keep the evidence files. Then use finishing-a-development-branch.
