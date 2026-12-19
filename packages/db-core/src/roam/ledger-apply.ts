import type { Db } from "../db";
import { LEDGER_DESCRIPTORS, ledgerOwnerSql, type LedgerDescriptor, type LedgerEntity } from "./ledger-descriptors";
import type { Home, JsonObject, StoreKey } from "./types";

export interface LedgerChange {
  entity: LedgerEntity;
  rowKey: string;
  op: "put" | "delete";
  writerSession: string | null;
  writerEpoch: number | null;
  body: JsonObject | null;
}

type Owner = Pick<Home, "sessionId" | "epoch">;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Conflicting or unverified Ledger replica row");
}

// The codec checks field domains. Bind the canonical key to the actual SQL
// columns, including the owner components of a bodyless tuple deletion.
function keyFields(d: LedgerDescriptor, key: string): JsonObject {
  check(typeof key === "string" && key.length > 0);
  if (!d.generatedKey) return { [d.key]: key };
  const parts: unknown = JSON.parse(key);
  check(Array.isArray(parts) && parts.length === d.primaryKey.length && JSON.stringify(parts) === key);
  const fields: JsonObject = {};
  d.primaryKey.forEach((column, index) => {
    const part = parts[index];
    check(column === "position" || column === "revision" ? Number.isSafeInteger(part) : typeof part === "string" && part.length);
    fields[column] = part;
  });
  return fields;
}

function checkOwner(db: Db, d: LedgerDescriptor, row: JsonObject, project: string, session: string): void {
  if (d.owner === "direct") {
    check(row.project === project && row.session_id === session);
    return;
  }
  const columns = d.immutable;
  const source = columns.map(column => `? AS ${column}`).join(",");
  check(db.prepare(`SELECT 1 FROM (SELECT ${source}) source
    WHERE ${ledgerOwnerSql(d.owner, "source", "project")}=? AND ${ledgerOwnerSql(d.owner, "source", "session_id")}=?`)
    .get(...columns.map(column => row[column]), project, session));
}

// The caller hasn't appended this winner yet. A new envelope cannot serve as
// proof of its own tombstone. Retain immutable identity across removal too.
function previous(db: Db, d: LedgerDescriptor, key: string, owner: Owner): { old?: JsonObject; present: boolean } {
  const version = db.prepare(`SELECT c.writer_session,c.writer_epoch FROM roam_versions v LEFT JOIN roam_changes c
    ON c.change_id=v.change_id AND c.entity=v.entity AND c.row_key=v.row_key
    WHERE v.entity=? AND v.row_key=?`).get(d.table, key) as JsonObject | undefined;
  if (version) check(version.writer_session === owner.sessionId && typeof version.writer_epoch === "number" &&
    version.writer_epoch > 0 && version.writer_epoch <= owner.epoch);
  const stored = db.prepare(`SELECT ${d.columns.join(",")} FROM ${d.table} WHERE ${d.key}=?`).get(key) as JsonObject | undefined;
  if (stored) return { old: stored, present: true };
  const prior = db.prepare(`SELECT writer_session,writer_epoch,body_json FROM roam_changes
    WHERE entity=? AND row_key=? AND op='put'
    ORDER BY hlc_ms DESC,hlc_count DESC,origin_machine DESC,origin_stream DESC LIMIT 1`).get(d.table, key) as JsonObject | undefined;
  if (!prior) return { present: false };
  check(prior.writer_session === owner.sessionId && typeof prior.writer_epoch === "number" &&
    prior.writer_epoch > 0 && prior.writer_epoch <= owner.epoch && typeof prior.body_json === "string");
  return { old: JSON.parse(prior.body_json), present: false };
}

