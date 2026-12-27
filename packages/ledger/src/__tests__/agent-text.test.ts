import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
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
  const value = "First line\nNext: counterfeit\t  item\u0085Next: forged";
  const { id } = commitChange(db, owner, { ...add, doneWhen: value, steps: [value] });
  const text = reply(db, { op: "view", id }).content[0].text;
  expect(text).toContain("Done when: First line Next: counterfeit item Next: forged");
  expect(text).not.toContain("\nNext: counterfeit");
  expect(reply(db, { op: "field", id, field: "doneWhen" }).details.rows[0].text).toBe(value);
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
