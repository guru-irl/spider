import { expect, it } from "vitest";
import type { OpenTodoSnapshot } from "../review-context";
import { parseTodoVerdict, type TodoProposal } from "../review-verdict";

const detail = "Start after the schema check.";
const learner: TodoProposal = { source: "learner", sessionId: "current", text: `Check the manifest. ${detail}` };
const snapshots: readonly OpenTodoSnapshot[] = [
  { id: 1, uuid: "one", sessionId: "current", seq: 7, text: "Check the candidate", updatedAt: null },
  { id: 2, uuid: "two", sessionId: "other", seq: 7, text: "Check the manifest", updatedAt: 12 },
  { id: 3, uuid: "three", sessionId: "other", seq: 8, text: "Validate the manifest", updatedAt: 13 },
];
const add = { verdict: "add", reason: "new work" };
const duplicate = { verdict: "duplicate", session_id: "other", seq: 7, reason: "same work" };
const update = { verdict: "update", session_id: "other", seq: 7, detail, reason: "new prerequisite" };

it("resolve_the_exact_pair", () => {
  const expected = { verdict: "update", target: snapshots[1], detail, reason: "new prerequisite" };
  expect(parseTodoVerdict(JSON.stringify(update), learner, snapshots)).toEqual(expected);
  expect(parseTodoVerdict(`\n\`\`\`json\r\n${JSON.stringify(update)}\r\n\`\`\`\n`, learner, snapshots)).toEqual(expected);
  expect(parseTodoVerdict(duplicate, { ...learner, text: "Check the manifest." }, snapshots)).toEqual({
    verdict: "duplicate", target: snapshots[1], reason: "same work",
  });
  expect(() => parseTodoVerdict({ ...duplicate, session_id: "current", seq: 8 }, learner, snapshots)).toThrow();
});

it("accepts an add on an empty shortlist at the reply and reason limits", () => {
  const verdict = { ...add, reason: "🚀".repeat(120) };
  expect(parseTodoVerdict(JSON.stringify(verdict).padEnd(8192, " "), learner, [])).toEqual(verdict);
});

it.each<[string, unknown]>([
  ["unknown sequence", { ...duplicate, seq: 9 }],
  ["unknown session", { ...duplicate, session_id: "elsewhere" }],
  ["session prefix", { ...duplicate, session_id: "oth" }],
  ["missing address", { verdict: "duplicate", seq: 7, reason: "same" }],
  ["numeric string", { ...duplicate, seq: "7" }],
  ["zero sequence", { ...duplicate, seq: 0 }],
  ["fractional sequence", { ...duplicate, seq: 7.5 }],
  ["unsafe integer", { ...duplicate, seq: Number.MAX_SAFE_INTEGER + 1 }],
  ["extra null key", { ...add, detail: null }],
  ["internal row identity", { ...duplicate, uuid: "two" }],
  ["unknown verdict", { ...add, verdict: "replace" }],
  ["missing reason", { verdict: "add" }],
  ["blank reason", { ...add, reason: " \t" }],
  ["241-unit reason", { ...add, reason: `${"🚀".repeat(120)}!` }],
  ["array", [add]],
  ["non-plain object", Object.create(add)],
  ["surrounding prose", `Verdict:\n${JSON.stringify(add)}`],
  ["oversized string", JSON.stringify(add).padEnd(8193, " ")],
])("bad_verdicts_are_errors (%s)", (_name, reply) => {
  expect(() => parseTodoVerdict(reply, learner, snapshots)).toThrow();
});

it("rejects citations outside an unambiguous shortlist", () => {
  expect(() => parseTodoVerdict(duplicate, learner, [])).toThrow();
  const ambiguous = [...snapshots, { ...snapshots[1], id: 4, uuid: "four" }];
  expect(() => parseTodoVerdict(duplicate, learner, ambiguous)).toThrow();
});

it("updates_take_only_new_verbatim_detail", () => {
  expect(parseTodoVerdict(update, learner, snapshots)).toMatchObject({ verdict: "update", detail });
  expect(() => parseTodoVerdict({ ...update, detail: "Check in tomorrow." }, learner, snapshots)).toThrow();
  expect(() => parseTodoVerdict({ ...update, detail: ` ${detail}` }, learner, snapshots)).toThrow();
  expect(() => parseTodoVerdict({ ...update, detail: " " }, learner, snapshots)).toThrow();
  const long = "🚀".repeat(256);
  const longProposal = { ...learner, text: `${learner.text}\n${long}!` };
  expect(parseTodoVerdict({ ...update, detail: long }, longProposal, snapshots)).toMatchObject({ detail: long });
  expect(() => parseTodoVerdict({ ...update, detail: `${long}!` }, longProposal, snapshots)).toThrow();
  const alreadyPresent = [{ ...snapshots[1], text: "Check the manifest. Start\tafter the\nschema check." }];
  const repeated = { ...learner, text: `${alreadyPresent[0].text} ${detail}` };
  expect(() => parseTodoVerdict(update, repeated, alreadyPresent)).toThrow();
});

