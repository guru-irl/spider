import type { UsageFacts } from "@spider/roam/usage-contract";
import { groupBy, type SourceFacts } from "./account-selection-evidence.js";

type Graph = Map<string, Set<string>>;
export type RunPair = Pick<UsageFacts["coverage"], "reportRun" | "includedRun">;
export type ReportSelection = {
  roots: Set<string>; covered: Set<string>; native: Set<string>; proof: RunPair[];
  overlaps(active: Set<string>): RunPair[];
};

function edge(graph: Graph, from: string | null, to: string | null): void {
  if (!from || !to) return;
  if (!graph.has(from)) graph.set(from, new Set());
  graph.get(from)!.add(to);
}
function reachable(graph: Graph, root: string): Set<string> {
  const seen = new Set([root]);
  for (const run of seen) for (const child of graph.get(run) ?? []) seen.add(child);
  return seen;
}

/** Mirrors selectionCtes: only proven inclusion removes detail. Hints join
 * selected reports to still-active runs, never to a suppressed descendant. */
export function selectReports(sources: SourceFacts[], calls: UsageFacts["call"][]): ReportSelection {
  const proven: Graph = new Map(), hints: Graph = new Map();
  for (const f of sources) {
    for (const e of f.coverage) {
      edge(hints, e.reportRun, e.includedRun);
      if (e.evidence !== "unknown") edge(proven, e.reportRun, e.includedRun);
    }
    for (const e of f.ancestry) edge(hints, e.parent, e.child);
    for (const r of f.run) edge(hints, r.parentRun, r.run);
    // A transcript's sole native owner can hint at an embedded report.
    const native = f.call.filter(c => !c.copied && c.run);
    for (const file of groupBy(native, c => c.file).values()) {
      const owners = new Set(file.filter(c => c.sourceKind === "transcript").map(c => c.run));
      for (const c of file) {
        edge(hints, c.parentRun, c.run);
        if (c.report && owners.size === 1) edge(hints, [...owners][0], c.run);
      }
    }
  }
  const native = new Set<string>(), candidates = new Set<string>();
  for (const c of calls) {
    if (!c.run) continue;
    if (c.report) candidates.add(c.run);
    else if (!c.copied && c.sourceKind === "transcript") native.add(c.run);
  }
  for (const run of native) candidates.delete(run);
  const closure = new Map([...candidates].sort().map(run => [run, reachable(proven, run)]));
  const roots = new Set(closure.keys());
  for (const [ancestor, children] of closure) for (const run of children) {
    if (run !== ancestor && (ancestor < run || !closure.get(run)?.has(ancestor))) roots.delete(run);
  }
  const covered = new Set<string>(), proof: RunPair[] = [];
  for (const reportRun of roots) for (const includedRun of [...closure.get(reportRun)!].sort()) {
    covered.add(includedRun);
    if (reportRun !== includedRun) proof.push({ reportRun, includedRun });
  }
  return { roots, native, covered, proof, overlaps(active) {
    const pairs: RunPair[] = [];
    for (const reportRun of roots) for (const includedRun of [...reachable(hints, reportRun)].sort()) {
      if (includedRun !== reportRun && active.has(includedRun)) pairs.push({ reportRun, includedRun });
    }
    return pairs;
  } };
}
