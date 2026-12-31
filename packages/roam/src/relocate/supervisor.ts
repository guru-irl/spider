import type { Db } from "@spider/db-core";
import { watchSupervisorCatalog } from "../supervisor-catalog";
import type { StopObservation } from "./session-stop-types";
import { START_REPLY_PENDING } from "./types";
import type { HomeSupervisor, HomeSupervisorPorts, RelocateHome, RunningHome, SessionId, StoppedHome, V0Refusal } from "./types";

export type LocalHomeSupervisorPorts = HomeSupervisorPorts & { clearRefusal?(sessionId: SessionId): void };

export type StopSupervisorPorts = LocalHomeSupervisorPorts & {
  catalog?: Db;
  paused?(): boolean;
  pauseGeneration?(): number | null;
  stopStopped(home: StoppedHome): Promise<StopObservation>;
};

const TICK_MS = 10_000;
const LAUNCH_SETTLE_MS = 45_000;
const LAUNCH_RECHECK_MS = 1_000;

/** A local running home is launched by this machine's home supervisor. */
export function supervisorOwnsHome(home: RelocateHome | null, machineId: string): home is RunningHome {
  return home !== null && home.machineId === machineId && home.state === "running";
}

export function createHomeSupervisor(ports: StopSupervisorPorts, warn: (line: string) => void = line => { process.stderr.write(`${line}\n`); }): HomeSupervisor {
  const reported = new Map<SessionId | null, string>();
  let inFlight: Promise<void> | null = null;
  let cancel: (() => void) | null = null;
  let started = false;
  let stopping = false;
  type Settling = { session: SessionId; terminal: string | null; deadline: number; cancelDeadline?: () => void; cancelPoll?: () => void };
  let settling: Settling | undefined;
  const timedOutHomes = new Set<SessionId>();
  const checks = new Set<Promise<void>>();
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

  function clearSettle(current: Settling, timedOut = false): void {
    current.cancelDeadline?.();
    current.cancelPoll?.();
    if (settling !== current) return;
    settling = undefined;
    if (timedOut) timedOutHomes.add(current.session);
    if (started && !stopping) { fullSweepDue = true; void drain(); }
  }

  function armSettle(current: Settling): void {
    if (stopping || settling !== current) return;
    const left = current.deadline - ports.clock.now();
    if (left <= 0) { clearSettle(current, true); return; }
    current.cancelDeadline = ports.clock.later(left, () => clearSettle(current, true));
    if (!current.terminal) return;
    const poll = () => {
      if (stopping || settling !== current) return;
      const check = (async () => {
        try {
          const owner = await ports.owner(current.session);
          if (settling !== current || stopping) return;
          if (owner.kind === 'live' && owner.terminal === current.terminal) { clearSettle(current); return; }
        } catch { /* An unknown owner is not a settled launch. */ }
        if (settling === current && !stopping) current.cancelPoll = ports.clock.later(LAUNCH_RECHECK_MS, poll);
      })();
      checks.add(check);
      void check.then(() => checks.delete(check), () => checks.delete(check));
    };
    current.cancelPoll = ports.clock.later(LAUNCH_RECHECK_MS, poll);
  }

  function trackLaunch(session: SessionId, terminal: string | null): void {
    if (stopping) return;
    timedOutHomes.delete(session);
    settling = { session, terminal, deadline: ports.clock.now() + LAUNCH_SETTLE_MS };
    if (started) armSettle(settling);
  }

  async function enforce(stops?: Set<string>): Promise<void> {
    if (!started && settling && !stops) {
      const current = settling;
      try {
        const owner = current.terminal ? await ports.owner(current.session) : undefined;
        if (owner?.kind === 'live' && owner.terminal === current.terminal) clearSettle(current);
        else if (ports.clock.now() >= current.deadline) clearSettle(current, true);
      } catch { if (ports.clock.now() >= current.deadline) clearSettle(current, true); }
    }
    let entries;
    try { entries = await ports.entries(); }
    catch {
      report(null, unavailable());
      return;
    }
    reported.delete(null);
    if (!stops && timedOutHomes.size) {
      // Move each retry to the tail once, in timeout order, using the latest placement.
      const queue = new Map(entries.map(entry => [entry.sessionId, entry]));
      for (const id of timedOutHomes) {
        const entry = queue.get(id);
        if (!entry || !supervisorOwnsHome(entry.home, ports.machineId)) {
          timedOutHomes.delete(id);
          continue;
        }
        queue.delete(id);
        queue.set(id, entry);
      }
      entries = [...queue.values()];
    }
    for (const { home, placement, sessionId, placementRefusal } of entries) {
      if (stopping) return;
      if (stops && (home?.state !== "stopped" || !stops.has(sessionId))) continue;
      if (placementRefusal?.code === "legacy-record-unconverted") {
        report(sessionId, placementRefusal);
        continue;
      }
      if (!home) continue;
      if (home.state === "stopped") {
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
      if (home.machineId !== ports.machineId) {
        await stopSession(sessionId);
        continue;
      }
      if (home.state !== "running" || ports.paused?.()) continue;
      const generation = ports.pauseGeneration?.();
      if (generation === null) continue;
      if (placementRefusal) { report(sessionId,placementRefusal); continue; }
      if (!placement) { report(sessionId, { code: "destination-copy-missing", message: "The local session copy is missing.", nextStep: "Restore a local copy before starting this session." }); continue; }
      if (settling) continue;
      let starting = false;
      try {
        const owner = await ports.owner(sessionId);
        if (ports.paused?.()) continue;
        if (owner.kind === "unknown") {
          report(sessionId, { code: "start-pending", message: owner.blockers?.length ? `The local session cannot start: ${owner.blockers.join(", ")}.` : "The local session owner is unknown.", nextStep: "Check the local session owner before trying again." });
          continue;
        }
        if (placement.version === 1 && home.moveId) {
          const finished = await ports.finalizeArrival?.(home, placement);
          if (finished && !finished.ok) { report(sessionId, finished.refusal); continue; }
        }
        // Refresh membership even for a live owner: a restored source home may
        // have a newer epoch after an uncertain moving-home publication.
        const activated = owner.kind === "live" ? await ports.activate(home, placement, { liveOwner: true }) : await ports.activate(home, placement);
        if (ports.paused?.()) continue;
        if (!activated.ok) { report(sessionId, activated.refusal); continue; }
        if (owner.kind === "live") { timedOutHomes.delete(sessionId); clearRefusal(sessionId); continue; }
        if (ports.pauseGeneration?.() !== generation) continue;
        starting = true;
        const result = await ports.start(home, placement);
        starting = false;
        if (!result.ok) report(sessionId, result.refusal);
        else clearRefusal(sessionId);
        const uncertain = !result.ok && result.refusal.code === 'start-pending' && result.refusal.message === START_REPLY_PENDING;
        if (result.ok || uncertain) trackLaunch(sessionId, result.ok ? result.value.terminal : null);
      } catch {
        if (starting) trackLaunch(sessionId, null);
        if (!ports.paused?.()) report(sessionId, unavailable());
      }
    }
  }

  let unwatch: (() => void) | undefined;
  let pending = new Set<string>();
  let fullSweepDue = false;
  let targeted = false;
  async function sweep() {
    do {
      const stops = fullSweepDue ? undefined : pending;
      targeted = !!stops;
      fullSweepDue = false;
      pending = new Set();
      await enforce(stops);
      // A stop can arrive during the old snapshot, or a poll during a targeted pass.
    } while (!stopping && (pending.size || fullSweepDue));
  }
  function drain(): Promise<void> {
    return inFlight ??= sweep().finally(() => { inFlight = null; });
  }
  function subscribe(db: Db) {
    let seen = new Map<string, number>();
    let version: number | undefined;
    function refresh(initial: boolean) {
      if (stopping) return;
      try {
        // Ignore our own proof writes and repeated notices for the same commit.
        const next = db.raw.pragma("data_version", { simple: true }) as number;
        if (next === version) return;
        const rows = db.prepare("SELECT session_id, epoch FROM session_homes WHERE state='stopped'")
          .all() as { session_id: string; epoch: number }[];
        const current = new Map(rows.map(row => [row.session_id, row.epoch]));
        if (!initial) for (const [id, epoch] of current) if (seen.get(id) !== epoch) pending.add(id);
        seen = current;
        version = next;
      } catch { return; } // The periodic sweep still checks and reports catalog failures.
      if (pending.size) void drain();
    }
    refresh(true);
    return watchSupervisorCatalog(db.raw.name, () => refresh(false));
  }
  function tick(): Promise<void> {
    if (stopping) return inFlight ?? Promise.resolve();
    if (!inFlight || targeted) fullSweepDue = true;
    return drain();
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
      if (ports.catalog) unwatch = subscribe(ports.catalog);
      if (settling) armSettle(settling);
      arm();
      void tick();
    },
    async stop() {
      stopping = true;
      cancel?.();
      cancel = null;
      unwatch?.();
      if (settling) clearSettle(settling);
      await inFlight;
      await Promise.allSettled(checks);
    },
  };
}
