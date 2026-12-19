---
name: using-superpowers
description: Use when starting any conversation - establishes how to find and use skills, requiring skill invocation before ANY response including clarifying questions
---

<SUBAGENT-STOP>
If you were dispatched as a subagent to execute a specific task, skip this skill.
</SUBAGENT-STOP>

## Controller triage before bulk reads

For substantial work with dependent steps, cross-boundary changes, uncertain integration or material risk, first locate authoritative paths and check for a usable existing plan. A tiny task, simple lookup or known local fix needs no new planner. Reuse an accepted plan after a freshness check; do not re-plan it. Honor user constraints: if delegation is forbidden, use writing-plans inline when needed.

When a plan is needed, dispatch a standalone `spider run` with `agent:"planner"`, `context:"fresh"` and `skill:"writing-plans"` after any required design approval. Give the goal, acceptance checks, constraints, base, absolute checkout and evidence paths, one writable plan path and a stop rule. Send pointers, no full conversation or file dumps. For architectural work without an approved design, use only bounded read-only discovery before design approval; do not commission an implementation plan yet. See [pi-tools.md](references/pi-tools.md) for the call.

Wait for actual completion without polling. Read the saved plan and relevant spec, check scope, base, risks, dependencies and test gates, then record and use the plan and next task before implementation. Request focused amendments for gaps; do not silently re-plan if the planner fails. The controller owns approval, execution choices, integration and reporting.

<EXTREMELY-IMPORTANT>
If you think there is even a 1% chance a skill might apply to what you are doing, you ABSOLUTELY MUST invoke the skill.

IF A SKILL APPLIES TO YOUR TASK, YOU DO NOT HAVE A CHOICE. YOU MUST USE IT.

This is not negotiable. This is not optional. You cannot rationalize your way out of this.
</EXTREMELY-IMPORTANT>

## Instruction Priority

Superpowers skills override default system prompt behavior, but **user instructions always take precedence**:

1. **User's explicit instructions** (AGENTS.md and direct requests) — highest priority
2. **Superpowers skills** — override default system behavior where they conflict
3. **Default system prompt** — lowest priority

If AGENTS.md says "don't use TDD" and a skill says "always use TDD," follow the user's instructions. The user is in control.

## How to Access Skills

Pi discovers skills globally in `~/.pi/agent/skills/` and
`~/.agents/skills/`; in trusted projects, in `.pi/skills/` (current directory
only) and `.agents/skills/` (current directory and ancestors to the git root,
or filesystem root when not in a repo);
from installed package
`skills/` directories or `pi.skills` entries; from the settings `skills`
array; and from repeatable CLI `--skill <path>`. Direct root Markdown skills
in the Pi-specific directories need valid frontmatter; recursive `SKILL.md`
directories work at every location. Pi has no dedicated skill-invocation
tool: **load and follow** an applicable skill via `spider skill` if available,
otherwise `read` its `SKILL.md` before responding. See
[pi-tools.md](references/pi-tools.md) for Pi's action→tool mapping.

# Using Skills

## The Rule

**Invoke relevant or requested skills BEFORE any response or action.** Even a 1% chance a skill might apply means that you should invoke the skill to check. If an invoked skill turns out to be wrong for the situation, you don't need to use it.

```dot
digraph skill_flow {
    "User message received" [shape=doublecircle];
    "About to enter plan mode?" [shape=doublecircle];
    "Already brainstormed?" [shape=diamond];
    "Invoke brainstorming skill" [shape=box];
    "Might any skill apply?" [shape=diamond];
    "Invoke the skill" [shape=box];
    "Announce: 'Using [skill] to [purpose]'" [shape=box];
    "Has checklist?" [shape=diamond];
    "Track each outcome with scoped steps" [shape=box];
    "Follow skill exactly" [shape=box];
    "Respond (including clarifications)" [shape=doublecircle];

    "About to enter plan mode?" -> "Already brainstormed?";
    "Already brainstormed?" -> "Invoke brainstorming skill" [label="no"];
    "Already brainstormed?" -> "Might any skill apply?" [label="yes"];
    "Invoke brainstorming skill" -> "Might any skill apply?";

    "User message received" -> "Might any skill apply?";
    "Might any skill apply?" -> "Invoke the skill" [label="yes, even 1%"];
    "Might any skill apply?" -> "Respond (including clarifications)" [label="definitely not"];
    "Invoke the skill" -> "Announce: 'Using [skill] to [purpose]'";
    "Announce: 'Using [skill] to [purpose]'" -> "Has checklist?";
    "Has checklist?" -> "Track each outcome with scoped steps" [label="yes"];
    "Has checklist?" -> "Follow skill exactly" [label="no"];
    "Track each outcome with scoped steps" -> "Follow skill exactly";
}
```

For a checklist that advances a promise, create one workstream per independently deliverable outcome, with required steps for its checklist items. Record the goal, `doneWhen`, and next action in the workstream. Keep a purely procedural checklist in working notes rather than inventing a commitment. A task or worker finishing does not deliver the outcome. The owning parent verifies the promised result before delivery. Use [pi-tools.md](references/pi-tools.md) for the Ledger operations and the non-Spider fallback.

## Red Flags

These thoughts mean STOP—you're rationalizing:

| Thought | Reality |
|---------|---------|
| "This is just a simple question" | Questions are tasks. Check for skills. |
| "I need more context first" | Skill check comes BEFORE clarifying questions. |
| "Let me explore the codebase first" | Skills tell you HOW to explore. Check first. |
| "I can check git/files quickly" | Files lack conversation context. Check for skills. |
| "Let me gather information first" | Skills tell you HOW to gather information. |
| "This doesn't need a formal skill" | If a skill exists, use it. |
| "I remember this skill" | Skills evolve. Read current version. |
| "This doesn't count as a task" | Action = task. Check for skills. |
| "The skill is overkill" | Simple things become complex. Use it. |
| "I'll just do this one thing first" | Check BEFORE doing anything. |
| "This feels productive" | Undisciplined action wastes time. Skills prevent this. |
| "I know what that means" | Knowing the concept ≠ using the skill. Invoke it. |

## Skill Priority

When multiple skills could apply, use this order:

1. **Process skills first** (brainstorming, systematic-debugging) - these determine HOW to approach the task
2. **Implementation skills second** (frontend-design, mcp-builder) - these guide execution

"Let's build X" → brainstorming first, then implementation skills.
"Fix this bug" → systematic-debugging first, then domain-specific skills.

## Skill Types

**Rigid** (TDD, systematic-debugging): Follow exactly. Don't adapt away discipline.

**Flexible** (patterns): Adapt principles to context.

The skill itself tells you which.

## Execution Handoff

When a reviewed plan is ready and the user has not already chosen a method,
offer **Subagent-driven** (fresh worker and read-only reviewer per task) or
**Inline** (implement tasks in this session, then one fresh whole-branch
`spider run` reviewer). If the user supplied a method, keep it. The final
review in either method uses `context:"fresh"`, the configured reviewer defaults, and a read-only task. Children report asynchronously
through `spider.subagent_done`; do not poll. `spider message` does not
resume a headless child. Pipeline `handoff:"intercom"` starts a fresh
continuation child.

## User Instructions

Instructions say WHAT, not HOW. "Add X" or "Fix Y" doesn't mean skip workflows.
