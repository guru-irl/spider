import type { Db } from "@spider/db-core";
import type { Journal } from "../contracts";
import { withPeerReservationDatabase } from "../journal";
import { acquireSweepLease } from "../staging";
import { json, parseCheckpoint, steps } from "./journal";
import type { RelocateCheckpoint, RelocateId, SessionId } from "./types";

type Kind = "relocate-v0" | "artifact-transfer";
export const isOperationId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(id);

type Abandoned = { state: "abandoned"; operationId: string; kind: Kind; lastAction: string | null; lastStep: typeof steps[number] | null };
export type SettleOutcome = Abandoned | { operationId: string; state: "already-complete" | "active" | "not-found" | "unsupported" | "unavailable" };

function isAbandoned(value: Record<string, unknown>, id: string): value is Abandoned {
  return value.state === "abandoned" && value.operationId === id && (value.kind === "relocate-v0" || value.kind === "artifact-transfer") &&
    (value.lastAction === null || typeof value.lastAction === "string" && /^[a-z0-9-]{1,64}$/.test(value.lastAction)) &&
    (value.lastStep === null || steps.some(step => step === value.lastStep));
}
export function isSettleOutcome(value: unknown, id: string): value is SettleOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.operationId === id && (isAbandoned(row, id) || ["already-complete", "active", "not-found", "unsupported", "unavailable"].some(state => state === row.state));
}

type OperationRow = { kind: string; machine_id: string; result_json: string | null };
function operation(db: Db, id: string): OperationRow | undefined {
  return db.prepare("SELECT kind,machine_id,result_json FROM roam_operations WHERE operation_id=?").get(id) as OperationRow | undefined;
}
function checkpoint(db: Db, id: string): RelocateCheckpoint | null {
  const row = db.prepare(`SELECT result_json FROM roam_operation_actions
    WHERE operation_id=? AND action='relocate-checkpoint' ORDER BY seq DESC LIMIT 1`).get(id) as { result_json: string } | undefined;
  try {
    const saved = row && parseCheckpoint(JSON.parse(row.result_json).checkpoint);
    return saved?.plan.moveId === id ? saved : null;
  } catch { return null; }
}

/** The caller holds the session lock and has matched the saved plan to its home. */
export function resumeRelocation(file: string, hub: string, id: RelocateId): void {
  withPeerReservationDatabase(file, db => db.raw.transaction(() => {
    const row = operation(db, id);
    if (!row || row.kind !== "relocate-v0" || row.machine_id !== hub) throw new Error("Move journal binding changed");
    if (row.result_json === null) return;
    const result = JSON.parse(row.result_json);
    if (!result?.refusal || typeof result.refusal.code !== "string") throw new Error("This move has already been settled");
    const last = db.prepare("SELECT seq,action,result_json FROM roam_operation_actions WHERE operation_id=? ORDER BY seq DESC LIMIT 1")
      .get(id) as { seq: number; action: string; result_json: string } | undefined;
    if (last?.action !== "done" || last.result_json !== row.result_json) throw new Error("Move refusal evidence changed");
    db.prepare("UPDATE roam_operation_actions SET action='relocate-attempt-refused' WHERE seq=?").run(last.seq);
    db.prepare("UPDATE roam_operations SET result_json=NULL,completed_at=NULL WHERE operation_id=?").run(id);
  }).immediate());
}

export function settleOperation(id: string, ports: {
  db: Db; journal: Journal; hub: string; stagingRoot: string; peerConcurrency: number;
  activeMove(sessionId?: SessionId): boolean;
}): SettleOutcome {
  const read = () => operation(ports.db, id);
  const row = read();
  if (!row) return { operationId: id, state: "not-found" };
  const kind = row.kind;
  if (kind !== "relocate-v0" && kind !== "artifact-transfer" || kind === "relocate-v0" && row.machine_id !== ports.hub)
    return { operationId: id, state: "unsupported" };
  const completed = (result: string): SettleOutcome => {
    const saved = JSON.parse(result);
    return saved && typeof saved === "object" && isAbandoned(saved, id) && saved.kind === kind
      ? { operationId: id, kind, state: "abandoned", lastAction: saved.lastAction, lastStep: saved.lastStep }
      : { operationId: id, state: "already-complete" };
  };
  if (row.result_json !== null) return completed(row.result_json);
  const saved = kind === "relocate-v0" ? checkpoint(ports.db, id) : null;
  const parentId = kind === "artifact-transfer" ? /^(v0-[0-9a-f-]{36})-/.exec(id)?.[1] : undefined;
  const moveSession = saved?.plan.source.sessionId ?? (parentId ? checkpoint(ports.db, parentId)?.plan.source.sessionId : undefined);
  if ((kind === "relocate-v0" || parentId) && ports.activeMove(moveSession)) return { operationId: id, state: "active" };
  // Transfer receivers lock before beginning, and local hub senders cannot go
  // from begin to lease acquisition while this synchronous handler is running.
  const release = kind === "artifact-transfer" ? acquireSweepLease(ports.stagingRoot, ports.peerConcurrency) : undefined;
  if (release === null) return { operationId: id, state: "active" };
  try {
    const current = read();
    if (!current) return { operationId: id, state: "not-found" };
    if (current.result_json !== null) return completed(current.result_json);
    const action = ports.db.prepare("SELECT action FROM roam_operation_actions WHERE operation_id=? ORDER BY seq DESC LIMIT 1")
      .pluck().get(id);
    const abandoned: Abandoned = { operationId: id, kind, state: "abandoned",
      lastAction: typeof action === "string" && /^[a-z0-9-]{1,64}$/.test(action) ? action : null,
      lastStep: saved?.completed.at(-1) ?? null };
    ports.journal.record(id, "done", json(abandoned));
    return abandoned;
  } finally { release?.(); }
}
