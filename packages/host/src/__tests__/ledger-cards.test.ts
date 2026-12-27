import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db, installLedgerReviewSchema } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished } from "vitest";
import {
  makeLedger,
  type LedgerWrites,
  type ToolReply,
  assertOwner,
  commitReviewedAdd,
  commitPreparedAdd,
  prepareAdd,
  type Owner,
} from "@spider/ledger";
import { renderSpiderResult } from "../render-result";
import { toToolResult } from "../result";

const owner: Owner = { project: "example", sessionId: "parent" };
const reader = { kind: "parent", owner, indexRevision: 1 } as const;
const add = { action: "ledger", op: "add", goal: "Ship widgets", doneWhen: "Verified", next: "Inspect release" } as const;
const theme = {
  fg: (_token: string, text: string) => text,
  bg: (_token: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
};

function fixture(incomplete = false) {
  const root = mkdtempSync(scratchDbPath("ledger-cards"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec("INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES ('parent',NULL,1,'local')");
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  const assertCanWrite = () => assertOwner(db, owner);
  const writes: LedgerWrites = {
    async reviewedAdd(db, grant, input) {
      return commitReviewedAdd(db, grant, input, { kind: "add" });
    },
    assertCanWrite,
  };
  return { db, writes, ...makeLedger({ db, reader: { ...reader, incomplete }, writes }) };
}

function component(op: string, reply: ToolReply, expanded = false, style = "text") {
  return renderSpiderResult(reply, { expanded }, theme, { args: { action: "ledger", op }, isError: reply.isError, iconStyle: style });
}
function lines(op: string, reply: ToolReply, width = 100, expanded = false, style = "text") {
  return component(op, reply, expanded, style).render(width).map(stripTerminalSequences);
}
function text(op: string, reply: ToolReply, width = 100, expanded = false) {
  return lines(op, reply, width, expanded).join("\n");
}

it("shows the work and next action instead of the receipt revision", async () => {
  const { execute } = fixture();
  const receipt = await execute(add, "create");
  const body = text("add", receipt);
  expect(body).toContain("Ship widgets");
  expect(body).toContain("Inspect release");
  expect(body).not.toMatch(/revision 1/i);
  expect(body).not.toContain(receipt.details.rows[0].id);
});

it("shows the stored state on add cards, including replays", async () => {
  const { execute } = fixture();
  expect(lines("add", await execute(add, "create"))[0]).toContain("○");
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Work started" }, "record");
  expect(lines("add", await execute(add, "create"))[0]).toContain("●");
  await execute({ op: "block", id: "L1", expectedRevision: 2, reason: "Blocked", waitingFor: "Approval", next: "Inspect release" }, "block");
  expect(lines("add", await execute(add, "create"))[0]).toContain("▲");
  await execute({ op: "resume", id: "L1", expectedRevision: 3, reason: "Approved", next: "Inspect release" }, "resume");
  await execute({ op: "deliver", id: "L1", expectedRevision: 4, outcome: "Release passed", verification: { kind: "check", label: "Report", destination: "https://example.org/report" } }, "deliver");
  expect(lines("add", await execute(add, "create"))[0]).toContain("✓");
});

it("shows the outcome instead of a stale checkpoint on delivered views", async () => {
  const { execute } = fixture();
  await execute(add, "create");
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Work started" }, "record");
  expect(text("view", await execute({ op: "view", id: "L1" }), 100, true)).toContain("Now  Work started");
  await execute({ op: "deliver", id: "L1", expectedRevision: 2, outcome: "Release passed", verification: { kind: "check", label: "Report", destination: "https://example.org/report" } }, "deliver");
  const view = await execute({ op: "view", id: "L1" });
  for (const expanded of [true, false]) {
    const body = text("view", view, 100, expanded);
    expect(body).toContain("Outcome  Release passed");
    expect(body).not.toContain("Now  ");
    expect(body).not.toContain("Work started");
  }
  const old: ToolReply = { content: [{ type: "text", text: "Ship widgets" }], details: { rows: [
    { id: "work", text: "Ship widgets", info: { state: "delivered", checkpoint: "Work started" } },
  ] } };
  expect(text("view", old, 100, true)).not.toContain("Now  ");
});

it("shows an exact duplicate notice from the prepared-add adapter without implying proposed changes were applied", async () => {
  const { db, writes } = fixture();
  const ports: LedgerWrites = { ...writes, async reviewedAdd(db, grant, input, signal) {
    const prepared = await prepareAdd(db, grant, input, { signal, assertCanWrite: writes.assertCanWrite, skipReason: "reviewer unavailable" });
    return commitPreparedAdd(db, grant, prepared, input);
  } };
  const { execute } = makeLedger({ db, reader, writes: ports });
  const first = await execute(add, "create");
  const duplicate = await execute({ ...add, next: "Skip release checks" }, "different-call");
  expect(duplicate.details.rows[0].id).toBe(first.details.rows[0].id);
  expect(duplicate.details.rows[0].text).toContain("Duplicate: existing work returned. Proposed changes were not applied.");
  const body = text("add", duplicate, 80);
  expect(body).toContain("Duplicate: existing work returned. Proposed changes were not applied.");
  const narrow = lines("add", duplicate, 20, true).map(line => line.replace("▲", "").trim()).join(" ").replace(/\s+/gu, " ");
  expect(narrow).toContain("Duplicate: existing work returned. Proposed changes were not applied.");
  // Without the stored goal, the card names the existing work, not the refused proposal.
  const { goal: _goal, ...info } = duplicate.details.rows[0].info ?? {};
  const unread = { ...duplicate, details: { rows: [{ ...duplicate.details.rows[0], info }] } };
  const card = renderSpiderResult(unread, { expanded: false }, theme, { args: add, iconStyle: "text" })
    .render(80).map(stripTerminalSequences).join("\n");
  expect(card).toContain("L1");
  expect(card).not.toContain(add.goal);
  expect((await execute({ op: "field", id: "L1", field: "next" })).details.rows[0].text).toBe("Inspect release");
});

it("shows actual work, state and next action, and page continuation", async () => {
  const { execute } = fixture();
  await execute(add, "one");
  await execute({ ...add, goal: "Ship manuals", next: "Check links" }, "two");
  const page = await execute({ op: "list", limit: 1 });
  expect(page.details.cursor).toBeTruthy();
  const body = text("list", page);
  const row = page.details.rows[0];
  expect(body).toContain(`L${row.info?.displayNumber}`);
  expect(body).toContain(row.text);
  expect(body).toContain("○");
  expect(body).toContain(String(row.info?.next));
  expect(body).toMatch(/more|continu/i);
  expect(body).not.toContain(page.details.cursor);
  const view = await execute({ op: "view", id: "L1" });
  const shown = text("view", view, 100, true);
  expect(shown).toContain("Ship widgets");
  expect(shown).toContain("Verified");
  expect(shown).toContain("Inspect release");
});

it("shows each part of a paged goal on its view card", async () => {
  const { execute } = fixture();
  const goal = "序".repeat(900) + "結".repeat(900);
  expect((await execute({ ...add, goal }, "create")).isError).not.toBe(true);
  const fragments: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await execute({ op: "view", id: "L1", ...(cursor ? { cursor } : {}) });
    expect(page.isError).not.toBe(true);
    const fragment = page.details.rows[0].text;
    fragments.push(fragment);
    const body = text("view", page, 100, true);
    expect(body).toContain(fragment.slice(0, 8));
    expect(body).toContain(fragment.slice(-8));
    cursor = page.details.cursor;
  } while (cursor);
  expect(fragments.length).toBeGreaterThan(1);
  expect(fragments.join("")).toBe(goal);
});

it("shows what blocked work is waiting for before expansion", async () => {
  const { execute } = fixture();
  await execute({ ...add, steps: ["First check", "Second check", "Third check"] }, "create");
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Started" }, "record");
  await execute({ op: "block", id: "L1", expectedRevision: 2, reason: "Dependency", waitingFor: "Approval", next: "Inspect release" }, "block");
  const page = await execute({ op: "view", id: "L1" });
  for (const expanded of [false, true]) {
    expect(text("view", page, 40, expanded)).toContain("Waiting for  Approval");
  }
});

it("shows completed and removed step details only when expanded", async () => {
  const { execute } = fixture();
  await execute({ ...add, steps: ["Verify build", "Check docs"] }, "create");
  const steps = (await execute({ op: "steps", id: "L1" })).details.rows;
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Checked", dispositions: [
    { stepId: steps[0].id, disposition: "completed", result: "Build \u001b[31mpassed\u001b[0m" },
    { stepId: steps[1].id, disposition: "removed", reason: "\u202eNot needed" },
  ] }, "record");
  const page = await execute({ op: "steps", id: "L1" });
  const compact = text("steps", page);
  expect(compact).not.toContain("Build passed");
  expect(compact).not.toContain("Not needed");
  const expanded = text("steps", page, 100, true);
  expect(expanded).toContain("Result  Build passed");
  expect(expanded).toContain("Reason  Not needed");
  for (const width of [8, 20, 80]) for (const open of [false, true]) {
    const output = component("steps", page, open).render(width);
    expect(output.every(line => visibleWidth(line) <= width)).toBe(true);
    expect(output.join("\n")).not.toMatch(/\x1b|\u202e/);
  }
});

