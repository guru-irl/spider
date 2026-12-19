# Pi Tool Mapping

Skills speak in actions ("dispatch a subagent", "track work", "run a command", "remember a fact"). On pi with spider installed, these resolve to the single `spider` mega-tool first; pi's lowercase built-ins are the low-level fallback.

| Action skills request | spider verb (primary) | pi built-in (fallback) |
| --- | --- | --- |
| Search memory / code / sessions / work | `spider search` (including `ledger` and `status` kinds) | `grep` / `find` |
| Remember a durable fact | `spider remember` with required `justification` (staged if `[auto]`) | — |
| Recall stored facts | `spider recall` | — |
| Run a shell command | `spider exec` / `spider batch` | — (`bash` is blocked) |
| Analyze a large file without editing | `spider exec_file` | `read` (only if you will edit) |
| Index / fetch docs for search | `spider index` / `spider fetch` | — |
| Dispatch a subagent | `spider run` (single/chain/parallel/pipeline, all run in the background; `context:"fresh"\|"fork"`) | — |
| Observe subagent completion | asynchronous `spider.subagent_done` message, no wait/poll | — |
| Hand a finished stage to the next agent | `spider run { pipeline:[...], handoff:"intercom" }` | — |
| Track a promised outcome | `spider ledger` and `/ledger` | plan file / `TODO.md` |
| Invoke / distill a skill | `spider skill` | `read` the `SKILL.md` |
| Import a past session | `spider import` | — |
| Admin (stats/doctor/upstream-watch/memory/config) | `spider control <command>` | — |

## Track work with the Ledger

Create one workstream for each outcome the parent can independently verify and deliver. Use required steps for tasks that contribute to that outcome, not a separate workstream for every checklist item. A short fix can have no steps. Add the promise deliberately with `goal`, `doneWhen`, and the first `next` action:

```json
{"action":"ledger","op":"add","goal":"Ship the tools to both targets","doneWhen":"A live check passes on both targets","next":"Verify target A","steps":["Verify target A","Verify target B"]}
```

Use `list` for active work, `view` for one ID, and `steps` to get step IDs. The default is five summaries, at most 20 per page, with at most 8 KiB for text and details together. Use targeted `history`, `evidence`, or `field` reads when needed. Never automatically follow cursors into the conversation; request another page only for a specific need.

Every work write after `add` needs the work ID and last observed `expectedRevision`. Refresh the work and reconsider the change after a stale-revision error. Retry the same operation with the same input and `operationId`. If a new tool call may retry it, supply an explicit `operationId` from the start. When omitted, the host uses `tool:<toolCallId>`. Use `record` for a checkpoint and `next`, `block` for a blocker, `pause` for a deliberate pause, and `update` with a reason for changes to scope. To complete a required step, the parent supplies a `dispositions` entry with `stepId`, `disposition:"completed"`, and `result`; to remove one, use `disposition:"removed"` and `reason`.

To bind a worker to a step, put `ledger:{id,stepId,expectedRevision}` on the single run request. For a group, put the binding on each assigned task, chain step, or pipeline stage, never on the group. Replace the placeholders below with the stable work ID, step ID, and current revision obtained from the Ledger:

```json
{"action":"run","agent":"worker","task":"Verify target A","ledger":{"id":"stable-work-id","stepId":"step-id","expectedRevision":1}}
```

In one parallel request, assign each step at most once, use the same observed revision for steps of the same work, and omit `count` or set it to one. Each binding in a chain and pipeline uses its supplied revision when that stage launches. If the work changes before a later stage, the binding fails; refresh and dispatch again instead of predicting a revision. The host derives authority and run identity. It appends each assigned run's result or blocker and a `run-event` evidence reference to history once. A late result stays in history without changing the current assignment. A worker includes any additional evidence in its report for the parent to review and attach; it cannot edit the promise or deliver. Historical evidence remains in history even if current links or assignments change. Worker results and links are evidence, not step completion or delivery.

A merged change or completed plan task is not necessarily delivered. Only the owning parent can deliver, after verifying `doneWhen`. Use `deliver` with `id`, current `expectedRevision`, `outcome`, and a `verification` reference containing `kind`, `destination`, and `label`. Every required step must already be completed or explicitly removed with a reason, or be given a disposition in that call. Keep the work active with its next action until verification meets the promise.

Without Spider, keep the outcome, steps, next action, and verification evidence in the plan file or `TODO.md` instead.

## Read vs edit

Use `read` (not `spider exec_file`) when you are about to `edit` a file — the
`edit` tool must match exact text. Use `spider exec_file` only when you want
facts about a file you will **not** modify. `spider exec` is the shell; `bash` is blocked. Use `spider batch` for
multiple commands. Large output stays sandboxed and only what you print/query
enters context.

## Skill discovery

Pi scans `~/.pi/agent/skills/`, `~/.agents/skills/`, trusted project
`.pi/skills/` in cwd only and `.agents/skills/` in cwd/ancestors up to the
git root (or filesystem root when not in a repo), package `skills/` or
`pi.skills`, the settings `skills` array, and additive CLI `--skill <path>`.
Load the matching `SKILL.md` with `read` when `spider skill` is unavailable.

## Subagents and auto-wake handoff

`spider run` starts children in the background; completion is pushed as a
`spider.subagent_done` message. There is no blocking wait and no poll. For an eligible worker with automatic routing enabled, omit `profile`, `model` and `thinking`, even for harder tasks. Explicit `profile:"complex"` or `profile:"regular"`, model and thinking overrides are deliberate bypasses; use complex for a deliberate manual selection or legacy operation. Honor explicit user overrides; never copy remembered pins.

For substantial work needing a plan, after required design approval, dispatch a standalone planner:

```
{action:'run',agent:'planner',name:'migration plan',context:'fresh',skill:'writing-plans',cwd:'<absolute checkout>',task:'Plan the migration only. Goal: ... Constraints and stop rule: ... Approved spec and evidence paths: ... Base: ... Write only <absolute plan path>. Return path, decisions, risks, next checks. No subagents.'}
```

Substitute actual paths and a concrete task, not literal ellipses. Wait for completion without polling, read the returned plan and check it before implementation. Never chain a worker to the planner: a pipeline may advance after failure. Bounded investigation, implementation and independent fresh read-only review remain delegable by path without copying whole prompts or conversations.

For other multi-phase work use
`spider run { pipeline:[stageA, stageB], handoff:"intercom" }`: each stage is
a **fresh** child with the prior stage's output, not a resumed process. Set the agent, context and optional worker profile on each task, chain step or pipeline stage. `spider message { to, message }`
delivers to a live peer session; a headless child cannot be messaged or
redirected, whether already running or finished. A fix means a fresh run
from the partial tree, not a message to the original worker.

## Memory discipline

Memory is DB-as-truth: `spider remember` stores structured truths that **link
to** files/skills — never duplicate a doc or commit history. Every call needs a
`justification`: why it stays true and useful after the current task, how it
helps other agents, and why the scope is right (global means true in every
repo; otherwise repo). The reviewer checks durability, overlap and scope;
task-only details belong in the conversation. A failed review stores as
requested and states `review skipped`. Background/`[auto]` writes are staged
(fail-closed); approve with `spider control memory`.