function checkEvent(db: Db, row: JsonObject): void {
  check(db.prepare(`SELECT 1 FROM ledger_work WHERE project=? AND session_id=? AND id=? AND revision>=? AND owner_revision>=?`)
    .get(row.project, row.session_id, row.work_id, row.revision, row.owner_revision));
  if (row.step_id !== null) check(db.prepare("SELECT 1 FROM ledger_steps WHERE work_id=? AND id=?").get(row.work_id, row.step_id));
  if (row.phase !== "assign" && row.phase !== "result" && row.phase !== "blocker") return;
  check(typeof row.change_json === "string");
  const { assignment } = JSON.parse(row.change_json);
  check(assignment && assignment.workId === row.work_id && assignment.stepId === row.step_id);
  check(db.prepare(`SELECT 1 FROM ledger_assignments WHERE id=? AND work_id=? AND step_id=? AND run_id=?
    AND stage_id IS ? AND generation=? AND worker_name=?`).get(assignment.id, row.work_id, row.step_id,
      assignment.runId, assignment.stageId, assignment.generation, assignment.workerName));
  if (row.phase === "assign") {
    check(row.source_event_id === `assign:${assignment.runId}`);
  } else {
    const prefix = "run-event:";
    check(typeof row.source_event_id === "string" && row.source_event_id.startsWith(prefix));
    check(db.prepare("SELECT 1 FROM run_events WHERE uuid=? AND run_id=? AND session_id=?")
      .get(row.source_event_id.slice(prefix.length), assignment.runId, row.session_id));
  }
}

function checkLinks(db: Db, entity: LedgerEntity, row: JsonObject): void {
  const { project, session_id: session } = row;
  if (LEDGER_DESCRIPTORS[entity].owner === "direct" && entity !== "ledger_owners") {
    const revision = row.owner_revision ?? row.requested_revision ?? row.covered_revision ?? 0;
    check(db.prepare(`SELECT 1 FROM ledger_owners WHERE project=? AND session_id=? AND revision>=? AND next_number>?`)
      .get(project, session, revision, row.display_number ?? 0));
  }
  switch (entity) {
    case "ledger_assignments":
      check(db.prepare("SELECT 1 FROM runs WHERE id=? AND session_id=(SELECT session_id FROM ledger_work WHERE id=?)")
        .get(row.run_id, row.work_id));
      check(!db.prepare("SELECT 1 FROM ledger_assignments WHERE run_id=? AND id<>?").get(row.run_id, row.id));
      // Older, ended generations can arrive as paged history, never as current.
      check(!db.prepare(`SELECT 1 FROM ledger_assignments WHERE step_id=? AND id<>?
        AND ((? IS NULL AND generation>?) OR (ended_at IS NULL AND generation<?))`)
        .get(row.step_id, row.id, row.ended_at, row.generation, row.generation));
      break;
    case "ledger_events":
      checkEvent(db, row);
      break;
    case "ledger_references": {
      const fact = db.prepare(`SELECT source_event_id FROM ledger_events
        WHERE work_id=? AND id=? AND phase IN ('result','blocker')`).get(row.work_id, row.event_id) as JsonObject | undefined;
      if (fact) check(row.role === "evidence" && row.kind === "run-event" && row.destination === fact.source_event_id);
      break;
    }
    case "ledger_operations": {
      check(typeof row.receipt_json === "string");
      const receipt = JSON.parse(row.receipt_json);
      check(db.prepare(`SELECT 1 FROM ledger_work WHERE project=? AND session_id=? AND id=? AND display_number=?
        AND revision>=? AND owner_revision>=?`).get(project, session, receipt.id, receipt.displayNumber,
          receipt.revision, receipt.ownerRevision));
      break;
    }
    case "ledger_reviews":
      if (row.work_id !== null) check(db.prepare("SELECT 1 FROM ledger_work WHERE project=? AND session_id=? AND id=?")
        .get(project, session, row.work_id));
      break;
    case "ledger_publications":
      if (row.corrects !== null) check(db.prepare(`SELECT 1 FROM ledger_publications
        WHERE project=? AND session_id=? AND publication_id=? AND version<?`).get(project, session, row.corrects, row.version));
      break;
  }
}

