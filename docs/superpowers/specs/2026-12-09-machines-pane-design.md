# Machines pane design

## Goal

Show, in the right panel, whether each machine is reachable, whether its tunnel is up, which Herdr version it runs and which spider release it is on. The pane reads only what the Mac already knows. It never contacts another machine and never changes anything.

## Entry point

The right rail gets a Machines button below Sessions, with a monochrome server icon from the same icon set as the other rail buttons. Pressing it opens the Machines view in the right panel, the same way Sessions and the notification filters do. Pressing it again hides the panel. The view is per space, like the others.

## The view

A header reads `MACHINES` with a summary such as `6 of 10 connected`. Below it is one row per machine, in a stable order: this machine first, under its own computer name, then the machines in the order Herdr lists them.

Each row shows:

- a dot: green when connected, amber when unreachable, grey when unknown;
- the machine name;
- a release pill on the right with the short release id (seven hex characters), or `none` when the machine has no spider release;
- a second line: `tunnel up`, `tunnel down`, `direct` or `via command`, then `Herdr <version>`, then how long the machine has been in its current state (`for 3h`) when Herdr knows it;
- when unreachable, a third line with Herdr's reason, cut to one line, with the full text in the tooltip.

When the machines are on more than one release, a footer lists each release id with its machine count, so an older release stands out.

## Data

The pane runs one command every 10 s, and only while the view is shown: `spider herdr machines --json` (the Herdr CLI the panel already runs). The command:

1. runs `hc machine ls --json` for each machine's name, target, state, reason, Herdr version and the time of the last state change;
2. reads the local roaming configuration, read only, and takes each machine's release id from its installed release path, joined by machine name;
3. resolves each target's address with `ssh -G <target>`, which prints the configuration and opens no connection. For loopback hosts and ports, it reads one local listening-socket snapshot using `netstat`; a matching listener is `tunnel up` and an absent listener is `tunnel down`. It opens no connection. A non-loopback address is `direct`, and a machine added with a command is `via command`;
4. prints one JSON reply with a version field, a bounded list of machines and an error list.

The whole command has a 5 s budget. A snapshot is unavailable if netstat fails or its output has neither a `Proto` header nor a TCP line; in that case, a connected loopback machine is `up`, a refusal for the same host and port is `down`, and other cases are `unknown`. A valid snapshot takes precedence over Herdr’s report.

## Safety

- The command itself writes nothing; `ssh -G` evaluates the user's own ssh configuration, as every ssh call does.
- Before invoking `hc`, the command checks that the local core is running. If the core stops between that check and the call, `hc` may start it again. The pane runs only while Herdr is open, so the core is normally already running.
- Every input is local: Herdr's own output and local configuration files. Output strings are capped and rendered as text only.
- `ssh -G` never connects. The tunnel check reads local listening sockets and opens no connection.
- No machine names, hosts or paths are written into the product. The pane shows what the user's own configuration contains.

## Failure and edge cases

- `hc` missing or failing: the view shows one line saying machine status is unavailable, with the error in the tooltip.
- No roaming configuration: releases show `none`; everything else still works.
- A machine with a release but not in Herdr's list: shown with a grey dot and `not added to Herdr`.

## Out of scope

Repair actions (reconnect, restart a tunnel), per-machine agent counts and load. They can follow later.

## Releases

A spider release has no human version, so the pill shows the first seven hex characters of the release archive's sha256, which is how roaming names an installed release.

- This Mac shows its own build commit, read from the newest live spider process record. The command checks the PID and verifies the start identity when the record has one.
- The command reads `<globalRoot>/roam/releases.json`, a version 1 map of archive digests to `commit`, `builtAt` and `recordedAt`. It shows the recorded commit where known.
- Of the recorded digests that machines actually run, the release with the latest `builtAt` is newest. Machines on it get a plain pill; other releases get an amber pill and an older mark in the footer.
- If no running release has a recorded build time, `newest` is null for every release. Pills are plain and the footer groups releases without an older mark. Staging archives are not evidence of release order.
- The version 1 `releases` array counts peers. If the local build links to a recorded release that no peer shares, the array adds that release with a count of one. The footer labels it `this machine`. An unlinked local build does not form a release group.

## Testing

- The command: a fake `hc`, fake ssh configuration and a fake local listening-socket snapshot cover connected, unreachable, tunnel up and down, direct, via command, missing configuration and the command budget.
- The view: the existing panel test harness renders the rows, the footer, the unavailable state and the rail button's pressed state.