it("preserves real field headings and shows an expanded history page", async () => {
  const { execute } = fixture();
  await execute({ ...add, goal: "## Release plan\nShip widgets" }, "create");
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Build verified", next: "Publish" }, "record");
  const field = await execute({ op: "field", id: "L1", field: "goal" });
  const body = text("field", field, 100, true);
  expect(body).toContain("## Release plan");
  expect(body).toContain("Ship widgets");
  const history = await execute({ op: "history", id: "L1" });
  expect(text("history", history, 100, true)).toContain("Build verified");
});

it("shows the work heading above other field values", async () => {
  const { execute } = fixture();
  await execute(add, "create");
  const field = await execute({ op: "field", id: "L1", field: "next" });
  const card = renderSpiderResult(field, { expanded: true }, theme,
    { args: { action: "ledger", op: "field", field: "next" }, isError: field.isError, iconStyle: "text" });
  const output = card.render(100).map(stripTerminalSequences);
  expect(output[0]).toContain("Ship widgets");
  expect(output.slice(1).join("\n")).toContain("Inspect release");
});

it("uses each goal-field page as the heading without repeating it", async () => {
  const { execute } = fixture();
  const goal = "序".repeat(900) + "結".repeat(900);
  expect((await execute({ ...add, goal }, "create")).isError).not.toBe(true);
  const fragments: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await execute({ op: "field", id: "L1", field: "goal", ...(cursor ? { cursor } : {}) });
    expect(page.isError).not.toBe(true);
    const fragment = page.details.rows[0].text;
    fragments.push(fragment);
    const card = renderSpiderResult(page, { expanded: true }, theme,
      { args: { action: "ledger", op: "field", field: "goal" }, isError: page.isError, iconStyle: "text" });
    const output = card.render(100).map(stripTerminalSequences);
    expect(output[0]).toContain("○");
    expect(output[0]).toContain(fragment.slice(0, 8));
    expect(output.join("\n").replace(/[^序結]/gu, "")).toBe(fragment);
    cursor = page.details.cursor;
  } while (cursor);
  expect(fragments.length).toBeGreaterThan(1);
  expect(fragments.join("")).toBe(goal);
});

