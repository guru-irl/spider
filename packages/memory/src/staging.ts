import type { Db } from "@spider/db-core";
import { compareHlc } from "@spider/db-core/roam/hlc";
import type { Hlc } from "@spider/db-core/roam/types";
import type { MemoryScope, MemoryRecord, AddMemoryInput } from "./types";
import { MemoryCredentialError, memoryCredentialsThreat, memoryFieldsThreat } from "./scanner";
import { assertWithinCap, DEFAULT_MEMORY_CHAR_CAP, memoryCharLength } from "./overflow";
import { addMemory, setStatus, isDuplicate, getMemory, removeMemory } from "./store";
import { tableFor, mapRow } from "./internal";
import { shouldCapture } from "./guardrails";

export interface StageResult {
  status: "staged" | "active" | "rejected";
  uuid?: string;
  reason?: string;
}

/**
 * `control memory consolidate` used to return `{ entries: listActive(...), usage:
 * activeCharTotal(...) }` -- a read-only report wearing an action's name: nothing was ever
 * merged, pruned, or rewritten. Free-text memory notes can't be merged deterministically
 * without an LLM (and an LLM-summarisation path is deliberately out of scope -- it would not
 * be testable or predictable), so the honest fix is a rename, not a fake merge: the report
 * lives on as `control memory status`, and the *old* name now fails loudly instead of
 * silently misleading a caller who expects it to free space. The production host
 * action uses this message.
 */
export const MEMORY_CONSOLIDATE_RENAMED_MESSAGE: string =
  "control memory consolidate was a read-only report (active entries + char usage), not an " +
  "action -- nothing was ever merged, pruned, or rewritten. It has been renamed to control " +
  "memory status. To actually free space, list active uuids with control memory status, " +
  "then remove one with control memory forget <uuid>.";

/**
 * Fail-closed write-approval pipeline. Order matters:
 *   1. Scan (strict) — reject before any insert.
 *   2. Guardrail (anti-poisoning) — reject background (auto/import) writes that
 *      fail shouldCapture; USER writes bypass the guardrail entirely.
 *   3. Duplicate check — reject without inserting a new row.
 *   4. Decide staged vs active. source auto/import (or autoStage) always staged.
 * Cap enforcement on active inserts propagates (never swallowed).
 */
export function stageWrite(
  db: Db,
  scope: MemoryScope,
  input: AddMemoryInput,
  opts?: { autoStage?: boolean; cap?: number; verifiedUserQuote?: boolean }
): StageResult {
  tableFor(scope);
  // 1. SCAN FIRST — no row inserted on threat.
  const threat = memoryFieldsThreat([input.content, input.justification, input.evidence, input.link]);
  if (threat) {
    return { status: "rejected", reason: threat };
  }

  // 2. GUARDRAIL (anti-poisoning) — background writes only. User writes bypass.
  if (input.source === "auto" || input.source === "import") {
    const v = shouldCapture(input.category, input.content, input.evidence, opts?.verifiedUserQuote);
    if (!v.capture) {
      return { status: "rejected", reason: v.reason };
    }
  }

  // 3. DUPLICATE — no new row.
  if (isDuplicate(db, scope, input.category, input.content, input.source)) {
    return { status: "rejected", reason: "duplicate" };
  }

  db.openForWrite?.();
  // 4. DECIDE STAGED vs ACTIVE.
  const cap = opts?.cap ?? DEFAULT_MEMORY_CHAR_CAP;
  const forceStage = input.source === "auto" || input.source === "import" || opts?.autoStage === true;

  if (forceStage) {
    // Staged insert bypasses the cap by Task 4 design.
    const rec = addMemory(db, scope, { ...input, status: "staged" }, cap);
    return { status: "staged", uuid: rec.uuid };
  }

  // Active insert runs the cap check; MemoryOverflowError propagates (fail-closed).
  const rec = addMemory(db, scope, { ...input, status: "active" }, cap);
  return { status: "active", uuid: rec.uuid };
}

export function listPending(db: Db, scope: MemoryScope): MemoryRecord[] {
  const table = tableFor(scope);
  const rows = db.prepare(`
    SELECT *
    FROM ${table}
    WHERE status = 'staged'
    ORDER BY created_at DESC
  `).all() as any[];
  return rows.map((row) => mapRow(scope, row));
}

