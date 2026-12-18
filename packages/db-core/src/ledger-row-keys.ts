/** Numeric parts stay numbers. Text fields are opaque, including slashes and quotes. */
export const LEDGER_TUPLES = {
  ledger_owners: ["project", "session_id"],
  ledger_operations: ["project", "session_id", "operation_id"],
  ledger_reviews: ["project", "session_id", "source", "original", "revision"],
  ledger_pending: ["project", "session_id"],
  ledger_report_causes: ["project", "session_id", "event_id"],
  ledger_report_sections: ["publication_id", "position"],
} as const;

type TupleTable = keyof typeof LEDGER_TUPLES;

export function ledgerKeyColumn(table: TupleTable): string {
  // Strip the JSON subtype so json_object in capture and seed emits a string, not a nested array.
  return `roam_key TEXT GENERATED ALWAYS AS (json_array(${LEDGER_TUPLES[table].join(", ")}) || '') VIRTUAL NOT NULL`;
}

export function ledgerKeyIndex(table: TupleTable): string {
  return `CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_roam_key ON ${table}(roam_key);`;
}
