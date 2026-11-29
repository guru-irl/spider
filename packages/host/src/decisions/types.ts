export type DecisionId = `D${number}`;
export type DecisionOption = { label: string; effect: string; preview?: string };
export type Recommendation = { label: string; reason: string };
export type DecisionFields = {
  title: string;
  why: string;
  question: string;
  options: DecisionOption[];
  recommended?: Recommendation;
  multiSelect: boolean;
  waiting: boolean;
};
export type DecisionPatch = Partial<Omit<DecisionFields, "recommended">> & { recommended?: Recommendation | null };
export type DecisionAnswer = { kind: "options"; labels: string[] } | { kind: "custom"; text: string };
export type AnswerDraft = { id: DecisionId; revision: number; answer: DecisionAnswer; note?: string };
export type StatusReport = { headline: string; done: string[]; now: string[]; next: string[]; risks?: string[] };
export type StoredStatus = { version: number; report: StatusReport; createdAt: number };

type DecisionRecord = DecisionFields & {
  id: DecisionId;
  sessionId: string;
  number: number;
  revision: number;
  seenRevision: number;
  createdAt: number;
  updatedAt: number;
};
export type OpenDecision = DecisionRecord & { state: "open" };
export type AnsweredDecision = DecisionRecord & {
  state: "answered";
  answer: DecisionAnswer;
  note?: string;
  answerSeq: number;
  answeredAt: number;
  deliveredAt: number | null;
};
export type WithdrawnDecision = DecisionRecord & { state: "withdrawn"; withdrawReason: string };
export type Decision = OpenDecision | AnsweredDecision | WithdrawnDecision;
