import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { fitReply } from "../pages";
import { readPage, type ReadRequest } from "../query";
import { commitChange, readWork } from "../store";
import type { Add, Owner } from "../types";

const owner: Owner = { project: "example", sessionId: "parent" };
const reader = { kind: "parent", owner, indexRevision: 1 } as const;
const add: Add = { op: "add", operationId: "add", goal: "Open the shop", doneWhen: "Shelves are ready", next: "Check stock" };

function fixture(): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "agent-text-"));
  let db: Db | undefined;
  onTestFinished(() => { try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  db = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec("INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES ('parent',NULL,1,'local')");
  installLedgerSchema(db);
  return db;
}

function reply(db: Db, request: ReadRequest) {
  const result = fitReply(readPage(db, reader, request));
  expect(result.isError, result.content[0].text).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
  return result;
}

it("shows a full ordinary view including all seven full step IDs within the reply budget", () => {
  const db = fixture();
  const goal = "g".repeat(100), doneWhen = "d".repeat(200), next = "n".repeat(200);
  const checkpoint = "c".repeat(400), steps = Array.from({ length: 7 }, (_, i) => `${i}${"s".repeat(99)}`);
  const { id } = commitChange(db, owner, { ...add, goal, doneWhen, next, steps });
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint });
  const ids = readWork(db, owner, id).steps.map(step => step.id);
  const text = reply(db, { op: "view", id }).content[0].text;
  expect(text).toContain(`${id}: L1, revision 2: ${goal}`);
  expect(text).toContain("State: ongoing");
  expect(text).toContain(`Done when: ${doneWhen}`);
  expect(text).toContain(`Next: ${next}`);
  expect(text).toContain(`Checkpoint: ${checkpoint}`);
  expect(text).toMatch(/Steps: 0\/7/);
  for (const [i, stepId] of ids.entries()) expect(text).toContain(`${stepId}: ${steps[i]}`);
  expect(text).not.toMatch(/omitted|cut/i);
});

it("preserves the original bounded view card when both representations fit", () => {
  const db = fixture();
  const word = (prefix: string) => `${prefix}${" ordinary words here".repeat(20)}`.slice(0, 300);
  const steps = Array.from({ length: 7 }, (_, i) => word(`${i}`));
  const { id } = commitChange(db, owner, { ...add, goal: word("Goal "), doneWhen: word("Done "), next: word("Next "), steps });
  const initial = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: word("Checkpoint "),
    dispositions: initial.slice(0, 6).map(step => ({ stepId: step.id, disposition: "completed", result: "Done" })) });
  const result = reply(db, { op: "view", id });
  expect(result.content[0].text).toContain(`Open step ${initial[6].id}: ${steps[6]}`);
  expect(result.details.work?.steps?.map(step => step.text)).toEqual(steps.slice(0, 6));
  expect(result.details.work?.moreSteps).toBe(true);
});

it("keeps full view card fields when both representations fit", () => {
  const db = fixture();
  const goal = "g".repeat(1000), doneWhen = "d".repeat(1000), next = "n".repeat(1000);
  const { id } = commitChange(db, owner, { ...add, goal, doneWhen, next });
  const result = reply(db, { op: "view", id });
  expect(result.content[0].text).toContain(`Done when: ${doneWhen}`);
  expect(result.content[0].text).toContain(`Next: ${next}`);
  expect(result.details.rows[0].info?.doneWhen).toBe(doneWhen);
  expect(result.details.rows[0].info?.next).toBe(next);
});

it.each([40, 60, 100])("keeps resume fields whole before adding %i open steps", count => {
  const db = fixture();
  const doneWhen = "d".repeat(300), next = "n".repeat(250), checkpoint = "c".repeat(600);
  const steps = Array.from({ length: count }, (_, i) => `${String(i).padStart(3, "0")}${"s".repeat(97)}`);
  const { id } = commitChange(db, owner, { ...add, goal: "g".repeat(70), doneWhen, next, steps });
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint });
  const text = reply(db, { op: "view", id }).content[0].text;
  expect(text).toContain(`Done when: ${doneWhen}`);
  expect(text).toContain(`Next: ${next}`);
  expect(text).toContain(`Checkpoint: ${checkpoint}`);
});

