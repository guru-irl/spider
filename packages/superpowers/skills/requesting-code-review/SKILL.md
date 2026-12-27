---
name: requesting-code-review
description: Use when completing tasks, implementing major features, or before merging to verify work meets requirements
---

# Requesting Code Review

Request a code reviewer via `spider run` to catch issues before they cascade. The reviewer gets precisely crafted context for evaluation — never your session's history. This keeps the reviewer focused on the work product, not your thought process.

**Core principle:** Review early, review often.

## When to Request Review

**Mandatory:**

- For a saved plan, follow its execution method and project review cadence. Do not add a second task review. Both methods finish with one whole-branch review.
- After completing major feature
- Before merge to main

**Optional but valuable:**

- When stuck (fresh perspective)
- Before refactoring (baseline check)
- After fixing complex bug

## How to Request

**1. Get git SHAs:**
```bash
BASE_SHA=$(git merge-base origin/main HEAD)  # or another justified base
HEAD_SHA=$(git rev-parse HEAD)
```

**2. Run the code reviewer:**

`spider run { agent: "reviewer", context: "fresh", task: "Review [specific range] against [requirements] using code-reviewer.md; report findings" }` — fill the template at [code-reviewer.md](code-reviewer.md) as the concrete task. Use the configured reviewer defaults unless the user requests an override. The fresh reviewer never inherits your session history.

Use a pipeline only when the reviewer's task can be written up front; when the worker's run ends, spider spawns a fresh reviewer with the worker's final output as `{previous}`. Findings require a newly dispatched fix stage; `spider message` cannot resume a finished child or redirect a running one.

**Placeholders:**

- `[DESCRIPTION]` - Brief summary of what you built
- `[PLAN_OR_REQUIREMENTS]` - What it should do
- `[BASE_SHA]` - Starting commit
- `[HEAD_SHA]` - Ending commit

**3. Act on feedback:**

- Fix Critical issues immediately
- Fix Important issues before proceeding
- Note Minor issues for later
- Push back if reviewer is wrong (with reasoning)

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'll just review the diff myself instead of dispatching a reviewer" | You're the coordinator — reviewing the diff inline burns the context window you need to keep driving the work. Dispatch a fresh `spider run` reviewer: the diff and the evaluation live in its context, and only the findings come back to you. |
| "The reviewer needs my whole session history to understand the change" | Hand it precisely crafted context, never your session's history. That keeps the reviewer on the work product, not your thought process. |

## Red Flags

**Never:**

- Skip review because "it's simple"
- Ignore Critical issues
- Proceed with unfixed Important issues
- Argue with valid technical feedback

**If reviewer wrong:**

- Push back with technical reasoning
- Show code/tests that prove it works
- Request clarification

See template at: [code-reviewer.md](code-reviewer.md)
