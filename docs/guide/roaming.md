# Roam a session between machines

Roaming is a preview. It moves a persistent pi session between a Mac hub and configured machines. Each managed session has one home machine. A move stops the session, copies its transcript and Git work, and starts it at the destination. The session keeps its ID, but the running process does not move.

## Set up roaming

Before you begin, install Spider and Herdr, configure the hub with the destination as a roaming peer, and make sure their Herdr route works. The destination must be signed in to pi. Provisioning with destination authentication keeps the destination's own auth, settings, and skills instead of copying them from the hub. See [Roaming core units](configuration.md#roaming-core-units) for destination core configuration.

1. On the Mac hub, enable roaming:

   ```sh
   spider roam enable
   ```

2. On the hub, provision the configured destination. Replace `build-box` with its configured alias or machine ID:

   ```sh
   spider roam provision build-box --use-destination-auth --yes
   ```

3. On the destination, run `spider roam enable` locally to install and start its supervisor. Provisioning alone does not start the supervisor.
4. Check `spider roam doctor` on each machine. On the hub, `spider roam doctor build-box` also checks the destination.

Before a move, map the session's repository on both the source and destination with `spider roam repo map <repo-key> <path>`. The destination needs a supported Git checkout and a local repository mapping. Roaming refuses sparse checkouts, Git LFS, configured worktree commands, and unrelated dirty destination checkouts. It does not stop other processes that write in the checkout.

For an existing installation, follow [Upgrading legacy roaming to v0](roaming-upgrade.md) before replacing services. Upgrade the hub, destinations, and any intercom relays together before using the new version.

## Move a session

On the Mac hub, run:

```sh
spider roam relocate <session> build-box
```

Use a session ID, a unique ID prefix, or an exact session name containing only letters, digits, `.`, `_`, and `-`, starting with a letter or digit. Use `mac` as the destination to move a session back to the hub. Both source and destination must be reachable, and the hub must stay available for the move.

The command stops the source, copies the transcript and Git snapshot, and starts the same session at its new home. Work in progress in the pi process is interrupted. A session that was stopped stays stopped after the move. If the command reports a detached Git HEAD, follow its branch recovery instructions in the destination checkout.

If a move fails while the home is `moving`, check `spider roam status` and the command's refusal. Retry the same destination to finish the move, or use the original source as the destination to undo it. Do not start a copy by hand. If the new home has already been committed, a retry to that destination checks or resumes its start instead of copying the source again.

## Stop and start a session

On the Mac hub, stop a managed session without moving it:

```sh
spider roam stop <session>
```

Stop records the stopped home and waits for the home machine to confirm that the session and its owned work have exited. If that machine is unreachable or a detached job is still running, Stop can remain pending. Wait for the job to finish or end it separately. `spider roam stop <session> --now` skips graceful shutdown, but it does not end detached jobs.

A normal pi quit does not record a Stop. The supervisor can restart a session with a running home. After Stop is confirmed, start the session on its current home:

```sh
spider roam start <session>
```

Start refuses while Stop is unconfirmed. Stop and Start do not repair legacy session intent. Use the [legacy upgrade procedure](roaming-upgrade.md) for old work.

## Check status and messages

Run `spider roam status` on the hub to inspect cached homes and session observations. Run `spider roam doctor` to check configuration and diagnostics. If a Stop or Start reply is lost, its outcome is unknown. Check status before retrying. Add `--json` for machine-readable output.

With v0 intercom configured, a message addressed by the full session ID uses the current home after the move. The sender and recipient need running homes, current home records, and a configured direct route or relay. A machine-qualified name still names that machine; update the qualifier after a move. A moved or stopped session can be unavailable while its home changes. Remote messages are not queued. A successful send means the receiving broker accepted it, not that the recipient read it. If delivery is unknown, check the recipient before sending again.

A remote machine cannot initiate a message to the Mac hub session; it can reply to an ask from the hub. See [Roaming v0 intercom](../../packages/roam/README.md#roaming-v0-intercom) and [Run an intercom relay](../../packages/roam/README.md#run-an-intercom-relay) for configuration and route requirements.

## Recover a home

Use forced reassignment only when normal relocation cannot finish or be undone, and you have verified a session copy at the destination. For example, the old home machine may be lost, or the relocation journal may be unavailable. The destination copy contains only the last copied transcript and workspace. Conversation or work saved only on the old machine can be lost.

Before forcing a home, make sure the old source cannot run the session again. If it may return, stop its pi session and supervisor before reconnecting it. Otherwise two copies can run. Do not use forced reassignment to bypass an uncertain live owner, or as a substitute for a normal move.

On the hub, choose the machine with the verified copy:

```sh
spider roam set-home <session> <machine> --force
```

The command requires the exact confirmation phrase shown at the prompt. It does not copy files from the old source. A stopped or unresolved moving home remains stopped; check status and wait for confirmation before using `spider roam start <session>`. If the old source has not confirmed exit, Start can remain blocked. If the reassigned home is running on the hub, use `spider roam relocate <session> mac` to start that copy.

For the design and failure boundaries, see [Roaming architecture](../architecture/roaming.md).
