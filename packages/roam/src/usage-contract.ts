import { isThinkingLevel } from "@spider/db-core";

// Only structured billing evidence crosses this boundary. Keys, links, clock
// domains and machine comparisons use domain-separated SHA-256 hex digests.
export const USAGE_MAX_CHANGES = 500;
export const USAGE_MAX_BYTES = 1048576;

type Stream = { source: string; generation: string };
export type UsageRequest = { version: 1; kind: "usage" } & (
  | { mode: "snapshot"; source: null; generation: null; through: null; after: null }
  | Stream & { mode: "snapshot"; through: number; after: string }
  | Stream & { mode: "delta"; through: number | null; after: number }
);

type Reading = {
  sampledAt: number | null; login: string | null; creditsUsed: number | null;
  entitlement: number | null; remaining: number | null; resetDate: string | null;
};
type Witness = { observedAt: number | null; observedMono: number | null; clockEpoch: string | null };
export type UsageFacts = {
  source: { machine: string | null; collectedAt: number | null; completeCoverage: boolean };
  call: {
    callId: string; sourceGeneration: number; file: string; entry: string; ts: number;
    session: string | null; run: string | null; parentRun: string | null;
    response: string | null; managed: string | null; fallback: string; fingerprint: string;
    executionMachine: string | null; copied: boolean; aggregate: boolean; report: boolean; undercount: boolean;
    actor: "parent" | "subagent" | "aux" | "compaction" | "warmer";
    role: "worker" | "implementer" | "reviewer" | "scout" | null;
    sourceKind: "transcript" | "run-db-aux" | "report";
    provider: string | null; rawProvider: string | null; model: string | null; rawModel: string | null;
    thinking: string | null; thinkingLevel: string | null; providerThinkingLevel: string | null;
    latencyMs: number | null; toolDurationMs: number | null; reportedCostOnly: boolean;
    input: number; output: number; cacheRead: number; cacheWrite: number;
    cacheWrite1h: number | null; reasoning: number | null; totalTokens: number | null;
  };
  occurrence: Witness & {
    occurrence: string; callId: string; sourceGeneration: number; at: number; requestStartedAt: number | null;
    machine: string | null; proof: "segment" | "run-origin" | "unknown"; uncertaintyMs: number | null;
    directAccount: string | null; copied: boolean; aggregate: boolean; runKey: string | null;
    runEndedAt: number | null; entryKey: string | null; payloadHash: string; retained: boolean;
  };
  conflict: { occurrence: string; retainedId: string; retainedGeneration: number };
  witness: Witness & { entryKey: string };
  attempt: Reading & {
    attemptId: string; sequence: number | null; state: "legacy" | "pending" | "failed" | "ok";
    clockEpoch: string | null; startMono: number | null; finishMono: number | null;
    startedAt: number | null; finishedAt: number | null; intervalMs: number | null; uncertaintyMs: number | null;
  };
  reading: Reading;
  session: { session: string; owner: string | null };
  run: { run: string; runKey: string; session: string | null; parentRun: string | null; startedAt: number | null; endedAt: number | null };
  coverage: { reportRun: string; includedRun: string; evidence: "transcript" | "runs-db" | "unknown" };
  ancestry: { parent: string; child: string };
};
export type UsageKind = keyof UsageFacts;
export type UsageChange = { [K in UsageKind]: { kind: K; key: string; revision: number; fact: UsageFacts[K] | null } }[UsageKind];
export type UsageFailure = { version: 1; ok: false; error: "unsupported" | "disabled" | "unauthorized" | "not-ready" | "expired" | "oversized" };
export type UsagePage = UsageFailure | Stream & {
  version: 1; ok: true; through: number; changes: UsageChange[];
} & ({ mode: "snapshot"; after: string | null; next: string | null } | { mode: "delta"; after: number; next: number | null })
  & ({ complete: true; next: null } | { complete: false; next: string | number });