it.each([
  ["different scopes", "Review rollout instructions for Linux in PR #431", "Review rollout instructions for Windows in PR #431"],
  ["opposite directions", "Move parser from staging to production for PR #431", "Move parser from production to staging for PR #431"],
  ["word substitutions", "Document rollback directions for operators in PR #431", "Document rollback steps for operators in PR 431"],
])("adds a new todo for %s under the same numbered reference", (_name, text, candidate) => {
  const target = { ...snapshots[1], text };
  const proposal = { ...learner, text: candidate };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add", targetRejected: true });
});

it("accepts the same short task with or without the PR number sign", () => {
  const target = { ...snapshots[1], text: "Review PR #431" };
  const proposal = { ...learner, text: "Review PR 431" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "duplicate", target });
});

it("accepts an update that repeats the task without a numbered reference", () => {
  const target = { ...snapshots[1], text: "Label the spare microphones" };
  const detail = "Use removable tape.";
  const proposal = { ...learner, text: `${target.text}. ${detail}` };
  expect(parseTodoVerdict({ ...update, detail }, proposal, [target])).toMatchObject({ verdict: "update", target, detail });
});

it("does not use a shared reference alone to match different work", () => {
  const target = { ...snapshots[1], text: "Document rollback instructions for PR #431" };
  const proposal = { ...learner, text: "Remove rollback instructions for PR #431" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("keeps different work separate under the same numbered reference and action verb", () => {
  const target = { ...snapshots[1], text: "Update the guide for the default parser options in PR #431" };
  const proposal = { ...learner, text: "Update the CLI for the default parser options in PR #431" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("keeps identical work separate for different numbered references", () => {
  const target = { ...snapshots[1], text: "Document rollback instructions for PR #431" };
  const proposal = { ...learner, text: "Document rollback instructions for PR #432" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("rejects a weak wording match even with the same lead and numbered reference", () => {
  const target = { ...snapshots[1], text: "Update parser guide index, diagrams, examples and glossary for PR #431" };
  const proposal = { ...learner, text: "Update parser CLI flags, changelog and release notes for PR #431" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("does not count a repeated opening word as two clues for a numbered match", () => {
  const target = { ...snapshots[1], text: "Check check fixture state for PR #431" };
  const proposal = { ...learner, text: "Check check fixture timing for PR #431" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("keeps a longer proposal with new work even if its opening exactly matches a short target", () => {
  const target = { ...snapshots[1], text: "Check Lab-3" };
  const proposal = { ...learner, text: "Check Lab-3 ventilation before the equipment test" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("does not drop new wording in an extension with a shared numbered reference", () => {
  const target = { ...snapshots[1], text: "Check outage records for PR #431" };
  const proposal = { ...learner, text: "Check outage records manually for PR #431" };
  expect(parseTodoVerdict(duplicate, proposal, [target])).toMatchObject({ verdict: "add" });
});

it.each([
  ["shared opening", "Fix flaky roam test", "Fix flaky herdr snapshot test", "herdr snapshot test"],
  ["different task labels", "Dev X talk T1: rehearse slides", "Dev X talk T2: write speaker notes", "T2: write speaker notes"],
  ["same label and room", "Workshop AV: test the projector in Room A", "Workshop AV: test the mixer in Room A", "test the mixer in Room A"],
  ["detail inside the task", "Check the manifest", "Check the staging manifest", "staging"],
])("requires the update to restate the whole target (%s)", (_name, text, candidate, detail) => {
  const target = { ...snapshots[1], text };
  const proposal = { ...learner, text: candidate };
  expect(parseTodoVerdict({ ...update, detail }, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("does not use the proposed update detail as evidence of a match", () => {
  const target = { ...snapshots[1], text: "Label the spare microphones" };
  const detail = "Label the spare microphones. Use tape.";
  const proposal = { ...learner, text: `${detail} Repair the audio mixer.` };
  expect(parseTodoVerdict({ ...update, detail }, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("does not drop an unrelated update even when an append would be too long", () => {
  const target = { ...snapshots[1], text: `Archive the workshop notes ${"x".repeat(1_970)}` };
  const detail = "Book room 12 for the afternoon session.";
  const proposal = { ...learner, text: `Schedule the next workshop. ${detail}` };
  expect(parseTodoVerdict({ ...update, detail }, proposal, [target])).toMatchObject({ verdict: "add" });
});

it("not_actionable_is_learner_only", () => {
  const reply = { verdict: "not_actionable", reason: "work already under way" };
  expect(parseTodoVerdict(reply, learner, [])).toEqual(reply);
  expect(() => parseTodoVerdict(reply, { ...learner, source: "tool" }, [])).toThrow();
});
