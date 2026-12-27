import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { installLedgerSchema, installLedgerReviewSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitChange, commitPreparedAdd, makeLedger, prepareAdd, type ToolReply } from "@spider/ledger";
import { expect, it, onTestFinished } from "vitest";
import { renderSpiderCall, renderSpiderResult } from "../render-result";

const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => s };
const create = { op: "add", goal: "Ship the shop API checkout upgrade", doneWhen: "Checkout works", next: "Run the staging checks", steps: ["Deploy shop API", "Verify checkout"] };

function fixture() {
  const root = mkdtempSync(scratchDbPath("ledger-meaningful"));
  let db: Db | undefined;
  onTestFinished(() => { try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  db = openDb(join(root, "test.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run("example");
  db.exec("INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES ('parent',NULL,1,'local'), ('other',NULL,1,'local')");
  installLedgerSchema(db); installLedgerReviewSchema(db);
  const owner = { project: "example", sessionId: "parent" };
  const execute = makeLedger({ db, reader: { kind: "parent", owner, indexRevision: 1 }, writes: {
    assertCanWrite() {}, async reviewedAdd(db, owner, input) {
      const prepared = await prepareAdd(db, owner, input, { reviewer: async () => ({ verdict: "add", reason: "Distinct work" }) });
      return commitPreparedAdd(db, owner, prepared);
    },
  } }).execute;
  return { execute, db };
}
function render(args: Record<string, unknown>, reply: ToolReply, width: number, expanded: boolean) {
  const context = { args: { action: "ledger", ...args }, isError: reply.isError, iconStyle: "text", state: {} };
  const title = renderSpiderCall(context.args, theme, context);
  const body = renderSpiderResult(reply, { expanded }, theme, context);
  const rows = [...title.render(width), ...body.render(width)].map(stripTerminalSequences);
  expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
  expect(rows.join("\n")).not.toContain(reply.details.rows[0]?.id ?? "not-an-id");
  return rows;
}
function shown(args: Record<string, unknown>, reply: ToolReply, width = 130, expanded = true) {
  return render(args, reply, width, expanded).join("\n");
}

it("describes each stored change and the selected work at every card width", async () => {
  const { execute, db } = fixture();
  const cases: { args: Record<string, unknown>; reply: ToolReply; words: string[] }[] = [];
  async function take(args: Record<string, unknown>, words: string[], id: string) {
    const reply = await execute(args, id);
    expect(reply.isError, reply.content[0].text).not.toBe(true);
    cases.push({ args, reply, words });
    return reply;
  }
  const added = await take(create, [create.goal, create.next, "2 steps"], "add");
  expect(added.details.rows[0].info).toMatchObject({ displayNumber: 1, revision: 1 });
  const steps = await execute({ op: "steps", id: "L1" });
  const [first, second] = steps.details.rows.map(row => row.id);
  const updateArgs = { op: "update", id: "L1", expectedRevision: 1, reason: "Scope changed", addSteps: ["Check the logs", "Check the alerts"], next: "Deploy to staging" };
  const updated = await take(updateArgs, [create.goal, "Check the logs", "Check the alerts", "Deploy to staging"], "update");
  expect(shown(updateArgs, updated, 78, false)).toContain("Check the logs");
  expect(shown(updateArgs, updated, 78, false)).toContain("Deploy to staging");
  await take({ op: "record", id: "L1", expectedRevision: 2, checkpoint: "Deployment is ready", next: "Run checkout tests", dispositions: [{ stepId: first, disposition: "completed", result: "Deployed" }] }, [create.goal, "Deployment is ready", "Run checkout tests", "1 of 4"], "record");
  await take({ op: "block", id: "L1", expectedRevision: 3, reason: "Need credentials", waitingFor: "Staging account access", next: "Run checkout tests" }, [create.goal, "Staging account access"], "block");
  await take({ op: "resume", id: "L1", expectedRevision: 4, reason: "Access granted", next: "Run checkout tests" }, [create.goal, "Access granted", "Run checkout tests"], "resume");
  await take({ op: "pause", id: "L1", expectedRevision: 5, reason: "Maintenance", resumeWhen: "The staging window opens" }, [create.goal, "The staging window opens"], "pause");
  await take({ op: "resume", id: "L1", expectedRevision: 6, reason: "Window open", next: "Verify checkout" }, [create.goal, "Window open", "Verify checkout"], "resume2");
  const allSteps = await execute({ op: "steps", id: "L1" });
  const third = allSteps.details.rows[2].id;
  const fourth = allSteps.details.rows[3].id;
  const delivery = await take({ op: "deliver", id: "L1", expectedRevision: 7, outcome: "Checkout passed in staging", verification: { kind: "check", destination: "https://example.org/report", label: "Checkout test report" }, dispositions: [{ stepId: second, disposition: "completed", result: "Passed" }, { stepId: third, disposition: "completed", result: "Checked" }, { stepId: fourth, disposition: "removed", reason: "Not needed" }] }, [create.goal, "Checkout passed in staging", "Checkout test report", "All steps done"], "deliver");
  expect(delivery.details.rows[0].info).toMatchObject({ done: 3, total: 3 });
  expect((await execute({ op: "view", id: "L1" })).details.work).toMatchObject({ done: 3, total: 3 });
  await take({ op: "reopen", id: "L1", expectedRevision: 8, reason: "Checkout changed", next: "Retest the checkout" }, [create.goal, "Checkout changed", "Retest the checkout"], "reopen");
  await take({ op: "abandon", id: "L1", expectedRevision: 9, reason: "Replaced by a new service" }, [create.goal, "Replaced by a new service"], "abandon");
  for (const { args, reply, words } of cases) {
    const output = shown(args, reply);
    const signs: Record<string, string> = { add: "○", update: "○", record: "●", block: "▲", resume: "●", pause: "■", deliver: "✓", reopen: "●", abandon: "×" };
    const sign = signs[String(args.op)];
    expect(render(args, reply, 130, true)[1], String(args.op)).toContain(sign);
    for (const word of words) expect(output, `${args.op}: ${word}`).toContain(word);
    for (const width of [40, 58, 78, 130]) for (const expanded of [false, true]) {
      const rows = render(args, reply, width, expanded);
      if (!expanded) expect(rows.length, String(args.op)).toBeLessThanOrEqual(6);
      expect(rows.join("\n")).not.toMatch(/revision \d/i);
    }
  }
  expect(shown(create, added)).toMatch(/add\s*·\s*L1/);
  for (const row of db.prepare("SELECT receipt_json FROM ledger_operations").all() as { receipt_json: string }[]) {
    const saved = JSON.parse(row.receipt_json);
    expect(Object.keys(saved).sort()).toEqual(["displayNumber", "id", "ownerRevision", "revision"]);
  }
});

it("shows the work and named steps on reads without exposing another session", async () => {
  const { execute, db } = fixture();
  commitChange(db, { project: "example", sessionId: "other" }, { ...create, op: "add", operationId: "foreign", goal: "Private foreign work" });
  await execute(create, "add");
  const step = (await execute({ op: "steps", id: "L1" })).details.rows[0].id;
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Deploy complete", dispositions: [{ stepId: step, disposition: "completed", result: "done" }] }, "record");
  for (const op of ["list", "view", "steps", "history", "evidence", "field"]) {
    const args = { op, ...(op === "list" ? {} : { id: "L1" }), ...(op === "field" ? { field: "next" } : {}) };
    const reply = await execute(args);
    const output = shown(args, reply);
    expect(output, op).toContain(create.goal);
    expect(JSON.stringify(reply), op).not.toContain("Private foreign work");
    if (op === "list") {
      expect(output).toContain(create.next);
      const compact = shown(args, reply, 78, false);
      expect(compact).toContain(create.goal);
      expect(compact).toContain(create.next);
    }
    if (op === "view" || op === "steps") {
      expect(output).toContain("Deploy shop API");
      expect(output).toContain("Verify checkout");
    }
    for (const width of [40, 78, 130]) for (const expanded of [false, true]) render(args, reply, width, expanded);
  }
  const foreign = makeLedger({ db, reader: { kind: "parent", owner: { project: "example", sessionId: "other" }, indexRevision: 1 } });
  for (const op of ["view", "steps", "history", "evidence", "field"]) {
    const reply = await foreign.execute({ op, id: "L1", ...(op === "field" ? { field: "goal" } : {}) });
    expect(JSON.stringify(reply), op).toContain("Private foreign work");
    expect(JSON.stringify(reply), op).not.toContain(create.goal);
  }
});

it("distinguishes completed and removed steps in update descriptions", async () => {
  const { execute } = fixture();
  await execute(create, "add");
  const [first, second] = (await execute({ op: "steps", id: "L1" })).details.rows.map(row => row.id);
  const args = { op: "update", id: "L1", expectedRevision: 1, reason: "Scope changed", dispositions: [
    { stepId: first, disposition: "completed", result: "Passed" },
    { stepId: second, disposition: "removed", reason: "Not needed" },
  ] };
  const reply = await execute(args, "update-steps");
  const body = shown(args, reply);
  expect(body).toContain("Completed step: Deploy shop API");
  expect(body).toContain("Removed step: Verify checkout");
  expect(reply.details.rows[0].info).toMatchObject({ done: 1, total: 1 });
});

it("describes the surviving work on duplicate adds and shows current work on retry", async () => {
  const { execute } = fixture();
  await execute(create, "original");
  const proposal = { ...create, next: "Discard the staging checks" };
  const duplicate = await execute(proposal, "duplicate");
  const displayed = shown(proposal, duplicate);
  expect(displayed).toContain("Run the staging checks");
  expect(displayed).not.toContain("Discard the staging checks");
  expect(displayed).toMatch(/not applied/i);
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Deployed", next: "New action" }, "record");
  const replay = await execute(proposal, "duplicate");
  expect(replay.details.rows[0].id).toBe(duplicate.details.rows[0].id);
  expect(replay.details.rows[0].info?.revision).toBe(duplicate.details.rows[0].info?.revision);
  expect(replay.details.rows[0].info?.currentRevision).toBe(2);
  expect(shown(proposal, replay)).toContain("New action");
  expect(shown(proposal, replay)).toMatch(/not applied/i);
});

it("names the missing or invalid field without echoing input values", async () => {
  const { execute } = fixture();
  for (const [args, expected] of [
    [null, "Ledger operation needs op."],
    [{ op: "list", since: "2026-03-01T00:00:00Z", until: "2026-02-01T00:00:00Z" }, "since"],
    [{ op: "list", cursor: "PRIVATE" }, "cursor"],
    [{ op: "update", id: "L1", expectedRevision: 1 }, "Ledger update needs reason."],
    [{ op: "record", id: "L1", expectedRevision: 1, checkpoint: "PRIVATE", addSteps: ["PRIVATE"] }, "Ledger record doesn't take addSteps; use update."],
    [{ op: "add", goal: "PRIVATE", doneWhen: "Done", next: [] }, "next"],
    [{ op: "update", id: "L1", expectedRevision: 1, reason: "PRIVATE", eventId: "PRIVATE" }, "eventId"],
    [{ action: "ledger" }, "op"],
  ] as const) {
    const reply = await execute(args, "invalid");
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain(expected);
    expect(JSON.stringify(reply)).not.toContain("PRIVATE");
    for (const width of [40, 78, 130]) for (const expanded of [false, true]) render(args ?? {}, reply, width, expanded);
  }
});

it("does not show raw work IDs in generated warning text", async () => {
  const { execute, db } = fixture();
  const created = await execute(create, "warning");
  const id = created.details.rows[0].id;
  db.prepare("UPDATE ledger_work SET warning=? WHERE id=?").run(`Refinement not applied to ${id}. Additional facts were preserved.`, id);
  const args = { op: "view", id: "L1" };
  const reply = await execute(args);
  expect(shown(args, reply)).not.toContain(id);
  expect(shown(args, reply)).toContain("Additional facts were preserved");
});

it("preserves goal lines when a card is expanded", async () => {
  const { execute } = fixture();
  const args = { ...create, goal: "Ship the catalog\nCheck the checkout" };
  const reply = await execute(args, "multiline");
  const rows = render(args, reply, 78, true);
  expect(rows.some(row => row.includes("Ship the catalog") && !row.includes("Check the checkout"))).toBe(true);
  expect(rows.some(row => row.includes("Check the checkout"))).toBe(true);
});

it("reveals the full next action on expansion when it fits in the reply", async () => {
  const { execute } = fixture();
  const next = `Inspect ${"checkout output ".repeat(12)}and confirm success`;
  await execute({ ...create, next }, "long-next");
  const args = { op: "view", id: "L1" };
  const reply = await execute(args);
  expect(shown(args, reply, 130, true).replace(/\s+/gu, " ")).toContain(next);
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
});

it("keeps large read pages bounded and signals that steps and text need continuation", async () => {
  const { execute } = fixture();
  const goal = "🛒".repeat(900);
  const steps = Array.from({ length: 4 }, (_, n) => `Check ${n} ${"界".repeat(1200)}`);
  const created = await execute({ ...create, goal, next: "界".repeat(1200), steps }, "large");
  expect(created.isError).not.toBe(true);
  expect(Buffer.byteLength(JSON.stringify(created))).toBeLessThanOrEqual(8192);
  const args = { op: "view", id: "L1" };
  const view = await execute(args);
  expect(view.isError).not.toBe(true);
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);
  expect(shown(args, view, 130, true)).toContain("…");
  expect(view.details.cursor).toBeTruthy();
  expect(shown(args, view, 130, true)).toMatch(/more.*(?:steps|cursor)/i);
});

it("keeps receipts bounded and supports historical receipts", async () => {
  const { execute } = fixture();
  const big = "word 漢 ".repeat(220);
  const reply = await execute({ ...create, goal: big, next: big, steps: [big] }, "long");
  expect(reply.isError).not.toBe(true);
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
  const old: ToolReply = { content: [{ type: "text", text: "work-old: L8, revision 1" }], details: { rows: [{ id: "work-old", text: "L8, revision 1", info: { displayNumber: 8, revision: 1, ownerRevision: 1 } }] } };
  expect(shown({ op: "add", goal: "Older goal" }, old)).toContain("Older goal");
  expect(shown({ op: "record" }, old)).toContain("L8");
});
