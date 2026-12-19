import type { RoamConfig } from "../contracts";
import { AwayHomeRecoveryRequired, MacSessionOccupied, MacSourceNotStopped } from "./home-refusals";
import type { HomeCasResult, RelocateHome, SetHomePorts, SetHomeRequest, SettledHome, StoppedHome, V0Refusal, V0RefusalCode, V0Result } from "./types";

type ReplicationAvailability = Pick<RoamConfig, "enabled" | "machineId">;

export type ForceHomePorts = SetHomePorts & {
  commitStopped?(expected: RelocateHome, home: StoppedHome): Promise<HomeCasResult>;
  closeMoves?(sessionId: SetHomeRequest["sessionId"]): void;
};

export function setHomeReplicationRefusal(destination: string, replication: ReplicationAvailability): V0Refusal | null {
  return replication.enabled || destination === replication.machineId ? null : {
    code: "replication-disabled",
    message: "The reassigned home cannot reach the box while replication is disabled.",
    nextStep: "Run spider roam enable on the Mac, then retry set-home --force.",
  };
}

export const forceWarning: string = "The old source must not run again. Unsynced conversation can be lost. " +
  "If the old source is a box that may return, close its Pi session and run " +
  "systemctl --user disable --now spider-roam-supervisor-v0.service on that box before it reconnects. " +
  "If the legacy unit is still installed, also run systemctl --user disable --now spider-roam-supervisor.service.";

function refuse(code: V0RefusalCode, message: string, nextStep: string): V0Result<SettledHome> {
  return {ok:false,refusal:{code,message,nextStep}};
}

export async function setHome(request: SetHomeRequest, ports: ForceHomePorts, replication?: ReplicationAvailability): Promise<V0Result<SettledHome>> {
  const {sessionId,destinationMachine} = request;
  const phrase = `reassign ${sessionId} to ${destinationMachine}; source will not run`;
  if (!request.force || request.confirmation !== phrase) {
    return refuse("confirmation-required", forceWarning, `Type exactly: ${phrase}`);
  }
  const cannotReplicate = replication && setHomeReplicationRefusal(destinationMachine, replication);
  if (cannotReplicate) return { ok: false, refusal: cannotReplicate };
  const retry = `Run spider roam relocate ${sessionId} ${destinationMachine} to resume the destination copy.`;
  try {
    return await ports.withSession(sessionId, async () => {
      let failure: V0RefusalCode = "home-unavailable";
      try {
        const current = await ports.homes.read(sessionId);
        if (current === null) return refuse("home-unavailable", "No managed home is available to reassign.",
          "Restore spider.db or re-sync it from a peer if the session was moved. Then retry set-home --force on the Mac.");
        const entered = await ports.verifyLedger(request, current, "enter");
        if (!entered.ok) return entered;
        failure = "destination-copy-missing";
        const located = await ports.locate(destinationMachine,sessionId);
        if (!located.ok) return located;
        failure = "home-unavailable";
        const verified = await ports.verifyLedger(request, current, "mark");
        if (!verified.ok) return verified;
        const next: SettledHome = {sessionId,machineId:destinationMachine,epoch:current.epoch+1,
          state:current.state === "running" ? "running" : "stopped",destination:null,moveId:ports.newMoveId(),updatedAt:Date.now()};
        const changed = next.state === "stopped" ? await ports.commitStopped?.(current,next) : await ports.homes.compareAndSwap(current,next);
        if (!changed) return refuse("home-unavailable", "This service cannot save a stopped home assignment.",
          "Update the Mac roaming service, then retry set-home --force.");
        if (changed.kind === "conflict") return refuse("home-conflict", "The home changed before reassignment.", "Read the current home and confirm its reassignment again.");
        try { ports.closeMoves?.(sessionId); }
        catch { /* The new home is durable even if the journal cannot be closed. */ }
        // The hub publishes and reconciles this row after releasing the operation lock.
        if (next.state === "stopped") return {ok:true,value:next};
        const arrived = await ports.verifyLedger(request, next, "resume");
        if (!arrived.ok) return arrived;
        failure = "install-failed";
        const activated = await ports.activate(next,located.value);
        if (!activated.ok) return activated;
        failure = "sync-failed";
        const published = await ports.publishHome(next,destinationMachine);
        if (!published.ok) return published;
        return {ok:true,value:next};
      } catch (error) {
        if (error instanceof MacSourceNotStopped) return {ok:false,refusal:error.refusal};
        if (error instanceof MacSessionOccupied) return {ok:false,refusal:error.refusal("set-home --force")};
        if (error instanceof AwayHomeRecoveryRequired) return {ok:false,refusal:error.refusal(sessionId)};
        const messages: Partial<Record<V0RefusalCode,string>> = {
          "home-unavailable":"The hub could not read or update the home.",
          "destination-copy-missing":"The destination copy could not be verified.",
          "install-failed":"The reassigned destination copy could not be activated.",
          "sync-failed":"The reassigned home could not be published to the destination.",
        };
        return refuse(failure,messages[failure]!,failure === "home-unavailable"
          ? "Run spider roam doctor on the Mac and repair the home store before retrying set-home --force."
          : retry);
      }
    });
  } catch {
    return refuse("home-unavailable","The hub could not lock this session for reassignment.","Run the reassignment command on the Mac after its home store is available.");
  }
}
