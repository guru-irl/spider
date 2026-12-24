import type { UsageFacts } from "@spider/roam/usage-contract";
import { inferredClock } from "./account-clock.js";
import { attribute, type Attribution, type Observation } from "./account-history.js";

type Call = UsageFacts["call"];
type Occurrence = UsageFacts["occurrence"];
type Attempt = UsageFacts["attempt"];
type Reading = UsageFacts["reading"];
export type SourceFacts = { [K in keyof UsageFacts]: UsageFacts[K][] };
type Inference = { attribution: Attribution; clock?: { at: number; uncertaintyMs: number | null } };
export type AccountEvidence = Inference & { source: string; occurrence: string | null };
export type UnknownReason = Extract<Attribution, { kind: "unknown" }>["reason"];
const unknown = (reason: UnknownReason): Inference => ({ attribution: { kind: "unknown", reason } });

export function groupBy<T>(items: readonly T[], key: (item: T) => string | null): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    if (id === null) continue;
    const group = result.get(id);
    if (group) group.push(item);
    else result.set(id, [item]);
  }
  return result;
}

function lowerBound<T>(rows: T[], time: (row: T) => number, at: number): number {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (time(rows[mid]) < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
const pollTime = (p: Attempt) => p.startedAt ?? p.sampledAt ?? NaN;
const sampleTime = (r: Reading) => r.sampledAt!;

// The exporter strips clock domains that do not belong to its generation.
// As in local history, include the whole poll, drift and rounding in the bound.
function observation(source: string, p: Attempt, w: UsageFacts["witness"] | Occurrence): Observation {
  const { startedAt: start, finishedAt: end, sampledAt: sample, startMono: m, finishMono: n } = p;
  let uncertaintyMs: number | null = null;
  if (w.clockEpoch && p.clockEpoch && w.observedAt !== null && w.observedMono !== null
    && start !== null && end !== null && sample !== null && start <= sample && sample <= end && m !== null && n !== null && m <= n) {
    const offset = w.observedAt - w.observedMono;
    const drift = Math.max(Math.abs(start - m - offset), Math.abs(end - n - offset));
    if (drift <= 1000) uncertaintyMs = end - start + Math.ceil(drift) + 1 + (p.uncertaintyMs ?? 0);
  }
  return { source, id: p.attemptId, state: p.state, sequence: p.sequence, login: p.login, at: pollTime(p),
    uncertaintyMs, intervalMs: p.intervalMs, resetEnd: p.resetDate ? Date.parse(p.resetDate) : null };
}

function matches(p: Attempt, r: Reading | undefined): boolean {
  return !!r && p.creditsUsed !== null && p.sampledAt === r.sampledAt && p.creditsUsed === r.creditsUsed
    && p.login === r.login && p.resetDate === r.resetDate && p.entitlement === r.entitlement && p.remaining === r.remaining;
}

/** Each index is private to a single active source generation. A witness, run
 * or reading on another collector cannot complete this collector's proof. */
export function evidenceReader(source: string, f: SourceFacts): (call: Call) => AccountEvidence[] {
  const occurrences = groupBy(f.occurrence.filter(o => o.retained), o => `${o.callId}:${o.sourceGeneration}`);
  const entries = groupBy(f.occurrence, o => o.entryKey), witnesses = groupBy(f.witness, w => w.entryKey);
  const siblings = groupBy(f.call, c => c.session && `${c.session}:${c.entry}`), runs = groupBy(f.run, r => r.run);
  const conflicts = new Set(f.conflict.map(c => `${c.retainedId}:${c.retainedGeneration}`));
  const polls = f.attempt.sort((a, b) => pollTime(a) - pollTime(b));
  const malformed = polls.some(p => !Number.isFinite(pollTime(p)));
  const readings = f.reading.sort((a, b) => sampleTime(a) - sampleTime(b));
  const machine = f.source[0]?.machine;

  // Mirror COMPETING_SIBLING using the exported identity and billing facts.
  // The fallback includes the canonical model even when its label was withheld.
  function forkCopy(c: Call, d: Call): boolean {
    const id = `${d.callId}:${d.sourceGeneration}`;
    const rows = occurrences.get(id);
    return d.copied && !d.aggregate && d.sourceKind === "transcript" && !d.report
      && d.fingerprint === c.fingerprint && d.response === c.response && d.fallback === c.fallback && d.ts === c.ts
      && d.provider === c.provider && d.rawProvider === c.rawProvider && d.model === c.model && d.rawModel === c.rawModel
      && d.input === c.input && d.output === c.output && d.cacheRead === c.cacheRead && d.cacheWrite === c.cacheWrite
      && d.cacheWrite1h === c.cacheWrite1h && d.reasoning === c.reasoning && d.totalTokens === c.totalTokens
      && !conflicts.has(id) && !!rows?.some(p => p.copied && !p.aggregate && p.at === d.ts && p.entryKey === null && p.proof === "unknown");
  }

  function infer(c: Call, o: Occurrence): Inference {
    if (o.copied || o.aggregate || c.ts !== o.at) return unknown("unsupported");
    const competing = o.entryKey && entries.get(o.entryKey)?.some(d => d.occurrence !== o.occurrence
      && !(d.retained && d.sourceGeneration < o.sourceGeneration && d.callId === o.callId && d.payloadHash === o.payloadHash
        && d.machine === o.machine && d.proof === o.proof));
    if (competing || conflicts.has(`${o.callId}:${o.sourceGeneration}`)
      || (c.session && siblings.get(`${c.session}:${c.entry}`)?.some(d => d.callId !== c.callId
        && !(o.entryKey && forkCopy(c, d))))
      || (machine && o.machine && machine !== o.machine) || (c.executionMachine && c.executionMachine !== o.machine))
      return unknown("conflict");
    const live = o.entryKey && witnesses.get(o.entryKey);
    const w = o.proof === "run-origin" ? o : live && live.length === 1 ? live[0] : undefined;
    if (f.source.length !== 1 || !w?.clockEpoch || w.observedAt === null || w.observedAt < o.at) return unknown("origin");
    if (o.requestStartedAt === null || o.requestStartedAt > o.at) return unknown("clock");
    let earliest = o.requestStartedAt;
    if (o.proof === "run-origin") {
      const bounds = c.run ? runs.get(c.run) : undefined, run = bounds?.[0];
      if (!run || bounds?.length !== 1 || !run.session || run.session !== c.session || run.runKey !== o.runKey
        || run.startedAt === null || run.endedAt === null || run.endedAt !== o.runEndedAt || run.startedAt > o.at
        || run.endedAt < o.at || run.endedAt > w.observedAt) return unknown("origin");
      if (earliest < run.startedAt) return unknown("clock");
      earliest = run.startedAt;
    }
    if (malformed) return unknown("barrier");
    const at = Math.floor((earliest + w.observedAt) / 2);
    const i = lowerBound(polls, pollTime, at);
    const nearby = polls.slice(Math.max(0, i - 2), i + 2);
    // A claimed directAccount is not independent provider evidence.
    const result = attribute({ occurrence: o.occurrence, at, machine: source, proof: o.proof === "unknown" ? "live" : o.proof,
      uncertaintyMs: w.observedAt - at + 1 + (o.uncertaintyMs ?? 0), copied: false, aggregate: false, directAccount: null },
    nearby.map(p => observation(source, p, w)));
    if (result.kind === "unknown") return { attribution: result };
    const left = polls[i - 1], right = polls[i];
    // Observers share device monotonic time with the lease holder, but the
    // bracket must come from a single uninterrupted polling worker.
    if (!left.clockEpoch || left.clockEpoch !== right.clockEpoch) return unknown("clock");
    const j = lowerBound(readings, sampleTime, left.startedAt!);
    const paired = matches(left, readings[j]) && matches(right, readings[j + 1])
      && (!readings[j + 2] || sampleTime(readings[j + 2]) > right.finishedAt!);
    if (!paired) return unknown("barrier");
    const uncertaintyMs = inferredClock(o.at, earliest, w.observedAt, w.observedMono, o.uncertaintyMs, left, right);
    return { attribution: result, clock: { at: o.at, uncertaintyMs } };
  }

  return c => {
    const supported = c.rawProvider === "github-copilot" && c.sourceKind === "transcript" && !c.copied && !c.aggregate;
    const rows = occurrences.get(`${c.callId}:${c.sourceGeneration}`);
    if (!rows) return [{ source, occurrence: null, ...unknown(supported ? "origin" : "unsupported") }];
    return rows.map(o => ({ source, occurrence: o.occurrence, ...(supported ? infer(c, o) : unknown("unsupported")) }));
  };
}
