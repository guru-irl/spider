import type { StopObservation } from "./session-stop-types";
import type { HomeSupervisor, HomeSupervisorPorts, SessionId, StoppedHome, V0Refusal } from "./types";

export type LocalHomeSupervisorPorts = HomeSupervisorPorts & { clearRefusal?(sessionId: SessionId): void };

export type StopSupervisorPorts = LocalHomeSupervisorPorts & {
  stopStopped(home: StoppedHome): Promise<StopObservation>;
};

const TICK_MS = 10_000;

export function createHomeSupervisor(ports: StopSupervisorPorts, warn: (line: string) => void = line => { process.stderr.write(`${line}\n`); }): HomeSupervisor {
  const managed = new Set<SessionId>();
  const reported = new Map<SessionId | null, string>();
  let inFlight: Promise<void> | null = null;
  let cancel: (() => void) | null = null;
  let started = false;
  let stopping = false;
  const unavailable = (): V0Refusal => ({
    code: "home-unavailable", message: "The local session home could not be read.",
    nextStep: "Restore the local home database before starting this session.",
  });

  function report(sessionId: SessionId | null, detail: V0Refusal): void {
    const line = `Roaming supervisor ${sessionId ?? "service"} (${detail.code}): ${detail.message} ${detail.nextStep}`.replace(/[\u0000-\u001f\u007f]/g," ");
    if (reported.get(sessionId) === line) return;
    reported.set(sessionId,line);
    warn(line);
    try { ports.report(sessionId,detail); } catch { /* Keep enforcing after a failed diagnostic write. */ }
  }

  function clearRefusal(sessionId: SessionId): void {
    reported.delete(sessionId);
    try { ports.clearRefusal?.(sessionId); } catch { /* Diagnostics do not control hosting. */ }
  }

  async function stopSession(sessionId: SessionId): Promise<void> {
    try {
      const result = await ports.stop(sessionId);
      if (!result.ok) report(sessionId, result.refusal);
      else clearRefusal(sessionId);
    } catch {
      report(sessionId, { code: "stop-check-failed", message: "The managed session could not be stopped.", nextStep: "Stop the local session before trying again." });
    }
  }

  async function enforce(): Promise<void> {
    let entries;
    try { entries = await ports.entries(); }
    catch {
      report(null, unavailable());
      for (const sessionId of managed) await stopSession(sessionId);
      return;
    }
    reported.delete(null);
    const seen = new Set<SessionId>();
    for (const entry of entries) {
      managed.add(entry.sessionId);
      seen.add(entry.sessionId);
      const { home, placement, sessionId, placementRefusal } = entry;
      if (placementRefusal?.code === "legacy-record-unconverted") {
        report(sessionId, placementRefusal);
        continue;
      }
      if (home?.state === "stopped") {
        try {
          const { evidence } = await ports.stopStopped(home);
          if (evidence.kind === "pending") {
            report(sessionId, { code: "stop-pending", message: evidence.reason,
              nextStep: "Check the Stop status on the Mac before starting this session." });
            continue;
          }
          if (evidence.kind === "confirmed" && home.machineId === ports.machineId && placement?.version === 1 && home.moveId) {
            const finished = await ports.finalizeArrival?.(home, placement);
            if (finished && !finished.ok) { report(sessionId, finished.refusal); continue; }
          }
          clearRefusal(sessionId);
        } catch { report(sessionId, unavailable()); }
        continue;
      }
      if (!home || home.machineId !== ports.machineId || home.state !== "running") {
        await stopSession(sessionId);
        continue;
      }
      if (placementRefusal) { report(sessionId,placementRefusal); continue; }
      try {
        if (!placement) { report(sessionId, { code: "destination-copy-missing", message: "The local session copy is missing.", nextStep: "Restore a local copy before starting this session." }); continue; }
        const owner = await ports.owner(sessionId);
        if (owner.kind === "unknown") {
          report(sessionId, { code: "start-pending", message: "The local session owner is unknown.", nextStep: "Check the local session owner before trying again." });
          continue;
        }
        if (placement.version === 1 && home.moveId) {
          const finished = await ports.finalizeArrival?.(home, placement);
          if (finished && !finished.ok) { report(sessionId, finished.refusal); continue; }
        }
        // Refresh membership even for a live owner: a restored source home may
        // have a newer epoch after an uncertain moving-home publication.
        const activated = await ports.activate(home, placement);
        if (!activated.ok) { report(sessionId, activated.refusal); continue; }
        if (owner.kind === "live") { clearRefusal(sessionId); continue; }
        const result = await ports.start(home, placement);
        if (!result.ok) report(sessionId, result.refusal);
        else clearRefusal(sessionId);
      } catch { report(sessionId, unavailable()); }
    }
    for (const sessionId of managed) if (!seen.has(sessionId)) await stopSession(sessionId);
  }

  function tick(): Promise<void> {
    if (stopping) return inFlight ?? Promise.resolve();
    if (!inFlight) inFlight = enforce().finally(() => { inFlight = null; });
    return inFlight;
  }
  function arm(): void {
    cancel = ports.clock.later(TICK_MS, () => {
      if (stopping) return;
      arm();
      void tick();
    });
  }
  return {
    tick,
    start() {
      if (started || stopping) return;
      started = true;
      arm();
      void tick();
    },
    async stop() {
      stopping = true;
      cancel?.();
      cancel = null;
      await inFlight;
    },
  };
}
