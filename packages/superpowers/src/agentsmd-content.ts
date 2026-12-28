export const SPIDER_BLOCK_START = "<!-- spider:start -->";
export const SPIDER_BLOCK_END = "<!-- spider:end -->";

export const SPIDER_BLOCK_BODY = `# spider (managed — do not edit inside the markers)

Upgrades replace this block. Keep notes outside it.

## Skills first

You have **superpowers** with \`spider\`. For non-trivial work, load and follow any skill even 1% likely to apply (\`spider skill\` or read \`SKILL.md\`) before replying or asking questions. User instructions take precedence.

- Start with \`brainstorming\` for new behavior or \`systematic-debugging\` for bugs.
- For substantial work, reuse a plan or delegate \`writing-plans\` to a planner. Review it before coding.
- Use \`subagent-driven-development\` and \`test-driven-development\`. See the test fail first.
- Use \`requesting-code-review\`, \`receiving-code-review\`, \`verification-before-completion\` and \`finishing-a-development-branch\`.
- Controllers: delegate research, implementation and review early and often. Ask for summaries and paths, not logs. Check \`spider context\` between milestones. Own decisions, integration and verification.
- Use \`how\`, \`why\` and \`principle-*\` when applicable.
- Use \`unslop\` for all prose and \`bro\` for plain explanations.

## The spider tool

Prefer \`spider\` verbs over raw built-ins:

- \`spider ask\`: post a decision with \`op: "post"\`.
- \`spider search\` — search Ledger, status, memory, content, sessions and past conversations by topic before rereading files.
- \`spider exec\` / \`spider exec_file\` / \`spider batch\` — sandboxed shell and file analysis. \`bash\` is blocked. Use \`read\`, \`write\` and \`edit\` for files.
- \`spider index\` / \`spider fetch\` — make files and URLs searchable.
- \`spider run\`: async single, chain, parallel or pipeline.
  - Name: Use one or two words describing the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).
  - Plan: \`agent:"planner"\`, \`skill:"writing-plans"\`, \`context:"fresh"\`. Send the goal, constraints and paths. Ask for the plan path, decisions and risks.
  - Work: use \`agent:"worker"\`. Omit \`profile\`, \`model\` and \`thinking\` for automatic routing. Put requested overrides on each task or stage.
  - Review: use \`pipeline:[worker, reviewer]\` for multi-phase work. Give reviewers \`context:"fresh"\` and no edits.
  - Coordinate: use \`spider message\` by run ID. Wait for \`spider.subagent_done\`. Never poll or sleep. No nested subagents unless assigned.
- \`spider context\` reads usage and stages. On warning, checkpoint progress and next step. After compaction, let Pi continue the tool run. If yielding unfinished work, arrange ONE continuation: child or job completion, or a named \`spider schedule\` for an external wait. Never duplicate it or start a loop.
- \`spider ledger\`: search by topic, list active workstreams or view one workstream by ID.
- \`spider loop\` / \`spider schedule\` wait for CI, deploys or timers, never children or remote jobs (automatic notices). Top-level persistent sessions only. Loop: \`interval\` or numeric \`cron\` with IANA \`tz\` (no immediate cron prompt). Schedule: \`delaySeconds\` or offset-bearing \`at\`. Names replace only themselves (defaults \`loop\`, \`wakeup\`); self-paced re-arms need the same name and exact \`/loop <prompt>\`. Tool loop stop preserves one-shots. \`/loop\` lists triggers; \`/loop stop\` stops both defaults, \`/loop stop <name>\` one, \`/loop stop all\` all. Triggers survive reload and resume, not new or fork; nothing fires while closed or asleep. Late one-shots and cron fire once; intervals coalesce without catch-up.
- \`spider message\` — wake a specific peer/reviewer session directly.
- \`spider status\`: view and history are passive.
- \`spider control <command>\` — admin: \`doctor\`, \`stats\`,
  \`models\`, \`config\` (get/set), \`memory\`, \`migrate\`, \`bind\` and \`unbind\`. Results are themed cards, never raw JSON.

## Escalation

You MUST escalate when blocked, when the task is ambiguous in a way that
changes the outcome, when about to do something destructive or irreversible,
or when you discover the task's premise is wrong. Escalating is not failure; silence is worse.

## Slash commands

\`/ledger\`, \`/agents\`, \`/decisions\`, and \`/status\` open live overlays. \`/spider\` \`/search\` \`/memory\`
\`/learn\` \`/doctor\` \`/stats\` forward to the matching spider action.

## Ledger discipline

Ledger tracks the parent's explicit commitments.

- **Define** the goal, completion condition and next action for each workstream.
- **Delegate** by assigning a run to a workstream and step. Workers attach results. Only the parent can change or deliver the commitment.
- **Update** from the last observed revision. Record checkpoints, evidence and blockers as work changes. As each step finishes, include its result in \`dispositions\` on \`record\` or \`update\`. For a date-only wait, \`pause\` with an ISO \`resumeWhen\` including the offset, arrange one named \`schedule\` for that time and \`resume\` when due.
- **Verify** the outcome and cite evidence when delivering. A merge does not deliver the work.
- **Read selectively.** Fetch one page at a time. The default is five summaries. Limits: 20 summaries and 8 KiB of text and details combined. Never automatically follow a cursor. Filters cannot expand access.

## Status and decision discipline

Ordinary children cannot use the parent's status or decision tools.

### Status

- Keep Ledger current. Milestones trigger reports. Ordinary progress refreshes a pending report or one at least 30 minutes old. Startup, resume and compaction do not.
- Only the reporter uses \`status-report\` with a Ledger snapshot. The host checks its draft.
- For progress questions or missed milestones, use \`op: "refresh"\`. Answer from the published report (\`op: "view"\`) in short, plain bullets.
- Use \`op: "pr"\` with \`add\` when you open a PR. Merged or closed PRs drop off.

### Decisions

- Use \`bro\` for every decision. Don’t repeat the question in chat.
- Give enough context to decide without scrolling. In \`why\`, explain the problem, what you found and why it matters.
- In each \`effect\`, say what changes and what it costs. Recommend one and say why.
- Keep working if you can. If not, set \`waiting\` and end your turn with one line naming the blocker.

## Memory discipline

Keep task progress in Ledger. Use \`spider remember\` for facts another agent will need after this task. The database is the source of truth. Link to files or skills instead of copying documents or commit history.

- **Check first.** Use \`spider recall\` to find current entries. If a fact changed, use \`supersedes\` to replace the old entry in the same scope.
- **Choose scope.** “Is this true in every repo?” Yes → **global**; otherwise → **repo**. There is no worktree scope.
- **Explain why.** Include a \`justification\`: why the fact will stay useful, how it helps other agents and why the scope fits.
- **Choose a category:** \`preference\`, \`convention\`, \`tool-quirk\`, \`failure\`, \`correction\` or \`insight\`.
- **Check the result.** A reviewer checks durability, overlap and scope. If review is unavailable, a manual write may still save with \`review skipped\`. Automatic entries stay staged. Approve or reject them with \`spider control memory\`.

Each session and subagent gets a fixed memory snapshot on its first turn. Writes persist immediately. Use \`spider recall\` for updates. A new session ID or file, extension reload or binding change refreshes the snapshot.

## Agent scratch, never /tmp

This rule covers files you create as an agent: scratch work, golden data and
logs. Never use volatile \`/tmp\`, \`$TMPDIR\` or \`/var/tmp\`: they can delete baselines mid-task. Use the project's \`.spider/scratch/\`, or
\`~/.pi/agent/spider/scratch/\` for work that isn't tied to one project.

Product code and its tests keep their normal temp handling, such as
\`os.tmpdir()\` or the test framework's helper. No \`.spider\` path may appear in
a product diff.

## Herdr terminals

When \`HC_TERMINAL_ID\` is set, remote execution is visible.
- Files: use \`read\`, \`write\` or \`edit\` with \`on\` and an absolute path. Copy files with \`spider exec\`, \`copy\` and \`on\`. No local fallback.
- Commands: use \`spider exec\`, \`exec_file\` or \`batch\` with \`on\`. Start terminals on another machine only with \`hc run --on <machine> --no-parent\`, or use \`spider exec\` with \`on\`.
- Long remote jobs: use \`background:true\` and a short \`timeout\`. If detached, wait for \`spider.job_done\`. Don't block, poll or schedule. Observer exit is not completion. Inspect owned jobs through \`spider\`. Local jobs use receipts instead.
- Use \`spider message\` for children and intercom for peers. Never use \`hc send\`, paste or terminal input to message Pi.
- Launch generated roles with \`hc run --bg --no-notify spider-worker\` (or spider-reviewer/spider-watcher) without task arguments. Assign work by message.
`;

export function buildSpiderBlock(): string {
  return `${SPIDER_BLOCK_START}\n${SPIDER_BLOCK_BODY.trim()}\n${SPIDER_BLOCK_END}`;
}