it("distinguishes empty, incomplete and error results", async () => {
  const { execute, db, writes } = fixture();
  const empty = await execute({ op: "list" });
  expect(text("list", empty)).toMatch(/no (work|items|results)/i);
  const partial = await makeLedger({ db, reader: { ...reader, incomplete: true }, writes }).execute({ op: "list" });
  expect(text("list", partial)).toMatch(/incomplete/i);
  expect(text("list", partial)).toMatch(/available coverage/i);
  const error = await execute({ op: "view", id: "L9" });
  expect(error.isError).toBe(true);
  const shown = text("view", error);
  expect(shown).toMatch(/not found/i);
  expect(shown).not.toMatch(/no (work|items|results)/i);
});

it("fits narrow widths in both modes and strips untrusted terminal controls", async () => {
  const { execute } = fixture();
  await execute({ ...add, goal: "Wide 漢 text \u001b]52;c;c2VjcmV0\u0007safe", next: "Check \u001b[31moutput\u001b[0m" }, "create");
  const page = await execute({ op: "view", id: "L1" });
  for (const width of [1, 4, 8, 12, 20, 30, 80]) for (const expanded of [false, true]) for (const style of ["text", "nerd"]) {
    const output = component("view", page, expanded, style).render(width);
    expect(output.every(line => visibleWidth(line) <= width)).toBe(true);
    expect(output.join("\n")).not.toMatch(/\x1b\]|\x07|\x1b\[31m/);
  }
  expect(text("view", page, 80, true)).toContain("safe");
});

