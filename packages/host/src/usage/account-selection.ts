import type { UsageChange, UsageFacts } from "@spider/roam/usage-contract";
import { selectReports, type RunPair } from "./account-selection-coverage.js";
import { evidenceReader, groupBy, type AccountEvidence, type SourceFacts, type UnknownReason } from "./account-selection-evidence.js";

/** One active cut per source, including the hub. Supply only the affected
 * identity/run component, with its source records, competing entries, runs,
 * witnesses, two attempts on either side and all readings in those brackets.
 * This is a projection writer input, not a change log or a dashboard query. */
export type AccountSelectionSource = { source: string; changes: readonly UsageChange[] };
type Call = UsageFacts["call"];
export type AccountLink = Pick<Call, "callId" | "sourceGeneration" | "session" | "run" | "parentRun" | "copied"> & {
  source: string; key: string;
};
type Payer = { provenance: "inferred"; account: string; reason: null }
  | { provenance: "unknown"; account: null; reason: UnknownReason };
export type SelectedCharge = Payer & {
  id: string; source: string; call: Call; links: AccountLink[]; evidence: AccountEvidence[];
  undercount: boolean; possibleOverlap: boolean;
};
export type ExcludedCall = AccountLink & {
  id: string | null;
  reason: "duplicate" | "native-detail" | "covered" | "ambiguous-copy" | "ambiguous-managed" | "amount-conflict" | "model-conflict";
};
export type AccountSelection = {
  charges: SelectedCharge[]; excluded: ExcludedCall[];
  coverage: (UsageFacts["source"] & { source: string })[];
  sessions: (UsageFacts["session"] & { source: string })[];
  runs: (UsageFacts["run"] & { source: string })[];
  covered: RunPair[]; overlaps: RunPair[];
};

type Candidate = { call: Call; link: AccountLink; evidence: AccountEvidence[] };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function byPreference(a: Candidate, b: Candidate): number {
  return Number(a.call.copied) - Number(b.call.copied) || compare(a.call.file, b.call.file)
    || compare(a.call.entry, b.call.entry) || compare(a.call.callId, b.call.callId)
    || compare(a.link.source, b.link.source) || compare(a.link.key, b.link.key);
}
function response(c: Call): string | null {
  const provider = c.provider ?? c.rawProvider;
  return c.response && provider ? `response:${provider}:${c.response}` : null;
}
function amount(c: Call): string {
  return JSON.stringify([c.input, c.output, c.cacheRead, c.cacheWrite, c.cacheWrite1h, c.reasoning, c.totalTokens]);
}

/** Resolve the strongest identities first. Never union groups transitively
 * through a weaker alias, even when a copy arrives before both originals. */
function canonicalGroups(rows: Candidate[], excluded: ExcludedCall[]): Map<string, Candidate[]> {
  const ids = new Map<Candidate, string>();
  const details = rows.filter(r => !r.call.report);
  for (const r of rows) {
    const c = r.call;
    if (c.report) {
      // The ledger fingerprints reports by run, provider and model before
      // optional labels are redacted. Null labels alone are not an identity.
      const model = c.provider && c.model ? `${c.provider}:${c.model}` : c.fingerprint;
      ids.set(r, `report:${c.run}:${model}`);
    } else {
      const id = response(c);
      if (id) ids.set(r, id);
    }
  }
  const ambiguous = new Set<Candidate>();
  for (const [managed, group] of groupBy(details, r => r.call.managed).entries()) {
    const strong = new Set(group.flatMap(r => ids.get(r) ?? []));
    for (const r of group) if (!ids.has(r)) {
      if (strong.size > 1) ambiguous.add(r);
      else ids.set(r, [...strong][0] ?? `managed:${managed}`);
    }
  }
  for (const [fallback, group] of groupBy(details, r => r.call.fallback)) {
    const strong = new Set(group.flatMap(r => ids.get(r) ?? []));
    const originals = group.filter(r => !r.call.copied && !ids.has(r) && !ambiguous.has(r));
    // A strong copy can identify exactly one otherwise unkeyed original.
    const copyOnly = strong.size === 1 && group.every(r => !ids.has(r) || r.call.copied);
    for (const r of originals) {
      const l = r.link;
      ids.set(r, copyOnly && originals.length === 1 ? [...strong][0] : `local:${l.source}:${l.callId}:${l.sourceGeneration}`);
    }
    const anchors = new Set(group.flatMap(r => ids.get(r) ?? []));
    for (const r of group) if (!ids.has(r)) {
      if (ambiguous.has(r)) excluded.push({ ...r.link, id: null, reason: "ambiguous-managed" });
      else if (anchors.size > 1) excluded.push({ ...r.link, id: null, reason: "ambiguous-copy" });
      else ids.set(r, [...anchors][0] ?? `copy:${fallback}`);
    }
  }
  return groupBy(rows, r => ids.get(r) ?? null);
}

