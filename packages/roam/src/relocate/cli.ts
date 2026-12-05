import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";
import type { Db } from "@spider/db-core";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import type { Readable, Writable } from "node:stream";
import type { RoamConfig } from "../contracts";
import { resolveControlMachine, resolveControlSession } from "../commands";
import { forgottenDestinationRefusal } from "../revocation";
import { forceWarning, setHomeReplicationRefusal } from "./set-home";
import type { StoppedRelocateSuccess } from "./relocate";
import { isOperationId, type SettleOutcome } from "./operation-settlement";
import { V0RelocateRunning, V0SessionCallError, type V0PlacementControlServices, type V0SessionControlServices, type V0TrackedRelocateClient } from "./service";
import { readManagedHome } from "./home";
import { oldHoldsGuide } from "./context-cutover";
import { createSessionStopStore, readCachedSessionStatus } from "./session-stop-store";
import type { WorkspaceConfigHold } from "./project-config";
import { managedSessionCatalog } from "./session-catalog";
import type { SessionOutcome, SessionStatus, StopMode } from "./session-stop-types";
import type { RelocateSuccess, SessionId, SettledHome, V0CommandIO, V0PublicControl, V0Refusal, V0RefusalCode, V0Result } from "./types";

type SessionLevelCode = "home-changed" | "home-superseded" | "operation-reused" | "waiting-for-move" |
  "waiting-for-session-operation" | "session-commit-unknown" | "session-commit-failed" | "hub-closing" |
  "mac-hub-required" | "roaming-disabled" | "hub-unavailable" | "outcome-unknown";
type HomeDetails = Pick<SessionStatus, "machineId" | "homeState" | "homeEpoch">;
const unknownOutcome = "The action outcome is unknown. Read spider roam status before retrying.";
const pendingHint = "Check spider roam status for confirmation.";
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, "?");
function workspaceConfigNotice(hold: WorkspaceConfigHold): string {
  const quoted = (path: string) => JSON.stringify(path).replace(/[\p{C}\u2028\u2029]/gu,
    char => `\\u{${char.codePointAt(0)!.toString(16)}}`);
  return `Project config changed in the destination checkout:\n${hold.paths.map(path => `  ${quoted(path)}\n`).join("")}`;
}
function workspaceConfigHoldText(status: SessionStatus): string {
  return status.workspaceConfigHold ? `${workspaceConfigNotice(status.workspaceConfigHold)}See Resolve old holds in ${oldHoldsGuide}.\n` : "";
}
const changedHome = (home: HomeDetails | null) => {
  const where = home?.homeState && home.machineId && home.homeEpoch !== null
    ? ` to ${home.homeState} on ${home.machineId}, epoch ${home.homeEpoch}` : "";
  return `The home changed${where}. Check spider roam status, then retry.`;
};

