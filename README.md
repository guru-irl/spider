# ![SPIDER. Give pi a memory and a team.](docs/assets/readme/banner.png)

Spider is an extension for the [pi coding agent](https://github.com/earendil-works/pi). It helps you keep project knowledge between sessions, split work among agents, and see what each one is doing. It also keeps track of what each session still has to do and picks a model for each worker task. Use it in your terminal or add [Herdr](docs/guide/herdr.md) for a workspace that shows your agents side by side.

## Install

On Linux x64, prefix the GitHub tarball command below with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.

1. With Node 26 and pi 1.2.0 or later, quit pi and run this in your terminal:

   ```sh
   pi install npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
   ```

2. Start pi and run `/doctor`.

For memory review and learning, sign in to GitHub Copilot with pi's `/login`, or [choose another provider](docs/guide/configuration.md#reviewer-and-learner-models).

Spider blocks the agent's built-in `bash` tool by default. See [execution](docs/guide/using-spider.md#execution) to allow it.

On startup, Spider adds a marked block to pi's instructions, normally `~/.pi/agent/AGENTS.md`. Keep your notes outside the markers. See [data and privacy](docs/reference.md#data-and-privacy).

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

### See your agents side by side

[Herdr](docs/guide/herdr.md) is an optional terminal workspace for your pi sessions. The sidebar lists live sessions with their subagents, consoles, and running commands. Open a running subagent to read along or send it a correction. The run continues when you close its viewer.

The buttons on the right open Reports, Machines, and Notifications. Notifications lists the decisions waiting for you and the latest status updates. To set up Herdr, run `/herdr-setup` in pi and follow the [Herdr setup guide](docs/guide/herdr.md#set-up-the-integration).

![Herdr shows a chat and the Ledger in side-by-side panes, with sessions and a worker in the sidebar](docs/assets/readme/herdr.png)

### Hand off work to subagents

Give independent tasks to subagents and keep working. They run in the background and report back when they finish. You can run tasks in parallel, one after another, or as a pipeline where every stage starts with a fresh subagent. For larger work, ask a planner to write a plan first.

Run `/agents` to see active runs, or `/agents <run-id>` to open a finished one. Select a run to read its transcript. While it's running, you can usually type a message to steer it. Transcripts need pi 1.5.2, 1.6.0, 1.10.0, 1.11.0 or 1.12.0. See the [subagent guide](docs/guide/subagents.md).

![The Agents table lists each subagent's role, name, turns, time, thinking level, and task](docs/assets/readme/agents-table.png)

![A worker's full-screen transcript with a message to steer it in the chat bar](docs/assets/readme/run-view.png)

### Let spider pick the model for each task

A small edit doesn't need the same model as an open-ended design. If your session uses a GitHub Copilot model and you don't name one for the worker, spider sorts the task into one of five kinds and picks the model and thinking level for it:

![A decision tree. If you name a model, spider uses yours. If not, a decision model scores five kinds of task. If it is at least 75% sure and one kind is 20 points ahead, that kind decides the model: routine with gpt-6.1-terra at xhigh, intensive with gpt-6.1-terra at max, integration with gpt-6.2-sol at high, difficult with gpt-6.2-sol at xhigh, or architecture with gpt-6.3-astra at medium. If no kind is clearly ahead, spider takes routine.](docs/assets/readme/routing-tree.png)

The launch card shows the kind of task next to each worker's model. If spider isn't sure, it says so and uses the routine pick. If your account can't use the picked model, the launch stops with an error. To choose yourself, name a `model`, a `thinking` level, or a `profile`. To turn routing off, set `"models.workerRouting": false` in your global config.

A planner that writes a plan with the `writing-plans` skill gets the architecture pick without sorting. To sort a worker's task, spider sends up to the first 2,048 characters of its text to a Copilot classifier. That text can include names and paths. See [automatic worker routing](docs/guide/subagents.md#automatic-worker-routing).

![A launch card with three workers. Spider picked a different model and thinking level for each one.](docs/assets/readme/routing.png)

### Track work in the Ledger

The Ledger lists what each session has committed to. Every piece of work has a goal, a condition for when it's done, and a next action. It can have steps and links to evidence. The list survives compaction, so a long session doesn't lose track of what it still owes you.

When a session hands a step to a subagent, spider attaches the result to that step. Only the session that owns the work can mark it as delivered, and it has to record how it checked the result. Open `/ledger` to see active, paused, and ended work. See the [Ledger guide](docs/guide/using-spider.md#ledger).

![The Ledger lists four pieces of work. Below the list are the selected one's next action, latest result, completion condition, and steps.](docs/assets/readme/ledger.png)

### Catch up with Status

Read one page instead of the whole chat. A separate reporter usually writes the report from the Ledger, and spider checks the draft against the Ledger before publishing it. Decisions waiting for you come first, then blocked work, work in progress, and recent deliveries.

Open `/status` to read the latest report. Press `h` for earlier reports or `r` to ask for a new one. You can also tell a session how to write its reports, or have it add a summary table. See [customize reports](docs/guide/using-spider.md#customize-reports-for-one-session).

![Status lists one decision waiting for you, then a blocked release, alerts in progress, and a delivery](docs/assets/readme/status.png)

### Answer questions when you're ready

When an agent needs a decision, it posts the question with the background, the options, what each one costs, and its recommendation. It keeps working unless your answer blocks the next step.

Open `/decisions` to answer. On macOS, Option+Shift+D opens Decisions and Option+Shift+S opens Status. On other systems, use Alt instead of Option. You can [change both shortcuts](docs/guide/configuration.md#common-defaults).

![Decisions shows a question about a cache policy with its background, two options, and a recommendation](docs/assets/readme/decisions.png)

### Move a session to another machine (preview)

Start a session on your Mac and continue it on a Linux machine without opening a new chat. Run `spider roam relocate <session> <machine>` on your Mac. The conversation moves with its Ledger, status reports, and project memory. Use `mac` as the machine to bring it back. Add `--check` to see what would block a move without starting one.

Herdr shows the progress and reopens the session, in the same tab when it can. Subagents and background jobs must finish before a session can move. Your checkout and uncommitted changes stay where they are, on both machines.

Roaming is off by default. Every machine needs Herdr, and your Mac's Herdr must reach each one over SSH. Upgrade all of them together. To set it up, follow the [roaming guide](docs/guide/roaming.md). If you have an older setup, start with the [upgrade guide](docs/guide/roaming-upgrade.md). The [roaming reference](docs/reference.md#roaming-preview) lists the commands and where to find the shell executable.

![Herdr shows a session moving to build-box, with its progress in the sidebar, the machine label, and a popup](docs/assets/readme/roaming.png)

### Keep what pi learns

Save project conventions and preferences so that a new session doesn't have to rediscover them. Spider can also suggest memories and skills based on what happens in a session. Background suggestions wait for your approval. See [memory and learning](docs/guide/memory-and-learning.md).

![A pi transcript shows memory search results, a completed subagent, and a command result](docs/assets/readme/transcript.png)

### Find answers and run commands

Search your notes, indexed files and web pages, the Ledger, status reports, and past conversations in one place. For commands with a lot of output, the agent can use `spider exec` and return only the lines it needs. See [execution](docs/guide/using-spider.md#execution) and [conversation search](docs/reference.md#conversation-search).

With Herdr, the agent can also run commands, edit files, and copy files on your other machines. Long jobs report back when they finish. See [remote commands and files](docs/guide/herdr.md#run-commands-on-a-remote-machine).

### See what your agents use

Open `/usage` for a dashboard of credits and tokens by model, session, and role. If you use more than one GitHub Copilot account, it shows available balances and lets you filter by account. The terminal footer shows context use, credits, cache hits, and tokens. Prices and past account matches are estimates, not a bill. See the [usage guide](docs/guide/usage.md).

![The usage dashboard shows two account balances, daily credits, and a breakdown by model](docs/assets/readme/usage.png)

### Keep long sessions going

Spider can compact a session in the middle of a long task instead of waiting for the end of the turn. You can set a threshold per model. At 30%, for example, spider asks the agent to save its progress, at 35% it gets a warning, and at 40% spider compacts once the current tools finish. Pi then continues the task. See [compaction](docs/guide/compaction.md#during-a-tool-run).

Use `/loop` or a scheduled wakeup to have an agent check on something later, such as a CI run. See [loops and schedules](docs/guide/loop-and-schedule.md).

### Use skills

Spider includes the [superpowers](packages/superpowers/README.md) workflow skills and the [pstack](packages/pstack/README.md) skills for explanations, writing, and engineering decisions. It adds its own skills for [release notes](packages/superpowers/spider-skills/release-notes/SKILL.md), [security reviews](packages/superpowers/spider-skills/security-review/SKILL.md), and [simpler code](packages/superpowers/spider-skills/simplify-code/SKILL.md). Agents can load a matching skill before they start, and you can run one yourself with `/skill:<name>`. See [skills first](docs/guide/using-spider.md#skills-first).

![The why skill investigates stock alert paging and answers with a commit and an issue](docs/assets/readme/skills.png)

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