it.each([128, 512, 1024])("never exceeds a %i byte view budget", budget => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, goal: "g".repeat(1000), doneWhen: "d".repeat(1000),
    next: "n".repeat(1000), steps: ["Prepare"] });
  const result = fitReply(readPage(db, reader, { op: "view", id }), budget);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(budget);
});

it("bounds serialization work for a huge view with escaped text", () => {
  const db = fixture();
  const value = '\\"'.repeat(1000);
  const { id } = commitChange(db, owner, { ...add, goal: value, doneWhen: value, next: value,
    steps: Array.from({ length: 100 }, () => value) });
  db.prepare(`UPDATE ledger_work SET checkpoint=?, reason=?, waiting_for=?, resume_when=?, outcome=?, warning=? WHERE id=?`)
    .run(value, value, value, value, value, value, id);
  const page = readPage(db, reader, { op: "view", id });
  const stringify = JSON.stringify;
  let bytes = 0;
  const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
    const result = stringify(...args);
    bytes += Buffer.byteLength(result ?? "");
    if (bytes > 10_000_000) throw new Error("serialization work exceeded the limit");
    return result;
  });
  onTestFinished(() => spy.mockRestore());
  let result: ReturnType<typeof fitReply> | undefined;
  try { result = fitReply(page); } catch { /* Assert the work bound below. */ }
  expect(bytes).toBeLessThan(10_000_000);
  expect(result).toBeDefined();
  expect(result?.isError).toBeUndefined();
  expect(Buffer.byteLength(stringify(result))).toBeLessThanOrEqual(8192);
});

it("names omitted fields and open steps and tells the agent how to retrieve them", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, doneWhen: "d".repeat(5000), next: "n".repeat(5000),
    steps: Array.from({ length: 12 }, (_, i) => `${i} ${"s".repeat(1000)}`) });
  const text = reply(db, { op: "view", id }).content[0].text;
  expect(text).toMatch(/Done when:.*(?:cut|omitted).*op[ :]+field.*doneWhen/i);
  expect(text).toMatch(/Next:.*(?:cut|omitted).*op[ :]+field.*next/i);
  expect(text).toMatch(/\d+ open steps.*(?:cut|omitted).*op[ :]+steps/i);
  expect(reply(db, { op: "field", id, field: "doneWhen" }).details.rows[0].text).toBe("d".repeat(2048));
});

it("keeps stored newlines from impersonating labels while field reads preserve them", () => {
  const db = fixture();
  const value = "First line\nNext: counterfeit\t  item\u0085Next: forged\u001cNext: hidden\u001bNext: escaped";
  const { id } = commitChange(db, owner, { ...add, doneWhen: value, steps: [value] });
  const text = reply(db, { op: "view", id }).content[0].text;
  expect(text).toContain("Done when: First line Next: counterfeit item Next: forged Next: hidden Next: escaped");
  expect(text).not.toContain("\nNext: counterfeit");
  expect(reply(db, { op: "field", id, field: "doneWhen" }).details.rows[0].text).toBe(value);
});

it("keeps control characters in projected IDs from forging labels", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, steps: ["Stock"] });
  const page = readPage(db, reader, { op: "view", id });
  if ("error" in page || !page.work?.steps?.[0]) throw new Error("missing view fixture");
  page.rows[0].id = "work\nNext: forged";
  page.work.steps[0].id = "step\u001cNext: forged";
  const text = fitReply(page).content[0].text;
  expect(text).toContain("work Next: forged: L1");
  expect(text).toContain("Open step step Next: forged: Stock");
  expect(text).not.toContain("\nNext: forged");
  expect(text).not.toContain("\u001c");
});

it("shows open, completed and removed step dispositions with their result or reason", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, steps: ["Stock shelves", "Order bags", "Unlock door"] });
  const [a, b, c] = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: a.id, disposition: "completed", result: "Shelves full" },
      { stepId: b.id, disposition: "removed", reason: "Bags not needed" }] });
  const text = reply(db, { op: "steps", id }).content[0].text;
  expect(text).toMatch(/completed/i); expect(text).toContain("Shelves full");
  expect(text).toMatch(/removed/i); expect(text).toContain("Bags not needed");
  expect(text).toMatch(/open/i); expect(text).toContain(c.id);
  const view = reply(db, { op: "view", id }).content[0].text;
  expect(view).toMatch(/Steps: 1\/2/);
  expect(view).toContain(c.id); expect(view).not.toContain(a.id); expect(view).not.toContain(b.id);
});

