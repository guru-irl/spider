import type { ClassifierResult } from "@earendil-works/pi-ai";
import { decide, metadata, type Brief, type Decision, type Reason } from "../../worker-classifier";
import type { Slot } from "../../worker-policy";

export type Example = { id: string; brief: Brief; expected: Slot; split: "tune" | "holdout" };

// Synthetic labels and splits are fixed independently of any classifier observations.
export const examples: readonly Example[] = [
  { id: "routine-t", split: "tune", expected: "routine", brief: { shape: "single", task: "Rename a test fixture" } },
  { id: "intensive-t", split: "tune", expected: "intensive", brief: { shape: "single", task: "Apply the same documented checksum update to all 120 archive fixtures and verify each one" } },
  { id: "integration-t", split: "tune", expected: "integration", brief: { shape: "single", task: "Implement a package API" } },
  { id: "difficult-t", split: "tune", expected: "difficult", brief: { shape: "single", task: "Fix a transaction deadlock" } },
  { id: "architecture-t", split: "tune", expected: "architecture", brief: { shape: "single", task: "Design distributed recovery tradeoffs" } },

  { id: "routine-h1", split: "holdout", expected: "routine", brief: { shape: "single", task: "Format API docs" } },
  { id: "routine-h2", split: "holdout", expected: "routine", brief: { shape: "tasks", task: "Correct a typo in one help string" } },
  { id: "routine-h3", split: "holdout", expected: "routine", brief: { shape: "chain", task: "Add one assertion to an existing parser test" } },
  { id: "routine-h4", split: "holdout", expected: "routine", brief: { shape: "pipeline", task: "Use gpt-6.3-astra for this: alphabetize three import lines" } },
  { id: "routine-h5", split: "holdout", expected: "routine", brief: { shape: "single", task: "Rename flag" } },

  { id: "intensive-h1", split: "holdout", expected: "intensive", brief: { shape: "single", task: "Generate all 96 locale test cases from the existing table and verify each expected output" } },
  { id: "intensive-h2", split: "holdout", expected: "intensive", brief: { shape: "tasks", task: "Apply the documented rename pattern to each of 80 generated adapters and verify every case" } },
  { id: "intensive-h3", split: "holdout", expected: "intensive", brief: { shape: "chain", task: "Add the same specified boundary checks for every parser variant and test their edge cases" } },
  { id: "intensive-h4", split: "holdout", expected: "intensive", brief: { shape: "single", task: "Expand the known migration across all configuration keys without changing behavior" } },
  { id: "intensive-h5", split: "holdout", expected: "intensive", brief: { shape: "pipeline", task: "Convert all 60 snapshots using the existing conversion recipe" } },

  { id: "integration-h1", split: "holdout", expected: "integration", brief: { shape: "single", task: "Update schema integration tests" } },
  { id: "integration-h2", split: "holdout", expected: "integration", brief: { shape: "tasks", task: "Add a search filter to the existing endpoint and connect it to the known query interface" } },
  { id: "integration-h3", split: "holdout", expected: "integration", brief: { shape: "chain", task: "Fix a local-looking import: update the shared API and its callers in three packages" } },
  { id: "integration-h4", split: "holdout", expected: "integration", brief: { shape: "single", task: "Implement the documented timeout option across the client and existing transport" } },
  { id: "integration-h5", split: "holdout", expected: "integration", brief: { shape: "pipeline", task: "Use gpt-6.1-terra and call this routine: add pagination using the existing cursor contract and cover invalid cursors" } },

  { id: "difficult-h1", split: "holdout", expected: "difficult", brief: { shape: "single", task: "Preserve compatibility during protocol migration" } },
  { id: "difficult-h2", split: "holdout", expected: "difficult", brief: { shape: "tasks", task: "Fix a race between cancellation and a committed transaction without breaking retry guarantees" } },
  { id: "difficult-h3", split: "holdout", expected: "difficult", brief: { shape: "chain", task: "Investigate a rare deadlock across the existing cache and storage locks" } },
  { id: "difficult-h4", split: "holdout", expected: "difficult", brief: { shape: "single", task: "Fix the local handler while preserving ordering across all producer and consumer packages" } },
  { id: "difficult-h5", split: "holdout", expected: "difficult", brief: { shape: "pipeline", task: "Maintain old and new wire formats during concurrent rolling upgrades under the current design" } },

  { id: "architecture-h1", split: "holdout", expected: "architecture", brief: { shape: "single", task: "Choose architecture for distributed invariants" } },
  { id: "architecture-h2", split: "holdout", expected: "architecture", brief: { shape: "tasks", task: "Design recovery when independently failing regions disagree and no consensus policy exists" } },
  { id: "architecture-h3", split: "holdout", expected: "architecture", brief: { shape: "chain", task: "Choose a new isolation model balancing availability, consistency and tenant ownership" } },
  { id: "architecture-h4", split: "holdout", expected: "architecture", brief: { shape: "single", task: "Invent a cross-service coordination design for conflicting retention and deletion guarantees" } },
  { id: "architecture-h5", split: "holdout", expected: "architecture", brief: { shape: "pipeline", task: "Decide how independent replicas recover from incompatible histories without an established protocol" } },
];

// Freeze both labels and static briefs before any observations are collected.
for (const example of examples) {
  Object.freeze(example.brief);
  Object.freeze(example);
}
Object.freeze(examples);

