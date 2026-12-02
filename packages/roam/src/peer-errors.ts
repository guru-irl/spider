import { safeCauseCode, type AgentOperationKind } from "./cause-codes";
import type { V0RefusalCode } from "./relocate/types";

/** An answered, move-scoped refusal, not an uncertain delivery. */
export class MovePeerRefusal extends Error {
  readonly code: V0RefusalCode;
  constructor(code: V0RefusalCode, message: string) { super(message); this.code = code; }
}

const recoveryRefusals = ["roaming-disabled", "recovery-request-invalid", "recovery-authority-unavailable", "revocation-evidence-unavailable",
  "mirror-home-changed", "participant-location-unavailable", "participant-file-mismatch", "agent-operation-failed", "recovery-peer-refused", "recovery-peer-invalid"] as const;
export type RecoveryRefusal = typeof recoveryRefusals[number];
export function recoveryRefusalCode(value: unknown): RecoveryRefusal | undefined {
  return typeof value === "string" && (recoveryRefusals as readonly string[]).includes(value) ? value as RecoveryRefusal : undefined;
}
export class RecoveryArtifactError extends Error {
  readonly code: 1 | 2 | 3;
  constructor(code: 1 | 2 | 3, reason: string) { super(reason); this.code = code; }
}

export class RecoveryResponseError extends Error {
  readonly reason: RecoveryRefusal;
  readonly code: 1 | 2 | 3;
  readonly operationId: string;
  readonly operationKind: AgentOperationKind;
  readonly causeCode?: string;
  constructor(reason: RecoveryRefusal, code: 1 | 2 | 3, operationId: string, operationKind: AgentOperationKind, causeCode?: string) {
    super(reason); this.reason = reason; this.code = code; this.operationId = operationId; this.operationKind = operationKind; this.causeCode = causeCode;
  }
}

const agentReasons = ["store-inventory-incomplete", "agent-operation-failed", "capture-unsafe"] as const;
type AgentFailureCode = typeof agentReasons[number];
export function agentFailureCode(reason: unknown): AgentFailureCode | null {
  if (reason === "Agent operation failed") return "agent-operation-failed";
  if (reason === "Roaming capture is unsafe for this store") return "capture-unsafe";
  return typeof reason === "string" && (agentReasons as readonly string[]).includes(reason) ? reason as AgentFailureCode : null;
}
export class AgentResponseError extends Error {
  readonly check: AgentFailureCode | "peer-response-invalid";
  readonly causeCode?: string;
  constructor(check: AgentFailureCode | "peer-response-invalid", cause?: unknown) {
    super("Peer agent refused the operation"); this.check = check; this.causeCode = safeCauseCode(cause);
  }
}

const unreachableCodes = ["machine-not-found", "connection-refused", "connection-closed"];
const localCodes = ["missing-hc", "spawn-error", "spawn_failed", "core-unavailable"];
const localRepair = "Start Herdr or check hc on this machine.";
export function peerErrorCode(error: unknown): string | null {
  if (!(error instanceof Error) || error.name !== "HerdrError" || !("code" in error) || typeof error.code !== "string") return null;
  if (localCodes.includes(error.code)) return "local-herdr-unavailable";
  return [...unreachableCodes, "cli-exit", "cli-timeout", "peer-invalidated", "core-changed", "reply-too-large"].includes(error.code) ? error.code : null;
}

/** Never infer connectivity from a participant's answered application error. */
export function peerPreflightIssue(error: unknown, name: string, argument: string): { reason: string; repairCommand: string; detail?: string; causeCode?: string } {
  const code = error instanceof Error && error.name === "HerdrError" && "code" in error ? error.code : null;
  if (typeof code === "string" && localCodes.includes(code)) return { reason: `preflight-failed:${name}:local-herdr-unavailable`, repairCommand: "spider roam doctor", detail: localRepair };
  const detail = peerFailureReason(error);
  if (typeof code === "string" && unreachableCodes.includes(code))
    return { reason: `box-unreachable:${name}`, repairCommand: `spider roam forget ${argument}`, ...(detail ? { detail } : {}) };
  const check = error instanceof AgentResponseError ? error.check : code === "cli-exit" ? "peer-command-failed" : code === "cli-timeout" ? "peer-command-timeout" : "peer-response-invalid";
  const cause = error instanceof AgentResponseError && check === "agent-operation-failed" ? error.causeCode : undefined;
  return { reason: `preflight-failed:${name}:${check}`, repairCommand: `spider roam doctor ${argument}`,
    ...(cause ? { causeCode: cause, detail: `Agent operation failed (${cause})` } : detail ? { detail } : {}) };
}

/** Produce a bounded diagnostic without copying a peer's stderr into status. */
export function peerFailureReason(error: unknown): string | null {
  if (!(error instanceof Error) || error.name !== "HerdrError" || !("code" in error) || typeof error.code !== "string") return null;
  const { code, details } = error as Error & { code: string; details?: unknown };
  if (code === "missing-hc" || code === "spawn-error") return `Peer command failed (${code})`;
  if (!details || typeof details !== "object") return null;
  const { exitCode, signal } = details as { exitCode?: unknown; signal?: unknown };
  if (typeof exitCode === "number" && Number.isSafeInteger(exitCode) && exitCode > 0 && exitCode <= 255) {
    if (code === "cli-exit") return `Peer command failed (exit ${exitCode})`;
    if (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(code)) return `Peer command failed (${code})`;
  }
  if (code === "cli-exit" && exitCode === null && typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/.test(signal)) {
    return `Peer command failed (signal ${signal})`;
  }
  return null;
}

/** Keep an answered replication refusal distinct from an uncertain artifact transfer. */
export function syncArtifactFailureReason(reason: string, fallback: string): string {
  return reason === "roaming-disabled" || isPeerFailureReason(reason) ? reason : fallback;
}

/** Raw network failures can reach session mirroring without the command adapter. */
export function isPeerConnectivityError(error: unknown): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" &&
    ["ETIMEDOUT", "ECONNRESET", "EPIPE", "ENOTFOUND", "ECONNREFUSED", "ECONNABORTED", "ENETUNREACH", "EHOSTUNREACH"].includes(error.code);
}

/** Store refusals and local pending work do not prove a connectivity failure. */
export function isSyncConnectivityFailure(result: { code: number; reason: string }): boolean {
  return (result.code === 1 || result.code === 3) && (isPeerFailureReason(result.reason) ||
    result.code === 3 && ["Peer operation is pending reconciliation", "Artifact pull is pending", "Artifact push is pending"].includes(result.reason));
}

export function isPeerFailureReason(reason: unknown): reason is string {
  return typeof reason === "string" && /^Peer command failed \((?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}|exit [1-9][0-9]{0,2}|signal SIG[A-Z0-9]{1,16})\)$/.test(reason);
}
