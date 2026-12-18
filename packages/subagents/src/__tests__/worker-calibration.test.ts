// CI-only synthetic scoring controls. No provider, real holdout, or live settings are used.
import type { ClassifierChoiceAnswer, ClassifierResult } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { classifyBriefs, metadata, type Decision } from "../worker-classifier";
import { registryWith, result } from "./helpers/decision-fixtures";
import { collisionReport, collisions, decisionsById, emptyInputs, examples, observationsById, score, scoreDecisions,
  validateCalibrationSet, validateFixtures, type Example } from "./fixtures/worker-briefs";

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

  it("counts an empty holdout as a no-call abstention", () => {
    const empty: Example = { id: "blank", split: "holdout", expected: "routine", brief: { shape: "chain", task: " {previous} {outputs.x} " } };
    expect(score([empty], new Map())).toEqual({
      matrix: [[0, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]],
      correct: 0, abstained: 1, falsePremium: 0,
    });
    expect(() => score([empty], new Map([["blank", routine]]))).toThrow(/no.call/i);
  });

  it("accounts for both empty and placeholder-only briefs without service calls", async () => {
    const inputs: Example[] = [
      { id: "empty", split: "holdout", expected: "routine", brief: { shape: "single", task: "" } },
      { id: "placeholder", split: "holdout", expected: "integration", brief: { shape: "chain", task: " {task} {outputs.x} " } },
    ];
    const classify = vi.fn<ModelRegistry["classify"]>(async () => routine);
    const decisions = await classifyBriefs(registryWith(classify), inputs.map(example => example.brief));
    expect(decisions).toEqual([{ slot: "routine", reason: "insufficient" }, { slot: "routine", reason: "insufficient" }]);
    expect(classify).not.toHaveBeenCalled();
    expect(emptyInputs(inputs)).toEqual(["empty", "placeholder"]);
    expect(score(inputs, new Map())).toEqual({ matrix: [[0, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]],
      correct: 0, abstained: 2, falsePremium: 0 });
  });

  it("refuses identical tune and holdout representations even with the same label", () => {
    const leaked: Example[] = [
      { id: "tune", split: "tune", expected: "routine", brief: { shape: "single", task: "Format docs" } },
      { id: "holdout", split: "holdout", expected: "routine", brief: { shape: "tasks", task: " Format docs " } },
    ];
    expect(() => validateFixtures(leaked)).toThrow(/split/i);
  });

  it("reports indistinguishable conflicting labels instead of inventing separation", () => {
    const indistinguishable: Example[] = [
      { id: "short", split: "tune", expected: "routine", brief: { shape: "single", task: "x".repeat(2048) + " first tail" } },
      { id: "long", split: "holdout", expected: "difficult", brief: { shape: "tasks", task: "x".repeat(2048) + " second tail" } },
    ];
    expect(collisions(indistinguishable)).toEqual([["short", "long"]]);
    expect(collisionReport(indistinguishable)).toEqual(new Map([[JSON.stringify({ brief: "x".repeat(2048) }), ["short", "long"]]]));
    expect(() => score(indistinguishable, new Map([["short", routine], ["long", difficult]]))).toThrow(/collision/i);
  });

  it("keeps the formerly filtered cross-package detail in the excerpt", async () => {
    const pair: Example[] = [
      { id: "short", split: "tune", expected: "routine", brief: { shape: "single", task: "Rename a test fixture" } },
      { id: "wide", split: "holdout", expected: "intensive", brief: { shape: "tasks", task: "Rename a test fixture across forty adapters under a shared contract" } },
    ];
    const classify = vi.fn<ModelRegistry["classify"]>(async () => routine);
    await classifyBriefs(registryWith(classify), pair.map(example => example.brief));
    expect(classify.mock.calls.map(([, context]) => context.state)).toEqual([
      { brief: "Rename a test fixture" },
      { brief: "Rename a test fixture across forty adapters under a shared contract" },
    ]);
    expect(collisions(pair)).toEqual([]);
  });

  it("audits all frozen splits before collecting observations", () => {
    expect(Object.isFrozen(examples)).toBe(true);
    expect(examples.every(example => Object.isFrozen(example) && Object.isFrozen(example.brief))).toBe(true);
    expect(emptyInputs(examples)).toEqual([]);
    expect(collisions(examples)).toEqual([]);
    expect(() => validateCalibrationSet(examples)).not.toThrow();
    expect(() => validateCalibrationSet(examples.filter(example => example.id !== "architecture-h5"))).toThrow(/holdout/i);
    expect(() => validateCalibrationSet(examples.filter(example => example.id !== "architecture-t"))).toThrow(/tune/i);
    const withEmpty = [...examples, { ...examples[0], id: "blank-extra", brief: { shape: "chain" as const, task: " {task} " } }];
    expect(emptyInputs(withEmpty)).toEqual(["blank-extra"]);
    expect(() => validateCalibrationSet(withEmpty)).toThrow(/empty|unusable/i);
  });

  it("replays synthetic results through the real adapter and scores its decisions", async () => {
    validateCalibrationSet(examples);
    const inputs = examples.filter(example => ["routine-h1", "intensive-h1", "integration-h1", "difficult-h1", "architecture-h1"].includes(example.id));
    const blank: Example = { id: "no-call", split: "holdout", expected: "routine", brief: { shape: "chain", task: " {previous} " } };
    const replay = [...inputs, blank];
    // These responses are fixed by input text, never constructed from expected labels.
    const tie = result({ type: "choice", choice: "integration", confidence: .9,
      probabilities: { routine: 0, intensive: .5, integration: .5, difficult: 0, architecture: 0 } });
    const responses = [
      { id: "routine-h1", text: "Format API docs", value: integration },
      { id: "intensive-h1", text: "Generate all 96 locale test cases from the existing table and verify each expected output", value: intensive },
      { id: "integration-h1", text: "Update schema integration tests", value: tie },
      { id: "difficult-h1", text: "Preserve compatibility during protocol migration", value: difficult },
      { id: "architecture-h1", text: "Choose architecture for distributed invariants", value: { ...architecture, provider: "other" } },
    ];
    const captured: { id: string; result: ClassifierResult }[] = [];
    const classify = vi.fn<ModelRegistry["classify"]>(async (_model, context) => {
      const row = responses.find(candidate => JSON.stringify(context.state) === JSON.stringify({ brief: candidate.text }));
      if (!row) throw new Error("Unexpected synthetic input");
      captured.push({ id: row.id, result: row.value });
      return row.value;
    });
    const decisions = await classifyBriefs(registryWith(classify), replay.map(example => example.brief));
    expect(decisions).toEqual([
      { slot: "integration", reason: "classified" }, { slot: "intensive", reason: "classified" },
      { slot: "routine", reason: "uncertain" }, { slot: "difficult", reason: "classified" },
      { slot: "routine", reason: "malformed" }, { slot: "routine", reason: "insufficient" },
    ]);
    expect(classify).toHaveBeenCalledTimes(5);
    const byId = decisionsById(replay.map((example, index) => ({ id: example.id, decision: decisions[index] })));
    const expected = { matrix: [[0, 0, 1, 0, 0, 1], [0, 1, 0, 0, 0, 0], [0, 0, 0, 0, 0, 1],
      [0, 0, 0, 1, 0, 0], [0, 0, 0, 0, 0, 1]], correct: 2, abstained: 3, falsePremium: 1 };
    expect(scoreDecisions(replay, byId)).toEqual(expected);
    expect(score(replay, observationsById(captured))).toEqual(expected);
  });

  it("keeps a timeout distinct from a missing decision", () => {
    const sample = [examples[0]];
    const timeout: Decision = { slot: "routine", reason: "timeout" };
    expect(scoreDecisions(sample, new Map([[sample[0].id, timeout]]))).toEqual({
      matrix: [[0, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]], correct: 0, abstained: 1, falsePremium: 0,
    });
    expect(() => scoreDecisions(sample, new Map())).toThrow(/missing/i);
  });

  it("rejects malformed or mismatched adapter decisions and duplicate IDs", () => {
    const sample = [examples[0]];
    const id = sample[0].id;
    const malformed = { slot: "routine", reason: "not-a-reason" } as unknown as Decision;
    const insufficient: Decision = { slot: "routine", reason: "insufficient" };
    expect(() => scoreDecisions(sample, new Map([[id, malformed]]))).toThrow(/invalid/i);
    expect(() => scoreDecisions(sample, new Map([[id, insufficient]]))).toThrow(/mismatch/i);
    expect(() => decisionsById([{ id, decision: insufficient }, { id, decision: insufficient }])).toThrow(/duplicate/i);
  });

  it("sends only the bounded static excerpt and leaves later data out", async () => {
    const prefix = "𐐀".repeat(2048);
    const input = { shape: "pipeline" as const, task: prefix + " tail-canary", previous: "output-canary", skill: "skill-canary" };
    const classify = vi.fn<ModelRegistry["classify"]>(async () => routine);
    expect(metadata(input)).toEqual({ brief: prefix });
    expect(await classifyBriefs(registryWith(classify), [input])).toEqual([{ slot: "routine", reason: "classified" }]);
    const context = classify.mock.calls[0][1];
    expect(context.state).toEqual({ brief: prefix });
    expect(JSON.stringify(context)).not.toMatch(/tail-canary|output-canary|skill-canary/);
    expect(classify).toHaveBeenCalledTimes(1);
  });
});
