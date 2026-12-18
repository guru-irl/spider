import { describe, expect, it } from "vitest";
import { decideReportRequest, type ReportEvent } from "../reports/milestones.js";
import {
  isReportPageWithinBudget,
  reportPageLimit,
  validateCoverage,
  type CoverageDraft,
  type CoverageSnapshot,
  type CoverageWorkstream,
} from "../reports/coverage.js";

const workstreams: CoverageSnapshot["workstreams"] = [
  {
    id: "active", state: "ongoing", revision: 3, stateChanged: false, changedSinceReport: false,
    nextAction: "Verify the installation", blocker: null,
    decisionIds: [], references: [{ id: "pull-request", revision: 2 }],
  },
  {
    id: "blocked", state: "blocked", revision: 4, stateChanged: true, changedSinceReport: true,
    nextAction: "Wait for an answer", blocker: "Approval needed",
    decisionIds: ["decision"], references: [],
  },
  {
    id: "changed-pause", state: "paused", revision: 2, stateChanged: true, changedSinceReport: true,
    nextAction: "Resume after review", blocker: null, decisionIds: [], references: [],
    pause: { reason: "Waiting for review", resumeCondition: "Review complete" },
  },
  {
    id: "unchanged-pause", state: "paused", revision: 1, stateChanged: false, changedSinceReport: false,
    nextAction: "Resume when ready", blocker: null, decisionIds: [], references: [],
    pause: { reason: "Deferred", resumeCondition: "Capacity available" },
  },
  {
    id: "finished", state: "delivered", revision: 5, stateChanged: true, changedSinceReport: true,
    nextAction: null, blocker: null, decisionIds: [], references: [],
  },
];

function snapshot(): CoverageSnapshot {
  return { revision: 9, workstreams: structuredClone(workstreams), unresolvedReviewCount: 2 };
}

function draft(): CoverageDraft {
  return {
    coveredRevision: 9,
    sections: [
      { id: "active", sourceRevision: 3, state: "ongoing", nextAction: "Verify the installation", blocker: null, decisionIds: [], references: [{ id: "pull-request", revision: 2 }] },
      { id: "blocked", sourceRevision: 4, state: "blocked", nextAction: "Wait for an answer", blocker: "Approval needed", decisionIds: ["decision"], references: [] },
      { id: "changed-pause", sourceRevision: 2, state: "paused", nextAction: "Resume after review", blocker: null, decisionIds: [], references: [], pause: { reason: "Waiting for review", resumeCondition: "Review complete" } },
      { id: "finished", sourceRevision: 5, state: "delivered", nextAction: null, blocker: null, decisionIds: [], references: [] },
    ],
    pausedSummary: { count: 1, ids: ["unchanged-pause"] },
    unresolvedReviewCount: 2,
  };
}

describe("report milestones", () => {
  it.each<ReportEvent["kind"]>(["started", "progress", "blocked", "decision", "paused", "resumed", "finished", "status-request"])(
    "requests a report for %s", (kind) => {
      expect(decideReportRequest({ kind, eventId: "event" } as ReportEvent, { alreadyRequested: false })).toEqual({ action: "create", urgency: kind === "blocked" || kind === "decision" || kind === "status-request" ? "immediate" : "normal" });
    },
  );

  it.each<ReportEvent["kind"]>(["session-start", "parent-resume", "task-switch", "compaction", "reporter-finished", "status-view", "observation", "redraft"])(
    "does not request a report for %s, even with dormant work", (kind) => {
      expect(decideReportRequest({ kind, eventId: "event" } as ReportEvent, { alreadyRequested: false, pending: { urgency: "normal" } })).toEqual({ action: "ignore" });
    },
  );

  it("coalesces completions without hiding an urgent blocker", () => {
    expect(decideReportRequest({ kind: "finished", eventId: "one" }, { alreadyRequested: false, pending: { urgency: "normal" } })).toEqual({ action: "coalesce", urgency: "normal" });
    expect(decideReportRequest({ kind: "blocked", eventId: "two" }, { alreadyRequested: false, pending: { urgency: "normal" } })).toEqual({ action: "coalesce", urgency: "immediate" });
    expect(decideReportRequest({ kind: "progress", eventId: "three" }, { alreadyRequested: false, pending: { urgency: "immediate" } })).toEqual({ action: "coalesce", urgency: "immediate" });
  });

  it("ignores a recorded event but creates a new request for a recurrence", () => {
    const first: ReportEvent = { kind: "blocked", eventId: "block-one" };
    const recurrence: ReportEvent = { kind: "blocked", eventId: "block-two" };
    expect(decideReportRequest(first, { alreadyRequested: true })).toEqual({ action: "ignore" });
    expect(decideReportRequest(recurrence, { alreadyRequested: false })).toEqual({ action: "create", urgency: "immediate" });
  });

  it.each(["check", "merge"] as const)("reports a material %s without treating every observation as progress", (kind) => {
    expect(decideReportRequest({ kind, eventId: "one", material: false }, { alreadyRequested: false })).toEqual({ action: "ignore" });
    expect(decideReportRequest({ kind, eventId: "two", material: true }, { alreadyRequested: false })).toEqual({ action: "create", urgency: "normal" });
  });
});

