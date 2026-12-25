import { nativeSeedProject } from "./upgrade-state";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { GENERATED_V15_TRIGGERS } from "./generate";
import { GENERATED_LEDGER_LAYOUT, inspectRoamLayoutV15 } from "./ledger-layout";
import type { Db } from "../db";
import { HARD_BATCH_BYTES, storeScope } from "./codec";
import { validUnicode } from "./hlc";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql, type LedgerEntity } from "./ledger-descriptors";
import { canonicalScopedJson } from "./scoped-prefix";
import type { Binding, RootProof, Sha } from "./upgrade-contracts";
import type { StoreKey } from "./types";

export interface LedgerSeedOwner {
  project: StoreKey;
  sessionId: string;
  epoch: number;
}

export interface LedgerSeedCandidate {
  entity: LedgerEntity;
  row_key: string;
  bytes: number;
  body_json: string;
}

const PAGE_ROWS = 256;

/** Digest the native conversion snapshot without inventing a roaming origin. */
export function nativeLedgerDigest(db: Db, binding: Binding): Sha {
  if (!db.raw.inTransaction) throw new Error("Native Ledger readback requires a transaction");
  if (!validUnicode(binding.project) || !binding.project || !validUnicode(binding.root) || !binding.root) {
    throw new Error("Invalid native Ledger binding");
  }
  const rows: Array<{ entity: LedgerEntity; key: string; body: unknown }> = [];
  for (const entity of [...LEDGER_ENTITIES].sort()) {
    const descriptor = LEDGER_DESCRIPTORS[entity];
    const projection = descriptor.columns.map(column => `'${column}',source.${column}`).join(", ");
    const found = db.prepare(`SELECT source.${descriptor.key} AS row_key, json_object(${projection}) AS body_json
      FROM ${descriptor.table} AS source WHERE ${ledgerOwnerSql(descriptor.owner, "source", "project")} = ?
        AND ${ledgerOwnerSql(descriptor.owner, "source", "session_id")} = ?
      ORDER BY source.${descriptor.key} COLLATE BINARY`).all(binding.project, binding.root) as
        Array<{ row_key: string; body_json: string }>;
    for (const row of found) rows.push({ entity, key: row.row_key, body: JSON.parse(row.body_json) });
  }
  return createHash("sha256").update(canonicalScopedJson(rows)).digest("hex") as Sha;
}

// Restoring a snapshot need not preserve insertion order. The review key groups
// each decision with its resolution, and a correction cites an earlier version.
export const LEDGER_SEED_ORDER: Partial<Record<LedgerEntity, string>> = {
  ledger_work: "source.display_number",
  ledger_assignments: "source.ended_at IS NULL, source.step_id, source.generation",
  ledger_events: "source.owner_revision, source.id",
  ledger_reviews: "source.source, source.original, source.revision",
  ledger_publications: "source.version",
};

function checkOwner(db: Db, { project, sessionId, epoch }: LedgerSeedOwner): void {
  if (!db.raw.inTransaction) throw new Error("Ledger seed requires the session seed transaction");
  if (storeScope(project) !== "worktree" || !validUnicode(sessionId) || !sessionId || !Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error("Invalid Ledger seed owner");
  }
  const active = db.prepare(`SELECT 1 FROM roam_meta m JOIN roam_sessions s ON s.session_id = ?
    WHERE m.id = 1 AND m.store_key = ? AND m.importing = 0 AND m.capture_enabled = 1
      AND m.roamable = 1 AND m.problem IS NULL AND s.state = 'active' AND s.epoch = ?
      AND NOT EXISTS (SELECT 1 FROM ledger_owners o WHERE o.session_id = s.session_id AND o.project <> m.store_key)`)
    .get(sessionId, project, epoch);
  if (!active) throw new Error("Ledger seed requires an active owner in the authorized store");
}

/** The host must authorize the home and validate the v15 layout before calling.
 * Append all returned rows and their versions in this same transaction. Versions
 * are the durable cursor: a rollback or a read-only retry repeats the page.
 * The first row may exceed the soft byte target, never the hard batch limit.
 * Complete means no further unversioned rows after this page, not peer coverage. */
export function ledgerSeedPage(db: Db, owner: LedgerSeedOwner, limit: number, maxRows: number = PAGE_ROWS): {
  rows: LedgerSeedCandidate[]; complete: boolean;
} {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid Ledger seed byte limit");
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > PAGE_ROWS) throw new Error("Invalid Ledger seed page limit");
  return ledgerRows(db, owner, Math.min(limit, HARD_BATCH_BYTES), maxRows, false);
}

/** Every live row of one owner. A native proof names one unbroken range, and a
 * live agent keeps writing between pages, so its rows are appended together. */
export function ledgerSeedAll(db: Db, owner: LedgerSeedOwner): LedgerSeedCandidate[] {
  return ledgerRows(db, owner, Infinity, Number.MAX_SAFE_INTEGER - 1, true).rows;
}

