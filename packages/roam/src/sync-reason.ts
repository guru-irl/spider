import { createHash } from "node:crypto";
import { constants as osConstants } from "node:os";
import { storeScope } from "@spider/db-core/roam/codec";
import type { StoreKey } from "@spider/db-core/roam/types";
import { safeCauseCode } from "./cause-codes";

// This is also the allowlist for the CLI's outer and nested sync outcomes.
export const fixedSyncReasons = [
  "Ledger admission plan unavailable", "Peer is not admitted", "Ledger holder unavailable", "Global synchronization did not complete", "Global stream changed during synchronization",
  "Synchronization complete", "Synchronization needs attention", "Hub synchronization is disabled", "Machine is not enrolled",
  "Peer store is quarantined", "Peer store is quarantined or invalid", "Operation journal result is pending reconciliation", "Peer operation is pending reconciliation",
  "Invalid saved manifest page", "Invalid journal result", "Enrolled machine identity does not match", "Invalid peer outcome", "Invalid peer value", "Invalid peer cursor",
  "Invalid export manifest descriptor", "Invalid manifest page", "Conflicting export manifest", "Superseded artifact cleanup is waiting for a peer slot",
  "Conflicting export header", "Invalid empty export", "Invalid committed local receipt", "Local store identity does not match", "Conflicting peer apply receipt",
  "Invalid peer apply receipt", "Invalid peer store list", "Peer global store is missing", "Peer global cursor did not reach the required head",
  "Ledger proof peer changed", "Pending batch was superseded", "Superseded bulk artifact is still active", "Move source stream changed",
  "Ledger proof capability or stream mismatch", "Move source has not reached the saved cut", "Move receiver cursor read-back is below the receipt",
  "Move receiver cursor read-back is below the cut", "Local export changed during staging", "Artifact pull is pending", "Artifact push is pending",
  "Bulk artifact has more chunks to transfer", "Global publication requires an enabled hub and enrolled peer", "Invalid ledger proof peer",
  "Ledger proof exceeds negotiated size", "Invalid move cuts", "Invalid move cut", "Move store cuts are not ready", "Invalid move transfer budget",
  "Move transfer deadline expired", "machine-revoked", "mirror-home-changed", "mirror-journal-invalid", "mirror-source-rewritten:full-copy", "pulled", "pushed",
] as const;
export const ledgerAdmissionUnavailable: typeof fixedSyncReasons[0] = fixedSyncReasons[0];
export const peerNotAdmitted: typeof fixedSyncReasons[1] = fixedSyncReasons[1];
export const holderUnavailable: typeof fixedSyncReasons[2] = fixedSyncReasons[2];
export const globalIncomplete: typeof fixedSyncReasons[3] = fixedSyncReasons[3];
export const globalChanged: typeof fixedSyncReasons[4] = fixedSyncReasons[4];
export function syncCauseCode(error: unknown): string | undefined {
  try {
    const code = error !== null && (typeof error === "object" || typeof error === "function") && "code" in error ? error.code : undefined;
    if (typeof code !== "string" || !safeCauseCode(code)) return undefined;
    return code.startsWith("SQLITE_") || Object.hasOwn(osConstants.errno, code) ? code : undefined;
  } catch { return undefined; }
}
export type SyncPhase = "pull" | "push" | "gather";
const truncated = " [truncated]", safeStoreText = (value: string) => !/[\/\\\p{C}\p{Zl}\p{Zp}]/u.test(value);
export function isSyncStoreLabel(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 400 || !safeStoreText(value)) return false;
  const length = [...value].length; if (length > 200) return false;
  if (/^(?:repo|worktree)#[0-9a-f]{16}$/.test(value) || length === 200 && value.endsWith(truncated) && /^(?:repo|worktree):/.test(value)) return true;
  try { storeScope(value); return true; } catch { return false; }
}
export function syncStoreLabel(key?: StoreKey): string {
  try {
    const scope = storeScope(key);
    if (safeStoreText(key!)) { const chars = [...key!]; return chars.length > 200 ? chars.slice(0, 188).join("") + truncated : key!; }
    return `${scope}#${createHash("sha256").update(key!).digest("hex").slice(0, 16)}`;
  } catch { return "unknown"; }
}
export function syncReason(error: unknown, phase: SyncPhase, key?: StoreKey): string {
  const kind = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError"
    : syncCauseCode(error)?.startsWith("SQLITE_") ? "SqliteError" : error instanceof Error ? "Error" : "Unknown";
  return `sync ${phase} ${syncStoreLabel(key)} ${kind}`;
}
export function isSyncReason(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 1100 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return false;
  const parts = /^sync (?:pull|push|gather) (.+) (?:TypeError|RangeError|SqliteError|Error|Unknown)$/.exec(value);
  return !!parts && (parts[1] === "unknown" || isSyncStoreLabel(parts[1]));
}