// V0 refusals feed session checks. A new V0 code needs text here too.
const sessionReasonTexts = {
  "invalid-arguments": "Invalid arguments. Use spider roam stop <session> [--now] or spider roam start <session>.",
  "mac-required": "Run this command on the Mac hub.",
  "replication-disabled": "Replication is disabled. Run spider roam enable on the Mac, then retry.",
  "session-not-found": "The managed session was not found. Check spider roam status, then retry with a session ID or name.",
  "ambiguous-session": "The session name matches multiple sessions. Retry with a full session ID.",
  "machine-not-found": "The machine was not found. Check spider roam status, then use a configured machine.",
  "home-unavailable": "The session home could not be read. Run spider roam doctor, then retry.",
  "home-conflict": "The session home conflicts with another record. Run spider roam doctor, then retry.",
  "move-in-progress": "A move is in progress. Check spider roam status, then retry.",
  "source-unreachable": "The source machine is unreachable. Check its connection, then retry.",
  "destination-unreachable": "The destination machine is unreachable. Check its connection, then retry.",
  "destination-not-provisioned": "The destination is not provisioned. Run spider roam doctor, then provision it.",
  "source-upgrade-required": "Upgrade the source box to a release that supports context-only moves, then retry.",
  "destination-upgrade-required": "Upgrade the destination box to a release that supports context-only moves, then retry.",
  "source-binding-unproved": "Restore the session's project binding and local databases, then retry.",
  "source-outside-home": "The source folder must be under the hub account's home directory.",
  "return-folder-missing": "Restore the original native folder before returning the session.",
  "legacy-record-unconverted": "The saved placement must be converted before it can move.",
  "store-link-conflict": "The move's saved database files could not be verified. Run spider roam doctor.",
  "destination-parent-missing": "The approved parent folder is missing on the destination box.",
  "destination-parent-foreign": "The destination parent folder no longer matches the approved folder.",
  "destination-parent-setgid": "The destination parent folder has setgid enabled. Choose another approved parent.",
  "destination-folder-exists": "The destination folder already exists without a matching move claim.",
  "destination-folder-similar": "The destination already has a folder with a similar name.",
  "destination-folder-create-failed": "The approved destination folder could not be created.",
  "destination-override-required": "Approve a destination folder override for this project before retrying.",
  "destination-name-unsafe": "The destination folder name does not match the approved naming rules.",
  "destination-policy-missing": "The box needs a valid move policy. Run spider roam doctor.",
  "destination-install-locked": "The destination install lock is unavailable. Retry once it is free.",
  "destination-window-blocked": "The box's move policy blocks moves at this time.",
  "destination-space-low": "The destination has insufficient or unknown free space.",
  "source-space-low": "Free at least 2 GiB on the filesystem that holds the box's roaming root, then retry.",
  "repo-unmapped": "The repository is not mapped on the destination. Map it, then retry.",
  "unsupported-workspace": "The workspace cannot be moved. Check spider roam doctor before retrying.",
  "destination-dirty": "The destination workspace has uncommitted changes. Resolve them, then retry.",
  "confirmation-required": "Confirmation is required. Retry and enter the requested confirmation.",
  "destination-copy-missing": "The destination copy is missing. Check spider roam status, then retry.",
  "stop-timeout": `The session did not stop in time. ${pendingHint}`,
  "stop-check-failed": "A Stop check couldn't finish safely. Run spider roam doctor on the source machine, then retry.",
  "stop-pending": "The session's exit isn't confirmed on every machine yet. Check spider roam status before you retry.",
  "sync-failed": "Synchronization failed. Run spider roam doctor, then retry.",
  "transfer-failed": "The transfer failed. Check the machine connection, then retry.",
  "install-failed": "Installation failed. Run spider roam doctor, then retry.",
  "start-pending": `Start has not been confirmed. ${pendingHint}`,
  "journal-unavailable": "The operation journal is unavailable. Run spider roam doctor, then retry.",
  "machine-revoked": "The machine is no longer enrolled. Check spider roam status before choosing a machine.",
  "session-busy": "The session has work in progress. Wait for it to finish, then retry.",
  "home-changed": changedHome,
  "home-superseded": changedHome,
  "operation-reused": "This operation ID was already used for a different action. Check spider roam status, then retry.",
  "waiting-for-move": `A move is in progress. Stop follows its result. ${pendingHint}`,
  "waiting-for-session-operation": `The session action is waiting for another operation. ${pendingHint}`,
  "session-commit-unknown": unknownOutcome,
  "session-commit-failed": "The action could not be saved. Run spider roam doctor, then retry.",
  "hub-closing": "The Mac hub is closing. Check spider roam status, then retry.",
  "mac-hub-required": "Run this command on the Mac hub.",
  "roaming-disabled": "Roaming is disabled. Run spider roam enable on the Mac, then retry.",
  "hub-unavailable": "The Mac hub is unavailable. Run spider roam doctor, then retry.",
  "outcome-unknown": unknownOutcome,
} satisfies Record<V0RefusalCode | SessionLevelCode, string | ((home: HomeDetails | null) => string)>;

function sessionReasonText(reason: string, home: HomeDetails | null): string {
  if (!Object.hasOwn(sessionReasonTexts, reason)) return `${reason} Check spider roam status.`;
  const text = sessionReasonTexts[reason as keyof typeof sessionReasonTexts];
  return typeof text === "function" ? text(home) : text;
}

type SessionJson = { [K in keyof SessionOutcome]: SessionOutcome[K] | null } & { code: number; message?: string };
function emptySessionJson(reason: string, code: number): SessionJson {
  return { sessionId: null, machineId: null, homeEpoch: null, homeState: null, status: null, reason,
    observedAt: null, operationId: null, outcome: null, code };
}

export function emitSessionRefusal(io: Pick<V0CommandIO, "out" | "err">, reason: string, json: boolean,
  message?: string, code: 1 | 2 = 1): number {
  if (json) io.out(`${JSON.stringify(emptySessionJson(reason, code))}\n`);
  else io.err(`${message ?? sessionReasonText(reason, null)}\n`);
  return code;
}

