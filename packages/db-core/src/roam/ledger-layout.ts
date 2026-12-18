import type { Db } from "../db";
import type { GeneratedTrigger } from "./generated";
import { GENERATED_LEDGER_LAYOUT, GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "./generated-v15";
import { LEDGER_DESCRIPTORS } from "./ledger-descriptors";
import { hasRetiredStorageV15 } from "./ledger-retired";
import { checkRoamStructure, indexPresent } from "./layout";
import type { Scope } from "./types";

export const worktreeTriggers: readonly GeneratedTrigger[] = [
  ...GENERATED_V15_TRIGGERS.worktree,
  ...GENERATED_LEDGER_LAYOUT.filter(object => object.type === "trigger"),
];

export function checkLedger(db: Db): void {
  // Include FKs, virtual expressions, partial unique predicates, local tables and projection views.
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type=? AND name=?").pluck();
  for (const { type, name, sql } of GENERATED_LEDGER_LAYOUT) {
    if (type !== "trigger" && definition.get(type, name) !== sql) throw new Error(`Invalid Ledger layout: ${name}`);
  }
  for (const { table, key, generatedKey, columns, primaryKey } of Object.values(LEDGER_DESCRIPTORS)) {
    const actual = db.prepare(`PRAGMA table_xinfo(${table})`).all() as { name: string; pk: number; hidden: number }[];
    const pk = actual.filter(c => c.pk).sort((a, b) => a.pk - b.pk);
    if (pk.length !== primaryKey.length || pk.some((c, i) => c.name !== primaryKey[i])) {
      throw new Error(`Invalid Ledger primary key: ${table}`);
    }
    const expected = new Set(columns);
    if (table === "ledger_pending") expected.add("lease_id");
    if (actual.length !== expected.size || actual.some(c => !expected.has(c.name) || c.hidden !== (generatedKey && c.name === key ? 2 : 0))) {
      throw new Error(`Invalid Ledger columns: ${table}`);
    }
    if (generatedKey && !indexPresent(db, table, `idx_${table}_roam_key`, [key])) {
      throw new Error(`Missing Ledger key index: ${table}`);
    }
  }
}

/** Inspect the layout without modifying diagnostics. */
export function inspectRoamLayoutV15(db: Db, scope: Scope): {
  captureSafe: boolean; diagnostic: string | null; triggerDrift: readonly string[]; sessionRowsActive: boolean;
} {
  if (hasRetiredStorageV15(db.raw)) throw new Error("Retired todo storage in schema 15 layout");
  if (scope === "worktree") checkLedger(db);
  const triggers = scope === "worktree" ? worktreeTriggers : GENERATED_V15_TRIGGERS[scope];
  const { meta, drift, hasSessionRows } = checkRoamStructure(db, scope, triggers, GENERATED_V15_SESSION_ROW_TRIGGERS, 15);
  const triggerDrift = [...drift].sort();
  return {
    captureSafe: meta.roamable === 1 && !meta.problem && !drift.size,
    diagnostic: meta.problem,
    triggerDrift,
    sessionRowsActive: hasSessionRows && !drift.size,
  };
}