export function usageReplyBytes(value: unknown): number {
  return Buffer.byteLength(`${JSON.stringify({ ok: true, value })}\n`);
}

type Check = (value: unknown) => boolean;
type Fields<T> = { [K in keyof T]: Check };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: unknown, fields: Record<string, Check>) => object(v) && Object.keys(v).length === Object.keys(fields).length
  && Object.entries(fields).every(([name, check]) => Object.hasOwn(v, name) && check(v[name]));
const one = (...choices: string[]): Check => v => typeof v === "string" && choices.includes(v);
const nullable = (check: Check): Check => v => v === null || check(v);
const matches = (pattern: RegExp): Check => v => typeof v === "string" && pattern.test(v);
const streamId = matches(/^[a-f0-9]{32}$/);
const digest = matches(/^[a-f0-9]{64}$/), link = nullable(digest);
const bool: Check = v => typeof v === "boolean";
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const time = nullable(integer);
const quantity = nullable(v => typeof v === "number" && Number.isFinite(v) && v >= 0);
const account = nullable(matches(/^[a-z0-9](?:[a-z0-9_-]{0,98}[a-z0-9])?$/));
const date = nullable(v => typeof v === "string" && /^\d{4}-\d\d-\d\d(?:T00:00:00(?:\.0{1,6})?Z)?$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v.slice(0, 10));
const reading: Fields<Reading> = { sampledAt: time, login: account, creditsUsed: quantity, entitlement: quantity, remaining: quantity, resetDate: date };
const witness: Fields<Witness> = { observedAt: time, observedMono: quantity, clockEpoch: link };
const provider = nullable(one("github-copilot", "openai", "anthropic", "google", "azure-openai", "amazon-bedrock", "openai-codex"));
const model = nullable(matches(/^(?:gpt|claude|gemini|grok|mai|kimi|o[134])(?:[.-][a-z0-9]{1,16}){1,6}$/));
const thinking = nullable(v => v === "none" || isThinkingLevel(v));
const fields: { [K in UsageKind]: Fields<UsageFacts[K]> } = {
  source: { machine: link, collectedAt: time, completeCoverage: bool },
  call: {
    callId: digest, sourceGeneration: integer, file: digest, entry: digest, ts: integer, session: link, run: link, parentRun: link,
    response: link, managed: link, fallback: digest, fingerprint: digest, executionMachine: link,
    copied: bool, aggregate: bool, report: bool, undercount: bool, reportedCostOnly: bool,
    actor: one("parent", "subagent", "aux", "compaction", "warmer"), role: nullable(one("worker", "implementer", "reviewer", "scout")),
    sourceKind: one("transcript", "run-db-aux", "report"), provider, rawProvider: provider, model, rawModel: model,
    thinking, thinkingLevel: thinking, providerThinkingLevel: thinking, latencyMs: quantity, toolDurationMs: quantity,
    input: integer, output: integer, cacheRead: integer, cacheWrite: integer, cacheWrite1h: time, reasoning: time, totalTokens: time,
  },
  occurrence: { ...witness, occurrence: digest, callId: digest, sourceGeneration: integer, at: integer, requestStartedAt: time,
    machine: link, proof: one("segment", "run-origin", "unknown"), uncertaintyMs: time, directAccount: account,
    copied: bool, aggregate: bool, runKey: link, runEndedAt: time, entryKey: link, payloadHash: digest, retained: bool },
  conflict: { occurrence: digest, retainedId: digest, retainedGeneration: integer },
  witness: { ...witness, entryKey: digest },
  attempt: { ...reading, attemptId: digest, sequence: time, state: one("legacy", "pending", "failed", "ok"),
    clockEpoch: link, startMono: quantity, finishMono: quantity, startedAt: time, finishedAt: time, intervalMs: time, uncertaintyMs: time },
  reading,
  session: { session: digest, owner: link },
  run: { run: digest, runKey: digest, session: link, parentRun: link, startedAt: time, endedAt: time },
  coverage: { reportRun: digest, includedRun: digest, evidence: one("transcript", "runs-db", "unknown") },
  ancestry: { parent: digest, child: digest },
};

