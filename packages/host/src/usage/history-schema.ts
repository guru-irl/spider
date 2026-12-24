// Mark old and new neighborhoods in the same transaction as each raw change.
// A new range at a partially consumed timestamp restarts that timestamp.
const enqueue = (select: string) => `INSERT INTO history_dirty(lo,hi)
  SELECT lo,hi FROM (${select}) WHERE lo IS NOT NULL
  ON CONFLICT(lo) DO UPDATE SET hi=max(hi,excluded.hi),after_id='';`;
const points = (from: string) => enqueue(`SELECT at AS lo,at AS hi FROM call_occurrences WHERE ${from}`);
function changes(table: string, body: (row: string) => string, columns?: string): string {
  return ["INSERT", "DELETE", "UPDATE"].map(event => `
    CREATE TRIGGER history_${table}_${event} AFTER ${event}${event === "UPDATE" && columns ? ` OF ${columns}` : ""} ON ${table}
    BEGIN
      ${event === "INSERT" ? "" : body("OLD")}
      ${event === "DELETE" ? "" : body("NEW")}
    END;`).join("\n");
}
const pollTime = "coalesce(started_at,sampled_at)";
function pollRange(t: string): string {
  // Include one extra neighbor on either side: the attribution rule checks
  // adjacent sequences for clock regressions, even outside the bracket.
  const side = (op: string, order: string, fn: string) =>
    `coalesce((SELECT ${fn}(t) FROM (SELECT DISTINCT ${pollTime} AS t FROM poll_attempts
      WHERE ${pollTime}${op}${t} ORDER BY t ${order} LIMIT 2)),${t})`;
  return enqueue(`SELECT ${side("<", "DESC", "min")} AS lo,${side(">", "ASC", "max")} AS hi`);
}

// A response fingerprint proves identity, not the amount. Compare the raw
// charge independently, and invalidate history when any compared field changes.
const copyFacts = ["ts", "fingerprint", "response_id", "provider", "raw_provider", "model", "raw_model",
  "input", "output", "cache_read", "cache_write", "cache_write_1h", "reasoning", "total_tokens", "pi_cost"];

// Shared by live evidence and history. Only a parent entry can discount a
// corroborated fork copy; the copy never supplies its own execution proof.
export const COMPETING_SIBLING: string = `EXISTS (SELECT 1 FROM calls d
  WHERE d.session_id=c.session_id AND d.entry_id=c.entry_id AND d.id<>c.id
  AND NOT (o.entry_key IS NOT NULL AND c.copied=0 AND c.aggregate=0 AND c.source_kind='transcript'
    AND d.copied=1 AND d.aggregate=0 AND d.source_kind='transcript'
    AND ${copyFacts.map(k => `d.${k} IS c.${k}`).join(" AND ")}
    AND EXISTS (SELECT 1 FROM call_occurrences p WHERE p.call_id=d.id AND p.source_generation=d.source_generation
      AND p.retained=1 AND p.copied=1 AND p.aggregate=0 AND p.at=d.ts AND p.entry_key IS NULL AND p.proof='unknown')
    AND NOT EXISTS (SELECT 1 FROM call_conflicts x WHERE x.retained_id=d.id AND x.retained_generation=d.source_generation)))`;

export const HISTORY_SCHEMA: string = `
CREATE INDEX history_polls ON poll_attempts(${pollTime});
-- Cover the id returned by the history trigger. Otherwise SQLite can prefer
-- a covering session-only lookup and revisit every prior call on each insert.
CREATE INDEX history_entry ON calls(session_id,entry_id,id);
CREATE INDEX history_order ON call_occurrences(at,occurrence) WHERE retained=1;
CREATE INDEX history_conflicts ON call_conflicts(retained_id,retained_generation);
CREATE TABLE history_dirty(lo NUMERIC PRIMARY KEY, hi NUMERIC NOT NULL, after_id TEXT NOT NULL DEFAULT '') WITHOUT ROWID;
-- A dirty range hides evidence immediately. Removing it publishes the
-- recalculated assignments. Lease and worker heartbeat writes do neither.
${["INSERT", "UPDATE", "DELETE"].map(event => `CREATE TRIGGER history_revision_${event} AFTER ${event} ON history_dirty BEGIN
  UPDATE usage_source SET history_revision=history_revision+1 WHERE id=1;
END;`).join("\n")}
CREATE TABLE account_assignments(
  occurrence TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL, revision INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('unknown','inferred')), account TEXT, reason TEXT, left_id TEXT, right_id TEXT
);
-- Hide stale results immediately, even while a bounded replay is incomplete.
CREATE VIEW account_history AS
  SELECT a.*,o.call_id,o.source_generation FROM account_assignments a
  JOIN call_occurrences o ON o.occurrence=a.occurrence AND o.retained=1
  JOIN calls c ON c.id=o.call_id AND c.source_generation=o.source_generation
  WHERE NOT EXISTS (SELECT 1 FROM history_dirty d WHERE d.lo<=a.at AND d.hi>=a.at
    AND (d.lo<a.at OR d.after_id<a.occurrence));
${changes("poll_attempts", r => pollRange(`coalesce(${r}.started_at,${r}.sampled_at)`))}
${changes("counter_snapshots", r => pollRange(`${r}.ts`))}
${changes("call_occurrences", r => `
  ${r === "OLD" ? "DELETE FROM account_assignments WHERE occurrence=OLD.occurrence;" : ""}
  ${enqueue(`SELECT ${r}.at AS lo,${r}.at AS hi WHERE ${r}.retained=1`)}
  ${points(`entry_key=${r}.entry_key AND occurrence<>${r}.occurrence`)}`)}
${changes("live_witnesses", r => points(`entry_key=${r}.entry_key`))}
${changes("call_conflicts", r => points(`call_id=${r}.retained_id AND source_generation=${r}.retained_generation`))}
${changes("runs_meta", r => points(`call_id IN (SELECT id FROM calls WHERE run_id=${r}.id)`), "id,db_path,session_id,started_at,ended_at")}
${changes("calls", r => points(`call_id=${r}.id OR call_id IN
  (SELECT id FROM calls WHERE session_id=${r}.session_id AND entry_id=${r}.entry_id)`),
  `id,source_generation,session_id,entry_id,run_id,source_kind,aggregate,copied,execution_machine,${copyFacts.join(",")}`)}
CREATE TRIGGER history_source AFTER UPDATE OF machine,collector,generation ON usage_source BEGIN
  ${enqueue("SELECT min(at) AS lo,max(at) AS hi FROM call_occurrences WHERE retained=1")}
END;
`;