it("keeps a previously whole work heading on a steps card", () => {
  const db = fixture();
  const goal = "g".repeat(2660);
  const { id } = commitChange(db, owner, { ...add, goal, steps: ["Stock"] });
  const result = reply(db, { op: "steps", id });
  expect(result.details.work?.goal).toBe(goal);
});

it("counts removed steps separately from completed steps in a view", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, steps: ["Stock", "Bags", "Sign"] });
  const [a, b, c] = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: a.id, disposition: "completed", result: "Done" },
      { stepId: b.id, disposition: "removed", reason: "Not needed" },
      { stepId: c.id, disposition: "removed", reason: "Not needed" }] });
  expect(reply(db, { op: "view", id }).content[0].text).toContain("Steps: 1/1 completed, 2 removed");
});

it.each(["steps", "history"] as const)("marks cut %s values and gives one field-read instruction per reply", op => {
  const db = fixture();
  const result = `Result ${"r".repeat(110)} FAILED`, reason = `Reason ${"x".repeat(110)} NOT READY`;
  const { id } = commitChange(db, owner, { ...add, steps: ["Stock", "Bags"] });
  const [a, b] = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: a.id, disposition: "completed", result }, { stepId: b.id, disposition: "removed", reason }] });
  commitChange(db, owner, { op: "block", id, operationId: "block", expectedRevision: 2, reason, waitingFor: "Supplier", next: "Call" });
  commitChange(db, owner, { op: "resume", id, operationId: "resume", expectedRevision: 3, reason: "Stock arrived", next: "Open" });
  commitChange(db, owner, { op: "deliver", id, operationId: "deliver", expectedRevision: 4, outcome: result,
    verification: { kind: "check", destination: "shop.example", label: "Opening check" } });
  const resultPage = reply(db, { op, id });
  const text = resultPage.content[0].text;
  expect(resultPage.details.rows.every(row => !Object.hasOwn(row.info ?? {}, "cutValues"))).toBe(true);
  expect(text).toContain(`Result: ${result.slice(0, 96)}…`);
  expect(text).toContain(`Reason: ${reason.slice(0, 96)}…`);
  expect(text.match(/use op field/g)).toHaveLength(1);
  expect(text).toContain(op === "steps" ? "stepId" : "eventId");
  expect(text).toContain("result"); expect(text).toContain("reason");
  expect(reply(db, { op: "field", id, stepId: a.id, field: "result" }).details.rows[0].text).toBe(result);
  expect(reply(db, { op: "field", id, stepId: b.id, field: "reason" }).details.rows[0].text).toBe(reason);
  const events = reply(db, { op: "history", id }).details.rows;
  const delivered = events.find(row => row.info?.phase === "deliver")!;
  const blocked = events.find(row => row.info?.phase === "block")!;
  expect(reply(db, { op: "field", id, eventId: delivered.id, field: "result" }).details.rows[0].text).toBe(result);
  expect(reply(db, { op: "field", id, eventId: blocked.id, field: "reason" }).details.rows[0].text).toBe(reason);
});

it("marks cut evidence metadata and points to a long destination by reference ID", () => {
  const db = fixture();
  const kind = `kind-${"k".repeat(60)}`, state = `state-${"s".repeat(60)}`;
  const destination = `https://shop.example/${"d".repeat(170)}`;
  const { id } = commitChange(db, owner, { ...add, references: [{ kind, state, destination, label: "Till check" }] });
  const evidence = reply(db, { op: "evidence", id });
  const referenceId = evidence.details.rows[0].id;
  expect(evidence.details.rows[0].info).not.toHaveProperty("destinationCut");
  const text = evidence.content[0].text;
  expect(text).toContain("Role: evidence");
  expect(text).toContain(`Kind: ${kind.slice(0, 48)}…`);
  expect(text).toContain(`State: ${state.slice(0, 48)}…`);
  expect(text).toContain(`Destination: [cut; use op field referenceId ${referenceId} field destination]`);
  expect(reply(db, { op: "field", id, referenceId, field: "destination" }).details.rows[0].text).toBe(destination);
  expect(reply(db, { op: "field", id, referenceId, field: "kind" }).details.rows[0].text).toBe(kind);
  expect(reply(db, { op: "field", id, referenceId, field: "state" }).details.rows[0].text).toBe(state);
});