export function sessionStatusText(status: SessionStatus, now: number = Date.now()): string {
  const unchecked = status.homeState === "running" && status.status === null;
  const label = unchecked ? "Running (not checked by Stop or Start)" : status.status === "stop-pending" ? "Stop pending" : status.status ? status.status[0].toUpperCase() + status.status.slice(1) : "Unverified";
  const age = status.observedAt !== null && (status.status === "running" || status.status === "stopped")
    ? ` (${Math.max(0, Math.floor((now - status.observedAt) / 1000))} seconds ago)` : "";
  const reason = status.reason ? ` ${clean(sessionReasonText(status.reason, status))}` : "";
  const hint = "outcome" in status && status.outcome === "pending" && !reason.includes(pendingHint) ? ` ${pendingHint}` : "";
  return `Session ${clean(status.sessionId)}: ${label}. Home ${clean(status.machineId ?? "unknown")}, state ${status.homeState ?? "unknown"}, epoch ${status.homeEpoch ?? "unknown"}. Last observation ${status.observedAt === null ? "unknown" : new Date(status.observedAt).toISOString()}${age}.${unchecked ? " No Stop or Start observation is recorded for this home yet." : ""}${reason}${hint}\n${workspaceConfigHoldText(status)}`;
}

export async function runSessionAction(control: { kind: "stop"; session: string; mode: StopMode } | { kind: "start"; session: string }, config: RoamConfig,
  db: Db, services: V0SessionControlServices, io: V0CommandIO, json: boolean): Promise<number> {
  const refuse = (reason: string, message?: string): number => emitSessionRefusal(io, reason, json, message);
  if (config.role !== "hub" || config.machineId !== config.hubMachineId) return refuse("mac-hub-required");
  if (!config.enabled) return refuse("roaming-disabled");
  let home: ReturnType<typeof readManagedHome>;
  let workspaceConfigHold: WorkspaceConfigHold | undefined;
  let configReview: string | undefined;
  try {
    const resolved = resolveControlSession(control.session, managedSessionCatalog(db));
    if ("reason" in resolved) return refuse(resolved.reason, resolved.candidates.length
      ? `Session matches multiple candidates: ${resolved.candidates.map(clean).join(", ")}. Retry with one full session ID.` : undefined);
    home = readManagedHome(db, resolved.sessionId as SessionId);
    if (control.kind === "start" && home?.state === "stopped") {
      const stopped = home;
      db.raw.transaction(() => {
        const status = readCachedSessionStatus(db, stopped.sessionId, Date.now());
        if (status.homeEpoch === stopped.epoch && status.machineId === stopped.machineId) {
          workspaceConfigHold = status.workspaceConfigHold;
          configReview = createSessionStopStore(db).configReview?.(stopped)?.generation;
        }
      })();
    }
  } catch { return refuse("home-unavailable"); }
  if (!home) return refuse("home-unavailable");
  const operationId = randomUUID();
  const request = { operationId, sessionId: home.sessionId, machineId: home.machineId, homeEpoch: home.epoch };
  if (workspaceConfigHold) (json ? io.err : io.out)(workspaceConfigNotice(workspaceConfigHold));
  try {
    const result = control.kind === "stop" ? await services.stop({ ...request, mode: control.mode })
      : await services.start({ ...request, ...(configReview && { configReview }) });
    const code = result.outcome === "complete" ? 0 : result.outcome === "pending" ? 3 : 1;
    if (json) io.out(`${JSON.stringify({ ...result, code, ...(workspaceConfigHold && { workspaceConfigHold }) })}\n`);
    else (code === 0 ? io.out : io.err)(`Operation ${operationId}. ${sessionStatusText(result)}`);
    return code;
  } catch (error) {
    if (error instanceof V0SessionCallError && error.submission === "not-sent") return refuse("hub-unavailable");
    if (json) io.out(`${JSON.stringify({ ...emptySessionJson("outcome-unknown", 3), sessionId: home.sessionId, operationId, message: unknownOutcome })}\n`);
    else io.err(`${unknownOutcome} Operation ${operationId}.\n`);
    return 3;
  }
}

export async function readV0Confirmation(prompt: string, streams: {
  input: Readable & { isTTY?: boolean }; output: Writable & { isTTY?: boolean };
} = { input: process.stdin, output: process.stderr }): Promise<string | null> {
  if (!streams.input.isTTY || !streams.output.isTTY) return null;
  const reader = createInterface(streams), abort = new AbortController();
  const onClose = () => abort.abort();
  reader.once("close", onClose);
  try { return await reader.question(prompt, { signal: abort.signal }); }
  catch { return null; }
  finally { reader.off("close", onClose); reader.close(); }
}

