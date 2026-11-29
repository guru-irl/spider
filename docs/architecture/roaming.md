# Roaming architecture

Roaming v0 gives each managed session one home machine. The Mac hub owns the authoritative home record and coordinates moves. Other machines receive replicated homes and enforce them locally. A running session can continue on its home while the hub is offline, but a move needs the hub and both machines.

## Home and admission

A home identifies the session, machine, epoch, and state. The states are `running`, `moving`, and `stopped`. A moving home also names the destination and move ID. The hub changes the home with a compare-and-swap and advances the epoch. A machine may run a managed session only when its local home names that machine and is `running`.

The destination supervisor checks the local home before starting a session. The hub checks admission for its local sessions. A session ID lock prevents duplicate local owners. Replication can lag: a disconnected machine can still see an older running home, so an unreachable source is not proof that its session stopped.

<a id="idle-moves"></a>

## Relocation

`spider roam relocate <session> <machine>` runs on the hub. The hub checks the source, destination, and repository mappings, then records a plan and marks the home `moving`. It publishes that home to the source before stopping the session. If publication fails before destination work begins, the hub restores the source home.

After the source has stopped and released its session ID lock, the hub performs a final database sync and captures the transcript and a Git snapshot. It transfers the rows, transcript, and Git bundle to the destination. The destination installs the transcript and checkout, then the hub commits and publishes the new home. For a running session, the destination starts pi and the hub confirms its owner. A stopped session remains stopped after relocation. The source copy remains as a backup.

The journal records the move ID and completed steps. A retry to the same destination resumes the move. While the home is `moving`, a request for the original source can undo it. Once the destination home is committed, retrying that destination checks or resumes its start rather than recapturing the source. A missing or unreadable journal is not permission to guess which copy is current.

`spider roam set-home <session> <machine> --force` is a manual recovery operation, not a transfer. It requires an existing destination copy and exact interactive confirmation. The operator must prevent the old source from running again, and work after the last copy can be lost. A forced stopped or moving home remains stopped. Unverified displaced machines can keep Stop pending and block Start.

## Stop and Start

`spider roam stop <session>` saves a stopped home on the hub and asks the home machine to stop the session. The home machine checks for exit and reports an observation. A saved stop is not a confirmed stop: an unreachable machine, an unverified owner, or a live detached job can leave it pending. `--now` skips graceful shutdown but does not signal detached jobs. Closing pi alone does not save a stopped home.

`spider roam start <session>` requires a confirmed Stop and checks the current home before granting a running epoch. The home machine starts the exact session copy and confirms its owner. `spider roam status` reads cached home and observation state. If an action reply is lost, the caller checks status before retrying.

## Intercom and relays

V0 intercom looks up a session's current home and checks the running home and live endpoint before delivery. A full session ID can therefore address the session after a move when the sender has current home records and an allowed route. A machine-qualified name addresses the specified machine. Remote sends require configured trust and either a direct route or an available relay.

A relay is a separate service from the hub. It opens links to configured machines and delivers locally or through direct routes. Relays do not forward to another relay. Remote messages are not retained in a mailbox. A broker accepting a message does not prove that the recipient read it. An unknown delivery outcome requires a recipient check before another send.

The v0 intercom configuration uses an ordered relay list and explicit allowed senders. A receiving machine trusts an allowed sender machine's claims about its sessions and checks the replicated homes. Relay and linked machines must be upgraded together because the relay protocol does not negotiate versions.

For setup, controls, recovery, and preview limits, see the [roaming guide](../guide/roaming.md). For older services, see [Upgrading legacy roaming to v0](../guide/roaming-upgrade.md).
