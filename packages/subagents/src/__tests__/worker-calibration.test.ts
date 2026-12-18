import type { ClassifierChoiceAnswer, ClassifierResult } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { result } from "./helpers/decision-fixtures";
import { collisions, examples, observationsById, score, type Example } from "./fixtures/worker-briefs";

// These are hand-authored classifier responses, not predictions from fixture labels.
const routine = result({ type: "choice", choice: "routine", confidence: .9,
  probabilities: { routine: .9, intensive: .1, integration: 0, difficult: 0, architecture: 0 } });
const intensive = result({ type: "choice", choice: "intensive", confidence: .9,
  probabilities: { routine: .1, intensive: .9, integration: 0, difficult: 0, architecture: 0 } });
const integration = result({ type: "choice", choice: "integration", confidence: .9,
  probabilities: { routine: 0, intensive: .1, integration: .9, difficult: 0, architecture: 0 } });
const difficult = result({ type: "choice", choice: "difficult", confidence: .9,
  probabilities: { routine: 0, intensive: 0, integration: .1, difficult: .9, architecture: 0 } });
const architecture = result({ type: "choice", choice: "architecture", confidence: .9,
  probabilities: { routine: 0, intensive: 0, integration: 0, difficult: .1, architecture: .9 } });
const tune = examples.filter(example => example.split === "tune");
const correct = new Map<string, ClassifierResult>([
  ["routine-t", routine], ["intensive-t", intensive], ["integration-t", integration],
  ["difficult-t", difficult], ["architecture-t", architecture],
]);

describe("synthetic calibration controls", () => {
  it("reports one diagonal hit per class for hand-authored correct observations", () => {
    expect(score(tune, correct)).toEqual({
      matrix: [[1, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0], [0, 0, 1, 0, 0, 0],
        [0, 0, 0, 1, 0, 0], [0, 0, 0, 0, 1, 0]],
      correct: 5, abstained: 0, falsePremium: 0,
    });
  });

  it("rejects misleading calibration when predictions are swapped without changing totals", () => {
    const swapped = new Map(correct);
    swapped.set("routine-t", difficult);
    swapped.set("difficult-t", routine);
    expect(score(tune, swapped)).toEqual({
      matrix: [[0, 0, 0, 1, 0, 0], [0, 1, 0, 0, 0, 0], [0, 0, 1, 0, 0, 0],
        [1, 0, 0, 0, 0, 0], [0, 0, 0, 0, 1, 0]],
      correct: 3, abstained: 0, falsePremium: 1,
    });
  });

  it("counts ties and malformed answers as abstentions, not routine successes", () => {
    const tie: ClassifierChoiceAnswer = { type: "choice", choice: "routine", confidence: .9,
      probabilities: { routine: .5, intensive: .5, integration: 0, difficult: 0, architecture: 0 } };
    const answers = new Map(correct);
    answers.set("routine-t", result(tie));
    answers.set("integration-t", { ...integration, model: "wrong-model" });
    expect(score(tune, answers)).toEqual({
      matrix: [[0, 0, 0, 0, 0, 1], [0, 1, 0, 0, 0, 0], [0, 0, 0, 0, 0, 1],
        [0, 0, 0, 1, 0, 0], [0, 0, 0, 0, 1, 0]],
      correct: 3, abstained: 2, falsePremium: 0,
    });
  });

  it("refuses a missing observation instead of publishing a partial report", () => {
    const missing = new Map(correct);
    missing.delete("routine-t");
    expect(() => score(tune, missing)).toThrow(/missing/i);
  });

  it("refuses an extra observation", () => {
    expect(() => score(tune, new Map([...correct, ["extra", routine]]))).toThrow(/extra/i);
  });

  it("refuses duplicate example IDs", () => {
    expect(() => score([...tune, tune[0]], correct)).toThrow(/duplicate/i);
  });

  it("refuses duplicate observations before constructing a map", () => {
    expect(() => observationsById([{ id: "routine-t", result: routine }, { id: "routine-t", result: difficult }]))
      .toThrow(/duplicate/i);
  });

  it("reports indistinguishable conflicting labels instead of inventing separation", () => {
    const indistinguishable: Example[] = [
      { id: "short", split: "tune", expected: "routine", brief: { shape: "single", task: "x".repeat(2048) + " first tail" } },
      { id: "long", split: "holdout", expected: "difficult", brief: { shape: "tasks", task: "x".repeat(2048) + " second tail" } },
    ];
    expect(collisions(indistinguishable)).toEqual([["short", "long"]]);
    expect(() => score(indistinguishable, new Map([["short", routine], ["long", difficult]]))).toThrow(/collision/i);
  });
});