const token = (value: string | undefined): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);
export function parseV0Control(argv: readonly string[]): V0PublicControl | null {
  const args = argv.at(-1) === "--json" ? argv.slice(0, -1) : argv;
  const [group, kind, session, machine, force] = args;
  if (group !== "roam" || !token(session) || !token(machine)) return null;
  if (kind === "relocate" && args.length === 4) return { kind, session, machine };
  if (kind === "set-home" && args.length === 5 && force === "--force") return { kind, session, machine, force: true, confirmation: null };
  return null;
}

const settleText: Record<SettleOutcome["state"], string> = {
  abandoned: "Operation recorded as abandoned. Its session location did not change.",
  "already-complete": "The operation is already complete.",
  active: "A move or transfer worker is still active. Wait for it to finish before settling.",
  "not-found": "No operation with that ID was found.",
  unsupported: "Only hub relocations and artifact transfers can be settled.",
  unavailable: "Settlement requires the live roaming hub. Check spider roam doctor.",
};
export async function runSettle(args: readonly string[], settle: (request: { operationId: string }) => Promise<SettleOutcome>,
  io: Pick<V0CommandIO, "out" | "err">): Promise<number> {
  const json = args.at(-1) === "--json", operationId = args[0];
  if (args.length !== (json ? 2 : 1) || !isOperationId(operationId)) {
    if (json) io.out(`${JSON.stringify({ state: "invalid-arguments" })}\n`);
    else io.err("Use spider roam settle <operation-id> [--json].\n");
    return 2;
  }
  let result: SettleOutcome;
  try { result = await settle({ operationId }); }
  catch { result = { operationId, state: "unavailable" }; }
  const code = result.state === "abandoned" || result.state === "already-complete" ? 0 : 1;
  if (json) io.out(`${JSON.stringify(result)}\n`);
  else (code === 0 ? io.out : io.err)(`${settleText[result.state]}\n`);
  return code;
}

export async function runMoveStatus(args: readonly string[], moveStatus: V0TrackedRelocateClient["moveStatus"],
  io: Pick<V0CommandIO, "out" | "err">): Promise<number> {
  const json = args.at(-1) === "--json", requestId = args[0];
  const refuse = (state: string, message: string, code: 1 | 2) => {
    if (json) io.out(`${JSON.stringify({ state })}\n`);
    else io.err(`${message}\n`);
    return code;
  };
  if (args.length !== (json ? 2 : 1) || !isRoamUuid(requestId))
    return refuse("invalid-arguments", "Use spider roam move-status <request-id> [--json].", 2);
  try {
    const result = await moveStatus({ requestId });
    if (!result) return refuse("not-found", "The running hub has no record of that move request.", 1);
    if (json) io.out(`${JSON.stringify(result)}\n`);
    else {
      const target = result.moveId ? `Move ${result.moveId}` : `Move request ${result.requestId}`;
      const step = result.step ? ` Step: ${result.step}.` : "";
      const reason = result.reasonCode ? ` Status: ${result.reasonCode}.` : "";
      const state = result.outcome === null ? "is still running" : `finished: ${result.outcome}`;
      io.out(`${target} ${state}.${step}${reason}\n`);
    }
    return 0;
  } catch { return refuse("unavailable", "Move status is unavailable. Check the roaming hub.", 1); }
}

