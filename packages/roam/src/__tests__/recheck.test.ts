import { expect, it, onTestFinished } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { recheckWorktree } from "../recheck";

function fixture() {
  const replica = createReplica("worktree", "00000000-0000-4000-8000-000000000001");
  onTestFinished(replica.close);
  return replica.db;
}

it("leaves healthy stores untouched and refuses a nested recheck", () => {
  const db = fixture();
  const before = db.raw.serialize();
  expect(() => db.transaction(() => recheckWorktree(db))()).toThrow(/transaction/);
  recheckWorktree(db);
  expect(db.raw.serialize()).toEqual(before);
});

it.each([14, 16])("does not migrate a schema %i handle", version => {
  const db = fixture();
  db.raw.pragma(`user_version=${version}`);
  expect(() => recheckWorktree(db)).toThrow(/schema 15/);
  expect(db.pragma("user_version")).toBe(version);
});

it("persists capture shutdown and reports drift without repairing it", () => {
  const db = fixture();
  db.exec("UPDATE roam_meta SET capture_enabled=1; DROP TRIGGER roam_ledger_work_capture_ai");
  expect(() => recheckWorktree(db)).toThrow(/not safe/);
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({
    capture_enabled: 0, problem: expect.stringContaining("roam_ledger_work_capture_ai"),
  });
});
