---
name: setup-spider
description: Use when installing spider for pi, checking an existing installation, or adding the optional Herdr integration
---

# Set up spider

Tell the user that you will check the requirements, install spider if needed, restart pi, and run the doctor. Ask whether they want spider only or spider plus Herdr. The user can add Herdr later with `/skill:setup-spider`.

[Roaming is a preview](https://github.com/guru-irl/spider/blob/main/docs/reference.md#roaming-preview). Do not set it up as part of this flow.

Show each command that changes the machine and wait for an explicit yes before running it. Do not use `sudo`, edit shell profiles or dotfiles without asking, or delete user data. Stop and report any failed check or command, with the fix or a link to the relevant instructions. Get another yes before attempting a fix that changes anything.

## Check before installing

Run these read-only checks in the environment where pi runs:

```sh
uname -s
uname -m
node --version
pi --version
pi list
```

Use Node 26 and pi 1.2.0 or later. If Node or pi is missing or the version is wrong, stop and help the user install or select the required version before continuing. Use the same Node environment for installation and pi. Spider's CI covers Linux; see the [requirements](https://github.com/guru-irl/spider/blob/main/docs/reference.md#requirements) for native modules and other platforms. For Herdr, continue only on macOS or Linux.

Inspect `pi list` for a spider package and its exact source. Also ask whether a development clone or another spider extension is already loaded, including a loader outside `pi list`. Do not load a clone and a release together. If the user wants a development clone instead of a release, check `git --version`, then follow [install a clone for development](https://github.com/guru-irl/spider/blob/main/docs/reference.md#install-a-clone-for-development), asking before each change. Stop if git is missing and help the user install it first.

## Install or use spider

For a first release install, show this exact command from the [README](https://github.com/guru-irl/spider#install) and ask for a yes:

```sh
pi install npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
```

On Linux x64, set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` in the environment of the install command, for example by prefixing the command with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`. This skips the CUDA provider's download for a CPU-only install; spider uses CPU inference. Show the complete command and ask for a yes before running it.

A first install can run while the agent is inside pi because spider is not loaded yet. After installation, ask the user to restart pi and say "continue setting up spider". Do not verify in the old process.

If spider is already loaded and needs an update or reinstall, do not run the command inside that pi process. For a release, show `pi update <source>` for an update or `pi install <source>` for a reinstall, replacing `<source>` with the exact source from `pi list`. Ask the user to quit pi and run the command in a terminal, then reopen pi and say "continue setting up spider". Use the [update instructions](https://github.com/guru-irl/spider/blob/main/docs/reference.md#install-update-and-remove) for a linked clone or a different release source. If the existing installation needs no change, continue to verification without reinstalling it.

## Verify after restart

In the restarted pi session, call the spider tool with `action: "control"` and `command: "doctor"`. If the agent cannot call that tool, ask the user to run `/doctor` in pi and share the output. Explain each failure and its fix. Ask before running a fix that changes the machine, then run doctor again. Stop if a failure remains unresolved.

## Add Herdr if requested

1. Check the [Herdr requirements](https://github.com/guru-irl/spider/blob/main/docs/guide/herdr.md#requirements), including supported `hc` and `herdr-app` versions. Point the user to [herdr.dev](https://herdr.dev) to install Herdr. Do not guess its install commands. Stop if a requirement is unmet.
2. Follow the [Herdr setup guide](https://github.com/guru-irl/spider/blob/main/docs/guide/herdr.md#set-up-the-integration). Help the user create a configuration outside any repository, starting from the [example configuration](https://github.com/guru-irl/spider/blob/main/packages/herdr/assets/config.example.json). Ask before writing the file. Do not configure remote machines or roaming in this flow.
3. Ask the user to run `/herdr-setup` in pi, or `/herdr-setup <config-file>` for a nonstandard config, and share the printed setup and doctor commands. The command prints them; it does not run setup.
4. Explain that setup runs in a plain shell and can change Herdr and pi settings, install a shell resume block, and open configured sessions. Show the printed setup command and get a yes before running it outside pi. Follow its instructions if it asks to close sessions. Stop on failure and explain its printed rollback command.
5. Show and run the printed doctor command after a yes. Explain every failure and stop if it remains unresolved. Start pi in a Herdr terminal. If Herdr reconnects after a core stop, `/reload` reconnects that session to the sidebar; if the core was replaced, start a new session in the new Herdr instance.

## First steps and undo

Offer the README's [first five minutes](https://github.com/guru-irl/spider#first-five-minutes): check `/doctor`, index project docs and try `/search setup`, save a project convention and inspect `/memory`. To track a real commitment, use `spider ledger` with `op:"add"`, `goal`, `doneWhen`, and `next`, then inspect `/ledger`. Create one workstream per independently deliverable outcome; use steps for required parts of the same outcome. The owning parent verifies the result before delivery.

If the user asks to remove spider, quit pi and use `pi remove` with the exact source shown by `pi list`. For the latest-release source, the command is:

```sh
pi remove npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
```

Show the command and get a yes before running it. Removal leaves stored data in place.

If the user asks to undo Herdr setup, do it before removing spider, from a plain shell. For a recorded upgrade checkpoint, the [undo guide](https://github.com/guru-irl/spider/blob/main/docs/guide/herdr.md#undo-an-upgrade) gives this command. Replace the placeholders with the actual installed package and absolute config paths:

```sh
node "<installed-package>/dist/herdr/cli.mjs" rollback --undo-upgrade --config "<absolute-config-file>"
```

This restores the latest upgrade checkpoint, not necessarily the state before the first setup. If no checkpoint exists or the user wants to remove the integration, consult [full rollback](https://github.com/guru-irl/spider/blob/main/docs/guide/herdr.md#remove-everything-spider-installed) instead. Show the applicable command and its effects, get a yes, and never delete stored user data.
