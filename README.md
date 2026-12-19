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

## What spider does

### See your agents side by side in Herdr

Group pi sessions in Herdr tabs and panes. The sidebar shows each session's subagents, consoles, and running commands. Open a subagent's viewer to read its live output or send it a correction without leaving your main session. Closing the viewer does not stop the run.

The Spider panel shows what needs your attention and a bounded preview of each session's active Ledger work. When you send a command to a configured machine, its console appears under the agent that started it.

Use the right rail to open Reports, Sessions, Machines, or Notifications. In Reports, switch from **Current space** to **All** to see reports from every space. Sessions shows Ledger work, triggers, and usage. Notifications shows decisions and status updates for the active space when session feeds include them. Hover at the top of the work area to reveal the tabs.

Click a notification to focus its session's pane and open Decisions or Status. Use **Dismiss** to clear one notice or **Clear all** to clear the list.

![Herdr with two agent panes, the Agents sidebar, and Dismiss and Clear all controls in Notifications](docs/assets/readme/herdr.png)

To set it up, run `/herdr-setup` in pi and follow the [Herdr setup guide](docs/guide/herdr.md#set-up-the-integration). Herdr is optional.

### Move a running session between machines (preview)

Use `spider roam relocate` on your Mac (the roaming hub in this preview) to move a running pi session to another machine and back. If you started a session on your laptop and want it to run on another machine, you can move the session instead of opening a new chat.

Sessions on different machines can message one another. You can also stop a session that lives on another machine with `spider roam stop`; add `--now` to stop it immediately instead of gracefully, and run `spider roam start` to start it again.

In Herdr, the sidebar and the pane's machine pill show the current phase and elapsed time. The popup checks off finished phases. When the session arrives, the pill names its new machine and Herdr reopens the session in the same tab. If a move fails, the popup shows a reason and a next step.

![Herdr shows a session moving to build-box. The sidebar, machine pill, and popup show its progress.](docs/assets/readme/roaming.png)

![Move popups report a session's arrival and show how to retry a failed copy.](docs/assets/readme/move-outcomes.png)

Roaming needs Herdr on each machine, and your Mac's Herdr must reach each machine over SSH. Upgrade all roaming machines together. If you have an older roaming setup, follow the [roaming upgrade guide](docs/guide/roaming-upgrade.md). See the [roaming reference](docs/reference.md#roaming-preview) for the controls.

### Keep what pi learns

Save project conventions and preferences so a new session doesn't have to rediscover them. Spider can propose new memories and skills from session activity. Background proposals wait for your approval before they take effect.

![Spider's startup update row and a pi transcript with memory search results, a completed subagent, and an exec result](docs/assets/readme/transcript.png)

### Hand off independent work

Give separate tasks to subagents that can work in parallel. For example, one can review a diff while another checks the docs. Each run reports its result to the parent session.

The dock above the chat bar shows the name and elapsed time for one active agent. If several agents are active, it shows counts by role in their role colors. Press Option+Shift+Up or run `/agents` to open the full-screen Agents table.

![The row above the chat bar counts active reviewers, workers, and other agents](docs/assets/readme/subagents.png)

![The full-screen Agents table lists each agent's role, name, turns, time, thinking level, and task.](docs/assets/readme/agents-table.png)

Select an agent and press Enter to open its transcript full screen. Type a message in the chat bar to steer the running agent. With an empty draft, press Esc to return to the table. To stop the run, press Alt+X twice.

![The full-screen stock limits transcript with a steering draft in the chat bar](docs/assets/readme/run-view.png)

### Find answers without loading whole files

Search project notes, indexed files and web pages, past sessions, Ledger work, and published status in one place. Ask the agent to use sandboxed execution for noisy commands and return only the output it needs. Open `/ledger` to see the current session's commitments and next actions.

### Ask for a decision without stopping work

In a session with a Decisions screen, the agent can post a question with the context and trade-offs you need to answer it. The agent keeps working unless the decision blocks its next step. Posting a decision or publishing a status report sends a notice in Herdr.

The Ledger records commitments and their evidence. Only the owning parent can mark work delivered after verification. After compaction, Spider reminds the agent to check the Ledger for outstanding work.

Ledger includes the [`status-report` skill](packages/pstack/skills/status-report/SKILL.md). The reporter uses a read-only snapshot to draft a status update covering what changed, what’s blocked or paused, and what happens next. For example, if a fix is installed on two machines but verified on only one, the report says which check remains. Spider checks the draft against the snapshot before publishing it.

Status shows the latest dated report and whether newer facts exist. The `ketchup` skill reads the report and open decisions before reading the chat.

Open Decisions or Status from the dock, with `/decisions` or `/status`, or with Option+Shift+D or Option+Shift+S on macOS. Use Alt instead of Option on other systems. To remap or turn off either shortcut, set `decisions.openKey` or `decisions.statusKey` and reload.

![Decisions shows two questions about stock changes. Status shows both questions under Waiting on you and the latest progress for two sessions.](docs/assets/readme/decisions-status.png)

## Skills included with spider

Spider ships its own skills and two collections adapted to pi and the `spider` tool. Spider's instructions ask the agent to load a matching skill before it acts, and you can run one yourself with `/skill:<name>`.

![The why skill investigates stock alert paging and answers with commit and issue citations](docs/assets/readme/skills.png)

- [superpowers](https://github.com/obra/superpowers) by Jesse Vincent: 14 workflow skills, including brainstorming, writing plans, test-driven development, systematic debugging, and requesting and receiving code review. See the [skill list](packages/superpowers/README.md).
- [pstack](https://github.com/cursor/plugins) by Lauren Tan, through Michael Denyer's [pstack-claude](https://github.com/michael-denyer/pstack-claude) port: 33 skills. `how`, `why`, and `teach` explain code and the decisions behind it, `unslop` and `technical-writing` tighten prose, `ketchup` catches you up on a long chat, and 24 short engineering principles guide everyday choices. See the [skill list](packages/pstack/README.md).

Both collections keep upstream's wording except where it names another host's tools: subagents start through `spider run` and commands run through `spider exec`. The pstack copies also name model roles instead of model IDs and drop references to pstack skills that spider doesn't ship. [UPSTREAM.md](packages/pstack/UPSTREAM.md) records each pstack file as kept, changed, or removed. `spider control upstream-watch` checks both upstreams and returns commits to review; it does not create Ledger work or merge anything.

Spider also ships two skills under the [MIT license](LICENSE):

- Run [`/skill:release-notes`](packages/superpowers/spider-skills/release-notes/SKILL.md) to prepare a changelog or review a release draft.
- Run [`/skill:security-review`](packages/superpowers/spider-skills/security-review/SKILL.md) to review a change or component for security risks.

Spider loads `.spider/skills` only when Pi trusts the project. If Pi does not protect any resources in the folder, Spider requires a saved trust decision, `--approve`, or a global `defaultProjectTrust` of `"always"`. A saved refusal takes precedence over that default. If Spider skips the folder, it shows a notice once per session. Use Pi's `/trust` command to save a decision.

## First five minutes

1. Run `/doctor` and fix any checks that fail.
2. Ask pi to index your project's docs. Try `/search setup` to find them later.
3. Ask pi to remember a project convention and link to where it's written down. Run `/memory` to see active notes.
4. Ask pi to add a Ledger workstream with a goal, a completion condition, and a next action. Run `/ledger` to see it.

## Run compatibility tests

Before `npm test` or an individual compatibility test, prepare both pinned schema 14 sources from local Git objects. Run these commands in Bash from the checkout root, then run tests in the same shell:

```bash
archives=$(GIT_NO_LAZY_FETCH=1 bash scripts/ci/roam-v14-source.sh --offline) || exit 1
{ read -r ROAM_V14_SOURCE && read -r LEDGER_V14_SOURCE; } <<< "$archives" || exit 1
export ROAM_V14_SOURCE LEDGER_V14_SOURCE ROAM_V14_REQUIRED=1
[[ -d "$ROAM_V14_SOURCE" && -d "$LEDGER_V14_SOURCE" && "$ROAM_V14_SOURCE" != "$LEDGER_V14_SOURCE" ]] || exit 1
```

The offline command never fetches. If a pinned commit is missing, obtain its Git objects before rerunning the command. Each run creates clean archives under the checkout's ignored `.spider/scratch` directory.

## Documentation

- [Docs index](docs/README.md) and [reference](docs/reference.md)
- [Guides](docs/README.md#guides) and [Herdr integration](docs/guide/herdr.md)
- [Architecture](docs/architecture/README.md) and [contributing](CONTRIBUTING.md)

## Credits and licenses

Spider builds on these projects. [NOTICE.md](NOTICE.md) has the full notices and license texts.

- [pi](https://github.com/earendil-works/pi), the coding agent that spider extends.
- [Herdr](https://herdr.dev), the optional workspace. Parts of spider's Herdr look are adapted from Herdr's built-in mods (Apache-2.0).
- [superpowers](https://github.com/obra/superpowers) by Jesse Vincent (MIT).
- [pstack](https://github.com/cursor/plugins) by Lauren Tan and [pstack-claude](https://github.com/michael-denyer/pstack-claude) by Michael Denyer (MIT).
- [context-mode](https://github.com/mksglu/context-mode) by Mert Koseoglu (Elastic License 2.0), the basis of spider's sandboxed execution, content index, and search.
- [pi-subagents](https://github.com/nicobailon/pi-subagents) and [pi-intercom](https://github.com/nicobailon/pi-intercom) by Nico Bailon (MIT).
- [pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory) by Chandra Teja (MIT).
- [pi-copy-button](https://github.com/jonaslsaa/pi-copy-button) by Jonas Silva (MIT).
- [rpiv-ask-user-question](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question) by juicesharp (MIT), for the question format, validation rules, and option widgets.
- [Marked](https://github.com/markedjs/marked) (MIT, with a BSD-3-Clause notice for Markdown).
- The Dracula+ palette from [iTerm2 Color Schemes](https://github.com/mbadolato/iTerm2-Color-Schemes) (MIT), used in the Herdr theme.
- Bebas Neue (SIL Open Font License 1.1, © 2010 Dharma Type) and CaskaydiaCove Nerd Font (SIL Open Font License 1.1), used in the README images. Nerd Fonts source code uses MIT.

Spider's own code is licensed under [MIT](LICENSE). `packages/context`, and the parts of `dist/extension.js` built from it, use the [Elastic License 2.0](packages/context/LICENSE).