/** The writer uses the same allowlist as the decoder for optional text. */
export function usageLabel<K extends UsageKind>(kind: K, field: keyof UsageFacts[K], value: unknown): string | null {
  return typeof value === "string" && fields[kind][field](value) ? value : null;
}
function known(v: unknown): v is UsageKind { return typeof v === "string" && Object.hasOwn(fields, v); }
function cursor(v: unknown): boolean {
  if (typeof v !== "string" || v.length > 80) return false;
  const parts = v.split(":");
  return parts.length === 2 && known(parts[0]) && digest(parts[1]);
}
const version: Check = v => v === 1;
const stream = { source: streamId, generation: streamId };
const mode = one("snapshot", "delta");
export function isUsageRequest(v: unknown): v is UsageRequest {
  if (!object(v) || !exact(v, { version, kind: one("usage"), mode, source: nullable(streamId), generation: nullable(streamId),
    through: nullable(integer), after: nullable(x => cursor(x) || integer(x)) })) return false;
  if (v.mode === "snapshot" && v.after === null) return v.source === null && v.generation === null && v.through === null;
  if (v.source === null || v.generation === null) return false;
  return v.mode === "snapshot" ? integer(v.through) && cursor(v.after)
    : integer(v.after) && (v.through === null || (integer(v.through) && v.after <= v.through));
}

export function isUsageChange(v: unknown): v is UsageChange {
  if (!object(v) || !known(v.kind) || !exact(v, { kind: known, key: digest, revision: n => integer(n) && n > 0,
    fact: nullable(object) })) return false;
  const f = v.fact;
  if (f === null) return true;
  if (!object(f) || !exact(f, fields[v.kind])) return false;
  switch (v.kind) {
    case "source": return !f.completeCoverage || f.collectedAt !== null;
    case "call": return f.report === (f.sourceKind === "report") && f.report === (f.actor === "subagent" && f.aggregate && f.run !== null);
    case "occurrence": return (f.machine === null) === (f.proof === "unknown");
    case "attempt": return (f.state === "legacy") === (f.sequence === null)
      && (f.state === "failed" || f.state === "ok") === (f.finishedAt !== null)
      && (f.state === "legacy" || f.state === "ok") === (f.sampledAt !== null);
    case "reading": return f.sampledAt !== null && f.creditsUsed !== null;
    default: return true;
  }
}

export function isUsagePage(v: unknown): v is UsagePage {
  if (!object(v)) return false;
  if (v.ok === false) return exact(v, { version, ok: bool, error: one("unsupported", "disabled", "unauthorized", "not-ready", "expired", "oversized") });
  if (!exact(v, { version, ok: bool, ...stream, mode, through: integer, complete: bool, changes: Array.isArray, after: v.mode === "snapshot" ? nullable(cursor) : integer,
    next: nullable(x => cursor(x) || integer(x)) }) || !Array.isArray(v.changes) || !integer(v.through)
    || v.changes.length > USAGE_MAX_CHANGES || v.complete !== (v.next === null)) return false;
  const revisions = new Set<number>();
  let lastKey = typeof v.after === "string" ? v.after : "", lastRevision = integer(v.after) ? v.after : 0;
  for (const change of v.changes) {
    if (!isUsageChange(change) || change.revision > v.through || revisions.has(change.revision)) return false;
    const key = `${change.kind}:${change.key}`;
    if (v.mode === "snapshot" ? !change.fact || key <= lastKey : change.revision !== lastRevision + 1) return false;
    revisions.add(change.revision);
    lastKey = key; lastRevision = change.revision;
  }
  if (!v.complete && (!v.changes.length || v.next !== (v.mode === "snapshot" ? lastKey : lastRevision))) return false;
  if (v.mode === "delta" && v.complete !== (lastRevision === v.through)) return false;
  return usageReplyBytes(v) <= USAGE_MAX_BYTES;
}
