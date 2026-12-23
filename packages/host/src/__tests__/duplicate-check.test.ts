import { mkdtempSync, rmSync } from "node:fs";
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
  return { db, owner, host, setting, execute: (input: unknown, id: string, signal?: AbortSignal) => executeLedger(host, input, id, signal) };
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
  expect(await execute({ op: "add", goal: "Publish notes", doneWhen: "Link works", next: "Check" }, "add")).toEqual(added);
});
