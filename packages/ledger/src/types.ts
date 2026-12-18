/** Issued by the host for this worktree. Never construct from tool arguments. */
export interface Owner {
  project: string;
  sessionId: string;
  home: "native" | { machineId: string; generation: number };
}

export interface Reference {
  kind: string;
  destination: string;
  label: string;
  state?: string;
}

export interface Dependency {
  owner: string;
  outcome: string;
  reference: Reference;
}

export type Disposition =
  | { stepId: string; disposition: "completed"; result: string }
  | { stepId: string; disposition: "removed"; reason: string };

export interface Step {
  id: string;
  requiredResult: string;
  disposition: "pending" | Disposition["disposition"];
  result: string | null;
  reason: string | null;
}

export interface Work {
  id: string;
  displayNumber: number;
  revision: number;
  ownerRevision: number;
  goal: string;
  doneWhen: string;
  state: "next" | "ongoing" | "blocked" | "paused" | "delivered" | "abandoned";
  next: string | null;
  checkpoint: string | null;
  reason: string | null;
  waitingFor: string | null;
  resumeWhen: string | null;
  outcome: string | null;
  warning: string | null;
  steps: readonly Step[];
}

interface Facts {
  references?: readonly Reference[];
  dependency?: Dependency;
}

export interface Add extends Facts {
  op: "add";
  operationId: string;
  goal: string;
  doneWhen: string;
  next: string;
  steps?: readonly string[];
}

export type Transition = Facts & (
  | { op: "update"; reason: string; goal?: string; doneWhen?: string; next?: string;
      addSteps?: readonly string[]; dispositions?: readonly Disposition[] }
  | { op: "record"; checkpoint: string; next?: string; milestone?: boolean; dispositions?: readonly Disposition[] }
  | { op: "block"; reason: string; waitingFor: string; next: string }
  | { op: "pause"; reason: string; resumeWhen: string }
  | { op: "resume" | "reopen"; reason: string; next: string }
  | { op: "deliver"; outcome: string; verification: Reference; dispositions?: readonly Disposition[] }
  | { op: "abandon"; reason: string; replacement?: Reference }
);

export type Change = Add | (Transition & { operationId: string; id: string; expectedRevision: number });

/** Review output is separate from the original command and its replay identity. */
export type AddReview =
  | { kind: "add"; warning?: string }
  | { kind: "duplicate"; id: string; expectedRevision?: number }
  | { kind: "refine"; id: string; expectedRevision: number; detail: string };

export interface Receipt {
  id: string;
  displayNumber: number;
  revision: number;
  ownerRevision: number;
  warning?: string;
}
