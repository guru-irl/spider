# Subagents

## Dispatch and records

- `spider run` supports four dispatch modes: single, parallel (`tasks`), sequential (`chain`), and pipeline.
- Every run needs a concrete task. Children run in the background and report back through `spider.subagent_done`.
- `subagents.keepCacheWarm` defaults to `true`. It asks pi to keep the parent prompt cache warm while subagents are starting or running, not while they are waiting for a reply. Set it to `false` to leave pi's warming decision as it is. Child sessions do not override warming.
- Warming happens only when pi knows the model's cache lifetime and idle warming is on.
- Pi still applies its own limit on idle warming.
- Spider stops asking for warming once the parent has been idle for `subagents.keepCacheWarmMaxIdleMinutes`, 60 by default, and pi then makes its own decision. The clock restarts at each parent turn.
- A subagent that sends nothing for 60 minutes stops holding warming. Any child event resets this clock and leaves the run status unchanged.
- Model calls, compactions, cache warming and spider reviewer calls inside a child count toward the dispatching session's pi footer, `/session` and RPC totals once the run finishes. Failed and killed runs count too.
- Run cards, completion messages, and the run view in `/agents` show tokens and cost.
- Optional [per-model compaction](compaction.md#children) uses each child's own model and thinking level at tool-turn boundaries, never at `agent_end`.
- When successful compactions are recorded, the usage line ends with `1 compaction` or `N compactions`. Aborted compactions do not count. Successful compactions still count when model usage accounting is unavailable.
- With zero compactions, or no compaction records for the run, the usage line stays the same. Reload keeps the accounting and the compaction counts.
- If a run finishes while another session is active, its usage is counted when the owning session is next active or makes its next spider call. It is never counted in the other session.
- On hosts without usage entries attributed to a model, run usage attaches to the owner's next spider tool result, under tools and in summaries. With this fallback, usage can be lost if the host crashes before it saves the result.
- Parallel dispatch defaults to a concurrency of `4`. Give tasks short names for the UI.
- A chain passes `{previous}` to the next step. A waiting step holds the chain until it exits. A waiting pipeline stage does not hand off, and parallel siblings can still finish. An active chain or pipeline defers automatic reload, even while its current child is waiting. Manual `/reload` and quitting still work.
- A chain sends one `spider.subagent_done` per finished step. The final step's notice carries the chain outcome and names any steps that did not start. There is no separate chain summary. Failure or cancellation stops the chain.
- Earlier steps keep their own notices when a chain is cancelled. A kill from the owning session reports through the kill result and normally sends no notice for the cancelled step. It sends one if a steer was accepted but not confirmed, or its delivery is unknown. Other cancellations send the cancelled step's cause and stopped outcome. A shutdown cancellation queues that notice for the next turn; cancelled runs are not re-adopted.
- Pipeline templates use `{task}` for the first stage's original task text. Both `{previous}` and `{handoff}` use the prior stage's result. Spider does not expand `{outputs.<as>}`, so it stays in the task as literal text.
- After a stage is done or has failed, the pipeline starts the next stage in a new child. Cancellation ends the pipeline.
- `handoff:"intercom"` and `handoff:"wait"` are kept for compatibility and do nothing. Neither one sends a mailbox message or creates a blocking wait.
- Give review-only children `context:"fresh"` and tell them explicitly not to edit source.
- Do not poll subagents with `spider loop`, `spider schedule` or sleeps. Completion notices arrive on their own. To wait on external work such as CI or deploys, use [Loops and scheduled wakeups](loop-and-schedule.md).
- Run rows and events stay in the database of the dispatching session's worktree, or in its `/bind` target. `/agents` reads that database.
- A run's `cwd` sets the child's directory and model defaults. It does not change which database holds the run record. Child scratch files and transcripts go in the target project's `.spider/scratch`.
- A child's `cwd` does not grant access to the parent's Ledger. A parent can bind a run to an authorized workstream and step; Spider records qualifying run events against that assignment.

```text
spider run agent:"reviewer" task:"Review the parser diff; do not edit source" context:"fresh"
spider kill id:"<run-id>"
```

The optional `skill` parameter picks a skill by name. Spider checks the name before dispatch and fails if the skill is unknown. The child is told to read and follow the resolved `SKILL.md` file, so the child's transcript contains that local file path.

For an assigned run, pass `ledger` with the stable workstream ID, step ID, and last observed work revision. Individual `tasks`, `chain` steps, and pipeline stages can each carry their own assignment. The host checks the binding; the worker cannot change the goal, add steps, or mark delivery. See the [assignment example](using-spider.md#ledger).

## Reviewer tool profile

Runs with `agent:"reviewer"` start without pi's `edit` and `write` tools. This applies to single runs, parallel tasks, chain steps and pipeline stages, in RPC mode and print mode. Other agents keep their usual tools. A stage's optional `role` label does not select this profile.

The global-only key `subagents.profiles.reviewer.excludeTools` defaults to `["edit", "write"]`. Only the user can change it, by editing the [global config file](configuration.md#files-and-precedence). For example, keep the file's other properties and add:

```json
{
  "subagents.profiles.reviewer.excludeTools": ["edit", "write", "bash"]
}
```

The list replaces the profile default. It accepts nonempty tool names or `*` patterns, with no whitespace or commas. `[]` removes the profile's exclusions, and deleting the property restores the default. Spider ignores repository overrides and reports them in diagnostics. Tool config set and unset calls cannot change the profile, and neither can run arguments. Changes apply only to new dispatches. RPC children always keep their existing `intercom` and `contact_supervisor` exclusions, without duplicates.

**This is not a sandbox.** The spider actions stay available, so `spider exec` can still write files, and so can other commands or extensions you configured on purpose. Children run with `--no-extensions`. That flag turns off discovered, configured and built-in extensions, including pi's MCP and codemode support. Spider and any child extensions you supply explicitly still load. Tool exclusions do not limit what those extensions can do to the file system.

To protect the working tree from accidental edits by a reviewer, keep the review-only instructions and give the reviewer a separate frozen copy to review. Do not let a reviewer that runs mutation tests share a tree with another running job.

## Models and thinking

- Omit `model` and `thinking` to use Spider’s configuration. A model name from memory can be stale and overrides the current assignment.
- Use `spider run agent:"worker" profile:"complex" task:"Plan the parser migration"` for harder work. Only workers accept `profile`. It defaults to `regular`. If `worker_complex` is unset, Spider uses the regular worker and marks the fallback.
- For a single run, set `profile` or an explicit `model` or `thinking` override at the top level. For tasks, chain steps and pipeline stages, set them on each item. Use an authenticated `provider/model` for an override. The launch card marks overrides.
- The thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`.
- A suffix such as `provider/model:max` also sets the thinking level. An explicit thinking field overrides the suffix. Children receive the resolved level through `--thinking`.
- [Configuration](configuration.md#model-role-defaults) lists the model role defaults and their precedence.
- Expand the models card to see the levels each assigned model supports, based on pi's `reasoning` and `thinkingLevelMap`. A level mapped to an explicit `null` is unsupported, and so is an omitted `xhigh` or `max`.
- If a level is missing, pi uses the next supported higher level, or a lower one if there is no higher one. Run details and completion notices report `thinking adjusted` or `thinking capped`.
- A thinking request on a model without reasoning reports thinking as off. For unknown models, the effective level stays unverified.
- When a provider's mapping differs from the pi level, diagnostics name the mapping. Aliases that the provider honors stay in the structured receipt metadata and raise no warning.

## Child modes and trust

- By default a child runs as `pi --mode rpc`, owned by the dispatching session, with one initial task prompt. Spider tests against the pi version pinned in the root [`package.json`](../../package.json).
- If a child extension consumes the initial task (`handled`), the run fails with that reason and spider closes the child.
- To use the legacy `--mode json -p` launch, set `subagents.childMode` to `"print"`.
- Only the user can configure [`subagents.extensions`](configuration.md#child-extensions), by editing the global config file. These fully absolute paths load in RPC and print children, for single, parallel, chain and pipeline runs. Spider ignores local values. It skips missing files with one warning run event per path.
- Compatibility checks read the metadata of the binary that is launched, from PATH or from `PI_SUBAGENT_PI_BINARY`.
- RPC children need a pi binary that supports `--exclude-tools`, `--name`, the `agent_settled` event, `clear_queue`, and `prompt` with `streamingBehavior: "steer"`.
- If the pi binary is older than `0.85.1`, the minimum verified for RPC, spider falls back to print mode and records why. If the version is unknown, spider keeps RPC and warns.
- Spider requires pi `1.2.0` or later, and that includes children that load its extension. The fallback for older binaries does not make older hosts supported.
- RPC and print children follow pi's project-trust policy for non-interactive runs. RPC does not grant extra trust.
- Spider cancels dialogs opened by child extensions and adds a warning to the run events.
- Children cannot dispatch, message or kill through spider. They also cannot use the outbound `intercom` and `contact_supervisor` tools.
- `spider loop` and `spider schedule` refuse subagent children, print runs and JSON runs. They need a persistent top-level session.
- Inside [Herdr](herdr.md#remote-commands-from-subagents), children can pass `on` to run a command on a configured machine. Each child runs it through its own `hc` connection, and its jobs belong to the top-level session. A child finds the Herdr configuration file the same way as its session. Children follow the same SSH rule as their parent, and ordinary shell commands still work.

## Kill and shutdown

- Kill accepts a full ID, a unique prefix, a run name, or `"all"` for the active runs of this session.
- Spider stops the whole process group, so descendant processes stop too. Once a run is cancelled, a later `cancel()` or `finish()` cannot mark it as done.
- To stop a child from its run view, press `Alt+X` twice within three seconds. The cancelled transcript stays open.
- Escape is handled by pi. It can dismiss a dialog or abort the parent's turn, but it does not stop background subagents.
- Shutdown affects only the session that is ending. In an SDK host with several sessions, shutting down session A does not stop session B's children.

| Shutdown reason | Result |
| --- | --- |
| `reload` | Supervised children keep running. The new activation adopts them. |
| `quit`, `new`, `resume`, `fork`, a pane hang-up, or a parent crash | Supervised children keep running. Resuming the same session restores them and delivers saved results. |
| Explicit `spider kill` or confirmed Kill session | The selected children stop. Cancelled runs are never restarted or re-adopted. |

- Named loop and schedule triggers have a separate lifetime. Their timers stop on shutdown, but saved definitions survive `/reload` and same-session resume. New sessions and forks start empty. Nothing fires while closed or asleep. Missed one-shot and cron triggers fire once, late. Intervals resume from their anchor without catch-up. See [Loops and scheduled wakeups](loop-and-schedule.md).

- On an explicit RPC stop, spider sends `clear_queue`, then `abort`, then closes stdin. If the child is still running after a grace period, spider sends `SIGTERM` and then `SIGKILL` to the process group.
- A cancelled run records the shutdown reason and does not start a model turn.
- On pi 1.2.0, an unexpected `agent_settled.aborted` fails the child run, even if the process exits cleanly. Kills by the parent keep their existing cancellation reason.
- A kill started from this session reports through its tool result. It sends no separate completion notice, unless steers that were accepted or have an unknown outcome still need a report.
- If spider fails to capture a child's identity at spawn, the session's own handles can still kill it. Killing by PID alone and the orphan reaper both require an identity check.
- The run's owning host is its supervisor, not the parent pi. The orphan reaper leaves a live supervisor alone. If that supervisor dies, the next session start reconciles its abandoned run. The child's PID start time must match before spider signals it. Legacy rows use a command check instead.

## Session survival internals

Each new production local run has a detached Node supervisor. That process owns the child's stdin, stdout, RPC state, and finalization. Closing the parent's socket does not close the child's stdin. The supervisor writes accounting and delivery events directly to the recorded run database, even when no parent is connected.

Inside Herdr, a private background holder gives the supervisor and child their own terminal cleanup scope. It has no pane and Herdr removes it when the supervisor exits. This matters because a separate process group alone does not stop Herdr from signalling processes in the closing pane's scope. Outside Herdr, a short-lived launcher releases the supervisor from the parent's process tree. Neither supervisor transport inherits the parent's terminal input or output.

The parent connects through an authenticated local socket with a per-run capability. Long state directories use loopback TCP to avoid the Unix socket path limit. State and capability files are readable only by the user. A supervisor accepts one controlling parent connection at a time. A second parent cannot steal control or mark that child failed. A disconnected steer is not retried, because it might already have reached the child.

At session start, spider finds the session's recorded supervisors in its run database and saved routes. It restores status, kill, steering, and completion delivery. A child that already finished needs no live supervisor. Spider reads its atomic exit receipt and delivers the saved result. A cancelled row is a permanent stop and is not adopted.

When pi quits or switches sessions with `/new`, `/resume` or a fork, spider releases its supervisor sockets without stopping the children. A resumed parent can then steer or kill them. During `/reload`, the process-wide `spider.childRegistry.v1` registry keeps the sockets and hands their live handles to the new activation. Supervised runs use the `independent` lifetime state, so exit hooks left by an older bundle cannot reap them. Running children can finish even if the session never returns. A waiting child starts a two-hour limit only when it has no parent attached. Reattaching cancels the limit. If it expires, spider closes the child's input and saves its question and the expiry reason as a failed result for the parent to see on resume. Older direct-stdio handles cannot survive a parent exit and retain their bounded reload cleanup. Finish any run started under the older transport before closing or quitting its parent after an upgrade.

A running or waiting chain step survives, but the old activation cannot start its remaining steps after handover. Its completion notice names the steps that did not start. The current pipeline stage also survives; `/reload` still interrupts the rest of the chain or pipeline. Dispatch the remaining chain or pipeline stages again when you resume. The supervisor never replays a prompt or launches a replacement child.

The supervisor saves the terminal result before it exits and closes its listener, including idle client connections. The saved receipt and run history remain available for resume. `spider doctor` lists independently running children and flags orphaned supervisor state. Rebooting the machine still ends its local processes. This design does not add remote subagent processes.

## Escalation

- To raise an issue, a child emits `ESCALATION[blocked|question|warning]: <message>`.
- Use `blocked` when work cannot go on, `question` when you need a decision that changes the outcome, and `warning` for risks or a false premise.
- When a supervised RPC child ends a turn with a final `blocked` or `question` escalation, the parent gets one **Waiting for your reply** card with the full run ID. The child stays alive. There is no completion notice or cost line yet.
- Reply with `spider message to:"<run-id>" message:"<answer>"` from the owning session, or type the answer in its run viewer. Pi starts another turn in the same process, run and conversation. The child only moves back to `running` when a turn starts.
- There is no time limit while the owning parent is attached. If the child cannot take a reply, for example because it lost access to its model, use `spider kill id:"<run-id>"` to stop it.
- `warning` cards still appear as soon as the child reports them. Print mode, including compatibility fallback, still exits after its one task; it cannot wait for an answer.

## Messaging and delivery evidence

- `spider message to:"<run-id>" message:"<text>"` steers a running RPC child or answers a waiting one through the session that owns it. Pi queues the reply if the child is working and starts a new turn if it is idle.
- Spider refuses to steer completed, queued, paused and print-mode runs. A message cannot resume a completed run. Dispatch it again with a corrected brief.
- Spider refuses steers that start with a slash, because pi might expand them as skills or templates, or reject them as extension commands. An RPC steer has no option to send literal text.
- If a successful RPC reply has `data.disposition: "handled"`, the tool returns **consumed by an extension, not delivered** at once. A child extension took the input, and the model never got it. Spider does not wait to observe delivery of that input.
- For queued input or a newly started prompt, the tool waits up to `10` seconds from the send for a matching user `message_start`. It returns **delivered** as soon as it sees the input enter the conversation. That confirms entry, not that the model used the input.
- If accepted input has not been seen entering the conversation by the deadline, the result is **accepted but not confirmed**. If the input is still queued in the child, the result says that pi delivers it at the child's next turn boundary unless the run ends first, and says "do not resend". The final state appears in the run events and the completion summary.
- Among the additions seen in the serialized acceptance window, spider prefers one with exactly the sent text. Different text counts as a transformed delivery only after a successful reply, and only when it is the sole addition.
- Several additions without an exact match stay unconfirmed. Pi input handlers can swallow or rewrite text, and these events carry no request IDs. So a swallowed steer plus one unrelated injected message can look like a transformation, in the immediate tool result too.
- A steer that is in flight during a reload stays tracked, and the new activation resolves it.
- After `10` seconds without a reply, the result is **no reply yet, delivery unknown**. Spider can still record late acceptance or entry. Do not resend while the message might still be delivered.
- A later steer waits up to `10` seconds for the reply to an earlier one. If none comes, spider refuses it as not sent. Once a steer is written, it gets its own send deadline for acceptance and observed entry. A late reply can release the next waiting steer.
- When the last turn settles without an actionable wait, spider discards idle queued work and closes stdin. A rejected or extension-consumed answer does not end a wait. An acknowledgement without conversation entry is not proof of delivery.
- Spider never downgrades an observed delivery. Completion reports the counts of delivered, accepted-unconfirmed, extension-consumed, unknown and refused steers. Refused means rejected or never written.

## Peer sessions and intercom

- RPC children register as named peers through spider's bundled intercom.
- The owning session can answer a waiting child by run ID or in its live viewer. Another session cannot answer by run ID, but a message sent to the child's intercom session name can start its next turn, just as an intercom message can steer a running child. Without intercom, steer from the dispatching session.
- If intercom is unavailable, the dispatching session can still steer its own RPC child.
- Peer messages are saved durably before the broker delivers them. Unconfirmed messages stay queued and are retried when the target session starts.
- Broker acceptance does not prove that the recipient acknowledged the message or that it entered the conversation, so spider reports it as unconfirmed.
- Unlike peer messages, run steers are not saved, and spider does not retry them.

## Read or steer a child from the parent session

1. Open `/agents`, press `Option+Shift+↑`, or click the agent dock.
2. Select a row and press `Enter`. To open a run directly, use `/agents <run-id>`.
3. To steer or answer an owned RPC child with a live pipe, type in the run view's composer and press `Enter`. The text goes to that child, not to the parent conversation.

| Control | Result |
| --- | --- |
| `PgUp`, `PgDn`, or wheel | Scroll the child's transcript. `Alt+↑` and `Alt+↓` scroll a line while the composer is active. |
| `End` | Return to the latest output and resume following. |
| `Esc` | Clear an unsent draft first. With an empty draft, return to the same Agents row or to chat after a direct open. |
| `Alt+X` twice within three seconds | Stop the active run. Leave its transcript open. |

A steer can be sending, accepted but not confirmed, delivered, or not delivered. Delivery confirms a child conversation entry, not that the model used the text. If the view says **Delivery unknown. Do not resend.**, the text may still arrive. Accepted input can wait for the child's next turn.

Finished runs, print children, and runs without a live owning RPC pipe are read-only. When the saved transcript is unavailable, the view shows recorded events instead. A window smaller than 24 columns or 9 rows hides the composer. `Esc` still works. The full run view supports Pi 1.5.2 and 1.6.0. Other versions keep the Agents table.

## Viewers in Herdr

Inside [Herdr](herdr.md#watch-and-steer-subagents), each run gets a parked viewer terminal and a row under its session in the left sidebar. The viewer's message box sends a steer through the same owning-session message action as `spider message`, so the same refusals and delivery states apply. Viewers do not change how a child runs, and the run keeps working when its viewer is parked, closed, or in a tab you close. A viewer stays open after its owning session quits and shows the saved log read-only until the same session resumes. Spider reuses that viewer when its old parent terminal is gone. It does not take a viewer from another live parent. A run's machine consoles appear under its row and close when the run ends.
