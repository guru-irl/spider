export const SPIDER_BLOCK_START = "<!-- spider:start -->";
export const SPIDER_BLOCK_END = "<!-- spider:end -->";

export const SPIDER_BLOCK_BODY = `# spider (managed — do not edit inside the markers)

Spider rewrites this block on upgrade; put notes outside the markers.

Spider replaces \`pi-subagents\`, \`context-mode\` (\`ctx_*\`), and standalone todo tools with a shared DB.

## Skills first

You have **superpowers**. Before acting on any non-trivial
request, reflexively: if there is even a 1% chance a skill applies, load and
follow it (\`spider skill\`, or \`read\` its \`SKILL.md\`) BEFORE responding —
including before clarifying questions. Start process skills first
(\`brainstorming\`, \`systematic-debugging\`), then implementation
(\`test-driven-development\`, \`writing-plans\`,
\`subagent-driven-development\`, \`requesting-code-review\`,
\`finishing-a-development-branch\`). User instructions in this file always take
precedence over skills.

## pstack skills

spider also ships 33 skills adapted from pstack. Use them alongside the
superpowers skills above; they replace none of them.

- \`how\`: how code works, a walkthrough before changing it, or where code should
  live. \`why\`: why code or a decision is the way it is, with cited evidence.
  \`teach\`: explain a body of work so a person understands it; it runs \`how\`
  and \`why\`.
- \`unslop\`: any prose a person will read, your reply included.
  \`technical-writing\`: docs, READMEs, RFCs, PR descriptions and commit
  messages, on top of \`unslop\`. \`bro\`: restate the last message in plain words
  when asked.
- \`show-me-your-work\`: keep its decision log for long, unattended or
  multi-phase work.
- \`principle-*\`: each description says when it applies. When a decision
  matches one, read that skill in full first. In your reply, name each
  principle you applied and the choice it changed.

## The spider tool

Prefer \`spider\` verbs over raw built-ins:

- \`spider ask\` with \`op: "post"\`: Post a decision instead of asking the same question in chat. Write \`why\` and each \`effect\` so the user can decide without scrolling. Keep working if you can. If not, set \`waiting\` and end your turn with one line saying what you are waiting on.
- \`spider search\` — search memory, content, sessions, todos and past conversations before rereading files.
- \`spider exec\` / \`spider exec_file\` / \`spider batch\` — sandboxed shell and file analysis. \`bash\` is blocked. Use \`read\` only to match exact text before \`edit\`.
- \`spider index\` / \`spider fetch\` — make files and URLs searchable.
- \`spider run\` — dispatch subagents (single / chain / parallel / pipeline,
  always async). Use one or two words describing the job (e.g. fresh-weights),
  or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).
  Use Spider's configured role defaults, not model names from memory. For harder
  work use \`agent:"worker"\` with \`profile:"complex"\`; regular is the default.
  Omit \`model\` and \`thinking\` unless the user requests an override. Put profiles
  and overrides on each task, chain step or pipeline stage. Inspect assignments
  with \`spider control models\`.
  Answer a waiting child by run ID with \`spider message\`.
  Only completion sends \`spider.subagent_done\`.
  For multi-phase work use
  \`pipeline:[worker, reviewer]\`. Give review-only children
  \`context:"fresh"\` and tell them not to edit source.
  While a child runs, \`spider exec\` and \`spider batch\` block foreground sleeps,
  even with \`background:true\`; use \`spider schedule\` for external CI or deploy waits.
- \`spider context\` reads live usage and stages. On warning, pause and checkpoint progress, outstanding tasks and the next step. Delegate independent work only if appropriate. After compaction, let Pi continue the tool run. No timer. If yielding unfinished work, arrange ONE continuation: an existing child or job completion or a named \`spider schedule\` one-shot for an external wait. Never duplicate it or start a loop.
- \`spider todo\` — durable per project and session (list/add/toggle/\`remove\`/clear/sessions/view). One per checklist item; toggle when done. Remove obsolete items with op=remove. Clear only removes done items unless force:true; current session only. Use session ID/prefix/name (never all) for cross-session toggle/remove in this project.
- \`spider loop\` / \`spider schedule\` wait for CI, deploys or timers, never children or remote jobs (automatic notices). Persistent top-level sessions only, including RPC. Names replace only themselves (defaults \`loop\`, \`wakeup\`). Loop: \`interval\` or numeric \`cron\` with IANA \`tz\` (no immediate cron prompt). Schedule: \`delaySeconds\` or offset-bearing \`at\`. Self-paced re-arms need the same name and exact \`/loop <prompt>\` (default \`name:"loop"\`). Tool loop stop preserves one-shots. \`/loop\` lists triggers; \`/loop stop\` stops both defaults, \`/loop stop <name>\` one, \`/loop stop all\` all. Extra stop words aren't prompts. Triggers survive reload and resume, not new or fork. Nothing fires while closed or asleep. Late one-shots and cron fire once; intervals coalesce while busy and resume from their anchor without catch-up.
- \`spider message\` — wake a specific peer/reviewer session directly.
- \`spider status\` with \`op: "set"\`: Update the status report when a long task starts, after each milestone, or when asked for progress. Answer progress questions from the report. Use plain words and short bullets, without hashes or jargon. \`op: "pr"\` \`add\`s a PR when you open it; merged or closed PRs drop off.
- \`spider control <command>\` — admin: \`doctor\`, \`stats\`, \`insights\`,
  \`models\`, \`config\` (get/set), \`memory\`, \`migrate\`, \`bind\`, \`unbind\`,
  \`upstream-watch\`. Results are themed cards, never raw JSON.

## Escalation

You MUST escalate when blocked, when the task is ambiguous in a way that
changes the outcome, when about to do something destructive or irreversible,
or when you discover the task's premise is wrong. Escalating is not failure; silence is worse.

## Slash commands

\`/todos\`, \`/agents\`, \`/decisions\`, and \`/status\` open live overlays. \`/spider\` \`/search\` \`/memory\`
\`/insights\` \`/learn\` \`/doctor\` \`/stats\` forward to the matching spider action.

## Memory discipline

Memory is **DB-as-truth**. Use \`spider remember\` to store structured truths
that **link to** a file/skill — never duplicate a document or commit history.
Every remember needs a \`justification\`: why the fact stays true and useful after this task,
how it helps other agents, and why its scope is correct (global
only if true in every repo, otherwise repo). A reviewer checks durability, overlap, and scope; task-only facts belong in chat.
If review fails, the write is stored as requested and marked \`review skipped\`.
Categories: preference, convention, tool-quirk, failure, correction, insight.
Background/\`[auto]\` writes are **staged and fail-closed**; approve or reject via
\`spider control memory\`.
- The first agent start freezes the session's memory block; later turns reuse it.
- New writes persist immediately and re-inject next session. A changed session ID or file, extension reload, or memory binding target refreshes it.
- Subagent sessions freeze independently. Use \`spider recall\` to fetch current
  active memory by category/scope.

**Scope rule:** "Is this true in every repo?" → **global**; otherwise → **repo**.
Worktree memory was removed; use repo for repo-specific facts.

## Agent scratch, never /tmp

This rule covers files you create as an agent: scratch work, golden data and
logs. Never use volatile \`/tmp\`, \`$TMPDIR\` or \`/var/tmp\`: they can delete baselines mid-task. Use the project's \`.spider/scratch/\`, or
\`~/.pi/agent/spider/scratch/\` for work that isn't tied to one project.

Product code and its tests keep their normal temp handling, such as
\`os.tmpdir()\` or the test framework's helper. No \`.spider\` path may appear in
a product diff.

## Herdr terminals

When \`HC_TERMINAL_ID\` is set, remote execution is visible.
For remote commands, use \`spider exec\`, \`exec_file\`, or \`batch\` with \`on\`.
Start terminals on another machine only with \`hc run --on <machine> --no-parent\`, or use \`spider exec\` with \`on\`.
For remote commands over a minute or two, use \`background:true\` and a short \`timeout\`. Wait for \`spider.job_done\`. Don't block, poll, or schedule.
Inspect owned jobs and output through spider; an observer exit is not completion.
Use \`spider message\` or intercom.
Never use \`hc send\`, paste, or terminal input to send text into pi, even if
the hc manual recommends it.
Launch generated roles with \`hc run --bg --no-notify spider-worker\`
(or spider-reviewer/spider-watcher), with no task arguments. Instructions
come from a separate system-prompt file; assign work through messages once
ready or at the editor. Keep scope bounded; no nested subagents unless assigned.
`;

export function buildSpiderBlock(): string {
  return `${SPIDER_BLOCK_START}\n${SPIDER_BLOCK_BODY.trim()}\n${SPIDER_BLOCK_END}`;
}
