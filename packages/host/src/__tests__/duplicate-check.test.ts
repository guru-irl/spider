import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { installLedgerSchema, openDb, paths, WORKTREE_SCHEMA } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { assertOwner, readWork } from "@spider/ledger";
import { expect, it, onTestFinished, vi } from "vitest";
import { executeLedger, type LedgerActionHost } from "../ledger/action";
import * as settings from "../memory-reviewer";

function fixture() {
  const root = mkdtempSync(scratchDbPath("duplicate-check"));
  const globalRoot = paths.globalRoot;
  paths.globalRoot = join(root, "global");
  const db = openDb(join(root, "fixture.db"));
  onTestFinished(() => { db.close(); paths.globalRoot = globalRoot; rmSync(root, { recursive: true, force: true }); });
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run("example");
  db.exec("INSERT INTO sessions(id, started_at, origin_machine) VALUES ('parent',1,'local')");
  installLedgerSchema(db);
  const owner = { project: "example", sessionId: "parent" };
  const reader = { kind: "parent", owner, indexRevision: 1 } as const;
  const setting = vi.spyOn(settings, "memoryReviewerSettings").mockReturnValue({
    enabled: true, modelRef: "fixture/model", thinking: "off", timeoutMs: 45000,
  });
  onTestFinished(() => setting.mockRestore());
  const host: LedgerActionHost = {
    project: root, authorize: () => ({ db, reader, assertCanWrite: () => assertOwner(db, owner) }),
    registry: { find: () => ({ provider: "fixture", id: "model", reasoning: false }),
      streamSimple: () => ({ result: async () => { throw Error("private provider failure"); } }) },
  };
  const diagnostics = () => {
    const file = join(paths.globalRoot, "logs", "ledger", "host.log");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  };
  return { db, owner, host, setting, diagnostics, execute: (input: unknown, id: string, signal?: AbortSignal) => executeLedger(host, input, id, signal) };
}

it("reports a skipped check on its add, not on later writes or their old replays", async () => {
  const { db, owner, execute } = fixture();
  const added = await execute({ op: "add", goal: "Publish notes", doneWhen: "Link works", next: "Check" }, "add");
  expect(added.isError).toBeUndefined();
  const id = added.details.rows[0].id;
  const warning = readWork(db, owner, id).warning;
  expect(warning).toMatch(/Duplicate review skipped/);
  expect(added.content[0].text).toContain(warning);
  const duplicate = await execute({ op: "add", goal: "Publish notes", doneWhen: "Link works", next: "Check" }, "duplicate");
  expect(duplicate.content[0].text).toContain("Duplicate: existing work returned");
  expect(duplicate.content[0].text).not.toContain("Duplicate review skipped");
  const update = { op: "update", id, expectedRevision: 1, next: "Proofread", reason: "Ready" };
  const updated = await execute(update, "update");
  expect(updated.content[0].text).not.toContain("Duplicate review skipped");
  const recorded = await execute({ op: "record", id, expectedRevision: 2, checkpoint: "Checked" }, "record");
  expect(recorded.content[0].text).not.toContain("Duplicate review skipped");
  expect(readWork(db, owner, id).warning).toBe(warning);
  const field = await execute({ op: "field", id, field: "warning" }, "field");
  expect(field.details.rows[0].text).toBe(warning);
  // Old installations stored the old warning in the operation receipt too.
  db.prepare("UPDATE ledger_operations SET receipt_json=json_set(receipt_json,'$.warning',?) WHERE operation_id='update'").run(warning);
  expect((await execute(update, "update")).content[0].text).not.toContain("Duplicate review skipped");
  const replay = await execute({ op: "add", goal: "Publish notes", doneWhen: "Link works", next: "Check" }, "add");
  expect(replay.content).toEqual(added.content);
  expect(replay.details.rows[0]).toMatchObject({ id, text: added.details.rows[0].text,
    info: { revision: 1, ownerRevision: 1, currentRevision: 3, state: "ongoing", next: "Proofread" } });
  expect(readWork(db, owner, id).warning).toBe(warning);
});

