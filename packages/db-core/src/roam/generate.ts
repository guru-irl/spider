import { SCHEMA_VERSION } from "../schema-version";
import { isSessionRowEntity, SESSION_ROW_ENTITIES } from "../session-row-keys";
import { DESCRIPTORS, ordinaryDescriptors } from "./descriptors";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql, type LedgerDescriptor } from "./ledger-descriptors";
import type { Descriptor, Scope } from "./types";
import type { GeneratedTrigger } from "./generated";

type CaptureDescriptor = (Descriptor | LedgerDescriptor) & { schema: 14 | 15 };

function sessionSql(descriptor: CaptureDescriptor, row: "NEW" | "OLD"): string | null {
  if ("owner" in descriptor) return ledgerOwnerSql(descriptor.owner, row, "session_id");
  return descriptor.sessionColumn === null ? null : `${row}.${descriptor.sessionColumn}`;
}

const MAX_SAFE_INTEGER = 9007199254740991;
const UUID_FILL_TABLES = new Set(["todos", "run_events"]);

function projection(descriptor: CaptureDescriptor, row: "NEW" | "OLD"): string {
  const pairs = descriptor.columns.map(column => `'${column}', ${row}.${column}`);
  const lines: string[] = [];
  for (let i = 0; i < pairs.length; i += 3) lines.push(pairs.slice(i, i + 3).join(", "));
  return `json_object(${lines.join(",\n\t\t\t")})`;
}

function clockGuards(): string[] {
  const invalid = `(typeof(NEW.hlc_ms) != 'integer' OR NEW.hlc_ms < 0 OR NEW.hlc_ms > ${MAX_SAFE_INTEGER}
	OR typeof(NEW.hlc_count) != 'integer' OR NEW.hlc_count < 0 OR NEW.hlc_count > ${MAX_SAFE_INTEGER})`;
  return [
    `CREATE TRIGGER roam_meta_clock_bi BEFORE INSERT ON roam_meta
WHEN ${invalid}
BEGIN
	SELECT RAISE(ABORT, 'roaming clock out of range');
END;`,
    `CREATE TRIGGER roam_meta_clock_bu BEFORE UPDATE OF hlc_ms, hlc_count ON roam_meta
WHEN ${invalid}
BEGIN
	SELECT RAISE(ABORT, 'roaming clock out of range');
END;`,
  ];
}

function uuidFill(table: string): string {
  return `CREATE TRIGGER roam_${table}_uuid_fill AFTER INSERT ON ${table}
WHEN NEW.uuid IS NULL OR NEW.uuid = ''
BEGIN
	UPDATE ${table} SET uuid = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;`;
}

function uuidFixed(table: string): string {
  return `CREATE TRIGGER roam_${table}_uuid_fixed BEFORE UPDATE ON ${table}
WHEN OLD.uuid IS NOT NULL AND OLD.uuid != '' AND NEW.uuid IS NOT OLD.uuid
BEGIN
	SELECT RAISE(ABORT, 'roaming UUID cannot change');
END;`;
}

function originFill(descriptor: CaptureDescriptor): string {
  return `CREATE TRIGGER roam_${descriptor.table}_origin_fill AFTER INSERT ON ${descriptor.table}
WHEN NEW.origin_machine IS NULL OR NEW.origin_machine = ''
BEGIN
	UPDATE ${descriptor.table} SET origin_machine = (SELECT machine_id FROM roam_meta WHERE id = 1) WHERE ${descriptor.key} = NEW.${descriptor.key};
END;`;
}

// A missing parent is not a native session. Even with deferred foreign keys,
// resolve the owner before capture (and before projecting imported sections).
function ownerChecks(descriptor: CaptureDescriptor, ...rows: ("NEW" | "OLD")[]): string[] {
  if (!("owner" in descriptor) || descriptor.owner === "direct") return [];
  return rows.map(row => `\tSELECT RAISE(ABORT, 'Missing Ledger owner') WHERE ${sessionSql(descriptor, row)} IS NULL;`);
}