it("pages evidence before dropping the card heading or shortening links", () => {
  const db = fixture();
  const word = (prefix: string) => `${prefix}${"word ".repeat(60)}`.slice(0, 300);
  const goal = word("T"), destination = `https://shop.example/1/${"p".repeat(100)}`;
  const references = Array.from({ length: 7 }, (_, i) => ({ kind: "check", state: "passed", destination, label: word(`${i} `) }));
  const { id } = commitChange(db, owner, { ...add, goal, doneWhen: word("D"), next: word("N"), references,
    steps: Array.from({ length: 7 }, (_, i) => word(`${i} `)) });
  const steps = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: word("C"),
    dispositions: steps.slice(0, 6).map(step => ({ stepId: step.id, disposition: "completed", result: word("r") })) });
  const first = reply(db, { op: "evidence", id, limit: 20 });
  expect(first.details.work?.goal).toBe(goal);
  expect(first.details.rows.length).toBeGreaterThan(0);
  expect(first.details.rows.length).toBeLessThan(7);
  expect(first.details.cursor).toBeDefined();
  for (const row of first.details.rows) expect(row.info?.destination).toBe(destination);
  const second = reply(db, { op: "evidence", id, limit: 20, cursor: first.details.cursor });
  expect(second.details.work?.goal).toBe(goal);
  expect(first.details.rows.length + second.details.rows.length).toBe(7);
  for (const row of second.details.rows) expect(row.info?.destination).toBe(destination);
});

it("does not mark metadata that is exactly at the display limit as cut", () => {
  const db = fixture();
  const result = "r".repeat(96), kind = "k".repeat(48), state = "s".repeat(48), destination = "d".repeat(160);
  const { id } = commitChange(db, owner, { ...add, steps: ["Stock"], references: [{ kind, state, destination, label: "Till check" }] });
  const [step] = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: step.id, disposition: "completed", result }] });
  const stepText = reply(db, { op: "steps", id }).content[0].text;
  expect(stepText.split("\n")).toContain(`Result: ${result}`);
  expect(stepText).not.toContain("use op field");
  const evidenceText = reply(db, { op: "evidence", id }).content[0].text;
  expect(evidenceText).toContain(`Kind: ${kind}\n`);
  expect(evidenceText).toContain(`State: ${state}\n`);
  expect(evidenceText).toContain(`Destination: ${destination}`);
  expect(evidenceText).not.toContain("[cut;");
});

it("adds the state and the bounded next action to each list row", () => {
  const db = fixture();
  const next = "q".repeat(110);
  const { id } = commitChange(db, owner, { ...add, next });
  const text = reply(db, { op: "list" }).content[0].text;
  expect(text).toContain(id); expect(text).toContain("State: next");
  expect(text).toContain(`Next: ${"q".repeat(96)}…`);
  expect(text).not.toContain("q".repeat(97));
});

it("includes the reason and waiting condition for blocked work", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  commitChange(db, owner, { op: "record", id, expectedRevision: 1, operationId: "start", checkpoint: "Started" });
  commitChange(db, owner, { op: "block", id, expectedRevision: 2, operationId: "block", reason: "No stock", waitingFor: "Supplier", next: "Call supplier" });
  const text = reply(db, { op: "view", id }).content[0].text;
  for (const line of ["State: blocked", "Reason: No stock", "Waiting for: Supplier", "Next: Call supplier"]) expect(text).toContain(line);
});

it("includes the resume condition for paused work", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  commitChange(db, owner, { op: "pause", id, expectedRevision: 1, operationId: "pause", reason: "Closed", resumeWhen: "Monday" });
  const text = reply(db, { op: "view", id }).content[0].text;
  for (const line of ["State: paused", "Reason: Closed", "Resume when: Monday"]) expect(text).toContain(line);
});

it("includes the outcome of delivered work", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  commitChange(db, owner, { op: "record", id, expectedRevision: 1, operationId: "start", checkpoint: "Started" });
  commitChange(db, owner, { op: "deliver", id, expectedRevision: 2, operationId: "deliver", outcome: "Shop open",
    verification: { kind: "check", destination: "shop.example", label: "Opening check" } });
  const text = reply(db, { op: "view", id }).content[0].text;
  expect(text).toContain("State: delivered"); expect(text).toContain("Outcome: Shop open");
  const list = reply(db, { op: "list", state: "delivered" }).content[0].text;
  expect(list).toContain("State: delivered"); expect(list).toContain("Next: (none)");
});