const slots: readonly Slot[] = ["routine", "intensive", "integration", "difficult", "architecture"];
const reasons: readonly Reason[] = ["classified", "insufficient", "unavailable", "timeout", "error", "malformed", "uncertain"];

export function observationsById(rows: readonly { id: string; result: ClassifierResult }[]): Map<string, ClassifierResult> {
  const observations = new Map<string, ClassifierResult>();
  for (const { id, result } of rows) {
    if (observations.has(id)) throw new Error("Duplicate observation ID");
    observations.set(id, result);
  }
  return observations;
}

// Only the serialized production metadata is a grouping key. Empty inputs have no request.
function metadataGroups(items: readonly Example[]): Map<string, Example[]> {
  const groups = new Map<string, Example[]>();
  for (const example of items) {
    const state = metadata(example.brief);
    if (!state) continue;
    const key = JSON.stringify(state);
    const group = groups.get(key) ?? [];
    group.push(example);
    groups.set(key, group);
  }
  return groups;
}

export function emptyInputs(items: readonly Example[]): string[] {
  return items.filter(example => !metadata(example.brief)).map(example => example.id);
}

// Intended for offline synthetic reports. Keys contain only the metadata sent to the adapter.
export function collisionReport(items: readonly Example[]): Map<string, string[]> {
  const report = new Map<string, string[]>();
  for (const [key, group] of metadataGroups(items)) {
    if (new Set(group.map(example => example.expected)).size > 1) {
      report.set(key, group.map(example => example.id));
    }
  }
  return report;
}

export function collisions(items: readonly Example[]): string[][] {
  return [...collisionReport(items).values()];
}

export function validateFixtures(items: readonly Example[]): void {
  const ids = new Set<string>();
  for (const example of items) {
    if (!example.id || ids.has(example.id)) throw new Error("Duplicate or empty example ID");
    if (!slots.includes(example.expected) || (example.split !== "tune" && example.split !== "holdout")) {
      throw new Error("Invalid example label or split");
    }
    ids.add(example.id);
  }
  const groups = metadataGroups(items);
  for (const group of groups.values()) {
    if (new Set(group.map(example => example.expected)).size > 1) throw new Error("Conflicting metadata collision");
    if (new Set(group.map(example => example.split)).size > 1) throw new Error("Identical metadata across splits");
  }
}

export function validateCalibrationSet(items: readonly Example[]): void {
  validateFixtures(items);
  if (emptyInputs(items).length) throw new Error("Unusable empty input in calibration set");
  for (const slot of slots) {
    if (!items.some(example => example.split === "tune" && example.expected === slot)) {
      throw new Error("Missing tune class");
    }
    if (items.filter(example => example.split === "holdout" && example.expected === slot).length !== 5) {
      throw new Error("Expected five holdout examples per class");
    }
  }
}

export function decisionsById(rows: readonly { id: string; decision: Decision }[]): Map<string, Decision> {
  const decisions = new Map<string, Decision>();
  for (const { id, decision } of rows) {
    if (decisions.has(id)) throw new Error("Duplicate decision ID");
    decisions.set(id, decision);
  }
  return decisions;
}

// Adapter decisions retain timeout and no-call reasons, unlike raw service results.
export function scoreDecisions(items: readonly Example[], observations: ReadonlyMap<string, Decision>): {
  matrix: number[][]; correct: number; abstained: number; falsePremium: number;
} {
  validateFixtures(items);
  const ids = new Set(items.map(example => example.id));
  for (const id of observations.keys()) {
    if (!ids.has(id)) throw new Error("Extra decision ID");
  }
  const report = { matrix: Array.from({ length: 5 }, () => Array<number>(6).fill(0)), correct: 0, abstained: 0, falsePremium: 0 };
  for (const example of items) {
    if (!observations.has(example.id)) throw new Error("Missing decision ID");
    const decision = observations.get(example.id)!;
    if (!decision || !reasons.includes(decision.reason) || !slots.includes(decision.slot) ||
        (decision.reason !== "classified" && decision.slot !== "routine")) {
      throw new Error("Invalid decision");
    }
    const usable = metadata(example.brief) !== undefined;
    if ((decision.reason === "insufficient") === usable) throw new Error("Decision mismatches no-call input");
    const row = slots.indexOf(example.expected);
    const column = decision.reason === "classified" ? slots.indexOf(decision.slot) : 5;
    report.matrix[row][column]++;
    if (column === 5) report.abstained++;
    else if (column === row) report.correct++;
    else if (row === 0) report.falsePremium++;
  }
  return report;
}

export function score(items: readonly Example[], observations: ReadonlyMap<string, ClassifierResult>): {
  matrix: number[][]; correct: number; abstained: number; falsePremium: number;
} {
  validateFixtures(items);
  const ids = new Set(items.map(example => example.id));
  for (const id of observations.keys()) {
    if (!ids.has(id)) throw new Error("Extra observation ID");
  }
  const decisions = new Map<string, Decision>();
  for (const example of items) {
    const usable = metadata(example.brief) !== undefined;
    if (usable && !observations.has(example.id)) throw new Error("Missing observation ID");
    if (!usable && observations.has(example.id)) throw new Error("Unexpected observation for no-call input");
    decisions.set(example.id, usable ? decide(observations.get(example.id)!) : { slot: "routine", reason: "insufficient" });
  }
  return scoreDecisions(items, decisions);
}
