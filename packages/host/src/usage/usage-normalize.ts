import { createHash } from "node:crypto";
import { isUsageChange, usageLabel, type UsageChange, type UsageKind } from "@spider/roam/usage-contract";
import { runKey } from "./account-evidence.js";
import { COPILOT_RATE_VERSIONS } from "./rates.js";
import { fingerprint, type FingerprintCall } from "./usage-identity.js";

export type CaptureRow = { kind: UsageKind; identity: string; data: string | null };
export type UsageStream = { collector: string; generation: string };
const digest = (domain: string, value: unknown) => createHash("sha256").update(JSON.stringify(["usage-v1", domain, value])).digest("hex");
const link = (domain: string, value: unknown) => value == null ? null : digest(domain, value);
const login = (value: unknown) => usageLabel("reading", "login", typeof value === "string" ? value.trim().toLowerCase() : null);
const models = new Set(COPILOT_RATE_VERSIONS.flatMap(version => version.models.flatMap(m => [m.id, ...m.aliases])));
const model = (value: unknown) => typeof value === "string" && models.has(value) ? usageLabel("call", "model", value) : null;

type Row = Record<string, unknown>;
type Call = Row & {
  actor: FingerprintCall["actor"]; run_id: string | null; raw_provider: string | null; model: string | null;
  entry_id: string; ts: number; response_id: string | null; input: number; output: number; cache_read: number;
  cache_write: number; cache_write_1h?: number; reasoning?: number; total_tokens?: number;
};
function candidate(r: Call) {
  const identity: FingerprintCall = {
    actor: r.actor, aggregate: !!r.aggregate, runId: r.run_id, provider: r.raw_provider, model: r.model,
    entryId: r.entry_id, ts: r.ts, responseId: null,
    usage: { input: r.input, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write,
      cacheWrite1h: r.cache_write_1h, reasoning: r.reasoning, totalTokens: r.total_tokens },
  };
  const report = r.source_kind === "report";
  return {
    callId: digest("call", r.id), sourceGeneration: r.source_generation, file: digest("file", r.source_file),
    entry: digest("entry", r.entry_id), ts: r.ts, session: link("session", r.session_id),
    run: link("run", r.run_id), parentRun: link("run", r.parent_run_id),
    // Do not collapse all model buckets of a report into one response.
    response: !report && r.raw_provider && r.response_id ? fingerprint({ ...identity, responseId: r.response_id }) : null,
    managed: r.execution_machine ? link("managed", r.managed_entry_key) : null,
    fallback: fingerprint(identity), fingerprint: digest("fingerprint", r.fingerprint),
    executionMachine: link("machine", r.execution_machine), copied: !!r.copied, aggregate: !!r.aggregate,
    report, undercount: !!r.selection_undercount, actor: r.actor, role: usageLabel("call", "role", r.role ?? r.agent),
    sourceKind: r.source_kind, provider: usageLabel("call", "provider", r.provider), rawProvider: usageLabel("call", "rawProvider", r.raw_provider),
    model: model(r.model), rawModel: model(r.raw_model), thinking: usageLabel("call", "thinking", r.thinking),
    thinkingLevel: usageLabel("call", "thinkingLevel", r.thinking_level), providerThinkingLevel: usageLabel("call", "providerThinkingLevel", r.provider_thinking_level),
    latencyMs: r.latency_ms, toolDurationMs: r.tool_duration_ms,
    reportedCostOnly: r.rate_version === "pi-reported-cost-v1" || (r.actor === "compaction" && !!r.aggregate && r.model === null),
    input: r.input, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write,
    cacheWrite1h: r.cache_write_1h, reasoning: r.reasoning, totalTokens: r.total_tokens,
  };
}

function fact(kind: UsageKind, r: Row, stream: UsageStream): unknown {
  const prefix = `${stream.collector}:${stream.generation}:`;
  const clock = () => typeof r.clock_epoch === "string" && r.clock_epoch.startsWith(prefix) && r.clock_epoch.slice(prefix.length).trim()
    ? digest("clock", r.clock_epoch) : null;
  const witness = () => ({ entryKey: link("entry-key", r.entry_key), observedAt: r.observed_at, observedMono: r.observed_mono, clockEpoch: clock() });
  const reading = () => ({ sampledAt: r.sampled_at ?? r.ts ?? null, login: login(r.login ?? r.account_login), creditsUsed: r.credits_used,
    entitlement: r.entitlement, remaining: r.remaining, resetDate: usageLabel("reading", "resetDate", r.reset_date) });
  switch (kind) {
    case "call": return candidate(r as Call);
    case "source": return { machine: link("machine", r.machine), collectedAt: r.collected_at, completeCoverage: !!r.complete };
    case "occurrence": return { ...witness(), occurrence: digest("occurrence", r.occurrence), callId: digest("call", r.call_id),
      sourceGeneration: r.source_generation, at: r.at, requestStartedAt: r.request_started_at, machine: link("machine", r.machine),
      proof: r.proof, uncertaintyMs: r.uncertainty_ms, directAccount: login(r.direct_account), copied: !!r.copied,
      aggregate: !!r.aggregate, runKey: link("run-key", r.run_key), runEndedAt: r.run_ended_at,
      payloadHash: digest("payload", r.payload_hash), retained: !!r.retained };
    case "conflict": return { occurrence: digest("occurrence", r.occurrence), retainedId: digest("call", r.retained_id), retainedGeneration: r.retained_generation };
    case "witness": return witness();
    case "attempt": return { ...reading(), attemptId: digest("attempt", r.attempt_id), sequence: r.source_sequence, state: r.state,
      clockEpoch: clock(), startMono: r.start_mono, finishMono: r.finish_mono, startedAt: r.started_at, finishedAt: r.finished_at,
      intervalMs: r.interval_ms, uncertaintyMs: r.uncertainty_ms };
    case "reading": return reading();
    case "session": return { session: digest("session", r.id), owner: link("session", r.owner_session_id) };
    case "run": return { run: digest("run", r.id), session: link("session", r.session_id), parentRun: link("run", r.parent_run_id),
      startedAt: r.started_at, endedAt: r.ended_at, runKey: digest("run-key", runKey({ dbPath: r.db_path as string, id: r.id as string,
        sessionId: r.session_id as string | null, startedAt: r.started_at as number | null, endedAt: r.ended_at as number | null })) };
    case "coverage": return { reportRun: digest("run", r.report_run_id), includedRun: digest("run", r.included_run_id), evidence: r.evidence };
    case "ancestry": return { parent: digest("run", r.parent), child: digest("run", r.child) };
  }
}

export function normalizeUsage(row: CaptureRow, stream: UsageStream, revision: number): UsageChange {
  const change = { kind: row.kind, key: digest(`key:${row.kind}`, row.identity), revision,
    fact: row.data === null ? null : fact(row.kind, JSON.parse(row.data), stream) };
  if (!isUsageChange(change)) throw new Error("Invalid local usage evidence");
  return change;
}