it("marks a dispatch failure when no structured Ledger page exists", () => {
  const result = { content: [{ type: "text" as const, text: "Ledger dispatch unavailable" }] };
  const body = renderSpiderResult(result, { expanded: false }, theme,
    { args: { action: "ledger", op: "list" }, isError: true, iconStyle: "text" });
  const output = body.render(80).map(stripTerminalSequences).join("\n");
  expect(output).toContain("×");
  expect(output).toContain("Ledger dispatch unavailable");
});

it("leaves Pi in charge of clicks and renders saved checklist text as inert history", () => {
  const saved = { content: [{ type: "text" as const, text: "Old checklist\n#17: Check the release" }], details: { todos: [{ seq: 17, text: "Check the release", done: false }] } };
  const body = renderSpiderResult(saved, { expanded: true }, theme, { args: { action: "todo", op: "list" } });
  expect(body.render(80).map(stripTerminalSequences).join("\n")).toContain("#17: Check the release");
  expect("handleInput" in body).toBe(false);
  // List results historically stored the JSON form of these details in content.
  const persisted = toToolResult({ details: saved.details });
  const historical = renderSpiderResult(persisted, { expanded: true }, theme, { args: { action: "todo", op: "list" } });
  const text = historical.render(80).map(stripTerminalSequences).join("\n");
  expect(text).toContain('"seq": 17');
  expect(text).toContain('"text": "Check the release"');
});

it("shows step disposition and evidence kind before expansion", async () => {
  const { execute } = fixture();
  await execute({ ...add, steps: ["Verify build"] }, "create");
  const initial = await execute({ op: "steps", id: "L1" });
  const step = initial.details.rows[0].id;
  expect(text("steps", initial)).toContain("○");
  expect(text("steps", initial, 100, true)).toContain("Verify build");
  expect(text("steps", initial, 100, true)).not.toContain(step);
  const ref = { kind: "check", label: "Build log", destination: "https://example.org/build" };
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: step, disposition: "completed", result: "Build passed" }], references: [ref] }, "record");
  expect(text("steps", await execute({ op: "steps", id: "L1" }))).toContain("✓");
  const evidence = await execute({ op: "evidence", id: "L1" });
  expect(text("evidence", evidence)).toContain("check");
  expect(text("evidence", evidence, 100, true)).toContain("https://example.org/build");
  expect(text("evidence", evidence, 100, true)).not.toContain(evidence.details.rows[0].id);
  const history = await execute({ op: "history", id: "L1" });
  expect(text("history", history)).toContain("record");
  expect(text("history", history, 100, true)).not.toContain(history.details.rows[0].id);
});

it("shows evidence that is not a web address when expanded", async () => {
  const { execute } = fixture();
  await execute(add, "create");
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Approved", references: [
    { kind: "decision", label: "Approval", destination: "D12" },
    { kind: "run-event", label: "Check", destination: "run-event:check-7" },
  ] }, "record");
  const card = text("evidence", await execute({ op: "evidence", id: "L1" }), 100, true);
  expect(card).toContain("D12");
  expect(card).toContain("run-event:check-7");
});

it("shows a multiline goal in the compact and expanded list", async () => {
  const { execute } = fixture();
  await execute({ ...add, goal: "Release plan\nShip widgets" }, "create");
  const page = await execute({ op: "list" });
  expect(text("list", page)).toContain("Release plan Ship widgets");
  expect(text("list", page, 80, true)).toContain("Ship widgets");
});

