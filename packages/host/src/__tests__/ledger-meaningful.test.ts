import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { installLedgerSchema, installLedgerReviewSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitPreparedAdd, makeLedger, prepareAdd, type ToolReply } from "@spider/ledger";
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
  const { execute } = fixture();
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
  await take({ op: "update", id: "L1", expectedRevision: 1, reason: "Scope changed", addSteps: ["Check the logs"], next: "Deploy to staging" }, [create.goal, "Check the logs", "Deploy to staging"], "update");
  await take({ op: "record", id: "L1", expectedRevision: 2, checkpoint: "Deployment is ready", next: "Run checkout tests", dispositions: [{ stepId: first, disposition: "completed", result: "Deployed" }] }, [create.goal, "Deployment is ready", "Run checkout tests", "1 of 3"], "record");
  await take({ op: "block", id: "L1", expectedRevision: 3, reason: "Need credentials", waitingFor: "Staging account access", next: "Run checkout tests" }, [create.goal, "Staging account access"], "block");
  await take({ op: "resume", id: "L1", expectedRevision: 4, reason: "Access granted", next: "Run checkout tests" }, [create.goal, "Access granted", "Run checkout tests"], "resume");
  await take({ op: "pause", id: "L1", expectedRevision: 5, reason: "Maintenance", resumeWhen: "The staging window opens" }, [create.goal, "The staging window opens"], "pause");
  await take({ op: "resume", id: "L1", expectedRevision: 6, reason: "Window open", next: "Verify checkout" }, [create.goal, "Window open", "Verify checkout"], "resume2");
  const allSteps = await execute({ op: "steps", id: "L1" });
  const third = allSteps.details.rows[2].id;
  await take({ op: "deliver", id: "L1", expectedRevision: 7, outcome: "Checkout passed in staging", verification: { kind: "check", destination: "https://example.org/report", label: "Checkout test report" }, dispositions: [{ stepId: second, disposition: "completed", result: "Passed" }, { stepId: third, disposition: "completed", result: "Checked" }] }, [create.goal, "Checkout passed in staging", "Checkout test report", "3 steps done"], "deliver");
  await take({ op: "reopen", id: "L1", expectedRevision: 8, reason: "Checkout changed", next: "Retest the checkout" }, [create.goal, "Checkout changed", "Retest the checkout"], "reopen");
  await take({ op: "abandon", id: "L1", expectedRevision: 9, reason: "Replaced by a new service" }, [create.goal, "Replaced by a new service"], "abandon");
  for (const { args, reply, words } of cases) {
    const output = shown(args, reply);
    for (const word of words) expect(output, `${args.op}: ${word}`).toContain(word);
    for (const width of [40, 58, 78, 130]) for (const expanded of [false, true]) {
      const rows = render(args, reply, width, expanded);
      if (!expanded) expect(rows.length, String(args.op)).toBeLessThanOrEqual(5);
      expect(rows.join("\n")).not.toMatch(/revision \d/i);
    }
  }
  expect(shown(create, added)).toMatch(/add\s*·\s*L1/);
});

it("shows the work and named steps on reads without exposing another session", async () => {
  const { execute, db } = fixture();
  await execute(create, "add");
  const step = (await execute({ op: "steps", id: "L1" })).details.rows[0].id;
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Deploy complete", dispositions: [{ stepId: step, disposition: "completed", result: "done" }] }, "record");
  for (const op of ["list", "view", "steps", "history", "evidence", "field"]) {
    const args = { op, ...(op === "list" ? {} : { id: "L1" }), ...(op === "field" ? { field: "next" } : {}) };
    const reply = await execute(args);
    const output = shown(args, reply);
    expect(output, op).toContain(create.goal);
    if (op === "list") expect(output).toContain(create.next);
    if (op === "view" || op === "steps") {
      expect(output).toContain("Deploy shop API");
      expect(output).toContain("Verify checkout");
    }
    for (const width of [40, 78, 130]) for (const expanded of [false, true]) render(args, reply, width, expanded);
  }
  const foreign = makeLedger({ db, reader: { kind: "parent", owner: { project: "example", sessionId: "other" }, indexRevision: 1 } });
  expect(JSON.stringify(await foreign.execute({ op: "view", id: "L1" }))).not.toContain(create.goal);
});

it("describes the surviving work on duplicate adds and preserves the original receipt on retry", async () => {
  const { execute } = fixture();
  await execute(create, "original");
  const proposal = { ...create, next: "Discard the staging checks" };
  const duplicate = await execute(proposal, "duplicate");
  const displayed = shown(proposal, duplicate);
  expect(displayed).toContain("Run the staging checks");
  expect(displayed).not.toContain("Discard the staging checks");
  expect(displayed).toMatch(/not applied/i);
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Deployed", next: "New action" }, "record");
  expect(await execute(proposal, "duplicate")).toEqual(duplicate);
});

it("names the missing or invalid field without echoing input values", async () => {
  const { execute } = fixture();
  for (const [args, expected] of [
    [{ op: "update", id: "L1", expectedRevision: 1 }, "Ledger update needs reason."],
    [{ op: "record", id: "L1", expectedRevision: 1, checkpoint: "PRIVATE", addSteps: ["PRIVATE"] }, "Ledger record doesn't take addSteps; use update."],
    [{ op: "add", goal: "PRIVATE", doneWhen: "Done", next: [] }, "next"],
  ] as const) {
    const reply = await execute(args, "invalid");
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain(expected);
    expect(JSON.stringify(reply)).not.toContain("PRIVATE");
    for (const width of [40, 78, 130]) for (const expanded of [false, true]) render(args, reply, width, expanded);
  }
});

it("keeps receipts bounded and supports historical receipts", async () => {
  const { execute } = fixture();
  const big = "word 漢 ".repeat(220);
  const reply = await execute({ ...create, goal: big, next: big, steps: [big] }, "long");
  expect(reply.isError).not.toBe(true);
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
  const old = { content: [{ type: "text" as const, text: "work-old: L8, revision 1" }], details: { rows: [{ id: "work-old", text: "L8, revision 1", info: { displayNumber: 8, revision: 1, ownerRevision: 1 } }] } };
  expect(shown({ op: "add", goal: "Older goal" }, old)).toContain("Older goal");
  expect(shown({ op: "record" }, old)).toContain("L8");
});
