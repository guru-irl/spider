# ![SPIDER. Give pi a memory and a team.](docs/assets/readme/banner.png)

Spider is an extension for the [pi coding agent](https://github.com/earendil-works/pi). It helps you keep project knowledge between sessions, split work among agents, and see what each one is doing. Use it in your terminal or add [Herdr](docs/guide/herdr.md) for a workspace that shows your agents side by side.

## Install

On Linux x64, prefix the GitHub tarball command below with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.

1. With Node 26 and pi 1.2.0 or later, quit pi and run this in your terminal:

   ```sh
   pi install npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
   ```

2. Start pi and run `/doctor`.

Or ask your agent to set up spider:

```text
Read https://raw.githubusercontent.com/guru-irl/spider/main/skills/setup-spider/SKILL.md and follow it to set up spider.
```

See the [full install, update, and removal instructions](docs/reference.md#install-update-and-remove).

## First five minutes

1. Run `/doctor` and fix any checks that fail.
2. Ask pi to index your project's docs. Try `/search setup` to find them later.
3. Ask pi to remember a project convention and link to where it is written down. Run `/memory` to see active notes.
4. Ask pi to add a Ledger workstream with a goal, a completion condition, and a next action. Run `/ledger` to see it.
5. Ask pi to hand off a focused task. Run `/agents` to follow it, or open `/status` for the latest published report.

## What spider does

### See your agents in Herdr

[Herdr](docs/guide/herdr.md) is an optional terminal workspace for pi sessions on your machines. Its sidebar shows sessions, subagents, consoles, and commands. You can open a subagent's viewer to read its output or send a correction without stopping the run when you close the viewer.

The right rail opens Reports, Sessions, Machines, Notifications, Decisions, and Status updates. Sessions shows Ledger previews, triggers, and usage. Reports collects agent-posted files and published status reports. To set up the integration, run `/herdr-setup` in pi and follow the [Herdr setup guide](docs/guide/herdr.md#set-up-the-integration).

![Herdr shows a chat and Ledger in side-by-side panes, with sessions and a worker in the sidebar](docs/assets/readme/herdr.png)

### Hand off work to subagents

Give independent tasks to subagents. They run in the background and report back to the owning session. Use parallel tasks for independent work, a chain for sequential steps, or a pipeline when each stage needs a fresh child. A dedicated planner can write an implementation plan for the parent to review.

The dock shows active runs. Open `/agents` or press Option+Shift+Up on macOS to see the table, then select a run to read its transcript or steer a running RPC child. Use Alt instead of Option on other systems. See the [subagent guide](docs/guide/subagents.md).

![A pi transcript shows three subagent tasks and the agent dock](docs/assets/readme/subagents.png)

![The Agents table lists each subagent's role, name, turns, time, thinking level, and task](docs/assets/readme/agents-table.png)

### Route workers by task

In a session using an authenticated GitHub Copilot model, Spider can choose a model and thinking level for each worker when you omit `model`, `thinking`, and `profile`. The default assignments are:

| Work | Model and thinking |
| --- | --- |
| Routine: small edit or focused test | `github-copilot/gpt-6.1-terra:xhigh` |
| Intensive: extensive work following a known pattern | `github-copilot/gpt-6.1-terra:max` |
| Integration: bounded feature or fix using known interfaces | `github-copilot/gpt-6.2-sol:high` |
| Difficult: diagnosis or interacting constraints | `github-copilot/gpt-6.2-sol:xhigh` |
| Architecture: open-ended design with conflicting constraints | `github-copilot/gpt-6.3-astra:medium` |

In an eligible automatic session, a fresh standalone planner using `writing-plans` gets the architecture assignment without classification. The classifier receives at most the first 2,048 Unicode code points of each task, with handoff placeholders removed. The excerpt can include names and paths. If the classifier is uncertain or unavailable, Spider reports a routine fallback. If the selected model or level is unavailable, dispatch is refused. Explicit `model`, `thinking`, or `profile` choices bypass routing. To turn it off, set `"models.workerRouting": false` in your global config, normally `~/.pi/agent/spider/config.json`. See [automatic worker routing](docs/guide/subagents.md#automatic-worker-routing) for eligibility, privacy, and limits.

![A parallel launch card shows routine, integration, and architecture worker selections with their models and thinking levels](docs/assets/readme/routing.png)

### Track commitments in the Ledger

A workstream records a goal, when it is done, the next action, required steps, and evidence. The owning session can record blocked or paused work. Spider attaches assigned subagents' results to a step. Only the owner can mark work delivered after checking it and recording verification. Compaction leaves the Ledger intact and reminds the parent to check outstanding work.

Open `/ledger` to see the work list above the selected workstream's details. Use the Active, Paused, and Ended lists to find other work. See the [Ledger guide](docs/guide/using-spider.md#ledger) for assignments, evidence, and delivery.

![Ledger lists four active workstreams above the selected workstream's goal, next action, completion condition, steps, and link count](docs/assets/readme/ledger.png)

![The Ledger Links view lists two evidence links for the selected workstream](docs/assets/readme/ledger-links.png)

### Read a status report

Spider normally uses a separate reporter with the [`status-report` skill](packages/pstack/skills/status-report/SKILL.md) to draft from a Ledger snapshot. The host checks the draft against the snapshot before publishing it. A report leads with where the work stands, then covers blockers, ongoing work, and recent deliveries. A receipt for a refresh is not proof that a report was published.

Open `/status` or use the dock to read the latest report. Press `h` for history. You can set session-specific writing instructions and a table option for reports. A report can lag newer Ledger facts. See [status and report preferences](docs/guide/using-spider.md#customize-reports-for-one-session).

![Status shows a blocked release first, an ongoing workstream, a delivered workstream, and one decision waiting](docs/assets/readme/status.png)

### Ask for a decision without stopping work

An agent can post a question with context, options, trade-offs, and a recommendation. It keeps working unless the answer blocks its next step. Open `/decisions` or use the dock. On macOS, Option+Shift+D opens Decisions and Option+Shift+S opens Status. Use Alt instead of Option on other systems. Set `decisions.openKey` or `decisions.statusKey` to change or disable either shortcut, then reload. See the [command reference](docs/reference.md#spider-actions).

![Decisions shows a cache policy question, two options, their trade-offs, and a recommendation](docs/assets/readme/decisions.png)

### Move sessions between machines (preview)

From the Mac hub, use `spider roam relocate <session> <machine>` to move an eligible session between the hub and an enrolled machine, or between enrolled machines through the hub. You can bring it back with `mac` as the destination. Herdr shows the move's progress and reopens the session in its saved tab when possible.

The move carries the conversation and eligible Spider context, including Ledger work, evidence, status, and repo memory. It does not copy your checkout, Git index, or local file changes. Roaming needs Herdr and coordinated upgrades across machines. See the [roaming guide](docs/guide/roaming.md#move-a-session-onto-a-box) for enrollment, destination policy, and workspace setup.

![Herdr shows a session moving to build-box, with progress in the sidebar, machine pill, and popup](docs/assets/readme/roaming.png)

### Keep what pi learns

Save project conventions and preferences so a new session does not have to rediscover them. Spider can propose memories and skills from session activity. Background proposals wait for approval before they take effect. See [memory and learning](docs/guide/memory-and-learning.md).

![A pi transcript shows memory search results, a completed subagent, and a command result](docs/assets/readme/transcript.png)

### Search and run commands

Search memory, indexed files and web pages, past sessions, Ledger work, published status, and indexed conversations. Ask the agent to use `spider exec` for noisy commands and return only the output it needs. Conversation search excludes tool output, private reasoning, images, and subagent sessions. See [search](docs/reference.md#conversation-search) and [execution](docs/guide/using-spider.md#execution).

In Herdr, use `on` to run a command or read and edit files on a configured machine, or copy a file between machines. A detached remote background job reports its result back to its owning session. A remote request never falls back to local execution. See [remote commands and files](docs/guide/herdr.md#run-commands-on-a-remote-machine).

### See usage by account

Open `/usage` for the dashboard's account balances and usage by model, session, and role. Filter calls by account or view unattributed calls. The terminal footer shows context use, session credits, billing-month percentage when available, cache hits, and tokens. Prices and account assignments are estimates, not an exact bill. See the [usage guide](docs/guide/usage.md).

![The usage dashboard shows two synthetic account balances and a daily credits chart](docs/assets/readme/usage.png)

### Keep long sessions moving

Set an optional per-model compaction threshold to checkpoint work during a long tool run. For a 30% threshold, Spider asks the agent to record progress at 30%, warns at 35%, and compacts at the first safe completed tool batch at 40%. Pi continues after compaction, and the Ledger retains outstanding work. See [compaction](docs/guide/compaction.md#during-a-tool-run).

Use `/loop` or a named schedule to check external work such as CI. Timers survive reload and resuming the same session, but do not fire while pi is closed or the machine sleeps. Subagent completion notices arrive on their own, so do not poll them. See [loops and scheduled wakeups](docs/guide/loop-and-schedule.md).

### Use skills

Spider includes [superpowers](packages/superpowers/README.md) workflow skills and [pstack](packages/pstack/README.md) skills for explanations, writing, and engineering decisions. Run a skill with `/skill:<name>` or ask the agent to find one. Spider also ships [`release-notes`](packages/superpowers/spider-skills/release-notes/SKILL.md), [`security-review`](packages/superpowers/spider-skills/security-review/SKILL.md), and [`simplify-code`](packages/superpowers/spider-skills/simplify-code/SKILL.md). Proposed skills need approval before activation. See [skills first](docs/guide/using-spider.md#skills-first).

![The why skill investigates stock alert paging and answers with commit and issue citations](docs/assets/readme/skills.png)

## Documentation

- [Docs index](docs/README.md) and [reference](docs/reference.md)
- [Guides](docs/README.md#guides) and [Herdr integration](docs/guide/herdr.md)
- [Architecture](docs/architecture/README.md) and [contributing](CONTRIBUTING.md)

## Credits and licenses

Spider builds on these projects. [NOTICE.md](NOTICE.md) has the full notices and license texts.

- [pi](https://github.com/earendil-works/pi), the coding agent that spider extends.
- [Herdr](https://herdr.dev), the optional workspace. Parts of spider's Herdr look are adapted from Herdr's built-in mods (Apache-2.0).
- [superpowers](https://github.com/obra/superpowers) by Jesse Vincent (MIT).
- [pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan (MIT). Spider also uses scheduler and sleep guard code adapted from Michael Denyer's [pstack-claude](https://github.com/michael-denyer/pstack-claude) (MIT).
- [context-mode](https://github.com/mksglu/context-mode) by Mert Koseoglu (Elastic License 2.0), the basis of spider's sandboxed execution, content index, and search.
- [pi-subagents](https://github.com/nicobailon/pi-subagents) and [pi-intercom](https://github.com/nicobailon/pi-intercom) by Nico Bailon (MIT).
- [pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory) by Chandra Teja (MIT).
- [pi-copy-button](https://github.com/jonaslsaa/pi-copy-button) by Jonas Silva (MIT).
- [rpiv-ask-user-question](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question) by juicesharp (MIT), for the question format, validation rules, and option widgets.
- [Marked](https://github.com/markedjs/marked) (MIT, with a BSD-3-Clause notice for Markdown).
- The Dracula+ palette from [iTerm2 Color Schemes](https://github.com/mbadolato/iTerm2-Color-Schemes) (MIT), used in the Herdr theme.
- Bebas Neue (SIL Open Font License 1.1, © 2010 Dharma Type) and CaskaydiaCove Nerd Font (SIL Open Font License 1.1), used in the README images. Nerd Fonts source code uses MIT.

Spider's own code is licensed under [MIT](LICENSE). `packages/context`, and the parts of `dist/extension.js` built from it, use the [Elastic License 2.0](packages/context/LICENSE).