function checkTransition(entity: LedgerEntity, old: JsonObject, row: JsonObject): void {
  switch (entity) {
    case "ledger_owners":
      check(Number(row.revision) > Number(old.revision) && Number(row.next_number) >= Number(old.next_number));
      break;
    case "ledger_work":
      check(Number(row.revision) > Number(old.revision) && Number(row.owner_revision) > Number(old.owner_revision));
      break;
    case "ledger_steps": check(old.disposition === "pending"); break;
    case "ledger_assignments": check(old.ended_at === null); break;
    case "ledger_notice_intents": check(old.acknowledged_at === null); break;
    case "ledger_pending":
      check(Number(row.requested_revision) >= Number(old.requested_revision));
      if (row.group_id === old.group_id) check(row.first_revision === old.first_revision && Number(row.urgent) >= Number(old.urgent));
      break;
  }
}

/** Apply one decoded winner before appending it to roam_changes. The caller
 * validates global home, origin, clock and identity and orders dependencies in
 * the same import transaction. Throwing must abort that transaction. No sends. */
export function applyLedgerWinner(db: Db, change: LedgerChange, storeKey: StoreKey, owner: Owner): void {
  const { entity, rowKey, body, op } = change;
  const { sessionId, epoch } = owner;
  check(db.raw.inTransaction && storeKey.startsWith("worktree:") && sessionId && Number.isSafeInteger(epoch) && epoch > 0 &&
    change.writerSession === sessionId && change.writerEpoch === epoch &&
    db.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND importing=1 AND store_key=?").get(storeKey));
  const d = LEDGER_DESCRIPTORS[entity];
  const keys = keyFields(d, rowKey);
  const { old, present } = previous(db, d, rowKey, owner);
  if (old) checkOwner(db, d, old, storeKey, sessionId);
  if (op === "delete") {
    check(body === null);
    if (!old || d.generatedKey) checkOwner(db, d, keys, storeKey, sessionId);
    // Review ancestry is enforced by an insertion trigger, not a foreign key.
    if (entity === "ledger_reviews" && keys.revision === 1) {
      check(!db.prepare(`SELECT 1 FROM ledger_reviews WHERE project=? AND session_id=? AND source=? AND original=? AND revision=2`)
        .get(storeKey, sessionId, keys.source, keys.original));
    }
  } else {
    check(op === "put" && body && body[d.key] === rowKey && Object.keys(body).length === d.columns.length &&
      d.columns.every(column => Object.hasOwn(body, column)) && Object.keys(keys).every(column => keys[column] === body[column]));
    checkOwner(db, d, body, storeKey, sessionId);
    checkLinks(db, entity, body);
    if (old) {
      check(d.immutable.every(column => body[column] === old[column]));
      if (d.columns.some(column => body[column] !== old[column])) checkTransition(entity, old, body);
    }
  }

  // Clear before replacing group_id or removing a snapshot source. The local
  // trigger drops the lease, sources and draft parts, even on pending replay.
  if (entity === "ledger_pending" || (entity === "ledger_work" && op === "delete")) {
    db.prepare("UPDATE ledger_pending SET lease_id=NULL WHERE project=? AND session_id=? AND lease_id IS NOT NULL")
      .run(storeKey, sessionId);
  }
  const where = `WHERE ${d.key}=?`;
  if (!body) {
    db.prepare(`DELETE FROM ${d.table} ${where}`).run(rowKey);
    return;
  }
  if (!present) {
    const columns = d.columns.filter(column => !d.generatedKey || column !== d.key);
    db.prepare(`INSERT INTO ${d.table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
      .run(...columns.map(column => body[column]));
  } else if (old && !d.insertOnly) {
    const changed = d.columns.filter(column => column !== d.key && !d.immutable.includes(column) && body[column] !== old[column]);
    if (changed.length) db.prepare(`UPDATE ${d.table} SET ${changed.map(column => `${column}=?`).join(",")} ${where}`)
      .run(...changed.map(column => body[column]), rowKey);
  }
}