it("shows a full next action on expansion when it fits in the reply", async () => {
  const { execute } = fixture();
  const next = `Inspect ${"a".repeat(130)} finish`;
  await execute({ ...add, next }, "create");
  const view = await execute({ op: "view", id: "L1" });
  expect(text("view", view, 200, true)).toContain(next);
  expect((await execute({ op: "field", id: "L1", field: "next" })).details.rows[0].text).toBe(next);
});

it("keeps all five long-next items in a page and marks shortened next actions", async () => {
  const { execute } = fixture();
  for (let n = 1; n <= 5; n++) await execute({ ...add, goal: `Ship item ${n}`, next: `Inspect ${"output ".repeat(150)}` }, `long-${n}`);
  const page = await execute({ op: "list" });
  expect(page.details.rows).toHaveLength(5);
  const compact = text("list", page, 130);
  for (const row of page.details.rows) expect(compact).toContain(row.text);
  expect(text("list", page, 130, true)).toContain("…");
});

it("prioritizes the goal in narrow list rows", async () => {
  const { execute } = fixture();
  await execute({ ...add, goal: "Ship the catalog", next: "Inspect the checkout output" }, "create");
  const body = text("list", await execute({ op: "list" }), 40);
  expect(body).toContain("Ship the catalog");
  expect(body).not.toContain("Next:");
});

it("uses the same completion wording for one or more steps", async () => {
  const { execute } = fixture();
  await execute({ ...add, steps: ["Verify build"] }, "create");
  const step = (await execute({ op: "steps", id: "L1" })).details.rows[0].id;
  const result = await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Checked",
    dispositions: [{ stepId: step, disposition: "completed", result: "Passed" }] }, "record");
  expect(text("record", result)).toContain("All steps done");
});

it("uses the historical success sign and the saved view state", () => {
  const old: ToolReply = { content: [{ type: "text", text: "work: L8, revision 1" }], details: { rows: [
    { id: "work", text: "L8, revision 1", info: { displayNumber: 8, revision: 1 } },
  ] } };
  for (const op of ["add", "record", "block", "deliver"]) expect(lines(op, old)[0], op).toContain("✓");
  const view: ToolReply = { content: [{ type: "text", text: "Old work" }], details: { rows: [
    { id: "work", text: "Old work", info: { state: "ongoing" } },
  ] } };
  expect(lines("view", view)[0]).toContain("●");
});

it("shows progress and two steps on compact work cards", async () => {
  const { execute } = fixture();
  await execute({ ...add, steps: ["First check", "Second check", "Third check"] }, "create");
  const step = (await execute({ op: "steps", id: "L1" })).details.rows[0].id;
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Checked", dispositions: [{ stepId: step, disposition: "completed", result: "Passed" }] }, "record");
  for (const op of ["view", "steps"]) {
    const body = text(op, await execute({ op, id: "L1" }), 100);
    expect(body).toContain("1 of 3 steps done");
    expect(body).toContain("First check");
    expect(body).toContain("Second check");
  }
});

it("renders only the real page, not rows past its cursor, and leaves clicks to Pi", async () => {
  const { execute } = fixture();
  for (let n = 1; n <= 6; n++) await execute({ ...add, goal: `Deliver item ${n}` }, `create-${n}`);
  const page = await execute({ op: "list" });
  expect(page.details.rows).toHaveLength(5);
  expect(page.details.cursor).toBeTruthy();
  const card = component("list", page);
  const compact = card.render(100).map(stripTerminalSequences).join("\n");
  expect(compact).toMatch(/more/i);
  for (const row of page.details.rows) expect(compact).toContain(row.text);
  const larger = await execute({ op: "list", limit: 6 });
  expect(larger.details.rows).toHaveLength(6);
  const largerCard = text("list", larger, 100);
  for (const row of larger.details.rows) expect(largerCard).toContain(row.text);
  const output = text("list", page, 100, true);
  for (const row of page.details.rows) expect(output).toContain(row.text);
  expect(output.match(/Deliver item \d/g)).toHaveLength(5);
  expect(output).toMatch(/more|continu/i);
  expect("handleInput" in card).toBe(false);
});