function frozenWrite(descriptor: CaptureDescriptor, event: "INSERT" | "DELETE"): string {
  const row = event === "INSERT" ? "NEW" : "OLD";
  const guards = ownerChecks(descriptor, row);
  const local = "(SELECT importing FROM roam_meta WHERE id = 1) = 0";
  const start = guards.length ? `BEGIN\n${guards.join("\n")}` : `WHEN ${local}\nBEGIN`;
  return `CREATE TRIGGER roam_${descriptor.table}_frozen_${event === "INSERT" ? "bi" : "bd"} BEFORE ${event} ON ${descriptor.table}
${start}
	SELECT RAISE(ABORT, 'session is frozen')
	WHERE ${guards.length ? `${local} AND ` : ""}(SELECT state FROM roam_sessions WHERE session_id = ${sessionSql(descriptor, row)})
		IN ('frozen', 'retired');
END;`;
}

function identityChecks(descriptor: CaptureDescriptor): string[] {
  return descriptor.immutable.filter(column => column !== "uuid").map(column => {
    const test = column === "origin_machine"
      ? `OLD.${column} IS NOT NULL AND OLD.${column} != '' AND NEW.${column} IS NOT OLD.${column}`
      : `NEW.${column} IS NOT OLD.${column}`;
    const kind = column === "origin_machine" ? "origin" : "identity";
    return `\tSELECT RAISE(ABORT, 'roaming ${kind} cannot change') WHERE ${test};`;
  });
}

function beforeUpdate(descriptor: CaptureDescriptor): string | null {
  const identity = identityChecks(descriptor);
  const session = sessionSql(descriptor, "NEW");
  if (session === null && identity.length === 0) return null;
  const freeze = session === null ? [] : [
    `\tSELECT RAISE(ABORT, 'session is frozen')
\tWHERE (SELECT importing FROM roam_meta WHERE id = 1) = 0
\t\tAND ((SELECT state FROM roam_sessions WHERE session_id = ${sessionSql(descriptor, "OLD")}) IN ('frozen', 'retired')
\t\t\tOR (SELECT state FROM roam_sessions WHERE session_id = ${sessionSql(descriptor, "NEW")}) IN ('frozen', 'retired'));`,
  ];
  const suffix = session === null ? "identity_bu" : "frozen_bu";
  return `CREATE TRIGGER roam_${descriptor.table}_${suffix} BEFORE UPDATE ON ${descriptor.table}
BEGIN
${[...ownerChecks(descriptor, "OLD", "NEW"), ...freeze, ...identity].join("\n")}
END;`;
}

function ready(descriptor: CaptureDescriptor, row: "NEW" | "OLD"): string[] {
  const checks: string[] = [];
  if (UUID_FILL_TABLES.has(descriptor.table)) checks.push(`${row}.uuid IS NOT NULL AND ${row}.uuid != ''`);
  if (row === "NEW" && descriptor.immutable.includes("origin_machine")) {
    checks.push("NEW.origin_machine IS NOT NULL AND NEW.origin_machine != ''");
  }
  return checks;
}

function captureBody(descriptor: CaptureDescriptor, row: "NEW" | "OLD", op: "put" | "delete"): string {
  const session = sessionSql(descriptor, row);
  const epoch = session === null ? "NULL"
    : `(SELECT epoch FROM roam_sessions WHERE session_id = ${session})`;
  const body = op === "delete" ? "NULL" : projection(descriptor, row);
  const checkProject = "owner" in descriptor
    ? `\tSELECT RAISE(ABORT, 'Ledger project mismatch') WHERE ${ledgerOwnerSql(descriptor.owner, row, "project")} IS NOT (SELECT store_key FROM roam_meta WHERE id = 1);\n`
    : "";
  return `${checkProject}\tUPDATE roam_meta SET (hlc_ms, hlc_count) = (
\t\tWITH sample(ms) AS (
\t\t\tSELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)
\t\t)
\t\tSELECT max(roam_meta.hlc_ms, sample.ms),
\t\t\tCASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END
\t\tFROM sample
\t) WHERE id = 1;
\tINSERT INTO roam_changes (
\t\tchange_id, entity, row_key, op, hlc_ms, hlc_count,
\t\torigin_machine, origin_stream, writer_session, writer_epoch,
\t\tschema_version, body_json
\t)
\tSELECT lower(hex(randomblob(16))), '${descriptor.table}', ${row}.${descriptor.key}, '${op}', hlc_ms, hlc_count,
\t\tmachine_id, stream_id, ${session ?? "NULL"},
\t\t${epoch}, ${descriptor.schema},
\t\t${body}
\tFROM roam_meta WHERE id = 1;
\tINSERT INTO roam_versions
\tSELECT entity, row_key, change_id, hlc_ms, hlc_count,
\t\torigin_machine, origin_stream, ${op === "delete" ? 1 : 0}
\tFROM roam_changes WHERE seq = last_insert_rowid()
\tON CONFLICT(entity, row_key) DO UPDATE SET
\t\tchange_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
\t\thlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine,
\t\torigin_stream = excluded.origin_stream, deleted = excluded.deleted;`;
}

