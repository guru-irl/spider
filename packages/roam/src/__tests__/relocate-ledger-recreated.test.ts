import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupBeforeMigration } from "@spider/db-core";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished } from "vitest";
import { openJournal, pruneJournal } from "../journal";
import { assignInitialHome } from "../homes";
import { createLedgerGate, withLedgerOperation } from "../relocate/ledger-gate";
import { request, sessionId } from "./relocate-fakes";

const hub = "11111111-1111-4111-8111-111111111111";
it.each(["global", "worktree"] as const)("holds a recreated hub with a surviving %s upgrade backup", async scope => {
  const { root, db, close } = createReplica("global", hub);
  onTestFinished(close);
  const backups = join(root, "roam", "backups");
  mkdirSync(backups, { recursive: true });
  const stem = join(backups, `${scope}-${"a".repeat(64)}`);
  writeFileSync(`${stem}-v13.db`, "");
  const gate = createLedgerGate(db);
  await withLedgerOperation(async () => {
    expect(await gate(request, null, "enter")).toEqual({ ok: true, value: undefined });
    const legacy = legacyReplica(scope, hub);
    backupBeforeMigration(legacy.db, scope, root, 14);
    expect(() => assignInitialHome(db, sessionId, hub, hub)).toThrow();
    expect(await gate(request, null, "enter")).toMatchObject({ ok: false, refusal: { code: "home-unavailable" } });
    expect(db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
  });
});

it("still refuses a recreated global after repeated proof retention", async () => {
  const { root, db, close } = createReplica("global", hub);
  onTestFinished(close);
  const file = join(root, "roam", "journal.db"), journal = openJournal(file);
  const ids = ["00000000-0000-4000-8000-000000000101", "00000000-0000-4000-8000-000000000102"];
  for (const id of ids) {
    journal.begin({ id, machineId: hub, expectedEpoch: null, kind: "ledger-proof", args: {} });
    journal.record(id, "done", {});
  }
  await pruneJournal(file, Date.now() + 1_000, "hub", new Set(), () => false);
  await pruneJournal(file, Date.now() + 1_000, "hub", new Set(), () => false);
  expect(ids.filter(id => journal.lookupOperation(id)?.state === "done")).toHaveLength(1);
  expect(() => assignInitialHome(db, sessionId, hub, hub)).toThrow();
  expect(db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
});

it("holds a fresh global when the machine journal retains a Ledger proof exchange", async () => {
  const { root, db, close } = createReplica("global", hub);
  onTestFinished(close);
  const journal = openJournal(join(root, "roam", "journal.db"));
  const operation = { machineId: hub, expectedEpoch: null, args: {} };
  journal.begin({ ...operation, id: "ordinary", kind: "import" });
  const gate = createLedgerGate(db);
  expect(await gate(request, null, "enter")).toEqual({ ok: true, value: undefined });
  journal.begin({ ...operation, id: "proof", kind: "ledger-proof" });
  expect(await gate(request, null, "enter")).toMatchObject({ ok: false, refusal: { code: "home-unavailable" } });
  expect(() => assignInitialHome(db, sessionId, hub, hub)).toThrow();
  expect(db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
});
