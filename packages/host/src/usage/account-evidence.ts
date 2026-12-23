import { createHash, randomUUID } from "node:crypto";
import { assertTestDbPath, openSqliteRaw, type Db } from "@spider/db-core";
import type { CallRow, RunBounds } from "./ledger.js";
import { USAGE_SCHEMA_VERSION } from "./schema.js";

export type CallEvidence = {
  occurrence: string; at: number; uncertaintyMs: number | null; directAccount: string | null;
  copied: boolean; aggregate: boolean;
} & ({ machine: string; proof: "segment" | "live" | "run-origin" } | { machine: null; proof: "unknown" });

// Both polls must come from one worker lifetime. A different local worker
// may observe the turn, so measure elapsed time on the host monotonic clock,
// not performance.now(), which starts at a different time in each process.
export function monotonicMs(): number { return Number(process.hrtime.bigint() / 1_000_000n); }
const clockEpoch = randomUUID();
export const clockDomainSql: string = `(SELECT collector || ':' || generation || ':' || '${clockEpoch}' FROM usage_source WHERE id=1)`;

const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export function runKey(run: RunBounds): string {
  return hash([run.dbPath, run.id, run.sessionId, run.startedAt]);
}
const entryKey = (session: string, entry: string) => hash([session, entry]);

/** A follower may observe a turn during another worker's ingest transaction.
 * Buffer only the original observation, never a reconstructed completion time.
 * No timer, lease or open handle survives a save attempt. */
export function createLiveEntryRecorder(file: string): { record(session: string, entry: string, at: number): void; flush(timeout?: number): void } {
  type Witness = { key: string; at: number; mono: number; domain: string };
  const pending = new Map<string, Witness>();
  function save(observed?: Omit<Witness, "domain">, timeout = 25): void {
    if (!observed && !pending.size) return;
    assertTestDbPath(file);
    try {
      const db = openSqliteRaw(file, { fileMustExist: true, timeout });
      try {
        if (db.pragma("user_version", { simple: true }) !== USAGE_SCHEMA_VERSION) { pending.clear(); return; }
        if (observed && !pending.has(observed.key) && pending.size < 128) {
          // Capture the stream before attempting the write lock. A later
          // replacement of the database must not inherit this observation.
          const domain = db.prepare(`SELECT ${clockDomainSql}`).pluck().get();
          if (typeof domain === "string") pending.set(observed.key, { ...observed, domain });
        }
        db.transaction(() => {
          const insert = db.prepare(`INSERT INTO live_witnesses(entry_key,observed_at,clock_epoch,observed_mono)
            SELECT @key,@at,@domain,@mono WHERE @domain=${clockDomainSql} ON CONFLICT(entry_key) DO NOTHING`);
          for (const witness of pending.values()) insert.run(witness);
        }).immediate();
        pending.clear();
      } finally { db.close(); }
    } catch (error) {
      // A missing or incompatible ledger leaves the call unattributed.
      if (!String((error as { code?: string })?.code).startsWith("SQLITE_BUSY")) pending.clear();
    }
  }
  return {
    record(session: string, entry: string, at: number) {
      if (!session.trim() || !entry.trim() || entry.startsWith("offset:")) return;
      save({ key: entryKey(session, entry), at, mono: monotonicMs() });
    },
    flush: (timeout = 25) => save(undefined, timeout),
  };
}

// Compare raw billing facts, not selection caches or mutable pricing results.
const facts = ["ts", "raw_provider", "raw_model", "response_id", "source_kind", "input", "output", "cache_read",
  "cache_write", "cache_write_1h", "reasoning", "total_tokens", "pi_cost", "aggregate", "copied"];

/** Called inside the same transaction as the charge insert and cursor fence. */
type CallValues = Record<string, string | number | null>;
type EvidenceWriter = (call: CallRow, values: CallValues, retained: boolean, existing?: string) => void;
export function createEvidenceWriter(db: Db): EvidenceWriter {
  const put = db.prepare(`INSERT INTO call_occurrences(occurrence,call_id,source_generation,at,request_started_at,machine,proof,
    copied,aggregate,entry_key,payload_hash,retained,clock_epoch,observed_at,observed_mono,run_key,run_ended_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ? THEN ${clockDomainSql} END,?,?,?,?) ON CONFLICT(occurrence) DO NOTHING`);
  const conflict = db.prepare(`INSERT INTO call_conflicts(occurrence,retained_id,retained_generation)
    SELECT @occurrence,id,source_generation FROM calls
    WHERE ((source_file=@existing AND entry_id=@entry_id)
      OR (source_file=@source_file AND tool_call_id=@tool_call_id) OR managed_entry_key=@managed_entry_key)
    AND (${facts.map(key => `${key} IS NOT @${key}`).join(" OR ")}
      OR (@machine IS NOT NULL AND EXISTS (SELECT 1 FROM call_occurrences prior
        WHERE prior.call_id=calls.id AND prior.source_generation=calls.source_generation
        AND prior.retained=1 AND prior.machine<>@machine)))
    ON CONFLICT DO NOTHING`);
  return (call, values, retained, existing = call.sourceFile) => {
    const native = !call.copied && !call.aggregate && call.sourceKind === "transcript" && call.actor !== "compaction";
    const origin = native ? call.executionProof : undefined;
    const machine = origin?.machine.trim() ? origin.machine : null;
    const proof = machine ? origin!.proof : "unknown";
    const key = native && call.assistantEntry && call.actor === "parent" && !call.runId && call.sessionId?.trim() && call.entryId.trim()
      && !call.entryId.startsWith("offset:") ? entryKey(call.sessionId, call.entryId) : null;
    const payload = hash([...facts.map(key => values[key]), call.requestStartedAt]);
    const occurrence = hash([call.id, call.sourceGeneration, payload, key, machine, proof]);
    const child = proof === "run-origin" && call.actor === "subagent" && call.assistantEntry;
    put.run(occurrence, call.id, call.sourceGeneration, call.ts, call.requestStartedAt ?? null, machine, proof,
      Number(call.copied ?? false), Number(call.aggregate), key, payload, Number(retained),
      child ? 1 : 0, child ? Date.now() : null, child ? monotonicMs() : null,
      child && call.localRun ? runKey(call.localRun) : null, child ? call.localRun?.endedAt ?? null : null);
    if (!retained) conflict.run({ ...values, occurrence, existing, machine });
  };
}