function payer(evidence: AccountEvidence[]): Payer {
  const accounts = new Set<string>(), reasons = new Set<UnknownReason>();
  for (const { attribution: a } of evidence) {
    if (a.kind === "inferred") accounts.add(a.account);
    else reasons.add(a.reason);
  }
  if (accounts.size > 1 || reasons.has("conflict")) return { provenance: "unknown", account: null, reason: "conflict" };
  if (accounts.size === 1) return { provenance: "inferred", account: [...accounts][0], reason: null };
  const priority: UnknownReason[] = ["barrier", "clock", "cadence", "period", "login", "origin", "unsupported"];
  return { provenance: "unknown", account: null, reason: priority.find(r => reasons.has(r)) ?? "origin" };
}

function collect(input: AccountSelectionSource, rows: Candidate[]): SourceFacts {
  const facts: SourceFacts = { source: [], call: [], occurrence: [], conflict: [], witness: [], attempt: [], reading: [],
    session: [], run: [], coverage: [], ancestry: [] };
  const keys = new Map<Call, string>();
  for (const change of [...input.changes].sort((a, b) => compare(a.key, b.key))) {
    if (!change.fact) continue;
    // Keep the discriminant paired with its wire payload during indexing.
    switch (change.kind) {
      case "call": facts.call.push(change.fact); keys.set(change.fact, change.key); break;
      case "source": facts.source.push(change.fact); break;
      case "occurrence": facts.occurrence.push(change.fact); break;
      case "conflict": facts.conflict.push(change.fact); break;
      case "witness": facts.witness.push(change.fact); break;
      case "attempt": facts.attempt.push(change.fact); break;
      case "reading": facts.reading.push(change.fact); break;
      case "session": facts.session.push(change.fact); break;
      case "run": facts.run.push(change.fact); break;
      case "coverage": facts.coverage.push(change.fact); break;
      case "ancestry": facts.ancestry.push(change.fact); break;
    }
  }
  const read = evidenceReader(input.source, facts);
  for (const call of facts.call) {
    const { callId, sourceGeneration, session, run, parentRun, copied } = call;
    rows.push({ call, evidence: read(call), link: { source: input.source, key: keys.get(call)!, callId, sourceGeneration,
      session, run, parentRun, copied } });
  }
  return facts;
}

export function selectAccountUsage(sources: readonly AccountSelectionSource[]): AccountSelection {
  const rows: Candidate[] = [], excluded: ExcludedCall[] = [], charges: SelectedCharge[] = [];
  const ordered = [...sources].sort((a, b) => compare(a.source, b.source));
  const facts = ordered.map(s => collect(s, rows));
  const groups = canonicalGroups(rows, excluded);
  for (const [id, group] of groups) {
    if (group.length < 2) continue;
    const amounts = new Set(group.map(r => amount(r.call)));
    const models = new Set(group.map(r => r.call.model).filter(Boolean));
    const providers = new Set(group.map(r => r.call.provider).filter(Boolean));
    if (amounts.size === 1 && models.size <= 1 && providers.size <= 1) continue;
    const reason = amounts.size > 1 ? "amount-conflict" : "model-conflict";
    for (const r of group) excluded.push({ ...r.link, id, reason });
    groups.delete(id);
  }
  const reports = selectReports(facts, [...groups.values()].flatMap(group => group.map(r => r.call)));
  const active = new Set<string>();
  for (const [id, group] of groups) {
    const evidence = group.flatMap(r => r.evidence);
    const assignment = payer(evidence);
    const [first, ...duplicates] = group.sort(byPreference);
    const call = first.call;
    // A fork's new run does not relocate the original charge into a report.
    const runs = group.flatMap(r => r.call.run && r.call.copied === call.copied ? [r.call.run] : []);
    if (call.report ? !reports.roots.has(call.run!) : runs.some(run => reports.covered.has(run))) {
      const reason = call.report && reports.native.has(call.run!) ? "native-detail" : "covered";
      for (const r of group) excluded.push({ ...r.link, id, reason });
      continue;
    }
    for (const run of runs) active.add(run);
    charges.push({ id, source: first.link.source, call, links: group.map(r => r.link), evidence, ...assignment,
      undercount: group.some(r => r.call.undercount), possibleOverlap: false });
    for (const r of duplicates) excluded.push({ ...r.link, id, reason: "duplicate" });
  }
  const overlaps = reports.overlaps(active);
  const warned = new Set(overlaps.flatMap(p => [p.reportRun, p.includedRun]));
  for (const c of charges) c.possibleOverlap = c.links.some(l => l.copied === c.call.copied && l.run && warned.has(l.run));
  return { charges, excluded, covered: reports.proof, overlaps,
    coverage: facts.map((f, i) => ({ source: ordered[i].source, ...(f.source.length === 1 ? f.source[0]
      : { machine: null, collectedAt: null, completeCoverage: false }) })),
    sessions: facts.flatMap((f, i) => f.session.map(s => ({ source: ordered[i].source, ...s }))),
    runs: facts.flatMap((f, i) => f.run.map(r => ({ source: ordered[i].source, ...r }))) };
}