/** Origin of the recorded text. A local metadata write does not take ownership of it. */
export function memoryOrigin(db: Db, scope: MemoryScope, uuid: string): string {
  // Read-only listings may still open stores from before roaming schema 14.
  if (Number(db.raw.pragma("user_version", { simple: true })) < 14) return "local";
  const entity = tableFor(scope);
  const version = db.prepare(`SELECT origin_machine, deleted,
      (SELECT machine_id FROM roam_meta WHERE id = 1) AS local_machine
    FROM roam_versions WHERE entity = ? AND row_key = ?`).get(entity, uuid) as
    { origin_machine: string; local_machine: string | null; deleted: number } | undefined;
  if (!version) return "local";
  if (!version.deleted && version.origin_machine !== version.local_machine) return version.origin_machine;

  // Receives append losing changes too. Replay only versions that won at the
  // time, in store sequence order, and compare the exact text of winning puts.
  // A local delete has no new text. An uncaptured write changes no ledger entry.
  const changes = db.prepare(`SELECT hlc_ms AS ms, hlc_count AS count, origin_machine AS machine,
      origin_stream AS stream, json_extract(body_json, '$.content') AS content
    FROM roam_changes WHERE entity = ? AND row_key = ? ORDER BY seq`).iterate(entity, uuid) as
    IterableIterator<Hlc & { content: string | null }>;
  let winner: Hlc | undefined;
  let text: string | null = null;
  let origin = "local";
  for (const change of changes) {
    if (winner && compareHlc(change, winner) <= 0) continue;
    winner = change;
    if (change.content === null) continue;
    if (change.machine !== version.local_machine) origin = change.machine;
    else if (change.content !== text) origin = "local";
    text = change.content;
  }
  return origin;
}

export type MemoryApprovalRequester = "agent" | "user";

export class PeerMemoryApprovalError extends Error {
  constructor(readonly origin: string) {
    super("Memory from another machine requires user approval.");
    this.name = "PeerMemoryApprovalError";
  }
}

export function approvePending(db: Db, scope: MemoryScope, uuid: string, requester: MemoryApprovalRequester = "agent"): MemoryRecord | null {
  // Avoid a write transaction on the empty query-only schema for a missing entry.
  const candidate = getMemory(db, scope, uuid);
  if (!candidate || candidate.status !== "staged") return null;
  db.openForWrite?.();
  // Hold the write lock across the status and origin reads, cap check and activation.
  return db.raw.transaction(() => {
    const rec = getMemory(db, scope, uuid);
    if (!rec || rec.status !== "staged") return null;
    if (requester !== "user") {
      const origin = memoryOrigin(db, scope, uuid);
      if (origin !== "local") throw new PeerMemoryApprovalError(origin);
    }
    const threat = memoryCredentialsThreat([rec.content, rec.link, rec.justification, rec.evidence]);
    if (threat) throw new MemoryCredentialError(threat);
    // Re-run cap check; MemoryOverflowError propagates ("curate then retry").
    assertWithinCap(db, scope, memoryCharLength(rec.content), DEFAULT_MEMORY_CHAR_CAP, uuid);
    setStatus(db, scope, uuid, "active");
    return getMemory(db, scope, uuid);
  }).immediate();
}

export function rejectPending(db: Db, scope: MemoryScope, uuid: string): void {
  if (!getMemory(db, scope, uuid)) return;
  db.openForWrite?.();
  setStatus(db, scope, uuid, "rejected");
}

/**
 * Deactivate a single memory entry by uuid -- the supported eviction path once a scope's
 * active-char cap is full (previously the only escape was raw SQL against the DB file).
 * Returns the post-removal record (status: 'archived') so a caller can confirm what was
 * removed, or null if no entry with that uuid exists IN THIS SCOPE'S table. Never hard-
 * deletes: delegates to removeMemory (store.ts), which archives the row and strips it from
 * the FTS mirror, matching rejectPending's "never actually delete" contract. Scope safety is
 * structural, not a check performed here: `db` is already the one DB the caller resolved for
 * a single scope (global/repo each live in a different file/table pairing), so a
 * uuid belonging to a different scope simply is not found -- forgetMemory cannot reach across
 * scopes to delete something even by accident.
 */
export function forgetMemory(db: Db, scope: MemoryScope, uuid: string): MemoryRecord | null {
  const existing = getMemory(db, scope, uuid);
  if (!existing) return null;
  db.openForWrite?.();
  removeMemory(db, scope, uuid);
  return getMemory(db, scope, uuid);
}