function capture(descriptor: CaptureDescriptor, event: "INSERT" | "UPDATE" | "DELETE"): string {
  const row = event === "DELETE" ? "OLD" : "NEW";
  const op = event === "DELETE" ? "delete" : "put";
  const conditions = [
    ...ready(descriptor, row),
    "(SELECT capture_enabled = 1 AND importing = 0 FROM roam_meta WHERE id = 1)",
  ];
  const session = sessionSql(descriptor, row);
  if (session !== null) {
    conditions.push(`EXISTS (SELECT 1 FROM roam_sessions WHERE session_id = ${session})`);
  }
  if (event === "UPDATE") conditions.push(`${projection(descriptor, "OLD")} IS NOT ${projection(descriptor, "NEW")}`);
  const suffix = event === "INSERT" ? "ai" : event === "UPDATE" ? "au" : "ad";
  return `CREATE TRIGGER roam_${descriptor.table}_capture_${suffix} AFTER ${event} ON ${descriptor.table}
WHEN ${conditions.join("\n\tAND ")}
BEGIN
${captureBody(descriptor, row, op)}
END;`;
}

function entityTriggers(descriptor: CaptureDescriptor): string[] {
  const triggers: string[] = [];
  if (UUID_FILL_TABLES.has(descriptor.table)) triggers.push(uuidFill(descriptor.table));
  if (descriptor.immutable.includes("uuid")) triggers.push(uuidFixed(descriptor.table));
  if (descriptor.immutable.includes("origin_machine")) triggers.push(originFill(descriptor));
  if (sessionSql(descriptor, "NEW") !== null) triggers.push(frozenWrite(descriptor, "INSERT"));
  triggers.push(capture(descriptor, "INSERT"));
  const update = beforeUpdate(descriptor);
  if (update !== null) triggers.push(update);
  if (sessionSql(descriptor, "NEW") !== null) triggers.push(frozenWrite(descriptor, "DELETE"));
  triggers.push(capture(descriptor, "UPDATE"), capture(descriptor, "DELETE"));
  return triggers;
}

/** Historical generators pass their schema explicitly. */
export function captureSql(scope: Scope, schema: 14 | 15 = SCHEMA_VERSION): string {
  const triggers = clockGuards();
  for (const descriptor of Object.values(ordinaryDescriptors(schema))) {
    if (descriptor.scope === scope && !isSessionRowEntity(descriptor.table)) triggers.push(...entityTriggers({ ...descriptor, schema }));
  }
  if (scope === "worktree" && schema === 15) {
    for (const entity of LEDGER_ENTITIES) triggers.push(...entityTriggers({ ...LEDGER_DESCRIPTORS[entity], schema }));
  }
  return triggers.join("\n");
}

/**
 * Not installed in ordinary stores. Question numbers start at 1 again after a move, so copies on
 * two machines can hold different questions under one key. Replicating them would overwrite one.
 */
export function sessionRowsCaptureSql(schema: 14 | 15 = SCHEMA_VERSION): string {
  return SESSION_ROW_ENTITIES.flatMap(entity => entityTriggers({ ...DESCRIPTORS[entity], schema })).join("\n");
}

function triggerDefinitions(sql: string): GeneratedTrigger[] {
  return Array.from(sql.matchAll(/^CREATE TRIGGER ([a-z0-9_]+)\b[\s\S]*?^END;/gm), ([definition, name]) => ({ name, sql: definition }));
}

export const GENERATED_V15_TRIGGERS: Readonly<Record<Scope, readonly GeneratedTrigger[]>> = {
  global: triggerDefinitions(captureSql("global", 15)),
  repo: triggerDefinitions(captureSql("repo", 15)),
  worktree: triggerDefinitions(captureSql("worktree", 15)),
};

export const GENERATED_V15_SESSION_ROW_TRIGGERS: readonly GeneratedTrigger[] = triggerDefinitions(sessionRowsCaptureSql(15));
