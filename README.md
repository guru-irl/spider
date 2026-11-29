# ![spider](docs/assets/readme/banner.png)

Spider is an extension for the [pi coding agent](https://github.com/earendil-works/pi).
It helps you keep project knowledge between sessions, split work among agents,
and see what each one is doing. Use it in your terminal or add
[Herdr](docs/guide/herdr.md) for a workspace that shows your agents side by side.

## Install

1. With Node 26 and pi 1.2.0 or later, quit pi and run this in your terminal:

   ```sh
   pi install npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
   ```

2. Start pi and run `/doctor`.

See the [full install, update, and removal instructions](docs/reference.md#install-update-and-remove).

## What spider does

### See your agents side by side in Herdr

Group pi sessions in Herdr tabs and panes. The sidebar shows each session's
subagents, consoles, and running commands. Open a subagent's viewer to read its
live output or send it a correction without leaving your main session.
Closing the viewer does not stop the run.

The Spider panel shows what needs your attention and what's still on each
session's todo list. When you send a command to a configured machine, its
console appears under the agent that started it.

![Herdr workspace with agent panes, a subagent viewer, and the Agents sidebar](docs/assets/readme/herdr.png)

To set it up, run `/herdr-setup` in pi and follow the
[Herdr setup guide](docs/guide/herdr.md#set-up-the-integration).
Herdr is optional.

### Move a running session between machines (preview)

Use `spider roam relocate` on your Mac (the roaming hub in this preview) to
move a running pi session to another machine and back. If you started a
session on your laptop and want it to run on another machine, you can move the
session instead of opening a new chat.

Sessions on different machines can message one another. You can also stop a
session that lives on another machine with `spider roam stop`; add `--now` to
stop it immediately instead of gracefully, and run `spider roam start` to
start it again.

![Herdr showing sessions grouped by machine and a pane on another machine](docs/assets/readme/roaming.png)

Roaming needs Herdr on each machine, and your Mac's Herdr must reach each
machine over SSH. Upgrade all roaming machines together. If a move needs recovery, read the
[roaming reference](docs/reference.md#roaming-preview) before using
`spider roam set-home <session> <machine> --force`.

### Keep what pi learns

Save project conventions and preferences so a new session doesn't have to
rediscover them. Spider can propose new memories and skills from session
activity. Background proposals wait for your approval before they take effect.

![A pi transcript with spider tool results and a subagent completion card](docs/assets/readme/transcript.png)

### Hand off independent work

Give separate tasks to subagents that can work in parallel. For example, one can
review a diff while another checks the docs. Each run reports its result to the
parent session. Open `/agents` to see the runs.

![Spider showing multiple subagent runs and their statuses](docs/assets/readme/subagents.png)

### Find answers without loading whole files

Search project notes, indexed files and web pages, past sessions, and todos in
one place. Ask the agent to use sandboxed execution for noisy commands and
return only the output it needs. Keep unfinished work in a per-session todo
list you can reopen with `/todos`.

## First five minutes

1. Run `/doctor` and fix any checks that fail.
2. Ask pi to index your project's docs. Try `/search setup` to find them later.
3. Ask pi to remember a project convention and link to where it's written down.
   Run `/memory` to see active notes.
4. Ask pi to add a next step to your todo list. Run `/todos` to see it.

## Documentation

- [Docs index](docs/README.md) and [reference](docs/reference.md)
- [Guides](docs/README.md#guides) and [Herdr integration](docs/guide/herdr.md)
- [Architecture](docs/architecture/README.md) and [contributing](CONTRIBUTING.md)
- [License](LICENSE) and [third-party notices](NOTICE.md)