it.each([
  ["project", "project unavailable", false],
  ["registry", "model registry unavailable", false],
  ["bad reference", "reviewer model setting is invalid", false],
  ["missing model", "reviewer model not found", false],
  ["settings exception", "reviewer settings could not be read", true],
  ["registry exception", "model registry could not be read", true],
  ["request exception", "reviewer request failed", true],
  ["invalid reply", "invalid reviewer verdict", true],
] as const)("saves a distinct cause for %s", async (kind, reason, logs) => {
  const { db, owner, host, setting, diagnostics, execute } = fixture();
  const secret = "private settings or provider detail";
  if (kind === "project") host.project = undefined;
  if (kind === "registry") host.registry = undefined;
  if (kind === "bad reference") setting.mockReturnValue({ enabled: true, modelRef: "invalid", thinking: "off", timeoutMs: 45000 });
  if (kind === "missing model") host.registry = { find: () => undefined, streamSimple: () => {} };
  if (kind === "settings exception") setting.mockImplementation(() => { throw Error(secret); });
  if (kind === "registry exception") host.registry = { find: () => { throw Error(secret); }, streamSimple: () => {} };
  if (kind === "request exception") host.registry = { find: () => ({ provider: "fixture", id: "model", reasoning: false }),
    streamSimple: () => ({ result: async () => { throw Error(secret); } }) };
  if (kind === "invalid reply") host.registry = { find: () => ({ provider: "fixture", id: "model", reasoning: false }),
    streamSimple: () => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text: secret }] }) }) };
  const result = await execute({ op: "add", goal: "Distinct work", doneWhen: "Verified", next: "Check" }, "add");
  expect(result.isError).toBeUndefined();
  expect(result.content[0].text).toContain(`Duplicate review skipped: ${reason}`);
  expect(result.content[0].text).not.toContain(secret);
  expect(readWork(db, owner, result.details.rows[0].id).goal).toBe("Distinct work");
  const records = diagnostics();
  expect(records).toHaveLength(logs ? 1 : 0);
  if (logs) {
    expect(records[0]).toEqual({ time: expect.any(String), ref: expect.any(String), area: "ledger", type: "Error",
      frames: expect.arrayContaining([expect.stringMatching(/^[\w.-]+\.ts:\d+:\d+$/)]) });
  }
  expect(JSON.stringify(records)).not.toContain(secret);
});

it("logs an accounting exception but still runs the duplicate check", async () => {
  const { host, diagnostics, execute } = fixture();
  const call = vi.fn(() => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text: '{"verdict":"add","reason":"Distinct"}' }] }) }));
  host.registry = { find: () => ({ provider: "fixture", id: "model", reasoning: false }), streamSimple: call };
  host.usage = () => { throw Error("private accounting detail"); };
  const result = await execute({ op: "add", goal: "Accounted work", doneWhen: "Verified", next: "Check" }, "add");
  expect(result.isError).toBeUndefined();
  expect(result.content[0].text).not.toContain("Duplicate review skipped");
  expect(call).toHaveBeenCalledOnce();
  expect(diagnostics()).toHaveLength(1);
  expect(JSON.stringify(diagnostics())).not.toContain("private accounting detail");
});

it("does not log or save an add cancelled during a model call", async () => {
  const { db, host, diagnostics, execute } = fixture();
  let begin!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  host.registry = { find: () => ({ provider: "fixture", id: "model", reasoning: false }),
    streamSimple: (_model: unknown, _context: unknown, options: { signal: AbortSignal }) => ({ result: () => {
      begin();
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(Error("cancelled private")), { once: true }));
    } }) };
  const controller = new AbortController();
  const pending = execute({ op: "add", goal: "Cancelled", doneWhen: "Verified", next: "Check" }, "add", controller.signal);
  await started;
  controller.abort();
  expect((await pending).isError).toBe(true);
  expect(db.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(0);
  expect(diagnostics()).toEqual([]);
});