it("shows evidence and history metadata in the text", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, references: [{ kind: "check", state: "passed", destination: "shop.example", label: "Till check" }] });
  commitChange(db, owner, { op: "record", id, expectedRevision: 1, operationId: "start", checkpoint: "Started" });
  const evidence = reply(db, { op: "evidence", id }).content[0].text;
  expect(evidence).toContain("check"); expect(evidence).toContain("passed"); expect(evidence).toContain("shop.example");
  const history = reply(db, { op: "history", id }).content[0].text;
  expect(history).toMatch(/\d{4}-\d\d-\d\dT/); expect(history).toContain("record"); expect(history).toContain("ongoing");
});

it("collapses forged labels in list goals and step results", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, goal: "Shop\nState: delivered", steps: ["Stock"] });
  const [step] = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: step.id, disposition: "completed", result: "Full\nDisposition: open" }] });
  const list = reply(db, { op: "list" }).content[0].text;
  expect(list).toContain("Shop State: delivered");
  expect(list).not.toContain("\nState: delivered");
  const steps = reply(db, { op: "steps", id }).content[0].text;
  expect(steps).toContain("Result: Full Disposition: open");
  expect(steps).not.toContain("\nDisposition: open");
});

it("reports the exact number of open steps omitted beyond the view projection", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, steps: Array.from({ length: 105 }, (_, i) => `Step ${i}`) });
  const [a, b] = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "record", id, operationId: "record", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: a.id, disposition: "completed", result: "Done" },
      { stepId: b.id, disposition: "removed", reason: "Not needed" }] });
  const text = reply(db, { op: "view", id }).content[0].text;
  const shown = text.split("\n").filter(line => line.startsWith("Open step ")).length;
  expect(text).toContain("Steps: 1/104 completed");
  expect(text).toContain(`${103 - shown} open steps omitted; use op steps.`);
  expect(shown).toBeGreaterThan(0);
});

it("resumes a long list row then advances to the next without repeating labels", () => {
  const db = fixture();
  const first = commitChange(db, owner, { ...add, goal: "First", operationId: "first" });
  const second = commitChange(db, owner, { ...add, goal: "🌙".repeat(3000), operationId: "second" });
  db.prepare("UPDATE ledger_work SET updated_at=? WHERE id=?").run("2026-01-02T00:00:00.000Z", second.id);
  db.prepare("UPDATE ledger_work SET updated_at=? WHERE id=?").run("2026-01-01T00:00:00.000Z", first.id);
  let cursor: string | undefined, reconstructed = "", sawFirst = 0, pages = 0;
  do {
    const result = reply(db, { op: "list", cursor });
    const text = result.content[0].text;
    for (const row of result.details.rows) {
      if (row.id === second.id) reconstructed += row.text;
      if (row.id === first.id) sawFirst++;
    }
    if (pages === 0) expect(text).toContain("State: next");
    if (pages > 0 && result.details.rows[0].id === second.id && result.details.rows.length === 1) {
      expect(text).not.toContain("\nState: next");
    }
    cursor = result.details.cursor;
    expect(++pages).toBeLessThan(12);
  } while (cursor);
  expect(reconstructed).toBe("🌙".repeat(3000));
  expect(sawFirst).toBe(1);
});

it("pages a long goal without losing text or repeating labels on a continuation", () => {
  const db = fixture();
  const goal = "a".repeat(5000);
  const { id } = commitChange(db, owner, { ...add, goal });
  let cursor: string | undefined, reconstructed = "", pages = 0;
  do {
    const result = reply(db, { op: "view", id, cursor });
    const text = result.content[0].text;
    if (pages === 0) {
      expect(text).toContain("State: next");
      expect(text).toMatch(/Goal.*(?:cut|continued).*op[ :]+field.*goal/i);
    } else expect(text).not.toMatch(/\n(?:State|Done when|Next|Checkpoint|Steps|Goal):/);
    expect(result.details.rows).toHaveLength(1);
    reconstructed += result.details.rows[0].text;
    cursor = result.details.cursor;
    expect(++pages).toBeLessThan(10);
  } while (cursor);
  expect(pages).toBeGreaterThan(1);
  expect(reconstructed).toBe(goal);
});
