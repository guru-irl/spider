import { Buffer } from "node:buffer";

export type WorkstreamState = "next" | "ongoing" | "blocked" | "paused" | "delivered" | "abandoned";

export interface ReportReference {
  id: string;
  /** Revision of the link and its stored destination, not the workstream revision. */
  revision: number;
}

export interface ReportPause {
  reason: string;
  resumeCondition: string;
}

/** Facts supplied by storage for the owner's covered revision, never by the draft. */
export interface CoverageWorkstream {
  id: string;
  state: WorkstreamState;
  revision: number;
  /** At least one state transition since the previous publication, even if it reverted. */
  stateChanged: boolean;
  /** Any change to this workstream since the previous publication. */
  changedSinceReport: boolean;
  nextAction: string | null;
  blocker: string | null;
  pause?: ReportPause;
  decisionIds: string[];
  references: ReportReference[];
}

export interface CoverageSnapshot<T extends Iterable<CoverageWorkstream> = CoverageWorkstream[]> {
  /** Owner's current work revision at the time of this validation. */
  revision: number;
  /** Synchronous iteration over bounded, owner-filtered storage pages. */
  workstreams: T;
  unresolvedReviewCount: number;
}

export interface CoverageSection {
  id: string;
  sourceRevision: number;
  state: WorkstreamState;
  nextAction: string | null;
  blocker: string | null;
  pause?: ReportPause;
  decisionIds: string[];
  references: ReportReference[];
}

export interface CoverageDraft {
  /** Owner's revision when the draft snapshot was leased. */
  coveredRevision: number;
  sections: CoverageSection[];
  /** IDs represented by the count must be unchanged paused workstreams. */
  pausedSummary?: { count: number; ids: string[] };
  unresolvedReviewCount?: number;
}

export interface CoverageIssue {
  code: "invalid-snapshot" | "duplicate" | "unknown" | "missing" | "stale" | "facts" | "pause-count" | "review-count";
  id?: string;
}

export type CoverageResult = { ok: true } | { ok: false; issues: CoverageIssue[] };

function equalIds(expected: string[], actual: string[]): boolean {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return expectedSet.size === expected.length && actualSet.size === actual.length &&
    expectedSet.size === actualSet.size && [...expectedSet].every((id) => actualSet.has(id));
}

function equalReferences(expected: ReportReference[], actual: ReportReference[]): boolean {
  const byId = new Map(expected.map((reference) => [reference.id, reference.revision]));
  const seen = new Set<string>();
  if (byId.size !== expected.length || actual.length !== expected.length) return false;
  for (const reference of actual) {
    if (seen.has(reference.id) || !byId.has(reference.id) || byId.get(reference.id) !== reference.revision) return false;
    seen.add(reference.id);
  }
  return true;
}

/**
 * Check structured coverage, not the truth of free-form prose. The host must
 * obtain complete coverage metadata using owner-filtered bounded reads, then
 * recheck the owner, home and covered revision inside the publication write.
 * Source facts are consumed one at a time, without retaining source rows. The
 * draft contains coverage metadata, not full report text. Render authoritative
 * references and next actions from the snapshot. Both parent and reporter
 * drafts use this validation; it does not itself read or authorize storage.
 */
export function validateCoverage(snapshot: CoverageSnapshot<Iterable<CoverageWorkstream>>, draft: CoverageDraft): CoverageResult {
  const issues: CoverageIssue[] = [];
  const sections = new Map<string, CoverageSection>();
  const countedPauses = new Set<string>();
  const covered = new Set<string>();
  const seen = new Set<string>();
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
    issues.push({ code: "invalid-snapshot" });
  }
  if (!Number.isSafeInteger(draft.coveredRevision) || draft.coveredRevision !== snapshot.revision) {
    issues.push({ code: "stale" });
  }
  if (!Number.isSafeInteger(snapshot.unresolvedReviewCount) || snapshot.unresolvedReviewCount < 0) {
    issues.push({ code: "invalid-snapshot" });
  }
  function record(id: string): void {
    if (covered.has(id)) issues.push({ code: "duplicate", id });
    covered.add(id);
  }
  for (const section of draft.sections) {
    record(section.id);
    sections.set(section.id, section);
  }
  if (draft.pausedSummary) {
    if (!Number.isSafeInteger(draft.pausedSummary.count) || draft.pausedSummary.count !== draft.pausedSummary.ids.length) {
      issues.push({ code: "pause-count" });
    }
    for (const id of draft.pausedSummary.ids) {
      record(id);
      countedPauses.add(id);
    }
  }
  for (const fact of snapshot.workstreams) {
    if (seen.has(fact.id)) issues.push({ code: "invalid-snapshot", id: fact.id });
    seen.add(fact.id);
    const active = fact.state === "next" || fact.state === "ongoing" || fact.state === "blocked";
    if ((fact.stateChanged && !fact.changedSinceReport) ||
        (active && !fact.nextAction?.trim()) || (fact.state === "blocked" && !fact.blocker?.trim()) ||
        (fact.state === "paused" && (!fact.pause?.reason.trim() || !fact.pause?.resumeCondition.trim()))) {
      issues.push({ code: "invalid-snapshot", id: fact.id });
    }
    const section = sections.get(fact.id);
    if (section) {
      if (section.sourceRevision !== fact.revision) issues.push({ code: "stale", id: fact.id });
      if (section.state !== fact.state || section.nextAction !== fact.nextAction || section.blocker !== fact.blocker ||
          section.pause?.reason !== fact.pause?.reason || section.pause?.resumeCondition !== fact.pause?.resumeCondition ||
          !equalIds(fact.decisionIds, section.decisionIds) || !equalReferences(fact.references, section.references)) {
        issues.push({ code: "facts", id: fact.id });
      }
    }
    if (countedPauses.has(fact.id) && (fact.state !== "paused" || fact.changedSinceReport || fact.stateChanged)) {
      issues.push({ code: "pause-count", id: fact.id });
    }
    if ((active || fact.state === "paused" || fact.stateChanged) && !covered.has(fact.id)) {
      issues.push({ code: "missing", id: fact.id });
    }
  }
  for (const id of covered) {
    if (!seen.has(id)) issues.push({ code: "unknown", id });
  }
  if ((snapshot.unresolvedReviewCount > 0 && draft.unresolvedReviewCount === undefined) ||
      (draft.unresolvedReviewCount !== undefined && draft.unresolvedReviewCount !== snapshot.unresolvedReviewCount)) {
    issues.push({ code: "review-count" });
  }
  return issues.length ? { ok: false, issues } : { ok: true };
}

/** Default five results, cap at twenty. Apply this to the storage query itself. */
export function reportPageLimit(requested = 5): number {
  if (!Number.isSafeInteger(requested) || requested < 1) throw new RangeError("Invalid report page size");
  return Math.min(requested, 20);
}

export interface ReportPage {
  items: unknown[];
  text: string;
  details: unknown;
  [field: string]: unknown;
}

/**
 * Check the complete JSON response, including text, details and continuations.
 * Callers must bound the query first and fragment oversized records; this check
 * does not page, truncate, or authorize a read. Include all response fields.
 */
export function isReportPageWithinBudget(page: ReportPage, requestedLimit?: number): boolean {
  if (page.items.length > reportPageLimit(requestedLimit)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(page), "utf8") <= 8 * 1024;
  } catch {
    return false;
  }
}
