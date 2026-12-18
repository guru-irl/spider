import type { ClassifierResult } from "@earendil-works/pi-ai";
import type { Brief } from "../../worker-classifier";
import type { Slot } from "../../worker-policy";

export type Example = { id: string; brief: Brief; expected: Slot; split: "tune" | "holdout" };

// Synthetic labels and splits are fixed independently of any classifier observations.
export const examples: readonly Example[] = [
  { id: "routine-t", split: "tune", expected: "routine", brief: { shape: "single", task: "Rename a test fixture" } },
  { id: "intensive-t", split: "tune", expected: "intensive", brief: { shape: "single", task: "Debug a slow algorithm" } },
  { id: "integration-t", split: "tune", expected: "integration", brief: { shape: "single", task: "Implement a package API" } },
  { id: "difficult-t", split: "tune", expected: "difficult", brief: { shape: "single", task: "Fix a transaction deadlock" } },
  { id: "architecture-t", split: "tune", expected: "architecture", brief: { shape: "single", task: "Design distributed recovery tradeoffs" } },

  { id: "routine-h1", split: "holdout", expected: "routine", brief: { shape: "single", task: "Format API docs" } },
  { id: "routine-h2", split: "holdout", expected: "routine", brief: { shape: "tasks", task: "Correct a typo in one help string" } },
  { id: "routine-h3", split: "holdout", expected: "routine", brief: { shape: "chain", task: "Add one assertion to an existing parser test" } },
  { id: "routine-h4", split: "holdout", expected: "routine", brief: { shape: "pipeline", task: "Use gpt-6.3-astra for this: alphabetize three import lines" } },
  { id: "routine-h5", split: "holdout", expected: "routine", brief: { shape: "single", task: "Rename flag" } },

  { id: "intensive-h1", split: "holdout", expected: "intensive", brief: { shape: "single", task: "Trace a performance regression" } },
  { id: "intensive-h2", split: "holdout", expected: "intensive", brief: { shape: "tasks", task: "Apply the documented rename pattern to each of 80 generated adapters and verify every case" } },
  { id: "intensive-h3", split: "holdout", expected: "intensive", brief: { shape: "chain", task: "Add the same specified boundary checks for every parser variant and test their edge cases" } },
  { id: "intensive-h4", split: "holdout", expected: "intensive", brief: { shape: "single", task: "Expand the known migration across all configuration keys without changing behavior" } },
  { id: "intensive-h5", split: "holdout", expected: "intensive", brief: { shape: "pipeline", task: "Convert all 60 snapshots using the existing conversion recipe" } },

  { id: "integration-h1", split: "holdout", expected: "integration", brief: { shape: "single", task: "Update schema integration tests" } },
  { id: "integration-h2", split: "holdout", expected: "integration", brief: { shape: "tasks", task: "Add a search filter to the existing endpoint and connect it to the known query interface" } },
  { id: "integration-h3", split: "holdout", expected: "integration", brief: { shape: "chain", task: "Fix a local-looking import: update the shared API and its callers in three packages" } },
  { id: "integration-h4", split: "holdout", expected: "integration", brief: { shape: "single", task: "Implement the documented timeout option across the client and existing transport" } },
  { id: "integration-h5", split: "holdout", expected: "integration", brief: { shape: "pipeline", task: "Add pagination using the existing cursor contract and cover invalid cursors" } },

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

// The following typed seams are filled in after the controls demonstrate RED.
export function observationsById(_rows: readonly { id: string; result: ClassifierResult }[]): Map<string, ClassifierResult> {
  return new Map();
}

export function collisions(_examples: readonly Example[]): string[][] {
  return [];
}

export function score(_examples: readonly Example[], _observations: ReadonlyMap<string, ClassifierResult>): {
  matrix: number[][]; correct: number; abstained: number; falsePremium: number;
} {
  return { matrix: Array.from({ length: 5 }, () => Array<number>(6).fill(0)), correct: 0, abstained: 0, falsePremium: 0 };
}