function ledgerRows(db: Db, owner: LedgerSeedOwner, target: number, maxRows: number, versioned: boolean): {
  rows: LedgerSeedCandidate[]; complete: boolean;
} {
  checkOwner(db, owner);
  const rows: LedgerSeedCandidate[] = [];
  let bytes = 0;
  for (const entity of LEDGER_ENTITIES) {
    const { table, key, columns, owner: ownership } = LEDGER_DESCRIPTORS[entity];
    // Bound the sort to row identities, not portable bodies. One extra identity
    // distinguishes an exact fit from an incomplete page without reading its body.
    const ids = db.prepare(`SELECT source.rowid FROM ${table} AS source
      WHERE ${ledgerOwnerSql(ownership, "source", "project")} = ?
        AND ${ledgerOwnerSql(ownership, "source", "session_id")} = ?
        AND (? OR NOT EXISTS (SELECT 1 FROM roam_versions v WHERE v.entity = ? AND v.row_key = source.${key}))
      ORDER BY ${LEDGER_SEED_ORDER[entity] ?? "source.rowid"} LIMIT ?`).safeIntegers().pluck()
      .all(owner.project, owner.sessionId, Number(versioned), entity, maxRows - rows.length + 1);
    if (!ids.length) continue;
    const projection = columns.map(column => `'${column}', ${column}`).join(", ");
    const read = db.prepare(`WITH portable AS MATERIALIZED (
        SELECT ${key} AS row_key, json_object(${projection}) AS body_json FROM ${table} WHERE rowid = ?
      ) SELECT row_key, body_json FROM portable WHERE length(CAST(body_json AS BLOB)) <= ?`);
    for (const id of ids) {
      if (rows.length === maxRows || bytes >= target) return { rows, complete: false };
      const row = read.get(id, HARD_BATCH_BYTES) as { row_key: string; body_json: string } | undefined;
      if (!row) throw new Error(`Ledger row in ${entity} exceeds the hard seed limit`);
      const size = Buffer.byteLength(row.body_json);
      if (rows.length && bytes + size > target) return { rows, complete: false };
      rows.push({ entity, ...row, bytes: size });
      bytes += size;
    }
  }
  return { rows, complete: true };
}

const projectTables = LEDGER_ENTITIES.filter(table => LEDGER_DESCRIPTORS[table].columns.includes("project"));

export function ledgerProjects(db: Db): string[] {
  return db.prepare(projectTables.map(table => `SELECT project FROM ${table}`).join(" UNION ") + " LIMIT 2").pluck().all() as string[];
}

/** Checking the whole database would hold the write lock for its run history too. */
export function brokenLedgerReference(db: Db): boolean {
  const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name GLOB 'ledger_*' AND sql LIKE '%REFERENCES%'").pluck().all() as string[];
  return tables.some(table => db.prepare(`PRAGMA main.foreign_key_check(${table})`).get() !== undefined);
}

/** Assign the first portable key before enabling capture. The outer enrollment
 * transaction (or this immediate transaction for a standalone assignment) owns rollback. */
export function assignStoreKey(db: Db, key: StoreKey): void {
  db.raw.transaction(() => {
    const meta = db.prepare("SELECT store_key, capture_enabled FROM roam_meta WHERE id=1").get() as {
      store_key: string | null; capture_enabled: number;
    };
    if (meta.store_key === key) return;
    if (meta.store_key !== null) throw new Error("Roaming store key cannot change");
    if (key.startsWith("worktree:")) {
      nativeSeedProject(db);
      const projects = ledgerProjects(db);
      if (projects.length > 1) throw new Error("Cannot enroll multiple Ledger projects in one worktree");
      if (projects.length && projects[0] !== key) {
        if (!isAbsolute(projects[0]) || meta.capture_enabled || db.prepare("SELECT 1 FROM roam_changes LIMIT 1").get() ||
            !inspectRoamLayoutV15(db, "worktree").captureSafe) throw new Error("Expected an uncaptured native Ledger project");
        // Only the identity and immutability guards block this change. The
        // ordinary update triggers keep work and event search in sync.
        const guards = [
          ...GENERATED_V15_TRIGGERS.worktree.filter(g => projectTables.some(table => g.name === `roam_${table}_frozen_bu`)),
          ...GENERATED_LEDGER_LAYOUT.filter(g => g.type === "trigger" && projectTables.some(table => g.name === `${table}_immutable`)),
        ];
        const deferred = db.pragma("defer_foreign_keys");
        db.exec("PRAGMA defer_foreign_keys=ON");
        try {
          for (const guard of guards) db.exec(`DROP TRIGGER main.${guard.name}`);
          for (const table of projectTables) db.prepare(`UPDATE ${table} SET project=?`).run(key);
          db.prepare("UPDATE ledger_status_fts SET project=?").run(key);
          for (const guard of guards) db.exec(guard.sql);
          if (brokenLedgerReference(db)) throw new Error("Invalid Ledger references after enrollment");
        } finally {
          if (!deferred) db.exec("PRAGMA defer_foreign_keys=OFF");
        }
      }
    }
    db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
  }).immediate();
}

/** The caller owns a snapshot of the committed conversion, before edits or enrollment. */
export function checkNativeRows(db: Db, proof: Extract<RootProof, { kind: "native" }>): void {
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid native Ledger references");
  if (nativeLedgerDigest(db, proof.owner) !== proof.rows) throw new Error("Native readback digest changed");
  const sourceIds = new Set<string>();
  const workIds = new Set<string>();
  const actual = db.prepare("SELECT id,display_number FROM ledger_work WHERE project=? AND session_id=?")
    .all(proof.owner.project, proof.owner.root) as Array<{ id: string; display_number: number }>;
  const byId = new Map(actual.map(row => [row.id, row.display_number]));
  for (const mapping of proof.mapping) {
    const sourceId = JSON.stringify([mapping.instance, mapping.id]);
    const workId = `work:${JSON.stringify(["todo", mapping.session, mapping.uuid])}`;
    if (sourceIds.has(sourceId) || mapping.workId !== workId || byId.get(workId) !== mapping.number) {
      throw new Error("Native readback mapping changed");
    }
    sourceIds.add(sourceId);
    workIds.add(workId);
  }
  if (workIds.size !== byId.size) throw new Error("Native readback mapping is incomplete");
}
