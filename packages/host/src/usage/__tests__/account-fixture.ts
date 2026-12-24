import { createHash } from "node:crypto";
import { isUsageChange, type UsageChange, type UsageFacts, type UsageKind } from "@spider/roam/usage-contract";

export const key = (value: string): string => createHash("sha256").update(value).digest("hex");
export const start: number = Date.UTC(2026, 0, 10);
export function call(name: string, fields: Partial<UsageFacts["call"]> = {}): UsageFacts["call"] {
  return {
    callId: key(name), sourceGeneration: 1, file: key(`file:${name}`), entry: key(`entry:${name}`), ts: start + 5000,
    session: key(`session:${name}`), run: null, parentRun: null, response: key(`response:${name}`), managed: null,
    fallback: key(`fallback:${name}`), fingerprint: key(`fingerprint:${name}`), executionMachine: null,
    copied: false, aggregate: false, report: false, undercount: false, reportedCostOnly: false,
    actor: "parent", role: null, sourceKind: "transcript", provider: "github-copilot", rawProvider: "github-copilot",
    model: "gpt-4", rawModel: "gpt-4", thinking: null, thinkingLevel: null, providerThinkingLevel: null,
    latencyMs: null, toolDurationMs: null, input: 11, output: 17, cacheRead: 23, cacheWrite: 5,
    cacheWrite1h: 3, reasoning: 7, totalTokens: 56, ...fields,
  };
}
export function report(name: string): UsageFacts["call"] {
  return call(name, { run: key(name), response: null, actor: "subagent", sourceKind: "report", aggregate: true, report: true });
}
type Fixture = { source: string; changes: UsageChange[]; add<K extends UsageKind>(kind: K, fact: UsageFacts[K]): UsageFacts[K] };
type Endpoint = { reading: UsageFacts["reading"]; attempt: UsageFacts["attempt"] };
export function fixture(name: string, ...calls: UsageFacts["call"][]): Fixture {
  const source = key(name).slice(0, 32), changes: UsageChange[] = [];
  function add<K extends UsageKind>(kind: K, fact: UsageFacts[K]) {
    const revision = changes.length + 1;
    const change = { kind, fact, key: key(`${name}:${revision}`), revision };
    if (!isUsageChange(change)) throw new Error(`Invalid ${kind} fixture`);
    changes.push(change);
    return fact;
  }
  add("source", { machine: key(name), collectedAt: start + 20000, completeCoverage: true });
  for (const c of calls) add("call", c);
  return { source, changes, add };
}
export function observed(name: string, c: UsageFacts["call"], login: string): Fixture & {
  occurrence: UsageFacts["occurrence"]; witness: UsageFacts["witness"]; left: Endpoint; right: Endpoint;
} {
  const f = fixture(name, c), clockEpoch = key(`clock:${name}`), entryKey = key(`live:${name}`);
  const witness = f.add("witness", { entryKey, clockEpoch, observedAt: c.ts + 100, observedMono: 5100 });
  const occurrence = f.add("occurrence", { occurrence: key(`occurrence:${name}`), callId: c.callId,
    sourceGeneration: c.sourceGeneration, at: c.ts, requestStartedAt: c.ts - 100, machine: null, proof: "unknown",
    uncertaintyMs: null, directAccount: null, copied: c.copied, aggregate: c.aggregate, runKey: null, runEndedAt: null,
    entryKey, payloadHash: key(name), retained: true, observedAt: null, observedMono: null, clockEpoch: null });
  function poll(sequence: number, startMono: number) {
    const startedAt = start + startMono;
    const reading = f.add("reading", { sampledAt: startedAt + 5, creditsUsed: sequence, login, entitlement: 100,
      remaining: 100 - sequence, resetDate: "2026-02-01" });
    const attempt = f.add("attempt", { ...reading, sequence, attemptId: key(`${name}:poll:${sequence}`), state: "ok",
      clockEpoch, startMono, finishMono: startMono + 10, startedAt, finishedAt: startedAt + 10, intervalMs: 6000, uncertaintyMs: null });
    return { reading, attempt };
  }
  return { ...f, witness, occurrence, left: poll(1, 0), right: poll(2, 10000) };
}