describe("coverage validation", () => {
  it("accepts individual changed work and a count backed by unchanged paused IDs", () => {
    expect(validateCoverage(snapshot(), draft())).toEqual({ ok: true });
  });

  it("validates streamed facts without retaining a reused storage row", () => {
    function* streamedRows(): Iterable<CoverageWorkstream> {
      const row = structuredClone(workstreams[0]);
      for (const fact of workstreams) {
        Object.assign(row, { pause: undefined }, structuredClone(fact));
        yield row;
      }
    }
    const current: CoverageSnapshot<Iterable<CoverageWorkstream>> = {
      ...snapshot(), workstreams: streamedRows(),
    };
    expect(validateCoverage(current, draft())).toEqual({ ok: true });
  });

  it("rejects omitted active, blocked, changed, and paused work", () => {
    for (const id of ["active", "blocked", "changed-pause", "finished"]) {
      const report = draft();
      report.sections = report.sections.filter((section) => section.id !== id);
      expect(validateCoverage(snapshot(), report).ok, id).toBe(false);
    }
    const report = draft();
    report.pausedSummary = { count: 0, ids: [] };
    expect(validateCoverage(snapshot(), report).ok).toBe(false);
  });

  it("rejects hiding a changed pause in a count, even when the total is right", () => {
    const report = draft();
    report.sections = report.sections.filter((section) => section.id !== "changed-pause");
    report.pausedSummary = { count: 2, ids: ["changed-pause", "unchanged-pause"] };
    expect(validateCoverage(snapshot(), report).ok).toBe(false);
  });

  it("requires a pause with changed details to be identified individually", () => {
    const current = snapshot();
    current.workstreams[3].changedSinceReport = true;
    expect(validateCoverage(current, draft()).ok).toBe(false);

    const report = draft();
    report.pausedSummary = undefined;
    report.sections.push({ id: "unchanged-pause", sourceRevision: 1, state: "paused", nextAction: "Resume when ready", blocker: null, decisionIds: [], references: [], pause: { reason: "Deferred", resumeCondition: "Capacity available" } });
    expect(validateCoverage(current, report)).toEqual({ ok: true });
  });

  it("rejects a changed pause that loses its reason or resume condition", () => {
    const noReason = draft();
    noReason.sections[2].pause = { reason: "", resumeCondition: "Review complete" };
    const noCondition = draft();
    noCondition.sections[2].pause = { reason: "Waiting for review", resumeCondition: "" };
    expect([
      validateCoverage(snapshot(), noReason).ok,
      validateCoverage(snapshot(), noCondition).ok,
    ]).toEqual([false, false]);
  });

  it("rejects duplicate IDs in sections or paused counts and IDs absent from the snapshot", () => {
    const duplicate = draft();
    duplicate.sections.push(structuredClone(duplicate.sections[0]));
    expect(validateCoverage(snapshot(), duplicate).ok).toBe(false);
    const doubleCount = draft();
    doubleCount.pausedSummary = { count: 2, ids: ["unchanged-pause", "unchanged-pause"] };
    expect(validateCoverage(snapshot(), doubleCount).ok).toBe(false);
    const unknown = draft();
    unknown.sections[0].id = "other";
    expect(validateCoverage(snapshot(), unknown).ok).toBe(false);
    const wrongCount = draft();
    wrongCount.pausedSummary!.count = 2;
    expect(validateCoverage(snapshot(), wrongCount).ok).toBe(false);
  });

  it("accepts an unchanged pause as an individual section instead of a count", () => {
    const report = draft();
    report.pausedSummary = undefined;
    report.sections.push({ id: "unchanged-pause", sourceRevision: 1, state: "paused", nextAction: "Resume when ready", blocker: null, decisionIds: [], references: [], pause: { reason: "Deferred", resumeCondition: "Capacity available" } });
    expect(validateCoverage(snapshot(), report)).toEqual({ ok: true });
  });

  it("checks unresolved counts including the transition to zero", () => {
    const missing = draft();
    missing.unresolvedReviewCount = undefined;
    expect(validateCoverage(snapshot(), missing).ok).toBe(false);
    const wrong = draft();
    wrong.unresolvedReviewCount = 1;
    expect(validateCoverage(snapshot(), wrong).ok).toBe(false);
    const resolved = snapshot();
    resolved.unresolvedReviewCount = 0;
    expect(validateCoverage(resolved, draft()).ok).toBe(false);
    const zero = draft();
    zero.unresolvedReviewCount = 0;
    expect(validateCoverage(resolved, zero)).toEqual({ ok: true });
    zero.unresolvedReviewCount = undefined;
    expect(validateCoverage(resolved, zero)).toEqual({ ok: true });
  });

  it("rejects an intervening owner revision even when workstream fields match", () => {
    const current = snapshot();
    current.revision = 10;
    expect(validateCoverage(current, draft()).ok).toBe(false);
  });

  it("rejects stale revisions and a link that changed after the draft", () => {
    const stale = snapshot();
    stale.workstreams[0].revision = 4;
    expect(validateCoverage(stale, draft()).ok).toBe(false);
    const link = snapshot();
    link.workstreams[0].references[0].revision = 3;
    expect(validateCoverage(link, draft()).ok).toBe(false);
  });

  it("rejects a missing blocker, decision, next action, or durable reference", () => {
    const noBlocker = draft();
    noBlocker.sections[1].blocker = null;
    expect(validateCoverage(snapshot(), noBlocker).ok).toBe(false);
    const noDecision = draft();
    noDecision.sections[1].decisionIds = [];
    expect(validateCoverage(snapshot(), noDecision).ok).toBe(false);
    const noNext = draft();
    noNext.sections[0].nextAction = null;
    expect(validateCoverage(snapshot(), noNext).ok).toBe(false);
    const noLink = draft();
    noLink.sections[0].references = [];
    expect(validateCoverage(snapshot(), noLink).ok).toBe(false);
  });

  it("rejects an active item with no next action or a blocker with no reason", () => {
    const noNext = snapshot();
    noNext.workstreams[0].nextAction = null;
    const matchingDraft = draft();
    matchingDraft.sections[0].nextAction = null;
    const noReason = snapshot();
    noReason.workstreams[1].blocker = " ";
    const matchingBlock = draft();
    matchingBlock.sections[1].blocker = " ";
    expect([
      validateCoverage(noNext, matchingDraft).ok,
      validateCoverage(noReason, matchingBlock).ok,
    ]).toEqual([false, false]);
  });

  it("does not equate a merged pull request with delivered work", () => {
    const report = draft();
    report.sections[0].state = "delivered";
    report.sections[0].nextAction = null;
    expect(validateCoverage(snapshot(), report).ok).toBe(false);
  });

  it("rejects a workstream represented twice across sections and the pause count", () => {
    const report = draft();
    report.pausedSummary = { count: 2, ids: ["changed-pause", "unchanged-pause"] };
    expect(validateCoverage(snapshot(), report).ok).toBe(false);
  });
});

describe("bounded report pages", () => {
  it("defaults to five items and caps requested page sizes at twenty", () => {
    expect(reportPageLimit()).toBe(5);
    expect(reportPageLimit(12)).toBe(12);
    expect(reportPageLimit(100)).toBe(20);
    expect(() => reportPageLimit(0)).toThrow();
  });

  it("counts encoded text and details together, including escaped and multibyte text", () => {
    expect(isReportPageWithinBudget({ items: ["ok"], text: "hello", details: { note: "ok" } })).toBe(true);
    expect(isReportPageWithinBudget({ items: ["x"], text: "😀".repeat(1500), details: { note: "é".repeat(1500) } })).toBe(false);
    expect(isReportPageWithinBudget({ items: ["x"], text: "\n".repeat(4100), details: {} })).toBe(false);
    expect(isReportPageWithinBudget({ items: Array(6).fill("x"), text: "", details: {} })).toBe(false);
    expect(isReportPageWithinBudget({ items: Array(6).fill("x"), text: "", details: {} }, 6)).toBe(true);
  });
});
