# Using spider

- Start with the [README](../../README.md#install) for installation. See the [usage reference](../reference.md#usage-reference) for the full list of actions.
- Run `/doctor` after you install, rebuild, or update.
- Ask the agent to use the single `spider` tool. The examples below are written as tool calls, not terminal commands.

## Copy assistant replies

In pi's fullscreen mode (`"tuiMode": "fullscreen"`), finished assistant replies show `⧉ text` and `⧉ md` buttons. They copy plain text or the original Markdown for a code block, blockquote, section between `---` rules, or the whole reply. Markdown copies of code blocks include their fences and language tags. The buttons do not appear in regular mode or in subagents.

To turn them off, set `copyButtons.enabled` to `false` and run `/reload`:

```text
spider control command:"config" op:"set" key:"copyButtons.enabled" value:false
```

If you linked a checkout before this feature, rerun `npm run link` or `npm run dev:link` to update the shim, then reload pi.

## Skills first

- If a skill's trigger applies, load the skill before you start non-trivial work.
- Start with a process skill such as `brainstorming` or `systematic-debugging`. Then use implementation skills such as `test-driven-development` or `writing-plans`.
- Spider bundles the superpowers workflow skills and 33 adapted pstack skills. From pstack, use `how`, `why` and `teach` to explain code, `unslop` and `technical-writing` for prose, and a `principle-*` skill when its description matches a decision.
- Run `/skill:ketchup` for a catch-up on this chat and the decisions waiting on you. Run `/skill:ketchup-video` for a subtitled video catch-up.
- To list skills, run `spider skill op:"list"`. To see one, run `op:"view" name:"<name>"`, or read its `SKILL.md`.
- List and view label each skill's source as `bundled superpowers`, `bundled pstack`, or `project/agent-created`. If two sources share a name, both entries appear. Spider reads bundled skills from disk and never stores them as curation candidates.
- `/doctor` reports each bundled skills folder it resolved and how many skills it holds.
- Spider loads `.spider/skills` only when Pi trusts the project. If Pi does not protect any resources in the folder, Spider requires a saved trust decision, `--approve`, or a global `defaultProjectTrust` of `"always"`. A saved refusal takes precedence over that default. If Spider skips the folder, it shows a notice once per session. Use Pi's `/trust` command to save a decision.
- Follow the skill's whole procedure, not only its summary.
- [Data and privacy](../reference.md#data-and-privacy) covers the global managed instructions and where to keep personal notes.

## Execution

- Use `exec` when a command might print a lot. Filter the output inside the script, so that only the text you select enters the model's context.
- Execution is not an operating-system security boundary. Scripts can run commands with your user's permissions.
- To allow the built-in `bash` tool in this worktree, run `/exec-enforce off` in pi. See the [enforcement command](../reference.md#slash-commands-and-overlays) for its scope and status.
- By design, the message that blocks bash does not explain how to turn enforcement off. It points the agent to spider execution.

```text
spider exec language:"shell" code:"git log --oneline -20"
spider exec_file path:"build/output.log" language:"python" code:"print([line for line in FILE_CONTENT.splitlines() if 'ERROR' in line][:20])"
spider batch commands:[{language:"shell",code:"node -v"},{language:"shell",code:"git diff --stat"}]
```

- `exec_file` gives the script the file as `FILE_CONTENT`, and its path in `FILE_CONTENT_PATH`.
- `batch` runs commands one after another and combines their results, each capped.
- Use a plain `read` before an edit that must match exact text. For inspection that needs filtering, use execution or indexed search.
- Exec action output is capped at `10000` bytes, so printing a whole log does not get around context limits.
- Inside [Herdr](herdr.md#run-commands-on-a-remote-machine), `exec`, `exec_file`, and `batch` also take an `on` machine name to run on a configured remote machine. The command appears in the agent's console for that machine. Plain `ssh` and other SSH transports to those machines are refused. Without `on`, execution stays local. When the integration is off, a call with `on` fails instead of running locally.

### Background execution

- `background:true` writes stdout and stderr to durable files from the moment the process starts.
- If you pass `timeout` in milliseconds, a process that is still running detaches when the timeout runs out. Without a timeout, the call waits for the process to exit.
- Local background jobs keep running after the owning Herdr pane closes.
- `exitCode:null` means the process is still running or its outcome is unknown. It does not mean success. Read the returned `backgroundJob` paths to find the logs and the receipt.
- The receipt is the source of truth for how the process ended. A failed command is not a successful sample.
- Keep durable working files in `.spider/scratch/`. Each call gets a temporary scratch directory that is deleted when the call ends, so jobs launched separately must not depend on it.
- [Context package](../../packages/context/README.md) documents the receipt schema, output limits, supported languages and how long files are kept.

## Index and search

- Index reference material once, then search it instead of reading it again and again.
- `fetch` downloads pages, converts them, caches them and indexes them. It takes one URL or a batch of requests.
- Search combines matches across memory, indexed content, sessions, Ledger work and published status. Vector search works only when the native modules and the embedder are available. Ledger and status reads are scoped and paged.
- When a source changes, index it again to replace its chunks.

```text
spider index path:"docs/"
spider fetch url:"https://example.com/api-reference"
spider search query:"retry backoff" kinds:["content","memory"]
```

## Memory

- Remember durable facts, with a justification and a link to the source. Keep commitments and their progress in the Ledger.
- Use global scope only when the fact holds in every repo. Otherwise use repo scope.
- Review staged writes with `control memory sub:"pending"`, then approve or reject each one.
- [Memory and learning](memory-and-learning.md) covers storage caps, injection, reviewers and skill staging.

## Ledger

A workstream records an outcome, its completion condition, and the next action. Add one deliberately when you take on a commitment. The owning parent changes the commitment and decides when it is delivered. A worker result, a passing test, or a merged pull request does not deliver it.

The following JSON objects are separate `spider` tool calls, not shell commands. They illustrate a release with two required steps. Replace `L1`, the step IDs, and each `expectedRevision` with values returned by your own reads. Do not copy the revision numbers as a sequence.

<!-- ledger-examples:start -->
```json
[
  {"action":"ledger","op":"add","goal":"Ship the retry fix","doneWhen":"The fix passes a live retry check","next":"Review the change","steps":["Review the change","Verify the fix in use"]},
  {"action":"ledger","op":"update","id":"L1","expectedRevision":1,"reason":"Review is complete","next":"Verify the fix in use"},
  {"action":"ledger","op":"record","id":"L1","expectedRevision":2,"checkpoint":"Change merged","next":"Verify the fix in use","milestone":true,"references":[{"kind":"pull-request","destination":"https://example.com/change/42","label":"Merged change"}]},
  {"action":"ledger","op":"deliver","id":"L1","expectedRevision":3,"outcome":"The live retry check passed","verification":{"kind":"evidence","destination":"https://example.com/check/42","label":"Live retry check"},"dispositions":[{"stepId":"<review-step-id>","disposition":"completed","result":"Change reviewed"},{"stepId":"<verify-step-id>","disposition":"completed","result":"Live retry check passed"}]},
  {"action":"ledger","op":"list","state":"active"},
  {"action":"ledger","op":"view","id":"L1"},
  {"action":"ledger","op":"history","id":"L1"},
  {"action":"ledger","op":"evidence","id":"L1"}
]
```
<!-- ledger-examples:end -->

The `view` text shows the state, next action, checkpoint, and open steps with their IDs. If text is cut, use `steps` or `field` as directed to read the rest. The `list` text includes the state and next action. The `steps`, `evidence`, and `history` text includes each row's status or other context. `record` appends a checkpoint. To change the promise or its required steps, use `update` with a reason. `block` records a reason, what you are waiting for, and the next safe action. `pause` records a reason and a resume condition. Use `resume`, `reopen`, or `abandon` for those explicit transitions. Delivery requires a verification reference and a disposition for every required step.

Writes after `add` require the last observed `expectedRevision`. If a write is stale, read the item again before deciding what to do. For a retry of the same intent, reuse the same `operationId` and input. Spider uses the tool call ID when no explicit operation ID is supplied. Duplicate review may return an existing item or add the commitment with a visible warning if review was unavailable.

To assign a worker to an existing step, read the workstream and its steps first. Replace the stable work ID, step ID, and revision below with those returned by the reads. The assignment requires the stable work ID, not the `L1` display number.

<!-- ledger-assignment:start -->
```json
{"action":"run","agent":"worker","task":"Verify the fix in use","ledger":{"id":"<work-id>","stepId":"<verify-step-id>","expectedRevision":3}}
```
<!-- ledger-assignment:end -->

Spider records an assigned worker's settled result or blocker as a run-event reference. The parent reviews that fact, records any additional evidence, and remains responsible for delivery. Late results remain in history without changing the current assignment. Unassigned runs cannot create Ledger work.

`/ledger` opens the authorized work view with the list above the selected workstream's details. Use ↑ and ↓ to select work, Enter for the full details, `v` for links, and `h` for history. Use `a`, `p`, and `e` for active, paused, and ended work. PgUp and PgDn scroll details. On a short screen, Enter opens details in place of the list. The screen loads up to 50 workstreams per page. Use ← and → to move between pages when available.

The `ledger list` tool defaults to active work: Next, Ongoing, and Blocked. Use a state filter for paused or ended work. Tool lists, details, history, evidence, and search return bounded pages: five summaries by default, at most 20, and at most 8 KiB for the combined tool text and details. Request a continuation only when needed, with the same selectors and returned cursor. A session filter narrows an authorized read; it does not grant access. A display number is local to its owning session; stable IDs survive moves.

```text
spider search query:"retry fix" kinds:["ledger"]
spider search query:"merged change" kinds:["status"]
spider status op:"refresh"
spider status op:"view"
spider status op:"history"
```

`refresh` requests a report; the receipt does not mean one was published. `view` reads the latest published version and `history` reads earlier versions. `/status` opens the latest report without starting a reporter or sending a notice. Use ↑ and ↓ to select a workstream, Enter to open it in Ledger, and `v` for its published links. Use `h` for report history, `b` for blockers, `p` for tracked pull requests, and `l` for retained earlier reports when those views are available. In the live parent session, `r` requests a refresh from the latest report. The screen shows progress and updates when the report arrives. A report can lag newer Ledger facts; the freshness warning shows that distinction. PR tracking and decisions remain separate from Ledger delivery.

### Customize reports for one session

Tell the primary agent, "Lead with release blockers and show a table in every report." It can save that preference once:

```text
spider status op:"preferences" instructions:"Lead with release blockers." table:true
```

The next automatic draft uses the writing instructions. Open `/status` or run `status view` and expand the new result to see the table, even for a previous report. Earlier result cards keep their original layout. The rows come from the published workstreams. Changing the layout does not rewrite the report or send a notice.

Use `spider status op:"preferences"` to read the settings. Set `instructions:""` to clear the note or `table:false` to turn off tables. Unspecified settings stay as they are. The preferences survive compaction and resume in the same saved session. A new session or fork starts with the defaults.

## Change the accent color

Open `/color` in an interactive Pi terminal. Press ↑ or ↓ to preview a color.
In fullscreen mode, you can also click a row or use the mouse wheel. Press
Enter to save the color or Esc to restore the previous color.

Use `/color pink` to skip the picker. The color belongs to the current session
and survives reloads and restarts. Pi saves a new session to disk after its
first message, so a color set before that message does not survive quitting.
A fork inherits the color on its selected branch. Other sessions are unchanged.

Use `/color reset` to return to the default. The default is Spider blue unless
you set [`ui.accent`](configuration.md#common-defaults) in the global config by
hand. New sessions use that default.

## Subagents

- Use parallel tasks for independent work, chains for steps that must run in order, and pipelines when each step should continue in a fresh child.
- Pick models that are qualified with their provider and have working credentials. When you dispatch several items, set the thinking level on each item.
- When several writers run at once, give each its own worktree and its own dependencies.
- Use `/agents` to inspect results. Use `message` only when the run's mode and delivery state allow it. A completed run cannot resume.
- [Subagents](subagents.md) covers examples, model resolution, shutdown, survival across reloads, escalation and evidence of message delivery.
- Inside [Herdr](herdr.md#watch-and-steer-subagents), each run gets a viewer terminal and its own status. The parent session's status follows pi even while its runs are pending.

## Loops and scheduled wakeups

- Use `loop` and `schedule` to wait on external work such as CI, deploys, or timers. Do not poll subagents. Their completion notices arrive on their own.
- `/loop 5m <prompt>` runs now, then keeps one occurrence due while busy and advances to the next anchored time after delivery. `/loop <prompt>` is self-paced; its re-arm must pass `name:"loop"`. Named cron triggers, such as `cron:"0 8 * * *" tz:"Asia/Kolkata"`, start at their next occurrence, not immediately.
- Names replace only themselves. Defaults are `loop` and `wakeup`. `spider schedule` accepts a relative `delaySeconds` or offset-bearing `at`. `spider loop` without definition fields lists all triggers. Tool loop stop leaves the independent `wakeup` intact. `/loop stop` stops both defaults; `/loop stop <name>` stops one and `/loop stop all` stops every trigger. Extra stop words are never a self-paced prompt.
- These actions need a persistent top-level session. Definitions survive `/reload` and same-session resume; new sessions and forks start empty. Nothing fires while closed or asleep. Missed one-shot and cron triggers fire once, late. Intervals resume from their anchor without catch-up.
- [Loops and scheduled wakeups](loop-and-schedule.md) covers the parameters, how delays are clamped, replacement, and what happens when a loop stops during a run.

## Project setup

- Keep local databases, config, logs and scratch files out of commits. Use `.spider/scratch/` for project work, or `~/.pi/agent/spider/scratch/` for global work.
- Index the documentation you use often when you start a project.
- Worktree state and shared repository memory live in different database tiers. See [Data model](../architecture/data-model.md).
- `/bind <path>` turns a session started outside git into a worktree session. It does not automatically switch a session that already has a conflicting git context.
- Spider bundles intercom for messaging between sessions. Owned RPC steering and pipeline handoff do not need a broker.
- When switching from the separate `pi-intercom` package, remove it from user and project settings before publishing the new bundle. Reload sessions with running subagents first. Until a session reloads, its owner can steer its children. Children already running with upstream intercom remain reachable through the shared broker; children launched after migration by an unreloaded session have no cross-session route. Broker acceptance alone does not confirm delivery.
- Set the flat dotted keys as described in [Configuration](configuration.md). To diagnose a mismatch in the loaded bundle, use [Runtime lifecycle](../architecture/runtime-lifecycle.md).

## See also

- [Documentation index](../README.md).
- [Herdr integration](herdr.md).
- [Architecture overview](../architecture/README.md).
- [Feedback and learning loops](../architecture/feedback-and-learning-loops.md).
- [Contributing](../../CONTRIBUTING.md).