export async function runV0Control(control: V0PublicControl, config: RoamConfig,
  catalog: readonly { id: string; name: string | null }[], services: V0PlacementControlServices & Partial<V0TrackedRelocateClient>,
  io: V0CommandIO, options: { json?: boolean; isForgotten?: (machineId: string) => boolean } = {}): Promise<number> {
  const emit = (result: V0Result<RelocateSuccess | StoppedRelocateSuccess | SettledHome>): number => {
    const nextStep = !config.intercom.enabled && result.ok && "disposition" in result.value && result.value.disposition === "already-home" &&
      "firstHomeAssigned" in result.value && result.value.firstHomeAssigned === true &&
      result.value.home.state === "running" && result.value.home.moveId === null
      ? "If the session was already running when its first home was assigned, restart it before it can receive intercom messages from other machines."
      : undefined;
    if (options.json) io.out(`${JSON.stringify(nextStep && result.ok ? { ...result, value: { ...result.value, nextStep } } : result)}\n`);
    else if (!result.ok) io.err(`${result.refusal.message}\n${result.refusal.nextStep}\n`);
    else if ("stop" in result.value) {
      const { home, stop } = result.value;
      const status = stop.status === "stopped" ? "Stopped" : stop.status === "stopping" ? "Stopping" : "Stop pending";
      io.out(`Session is at ${home.machineId}; ${status}.\n`);
      if (stop.reason) io.out(`${stop.reason}\n`);
      if (stop.workspaceConfigHold) io.out(workspaceConfigHoldText(stop));
    }
    else if ("home" in result.value) {
      if (result.value.localPid) io.out(`Session is already running on the Mac (pi PID ${result.value.localPid}). Use the terminal where you started it.\n`);
      else io.out(`Session is at ${result.value.home.machineId}; terminal ${result.value.terminal}.\n`);
      const branch = result.value.branchRecovery;
      if (branch) io.out(`Git HEAD is detached. The saved branch ${branch.savedBranch} was left unchanged. In the destination checkout, run ${branch.command} to save the imported commit on a branch.\n`);
      if (nextStep) io.out(`${nextStep}\n`);
      io.out("Processes started outside Spider in this folder keep running.\n");
    }
    else {
      io.out(`Home assigned to ${result.value.machineId}.\n`);
      if (result.value.state === "stopped") {
        io.out(`Check \`spider roam status\` for Stop confirmation. After confirmation, run \`spider roam start ${result.value.sessionId}\`.\n`);
      } else if (result.value.machineId === config.hubMachineId) {
        if (!config.enabled) io.out("Run spider roam enable on the Mac first.\n");
        io.out(`Run spider roam relocate ${result.value.sessionId} mac to start the session.\n`);
      }
    }
    return result.ok ? 0 : 1;
  };
  const refuse = (refusal: V0Refusal) => emit({ ok: false, refusal });
  if (config.role !== "hub" || config.machineId !== config.hubMachineId) return refuse({ code: "mac-required", message: "Relocation and home reassignment must run on the Mac.", nextStep: "Run this command on the Mac." });
  if (control.kind === "relocate" && !config.enabled) return refuse({ code: "replication-disabled", message: "Relocation needs replication enabled.", nextStep: "Enable replication on the Mac, then retry relocation." });
  const resolved = resolveControlSession(control.session, catalog);
  if ("reason" in resolved) return refuse({
    code: resolved.candidates.length ? "ambiguous-session" : "session-not-found",
    message: resolved.candidates.length ? `Session matches multiple candidates: ${resolved.candidates.join(", ")}.` : "The session was not found.",
    nextStep: resolved.candidates.length ? "Retry with one full session ID from those candidates." : "Choose an existing session ID or exact name.",
  });
  const destinationMachine = resolveControlMachine(control.machine, config);
  if (!destinationMachine) return refuse({ code: "machine-not-found", message: "The destination does not identify exactly one machine.", nextStep: "Use mac or one configured machine ID or alias." });
  const sessionId = resolved.sessionId as SessionId;
  try {
    if (destinationMachine !== config.machineId && options.isForgotten?.(destinationMachine)) return refuse(forgottenDestinationRefusal);
    if (control.kind === "relocate") {
      const target = { sessionId, destinationMachine };
      return emit(await (services.relocateTracked ? services.relocateTracked(target) : services.relocate(target)));
    }
    const cannotReplicate = setHomeReplicationRefusal(destinationMachine, config);
    if (cannotReplicate) return refuse(cannotReplicate);
    const phrase = `reassign ${sessionId} to ${destinationMachine}; source will not run`;
    const confirmation = control.confirmation ?? await io.confirmation(`${forceWarning}\nType exactly: ${phrase}\n> `);
    if (confirmation !== phrase) return refuse({ code: "confirmation-required", message: "Home reassignment requires the exact typed confirmation.", nextStep: "Retry set-home --force interactively and type the requested phrase exactly." });
    return emit(await services.setHome({ sessionId, destinationMachine, force: true, confirmation }));
  } catch (error) {
    if (control.kind === "relocate" && error instanceof V0RelocateRunning) {
      const { status } = error;
      const followCommand = `spider roam move-status ${status.requestId}`;
      if (options.json) io.out(`${JSON.stringify({ ...status, followCommand })}\n`);
      else io.err(`${status.moveId ? `Move ${status.moveId}` : `Move request ${status.requestId}`} is still running.\nCheck it with:\n  ${followCommand}\n`);
      return 4;
    }
    if (control.kind === "relocate" && error instanceof V0SessionCallError && error.submission === "unknown") {
      const refusal = { code: "outcome-unknown", message: "The relocation outcome is unknown.", nextStep: "Run spider roam doctor before retrying." };
      if (options.json) io.out(`${JSON.stringify({ ok: false, refusal })}\n`);
      else io.err(`${refusal.message}\n${refusal.nextStep}\n`);
      return 3;
    }
    return refuse({ code: "home-unavailable", message: "The v0 home service is unavailable.", nextStep: "Start the v0 hub on the Mac, then retry this command." });
  }
}
