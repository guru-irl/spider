# Spider reference

- [Requirements](#requirements), [install, update, and remove](#install-update-and-remove), [remove stored data](#remove-stored-data)
- [Usage reference](#usage-reference), [configuration](#configuration)
- [Data and privacy](#data-and-privacy), [subagents](#subagents), [background learning](#background-learning)
- [Sandboxed execution](#sandboxed-execution), [Herdr and roaming](#herdr), [troubleshooting](#troubleshooting)

Spider is a [pi coding-agent](https://github.com/earendil-works/pi) extension for memory, search, Ledger work, subagents, execution, web fetch, and skills. It adds one `spider` tool and stores its data in local SQLite databases. It replaces `pi-subagents`, `context-mode`, and the standalone todo tool.

## What spider adds

- Save reviewed notes globally or for one repository. Each session gets a fixed snapshot of those notes in its prompt.
- Search memory, content, sessions, Ledger work, and published status.
- Keep per-session commitments, evidence, and next actions in the Ledger.
- Run child tasks in the background, individually or as parallel tasks, chains, or pipelines.
- Execute scripts and filter their output before it enters the model's context.
- Fetch, index, and import reference material for later searches.
- Use bundled skills and propose new ones. Proposed skills wait for approval in a staging queue.
- Propose memory and skills from session activity through background learning.
- Set opt-in [compaction thresholds](guide/compaction.md) per model. Spider can summarize the parent session and limit the files listed in its summary.
- Define [loops and scheduled wakeups](guide/loop-and-schedule.md) with names and wall-clock due times. Interval, cron, self-paced, and one-shot triggers survive reload and same-session resume.
- Use [Herdr integration](guide/herdr.md) for remote execution, agent consoles, subagent viewers, and the spider panel inside a Herdr terminal workspace.

Spider bundles the superpowers workflow skills and 33 skills adapted from [pstack](../packages/pstack/README.md). The pstack set includes `how`, `why`, `teach`, `ketchup`, `ketchup-video`, writing guidance and decision principles. `spider skill` lists and views both collections next to project skills, and shows each skill's source even when names overlap. Background curation never touches bundled skills.

## Requirements

- Spider supports macOS and Linux, including WSL. On other platforms, hot reload is unavailable. Restart Pi to load a new release.
- Use Node 26 to install spider and run pi, so native modules use the same ABI. Development pins `26.4.0`, and all CI workflows use `26.4.0`. The package declares `>=22.19.0`, but CI does not test lower versions. Messages between machines need `22.23.4` or a later 22 release, or `26.4.0` or a later 26 release.
- For local and hub installs, use pi `1.2.0` or later, including `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, and `@earendil-works/pi-tui`. Development and tests use the versions pinned in the root [`package.json`](../package.json). Roaming boxes run the exact pi version pinned by their Spider release.
- Spider uses `better-sqlite3`, a Node addon, and `sqlite-vec`, a platform library. Build the addon for pi's Node ABI.
- If no native prebuild is available, `better-sqlite3` needs Python and a C or C++ toolchain for `node-gyp`.
- CI runs on Linux. The workflows do not cover other operating systems.
- Memory review and background learning use `github-copilot/gpt-6-luna` by default. Skill review uses the same model at xhigh thinking.

## Install, update, and remove

### Install a release

Spider distributes tarballs through [GitHub releases](https://github.com/guru-irl/spider/releases). You do not need an npm account. Quit pi before installing or changing its native dependencies.

If the release is available on npm, install it with `pi install npm:@guru-irl/spider`. The registry install uses the tested dependency tree without a CUDA skip variable only if npm advertises the shrinkwrap for that version. To check a specific version, replace `0.2.0` below. Use the GitHub tarball instructions if the check does not return `true`.

```bash
VERSION=0.2.0
curl -fsS -H 'Accept: application/vnd.npm.install-v1+json' 'https://registry.npmjs.org/@guru-irl%2fspider' |
  jq -e --arg version "$VERSION" '.versions[$version]._hasShrinkwrap == true'
```

For the GitHub tarball commands below, Linux x64 users still need to prefix `pi install` and `pi update` with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`. npm does not use a dependency's shrinkwrap when you give it a tarball URL. Spider uses CPU inference.

To install the latest release, run:

```bash
pi install npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
```

To have an agent guide the setup instead, give it this prompt:

```text
Read https://raw.githubusercontent.com/guru-irl/spider/main/skills/setup-spider/SKILL.md and follow it to set up spider.
```

To pick up a newer release from the same URL, quit pi and run the update command. To remove an installation that uses the latest-release URL, quit pi and use the same source:

```bash
pi update npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
pi remove npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz
```

A version-specific URL stays on that release. If you already installed from one, run the `pi install` command above to switch to the latest-release URL. If the latest release has no alias yet, use the version-specific command on its release page.

To pin a specific release, choose a version from the [releases page](https://github.com/guru-irl/spider/releases). Replace `replace-with-release-version` below with its version number without the leading `v`:

```bash
VERSION=replace-with-release-version
pi install "npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/download/v${VERSION}/guru-irl-spider-${VERSION}.tgz"
```

Keep `@guru-irl/spider@` before the URL. Pi needs the package name to find the installed extension. Run `pi list` to see the configured source. After installation or an update, start pi again and run `/doctor` to check the installation. Each release includes `SHA256SUMS` for its tarball. See the [release verification instructions](release-process.md#install-or-verify-the-release).

To reinstall the same pinned version, quit pi and run the same `pi install` command again. `pi update` normally skips a version that is already current. To change versions, run `pi install` with the new release's command. Pi replaces the entry for the same package name. Start pi again after either change.

To remove the pinned release package, quit pi and run the following command with `VERSION` set as above:

```bash
pi remove "npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/download/v${VERSION}/guru-irl-spider-${VERSION}.tgz"
```

### Install a clone for development

Use a clone if you want to change spider or build it yourself. Do not load a clone and a release package at the same time. On Linux x64, prefix `npm ci` with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.

```bash
git clone https://github.com/guru-irl/spider.git
cd spider
npm ci
npm run link
```

`npm ci` installs development dependencies, checks native modules, and runs the `prepare` build, including the bundle checks. `npm run link` writes `~/.pi/agent/extensions/spider.ts`, a loader file that points at the clone's `dist/extension.js`. It also removes an existing development loader and links `~/.local/bin/spider` to the built roaming CLI. It refuses to replace an unrelated command. Add `~/.local/bin` to your shell's `PATH` if needed. Run `/reload` in pi or start a new process, then run `/doctor` to check the bundle, native modules, databases, and config.

The [roaming preview](#roaming-preview) describes the shell controls for moving sessions.

Keep the clone at its linked path. See [Linked shims](architecture/runtime-lifecycle.md#linked-shims) for loading precautions and fallback behavior. Direct `pi install git:` installs are not supported. Pi omits development dependencies, which spider needs to build the unbundled source.

To update the clone, run `git pull` inside it. If `package-lock.json` changed, quit pi, run `npm ci`, then start pi again. Otherwise, run `npm run build`. Sessions started before automatic reload was available need one manual `/reload` to enable it. After that, idle interactive parent sessions reload automatically when a verified build is ready. Set `reload.auto` to `false` to turn this off. Watch builds do not write a ready stamp, so reload them manually.

Automatic reload waits for open pi prompts and spider overlays, running spider and shell commands, unanswered intercom asks, organism drains and curation, chains and pipelines, and loop or schedule triggers due within a minute. Pending skill reviews resume after the reload, and ordinary background runs can continue. `/spider-reload` skips the quiet-period wait but keeps these checks. A manual `/reload` can still interrupt work.

Pi does not expose the state of built-in selectors, so an open `/model`, `/tree` or `/settings` selector can close during an automatic reload. If a shell command fails before pi records its result, automatic reload stays blocked; after checking the command, use `/reload` to clear it. If `/doctor` reports `RESTART NEEDED`, restart pi instead. Reload refreshes the bundle, not dependencies or native modules.

To remove a linked clone, run `npm run unlink` in the clone. If you used `npm run dev:link`, also run `npm run dev:unlink`. Then quit pi and delete the clone.

### Remove stored data

Neither install path removes local databases or the managed instructions in `~/.pi/agent/AGENTS.md`. Remove the managed block described under [Data and privacy](#data-and-privacy), then restart pi if needed. To remove all stored data, also delete `~/.pi/agent/spider/`, `<git-common-dir>/spider/`, and `<worktree>/.spider/` in each repository you used. The [data table](#data-and-privacy) lists what each location holds.

## Usage reference

See [Using spider](guide/using-spider.md) for tasks and examples.

### Example tool calls

Run `/doctor` and fix any failures it reports. The examples below are tool calls for the agent, not terminal commands.

Ask the agent to index reference material and search it:

```text
spider index path:"docs/"
spider search query:"deployment steps"
```

Add a deliberate commitment, then open `/ledger`:

```text
spider ledger op:"add" goal:"Fix retry handling" doneWhen:"The retry regression test passes" next:"Write the regression test"
spider ledger op:"list"
```

[Using spider](guide/using-spider.md#ledger) includes revision, assignment, evidence, delivery, and status examples.

Save a lasting project fact with a reason and a source:

```text
spider remember scope:"repo" category:"convention" content:"Use the test gate in package.json" link:"package.json" justification:"The gate remains useful after this task; other agents need it; it is specific to this repository."
```

To replace an active note, add `supersedes:["<uuid-or-unique-prefix>"]` to a foreground `remember` call. Each target must be active and in the same scope. An unknown, ambiguous, inactive, or out-of-scope target rejects the call without a write. Spider subtracts the targets' sizes when checking the cap, then archives the targets and inserts the new note atomically. The reviewer still checks durability, usefulness, and scope. Explicit replacement also works when review is unavailable. Staged and automatic writes do not support `supersedes`, and approving a staged write never archives related entries. See [Memory and learning](guide/memory-and-learning.md).

Use `/memory` to read notes and `/agents` to inspect child runs. Before non-trivial work, load a skill that applies. Run `spider skill op:"list"` to find one.

### `spider` actions

| Action | Use |
| --- | --- |
| `search` | Search memory, content, sessions, Ledger work, published status, and past conversations. Filter with `kinds`. |
| `remember` | Propose durable memory with `content`, `category`, and `justification`. Optional `supersedes` replaces active entries in the same scope, given as UUIDs or unique prefixes. |
| `recall` | Read active memory. Filter by `query`, `category`, or `scope`. |
| `exec` | Run a script with `language` and `code`. |
| `exec_file` | Load a file into a script for analysis. |
| `batch` | Run a sequence of commands. |
| `index` | Index a file, a directory, or content you pass in. |
| `fetch` | Fetch and index URLs. Use `force:true` to skip the cache. |
| `run` | Start a child task, `tasks`, `chain`, or `pipeline`. |
| `kill` | Stop a run by ID, prefix, name, or `id:"all"`. |
| `ledger` | Add and revise work, record checkpoints and evidence, change state, or read bounded work pages. |
| `skill` | `list`, `view`, `distill`, `add`, `approve`, or `reject`. |
| `import` | Import local pi session transcripts. |
| `message` | Send text to a peer session, or steer an RPC child that this session owns. |
| `ask` | Post, update, withdraw, or list decisions. Posting needs an interactive session with a Decisions screen. |
| `status` | Read reports with `view` or `history`, request one with `refresh`, or submit a structured draft with `set`. Use `preferences` for writing instructions and tables, and `pr` for pull requests. |
| `loop` | Define a named interval, zoned `cron`, or self-paced trigger. Cron has no immediate first prompt. Omit definition fields to list triggers. `stop:true` stops only the named loop and its re-arm, not an independent one-shot. |
| `schedule` | Define a named one-shot with `delaySeconds` or offset-bearing `at`. Relative delays clamp to 60 through 3600 seconds. Replace or cancel only that name. Re-arm a self-paced loop with its exact name and prompt. |
| `control` | Run the administrative commands below. |

### Ledger and status

A Ledger workstream belongs to its owning parent session. Active states are Next, Ongoing, and Blocked. Paused and ended work remains available through filters. Only the parent can revise or deliver the commitment. Delivery requires verification and a disposition for each required step. A worker result, a decision, a passing test, or a merge does not mark delivery.

Reads default to five summaries and cap a page at 20. The combined encoded text and details are limited to 8 KiB. Use the returned cursor with the same operation and selectors for another page. Search kinds `ledger` and `status` find work and exact published reports within the caller's authorized scope. For dated search, select `ledger`, `status`, or both. `since` is inclusive and `until` is exclusive. Filters and IDs do not grant access.

A status report is a dated publication based on a Ledger snapshot. `status op:"refresh"` requests an update; its receipt does not establish publication. If the latest version already covers the current facts, refresh names that version instead of drafting another one. Spider copies each section from its latest checkpoint, outcome or completion condition, and uses one model call for the overview. `status op:"view"` reads the latest publication, and `op:"history"` lists earlier versions. A status read does not publish or notify. A later fact can make the latest report stale. Earlier reports and their evidence references remain unchanged. Older status reports are separate, authorized read-only history, not Ledger publications. Reports pruned by older versions are not reconstructed from conversations.

`status op:"preferences"` reads the active parent session's settings. If the saved settings are unreadable, this call returns an error and reports use defaults. Include `instructions` for a writing note of up to 512 UTF-8 bytes after trimming, `table` for a boolean layout choice, or both. An empty note and `false` restore the defaults. A change applies to the next automatic draft and the next view, not to earlier result cards. It does not request a draft. The note goes to the overview writer only. If a call has no room for it, the reporter keeps the facts and omits the note for that call. The next successful `status view` warns the primary agent unless the session has reloaded or switched. The table uses the published fields independently of the note.

### Ledger database upgrade

Sync every replica before upgrading the machines together. On the first writable open, Spider upgrades the database to schema 15. It converts each open todo into a workstream for the owning parent session. Completed todos do not become verified deliveries. Existing reports remain readable as history.

Spider backs up each existing database before upgrading it. Read-only diagnostics never upgrade a store. New stores start at schema 15. At first roaming enrollment, Spider binds native Ledger work to the assigned store key before it starts capture.

Peers must use the same schema. A replica that still needs changes from schema 14 cannot catch up across the upgrade. Spider refuses that transfer rather than skipping changes. A backup restores the state before the upgrade, not later writes.

### Pull requests in Status

`spider status op:"pr"` lists the session's tracked pull requests. The optional `add` and `remove` fields take arrays of strings. Each string is a PR number for the session's GitHub `origin`, a GitHub PR URL, or an Azure DevOps PR URL on `dev.azure.com` or `<org>.visualstudio.com`. The session can track up to 20 pull requests.

In `/status`, press `p` to open the current pull-request list when tracking is available. Tracking resolves titles and draft states using `gh` for GitHub and `az` for Azure DevOps. The status reader uses existing tracked data and does not refresh the network. The list shows the repository name until it has a title and drops PRs when they merge, close, or are abandoned. Editing the PR list neither creates a report version nor sends a status notification. Links recorded as Ledger evidence remain in the workstream and historical reports.

### Run search

Include `"run"` in `kinds` to search runs and run events. If you omit `session`, Spider searches the calling session's history, even if you pass a different `cwd`. Other kinds keep their usual project or repository scope. To search another session, pass its ID as `session`.

### Conversation search

Spider stores text from top-level user and assistant messages, short tool call lines, and visible custom messages. It excludes tool output, private reasoning, images, summaries, and subagent sessions. Credentials are removed before storage.

Rows live in the repository's spider database and are included in database backups. Spider updates them at compaction and catches up shortly after a session starts. A session belongs to the repository when pi started in the top folder of the repository or one of its worktrees, including worktrees that spider recorded before they were removed. Sessions started in a subfolder are not stored.

A search without `kinds` includes up to 3 conversation hits, while `kinds: ["conversation"]` returns up to `limit` hits (10 by default and at most 100). When some words are too common to rank, Spider ranks matches on the less common words first, then fills any open spots with the newest matches for the other words. If all the matching words are too common to rank, Spider looks for recent messages with all of them first, then fills from the newest messages with any of them. Pass a hit ID as `around` to read nearby messages in the same session. `limit` sets the number of messages, 11 by default and at most 41. When `around` is set, the query is ignored.

The global-only `conversations.enabled` setting defaults to `true`. To turn it off, run `/spider config set conversations.enabled false --global`. When it is off, indexing and conversation hits stop, but stored rows remain and `around` can still read them. Roaming boxes do not receive copies yet.

### `spider control` commands

| Command | Use |
| --- | --- |
| `doctor` | Check health and compare the loaded bundle with the installed one. |
| `config` | Read, set, or unset configuration keys. |
| `memory` | Use `pending`, `approve`, `reject`, `status`, or `forget`. |
| `models` | Show effective assignments. Expand for provider references, sources and supported levels. Use `worker_complex` for the complex worker profile. `op:"set"` sets a global role default. `control models clear` with `op:"clear"` removes a local role override. |
| `stats` | Show token savings and row counts. |
| `skill` | Use `sub:"curate"` to run curation, with optional `force` and `consolidate`. |
| `migrate` | Preview legacy data migration. `apply:true` backs up the data and applies the migration. |
| `bind`, `unbind` | Set or remove a session's worktree binding. |

### Slash commands and overlays

| Command | Use |
| --- | --- |
| `/spider`, `/stats` | Open the statistics dashboard. |
| `/search <query>` | Run a unified search. |
| `/memory` | Read active memory. |
| `/doctor` | Check health. |
| `/usage` | Open the local usage dashboard in a parent pi session. |
| `/learn <note>` | Queue a prompt to distill a skill, without approving it. |
| `/bind <path>` | Bind the session to a worktree. |
| `/exec-enforce on\|off` | Change bash enforcement in local config for this worktree only. With no argument, report its current state. |
| `/ledger` | Open the authorized Ledger work view. |
| `/agents`, `alt+shift+up` | Open the Agents table. Select a row with `↑` or `↓` and press `Enter` to [read or steer a child](guide/subagents.md#read-or-steer-a-child-from-the-parent-session). |
| `/agents <run-id>` | Open one owned run directly. `Esc` clears a draft first, then returns to chat. |

Use `/loop [5m|1h] <prompt>` to check external work immediately and at a fixed interval. Without an interval, the loop runs at the agent's own pace. `/loop` lists triggers and usage. `/loop stop` stops the default `loop` and `wakeup`. `/loop stop <name>` stops one name, and `/loop stop all` stops all names. Other words after `/loop stop` form a stop request or usage error, not a prompt.

Loops and wakeups require a persistent top-level session. They survive `/reload` and same-session resume, but new sessions and forks start empty. Nothing fires while closed or asleep. Missed one-shot and cron triggers fire once, late. Intervals resume from their anchor without catch-up. Do not poll subagents with loops, because completion notices arrive on their own. See [Loops and scheduled wakeups](guide/loop-and-schedule.md) for parameters and trigger behavior.

The agent dock shows one active run by name or groups multiple active runs by role. Click the summary to open the Agents table. `ui.footer=false` hides the summary starting with the next session. It does not turn off the table, decision and status links, or the usage footer. The [usage footer](guide/usage.md) shows context percentage and window size, session credits, the billing month as a whole percentage, and cache-hit rate as `CH`. It also shows input, output, cache-read, and cache-write tokens. Middle dots separate the fields. The usage guide covers the local ledger, account counter, collection health, and doctor diagnostics.

### Dock items for other extensions

Extensions can emit `spider:dock-item` on `pi.events` to show status items to the left of the agent groups. The dock holds up to four items and ignores new keys while it is full. `ui.footer: false` hides the items.

| Field | Type | Meaning |
| --- | --- | --- |
| `key` | string | Required. Use a unique key of 1 to 64 characters. |
| `icon` | string | Optional. A single grapheme that occupies one terminal cell. Invalid icons are omitted. |
| `color` | string | Optional. Colors only the icon. Use `accent`, `success`, `warning`, `error`, `muted`, `dim`, or a fixed `#rrggbb` value. The default is `muted`. |
| `text` | string or `null` | Required. Sets or replaces the label in the theme's muted color. `null` or empty text removes the item. |
| `short` | string | Optional. Replaces `text` when the dock is tight. |
| `order` | number | Optional. Lower finite numbers appear first. The default is `0`, with ties sorted by key. |

Spider strips control characters and escape sequences, collapses whitespace, and trims both labels. Long labels end in `…` within 40 cells for `text` and 16 for `short`. If the short labels do not fit, Spider hides items from right to left before dropping agent groups.

Spider emits `spider:dock-sync` with no payload at every `session_start`. Publishers can resend their items in response. Items survive session switches in the same process, but `/reload` clears them before the sync event.

```ts
pi.events.on("spider:dock-sync", () => {
	pi.events.emit("spider:dock-item", {
		key: "example-mail",
		icon: "✉",
		color: "accent",
		text: "mail · 3 unread",
		short: "3 unread",
	});
});
```

### Dashboard

The dashboard opens on All accounts. Select one account or Unattributed to filter Overview, Session, and Calibration & data. The picker filters calls, not whole sessions, and does not change your sign-in. The dashboard shows credits by default. A switch changes the view to Tokens.

To set a positive monthly credit budget, run `/spider config set usage.monthlyBudget <credits> --global`. To remove it, run `/spider config unset usage.monthlyBudget --global`. The footer's month field uses the budget only when Spider can tie it to the current local account. Otherwise it uses that account's allowance. It omits the field if neither is available. See [Usage dashboard](guide/usage.md) for controls, correction, and recovery.

## Configuration

Keys are flat JSON properties with dots in their names, such as `"organism.enabled": false`. Values come from built-in defaults, then `~/.pi/agent/spider/config.json`, then `<worktree>/.spider/config.json`. Later values take precedence. The global-only keys are `subagents.extensions`, `subagents.profiles.reviewer.excludeTools`, `herdr.config`, `herdr.enabled`, `conversations.enabled`, and the usage keys. The `routing.secret_scrub` and `routing.injection_scan` settings default to `true`. A worktree can enable either setting, but only global config can disable it.

`SPIDER_GLOBAL_ROOT` overrides the global root. Use an absolute path, drive-qualified or UNC on Windows. A relative value, including a Windows root-relative path, stops spider from loading with `paths: SPIDER_GLOBAL_ROOT must be absolute; received "<value>"`. Spider treats an empty value as unset.

For writes, `scope:"global"` selects global config. An omitted scope or `scope:"repo"` selects worktree-local config. Spider rejects other write scopes. `get` reports effective values and their sources. Global writes report when a local value shadows them. Set and unset accept only known keys. Values must follow the [validation rules](guide/configuration.md#validation).

```text
spider control command:"config" op:"get"
spider control command:"config" op:"set" key:"organism.enabled" value:false scope:"repo"
spider control command:"config" op:"unset" key:"organism.enabled" scope:"repo"
# To use an authenticated alternative to the default reviewer and learner:
spider control command:"config" op:"set" key:"memory.reviewer.model" value:"provider/model" scope:"global"
spider control command:"config" op:"set" key:"skills.reviewer.model" value:"provider/model" scope:"global"
spider control command:"config" op:"set" key:"auxiliary.background_review.model" value:"provider/model" scope:"global"
```

Common defaults include `organism.enabled:true`, `subagents.childMode:"rpc"`, and `ui.footer:true`. Both `memory.reviewer.enabled` and `skills.reviewer.enabled` default to `true`.

`ui.intro` sets the opening animation when the startup header next appears:

- `spin` (default): a tiny purple spider spins a white web and rests at its center.
- `counterweight`: Hinge drops, swings, and settles on its thread.
- `weave`: the white web grows from its center, then a purple spider appears there.

The `spin` and `weave` animations appear to the right of the intro text when the terminal is at least 58 columns wide. **Loaded resources** follows the commands whether or not the web fits. The counterweight animation can appear below the text on narrower terminals. With reduced motion, the header shows the selected animation's final frame immediately.

`ui.updateNotice` controls update notices in the startup header. `intro` (default) puts pi version and package updates below **Loaded resources** instead of in the transcript. `off` hides both notices without stopping the checks. The setting applies the next time Spider mounts the header. If the header is unavailable or Spider does not recognize pi's notification method, pi keeps its stock notice.

Usage keys are global only. `usage.footer` and `usage.counter.poll` default to `true`. `usage.calibration` defaults to `auto`, which uses counter evidence when enough is available. With `off`, it shows published estimates and keeps no factor history. `usage.monthlyBudget` is an optional positive credit budget, unset by default. Changes to the footer, polling, calibration, and budget take effect immediately.

`models.defaults` maps roles to model references. Spider checks the explicit model, local override, global default, then the role default bundled with spider. For unknown roles, or when the catalog has no eligible model, it uses the parent's model.

By default, `memory.snapshotCharCap` does not limit active memory injected into the prompt. It does not change the storage cap. `exec.enforce` defaults to `true`, and the model-callable config action cannot change it. See [Configuration](guide/configuration.md) for defaults, sources, validation, and when changes take effect.

## Data and privacy

| Tier | Location | Data |
| --- | --- | --- |
| Global | `~/.pi/agent/spider/spider.db` | Global memory, project registry, bindings, messages, historical insights rows, model stats, run routes, upstream baselines. |
| Repository | `<git-common-dir>/spider/repo.db` | Memory, skills, embeddings, curator state, skill review queue. |
| Worktree | `<worktree>/.spider/project.db` | Sessions, runs, Ledger work and reports, content, events, embeddings. |

Sibling worktrees share repository memory and skills, but not runs or Ledger work. Temporary files and logs live under `<worktree>/.spider/`. Global work uses `~/.pi/agent/spider/`. The [managed instructions](../README.md#install) are between `<!-- spider:start -->` and `<!-- spider:end -->`. Spider replaces the block's contents when it activates.

Databases, local config, logs, and temporary files stay on the machine by default. Never commit them. This repository's ignore rules cover the worktree files.

Local storage does not make spider offline. Model calls send prompts to configured providers, fetch downloads URLs, and embeddings setup can download a model in the background. Recall and search use full-text results while the embedder starts. Once ready, they can also use existing vectors. Parent sessions process queued embeddings in a separate fastembed child process. This keeps aborts during native ORT teardown out of pi. Shutdown cancels in-progress embeddings and waits for the child to exit. If the parent dies, downloads and loads stop too. Child sessions never process the queue. Set `embeddings.drain:false` to disable this maintenance. Run `/doctor` to check provider and queue health.

Memory review, skill review, and background learning can send candidate text, active memory, skill guidance, or conversation excerpts to a model provider. Pi saves the frozen global and repository memory block in the session's `spider_memory` system-prompt section. It saves an unchanged section once and records changes as patches. Compaction can save another copy in its prompt checkpoint. Old values remain in the session file. Exported HTML and JSONL can include this memory, so review them before sharing.

Treat databases, transcripts, fetched content, and logs as potentially sensitive. Secret scanning does not guarantee removal. See [Data model](architecture/data-model.md) for path resolution, binding, and legacy migration.

## Subagents

Runs report back asynchronously through `spider.subagent_done`. There is no blocking wait. Set an explicit provider-qualified `model` and a suitable `thinking` level. For `tasks`, `chain`, and `pipeline`, put these fields on each item, not at the top level. Runs stay in the database of the dispatching session, even when a child has a different `cwd`.

Supervised children keep running across `/reload`, quit, and session switches. Resume the same session to restore their controls and receive saved results. The running chain step or pipeline stage survives a handover, but later stages do not start. An explicit kill stops the selected children. Older runs without a supervisor cannot survive a parent exit. See [Subagents](guide/subagents.md) for dispatch, shutdown, escalation, and delivery guarantees.

The dock shows up to two role counts, with an **other** count for any remaining roles. Clicking the dock or pressing Option+Shift+Up on macOS opens the Agents table. Use Alt instead of Option on other systems. The `/agents` command opens the same table. Narrow terminals omit some columns to keep the name, role, and elapsed time visible.

Enter opens the selected run's transcript. The chat bar sends steering messages to a running RPC child when the owning session has a live connection. Esc clears a draft first, then returns to the Agents table. Alt+X opens the stop confirmation. A second Alt+X within three seconds stops the run and leaves the transcript open.

## Background learning

Spider's background learner runs only in parent sessions, at compaction and shutdown. A drain step processes accumulated session activity. Background memory writes are staged. Approve or reject eligible local entries through `control memory`. A human must approve peer entries from a shell outside Pi; see [Review memories](guide/herdr.md#review-memories). Spider reviews and stages skill proposals, but never activates them automatically.

The first `before_agent_start` freezes the memory block in the session's `spider_memory` section, including runs started by completion notifications. New writes and approvals persist at once, but enter the prompt in the next session. Use `recall` to read them sooner. Spider takes a fresh snapshot when the session ID or file changes, the extension reloads, or the memory binding target changes. Each subagent freezes its own snapshot.

Set `organism.enabled:false` to turn off automatic learning. Foreground reviewers have separate settings. See [Memory and learning](guide/memory-and-learning.md) for model defaults, limits, and failure behavior.

## Sandboxed execution

Use `spider exec`, `exec_file`, or `batch`, and print only the output you need. Bash enforcement redirects the agent to spider execution. It is not an operating-system security boundary. If the background job path fails Spider's directory or file checks, Spider warns and runs the command in the foreground. The command keeps its requested timeout, but it does not produce a durable job handle. See [Using spider](guide/using-spider.md#execution) for examples, background receipts, exit status, and cleanup cautions.

## Herdr

When pi runs in a [Herdr](guide/herdr.md) terminal, spider shows its work in the Herdr window. It never types into the pi editor. Outside Herdr, or with the global setting `herdr.enabled:false`, spider runs as usual.

`spider exec`, `exec_file`, and `batch` accept an `on` machine name. Each agent gets one console per machine. Spider returns a bounded result to the model and saves the full output in logs within its retention limits. Subagents can also use `on`. Spider refuses plain `ssh` and other SSH transports to managed machines, directing you to `on` instead. An audited admin command handles repairs that need SSH.

The left sidebar lists sessions, subagent runs, consoles, and live commands. Rows show when their machine is unreachable. Each running RPC child can be steered through its viewer's separate message box. The right rail opens Reports, Machines, registered external panels, and Notifications.

In Notifications, choose **Current space** or **All**, then choose **All**, **Decisions**, or **Status updates**. A row focuses its live session pane and opens Decisions or Status. **Dismiss** hides one row. **Clear this space** or **Clear all spaces** hides the rows matching both choices. Neither action answers a decision or deletes a status report. The bell counts undismissed rows in the current space, independent of the choices. Sessions without a verified open pane or a local feed do not appear.

Run `/herdr-setup` in pi to print the exact setup and doctor commands. Run setup from a plain shell with a config file outside the repository. See the [Herdr requirements](guide/herdr.md#requirements) for supported `hc` and `herdr-app` versions. The [Herdr guide](guide/herdr.md) also covers setup, configuration, the sidebar, shortcuts, resume, and doctor checks.

### Roaming preview

When you move a session through Herdr, the move popup shows four phases: Preparing, Stopping, Copying, and Starting. Check marks show the completed phases. The sidebar and machine pill show the current phase and elapsed seconds until the session arrives. If Herdr cannot reopen the session in the same tab, the popup tells you how to reopen it.

Roaming is disabled by default; `spider roam enable` turns it on. It requires Herdr on each machine, and your Mac's Herdr must reach each machine over SSH. Upgrade all roaming machines together.

For a global `pi install`, the shell command is normally `~/.pi/agent/npm/node_modules/.bin/spider`. If `PI_CODING_AGENT_DIR` is set, use its value instead of `~/.pi/agent`. Add that `node_modules/.bin` directory to your `PATH`, or use the full path. A linked clone uses `~/.local/bin/spider`.

Use `spider roam relocate <session> <machine>` on your Mac (the roaming hub in this preview) to move a running session. To bring it back, use the same command with `mac` as the destination. Herdr switches between a native pane and a remote view as described under [Cross-machine panes](guide/herdr.md#hand-started-agents-and-remote-views). If a move pauses, follow its recovery instructions rather than copying the transcript or opening a second copy.

`spider roam set-home <session> <machine> --force` is a recovery command, not a way to move a running session. Follow the diagnostic guidance first. Confirm which machine owns the session and that no competing copy can run before reassigning its home.

Sessions on different machines can message one another. `spider roam stop <session>` stops a session on another machine gracefully; add `--now` to stop it immediately. `spider roam start <session>` starts it again. Run `spider roam --help` for the shell controls or `spider roam doctor` for diagnostics. See the [roaming upgrade guide](guide/roaming-upgrade.md) before upgrading an existing deployment.

## Troubleshooting

If native modules fail or report a Node ABI mismatch, check [Requirements](#requirements). For a linked clone, run `npm rebuild better-sqlite3` inside the clone, restart pi, and run `/doctor`. A later `npm ci` replaces the manual rebuild, so keep the Node version consistent. For a release install, quit pi, remove the package with `pi remove`, and install it again using pi's Node version.

If `sqlite-vec` fails, check `/doctor` and the [native install diagnostics](architecture/runtime-lifecycle.md#install-time-native-checks) for the effect on search.

If the bundle is stale, follow `/doctor`. A directly loaded bundle needs a restart. Current linked loaders support `/reload` after a rebuild. For an old loader or moved checkout, run `npm run link` or `npm run dev:link` again, then restart pi once. For duplicate tool registration, follow the [linked-shim precautions](architecture/runtime-lifecycle.md#linked-shims).

If config is invalid, fix the JSON file named by `/doctor`. Reads skip malformed layers, but writes refuse to overwrite them. If a reviewer or learner model is unavailable, check the [model settings and failure behavior](guide/configuration.md#reviewer-and-learner-models), `/doctor`, and the local reviewer logs. See [Runtime lifecycle](architecture/runtime-lifecycle.md) for cache behavior and reload limits.

## Contributing and documentation

- Read [Contributing](../CONTRIBUTING.md) for setup, test isolation, package boundaries, lockfile checks, and PR requirements.
- The [documentation index](./README.md) links guides, architecture, package references, and UI development.
- Read [Architecture](architecture/README.md) for package interactions and call flow.
- [Feedback and learning loops](architecture/feedback-and-learning-loops.md) has diagrams of routing and learning.
- Follow the [release process](release-process.md) to publish a tagged build.

## License

Spider's own code is licensed under [MIT](../LICENSE). `packages/context` and the portions of `dist/extension.js` built from it use the [Elastic License 2.0](../packages/context/LICENSE). See [NOTICE.md](../NOTICE.md) for upstream attribution.
