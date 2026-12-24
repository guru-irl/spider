import { expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "@spider/db-core";
import { openJournal } from "../journal";
import { readCutoverJournal } from "../relocate/journal";

it("inspects the same ordered moves without walking the entire operation index", () => {
  const root = mkdtempSync(join(tmpdir(), "cutover-query-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "journal.db"), machine = "00000000-0000-4000-8000-000000000001";
  openJournal(file);
  const journal = openDb(file), global = openDb(join(root, "global.db"));
  onTestFinished(() => { vi.restoreAllMocks(); journal.close(); global.close(); });
  global.exec("CREATE TABLE session_homes(session_id TEXT, move_id TEXT, state TEXT)");
  const insert = journal.prepare("INSERT INTO roam_operations(operation_id,machine_id,expected_epoch,kind,digest,result_json) VALUES (?,?,?,?,?,?)");
  const action = journal.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,?,?)");
  journal.raw.transaction(() => {
    for (let i = 0; i < 1000; i++) insert.run(`proof-${String(i).padStart(4, "0")}`, machine, null, "ledger-proof", "d", null);
    for (const [id, kind, session] of [["z-move", "move", "z-session"], ["a-move", "relocate-v0", "a-session"], ["m-move", "move", "m-session"]]) {
      insert.run(id, machine, 3, kind, "d", null);
      action.run(id, "move-action", JSON.stringify({ sessionId: session }));
    }
    insert.run("done-move", machine, null, "move", "d", "{}");
  })();
  let plan: string[] = [], selected: unknown[] = [];
  const prepare = journal.prepare.bind(journal);
  vi.spyOn(journal, "prepare").mockImplementation(sql => {
    if (sql.startsWith("SELECT operation_id,kind,machine_id,expected_epoch,result_json FROM roam_operations")) {
      plan = (journal.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail);
      selected = journal.raw.prepare(sql).all();
    }
    return prepare(sql);
  });
  const result = readCutoverJournal(global, journal, machine);
  expect(selected).toEqual([
    { operation_id: "a-move", kind: "relocate-v0", machine_id: machine, expected_epoch: 3, result_json: null },
    { operation_id: "done-move", kind: "move", machine_id: machine, expected_epoch: null, result_json: "{}" },
    { operation_id: "m-move", kind: "move", machine_id: machine, expected_epoch: 3, result_json: null },
    { operation_id: "z-move", kind: "move", machine_id: machine, expected_epoch: 3, result_json: null },
  ]);
  expect([...result.blocked]).toEqual([["a-session", "move-unsettled"], ["m-session", "move-unsettled"], ["z-session", "move-unsettled"]]);
  expect(result.globalBlockers).toEqual([]);
  expect(plan.some(detail => /SCAN roam_operations USING INDEX/i.test(detail)), plan.join("; ")).toBe(false);
});
