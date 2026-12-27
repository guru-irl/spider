import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db, installLedgerReviewSchema } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseLedger, type Reader, readWork } from "@spider/ledger";
import { SPIDER_PARAMETERS } from "../extension";
import { executeLedger, type LedgerActionHost } from "../ledger/action";
import * as settings from "../memory-reviewer";

const tool = { name: "spider", description: "", parameters: SPIDER_PARAMETERS };
function validate(args: ToolCall["arguments"]) {
  return validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args });
}

const add = { op: "add", goal: "Publish a guide", doneWhen: "Link works", next: "Edit draft", steps: ["Check link"] };
const reference = { kind: "check", label: "Link check", destination: "https://example.org/guide", state: "passed" };
const edit = { id: "L1", expectedRevision: 1, operationId: "edit" };

function fixture() {
  const root = mkdtempSync(scratchDbPath("ledger-contract"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run("example");
  db.exec("INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES ('parent',NULL,1,'local')");
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  const owner = { project: "example", sessionId: "parent" } as const;
  const reviewer = vi.spyOn(settings, "memoryReviewerSettings");
  onTestFinished(() => { reviewer.mockRestore(); });
  reviewer.mockReturnValue({ enabled: true, modelRef: "fixture/reviewer", thinking: "off", timeoutMs: 45000 });
  const calls: AbortSignal[] = [];
  const scope = {
    reader: { kind: "parent", owner, indexRevision: 1 } as Reader,
    writable: true,
    current: true,
    duringReview() {},
  };
  const host: LedgerActionHost = {
    project: root,
    authorize() {
      const assertCanWrite = () => { if (!scope.current) throw new Error("private host diagnostic"); };
      return { db, reader: scope.reader, assertCanWrite: scope.writable ? assertCanWrite : undefined };
    },
    registry: {
      find: () => ({ id: "reviewer", provider: "fixture", reasoning: false }),
      streamSimple(_model: unknown, _context: unknown, options: { signal: AbortSignal }) {
        calls.push(options.signal);
        return { async result() {
          scope.duringReview();
          return { stopReason: "stop", content: [{ type: "text", text: '{"verdict":"add","reason":"New work"}' }] };
        } };
      },
    },
  };
  const execute = (args: unknown, callId: string, signal?: AbortSignal) => executeLedger(host, args, callId, signal);
  return { db, owner, execute, calls, scope, host, reviewer };
}

it("replays a duplicate notice and the original survivor after the work changes", async () => {
  const { db, owner, execute, calls } = fixture();
  const first = await execute(validate({ action: "ledger", ...add }), "first");
  const id = first.details.rows[0].id;
  const args = validate({ action: "ledger", ...add, operationId: "duplicate", next: "Discard draft" });
  const duplicate = await execute(args, "second");
  expect(duplicate.details.rows[0].id).toBe(id);
  expect(duplicate.content[0].text).toContain("Proposed changes were not applied");
  expect(readWork(db, owner, id).next).toBe(add.next);
  const changed = await execute(validate({ action: "ledger", ...edit, id, op: "update", reason: "Reviewed", next: "Publish" }), "edit");
  expect(changed.details.rows[0].info?.revision).toBe(2);
  const before = db.prepare("SELECT total_changes()").pluck().get();
  const replay = await execute(args, "retry");
  expect(calls).toHaveLength(1);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
  expect(readWork(db, owner, id).next).toBe("Publish");
  expect(replay.details.rows[0].id).toBe(id);
  expect(replay.content).toEqual(duplicate.content);
  expect(replay.details.rows[0].info).toMatchObject({ revision: 1, next: "Publish" });
});

it("passes a string next through Pi and commits it once with the host call ID", async () => {
  const { db, owner, execute } = fixture();
  const args = validate({ action: "ledger", ...add });
  const receipt = await execute(args, "call");
  expect(receipt.details.rows[0]).toMatchObject({ info: { displayNumber: 1, revision: 1 } });
  expect(readWork(db, owner, receipt.details.rows[0].id).next).toBe("Edit draft");
  expect(await execute(args, "call")).toEqual(receipt);
  const before = db.prepare("SELECT total_changes()").pluck().get();
  const invalid: ToolCall["arguments"][] = [{ op: "view" }, { op: "list", sessionId: "other" }];
  for (const input of invalid) {
    expect(await execute(validate({ action: "ledger", ...input }), "bad")).toMatchObject({ isError: true, details: { rows: [] } });
  }
  expect(db.prepare("SELECT total_changes()").pluck().get()).toEqual(before);
});

it("keeps authorized reads independent of reviewer settings and stops when the grant disappears", async () => {
  const { execute, host, reviewer } = fixture();
  const args = validate({ action: "ledger", ...add });
  const first = await execute(args, "create");
  reviewer.mockImplementation(() => { throw new Error("Settings unavailable"); });
  const list = validate({ action: "ledger", op: "list" });
  expect((await execute(list, "read")).details.rows[0]?.id).toBe(first.details.rows[0].id);
  expect(await execute(args, "create")).toEqual(first);
  const second = await execute(validate({ action: "ledger", ...add, goal: "Verify release" }), "another");
  expect(second.isError).toBeUndefined();
  host.authorize = () => undefined;
  expect(await execute(list, "denied")).toMatchObject({ isError: true, details: { rows: [] } });
});

it("checks the current grant for reads, transitions and replay without trusting the requested session", async () => {
  const { db, execute, scope, calls } = fixture();
  const create = validate({ action: "ledger", ...add });
  const list = validate({ action: "ledger", op: "list", sessionId: "parent" });
  const change = validate({ action: "ledger", ...edit, op: "record", checkpoint: "Checked" });
  expect((await execute(create, "call")).isError).toBeUndefined();
  const before = db.prepare("SELECT total_changes()").pluck().get();
  scope.current = false;
  for (const input of [create, change]) expect((await execute(input, "call")).isError).toBe(true);
  scope.current = true;
  for (const kind of ["worker", "reporter"] as const) {
    scope.reader = { kind };
    for (const input of [create, change, list]) expect((await execute(input, "worker")).isError).toBe(true);
  }
  scope.reader = { kind: "human", readerId: "reader", project: "example", sessionId: "parent", indexRevision: 1 };
  expect((await execute(list, "read")).details.rows).toHaveLength(1);
  expect((await execute(change, "write")).isError).toBe(true);
  scope.reader = { kind: "parent", owner: { project: "example", sessionId: "parent" }, indexRevision: 1 };
  scope.writable = false;
  expect((await execute(list, "read")).details.rows).toHaveLength(1);
  expect((await execute(change, "write")).isError).toBe(true);
  expect(calls).toHaveLength(1);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
});

it("returns a committed transition even if a later grant check would fail", async () => {
  const { db, execute, host, scope } = fixture();
  await execute(validate({ action: "ledger", ...add }), "create");
  let checks = 0;
  host.authorize = () => ({ db, reader: scope.reader, assertCanWrite() {
    if (++checks > 2) throw new Error("Ledger authority changed.");
  } });
  const reply = await execute(validate({ action: "ledger", ...edit, op: "record", checkpoint: "Checked" }), "record");
  expect(reply.isError).not.toBe(true);
  expect(reply.details.rows[0].info?.revision).toBe(2);
  expect(db.prepare("SELECT revision FROM ledger_work WHERE display_number=1").pluck().get()).toBe(2);
});

it("rejects invalid call IDs, cancellation and lost ownership during review without committing", async () => {
  const { db, execute, scope, calls } = fixture();
  const args = validate({ action: "ledger", ...add });
  const before = db.prepare("SELECT total_changes()").pluck().get();
  expect((await execute(args, " ")).isError).toBe(true);
  expect((await execute(args, "early", AbortSignal.abort())).isError).toBe(true);
  expect(calls).toHaveLength(0);
  const controller = new AbortController();
  scope.duringReview = () => controller.abort();
  expect((await execute(args, "cancel", controller.signal)).isError).toBe(true);
  expect(calls[0].aborted).toBe(true);
  scope.duringReview = () => { scope.current = false; };
  expect((await execute(args, "stale")).isError).toBe(true);
  expect(calls).toHaveLength(2);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
});

it("returns one bounded field page and redacts host failures within the same byte cap", async () => {
  const { execute, host } = fixture();
  const next = "\u0001界".repeat(950);
  const receipt = await execute(validate({ action: "ledger", ...add, next }), "long");
  const field = validate({ action: "ledger", op: "field", id: "L1", field: "next" });
  const page = await execute(field, "page");
  expect(page.details.cursor).toBeTruthy();
  expect(page.details.rows[0].text).toContain("界");
  const continued = await execute(validate({ ...field, cursor: page.details.cursor }), "continued");
  expect(continued.details.rows[0].text).toContain("界");
  host.authorize = () => { throw new Error(`private ${next}`); };
  const denied = await execute(field, "failed");
  expect(denied).toMatchObject({ isError: true, details: { rows: [] } });
  expect(JSON.stringify(denied)).not.toContain("private");
  for (const reply of [receipt, page, continued, denied]) expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
});

it("reads the full warning advertised by the Ledger card", async () => {
  const { db, execute } = fixture();
  await execute(validate({ action: "ledger", ...add }), "create-warning");
  const warning = "Refinement not applied to work. " + "The facts remain available. ".repeat(12);
  db.prepare("UPDATE ledger_work SET warning=? WHERE display_number=1").run(warning);
  const field = validate({ action: "ledger", op: "field", id: "L1", field: "warning" });
  const result = await execute(field, "read-warning");
  expect(result.details.rows[0].text).toBe(warning);
});

it("advertises and passes read filters and transitions to Ledger", () => {
  const page = { cursor: "page", limit: 5 };
  const inputs: ToolCall["arguments"][] = [
    { op: "list", ...page, sessionId: "parent", state: "active", since: "2026-01-01T00:00:00Z", until: "2026-02-01T00:00:00Z" },
    { op: "view", id: "L1" }, { op: "history", id: "L1", ...page }, { op: "steps", id: "L1" },
    { op: "evidence", id: "L1", eventId: "e" }, { op: "field", id: "L1", referenceId: "r", field: "destination" },
    { op: "field", id: "L1", stepId: "s", field: "requiredResult" },
    { ...add, references: [reference], dependency: { owner: "editor", outcome: "approval", reference } },
    { ...edit, op: "update", reason: "scope", addSteps: ["Proofread"], dispositions: [{ stepId: "s", disposition: "removed", reason: "duplicate" }] },
    { ...edit, op: "record", checkpoint: "Reviewed", milestone: true },
    { ...edit, op: "block", waitingFor: "editor", reason: "review", next: "Publish" },
    { ...edit, op: "pause", resumeWhen: "Monday", reason: "holiday" },
    { ...edit, op: "resume", reason: "ready", next: "Publish" },
    { ...edit, op: "deliver", outcome: "Published", verification: reference, dispositions: [{ stepId: "s", disposition: "completed", result: "OK" }] },
    { ...edit, op: "reopen", reason: "broken link", next: "Fix" },
    { ...edit, op: "abandon", reason: "replaced", replacement: reference },
  ];
  for (const input of inputs) {
    for (const key of Object.keys(input)) expect(SPIDER_PARAMETERS.properties).toHaveProperty(key);
    const args = validate({ action: "ledger", ...input });
    expect(args).toEqual({ action: "ledger", ...input });
    expect(parseLedger(args, "call").op).toBe(input.op);
  }
});

it("rejects retired calls, authority selectors and crossed status and Ledger shapes", () => {
  const invalid: ToolCall["arguments"][] = [
    { action: "todo", op: "list" }, { action: "search", kinds: ["todo"] },
    { action: "ledger", op: "toggle" }, { action: "ledger", op: "clear" },
    { action: "ledger", ...add, next: ["Edit"] }, { action: "status", op: "set", next: "Edit" },
    { action: "ledger", op: "review-resolve" }, { action: "status", op: "pr", add },
    { action: "ledger", op: "list", owner: "other" }, { action: "ledger", op: "review-list" },
    { action: "ledger", op: "list", limit: -1 }, { action: "ledger", op: "list", state: "open" },
  ];
  for (const args of invalid) expect(() => validate(args), JSON.stringify(args)).toThrow(/Validation failed/);
});

it("binds only a work ID, step and revision on each run item", () => {
  const ledger = { id: "work", stepId: "step", expectedRevision: 1 };
  const worker = { agent: "worker", task: "Check link", profile: "regular" };
  for (const mode of ["single", "tasks", "chain", "pipeline"]) {
    const call = (binding: ToolCall["arguments"]) => {
      const item = { ...worker, ledger: binding };
      return { action: "run", ...(mode === "single" ? item : { [mode]: [item] }) };
    };
    expect(validate(call(ledger))).toEqual(call(ledger));
    expect(() => validate(call({ ...ledger, runId: "chosen" }))).toThrow(/Validation failed/);
    expect(() => validate(call({ id: "work", stepId: "step" }))).toThrow(/Validation failed/);
  }
});

it("keeps scoped search continuations and unrelated calls intact", () => {
  const calls: ToolCall["arguments"][] = [
    { action: "search", query: "guide", kinds: ["ledger", "status", "run"], session: "parent", cursor: "page", limit: 5 },
    { action: "search", kinds: ["conversation"], around: "hit", limit: 41 },
    { action: "status", op: "set", ownerRevision: 1, parts: [
      { kind: "overview", text: "Draft", unresolvedReviewCount: 0 },
      { kind: "section", id: "work-id", sourceRevision: 1, text: "Writing", referenceIds: [] },
    ] },
    { action: "status", op: "pr", add: ["12"], remove: ["10"] }, { action: "status", op: "history" }, { action: "status", op: "refresh" },
    { action: "run", agent: "reviewer", task: "Check links" }, { action: "notify" },
    { action: "ask", op: "update", id: "D1", recommended: null }, { action: "control", command: "config", op: "unset", key: "key" },
  ];
  for (const args of calls) expect(validate(args)).toEqual(args);
  expect(() => validate({ action: "status", op: "set", headline: "Draft", done: [], now: ["Writing"], next: ["Edit"], risks: [] }))
    .toThrow(/Validation failed/);
});
