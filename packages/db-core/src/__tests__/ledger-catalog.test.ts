import { expect, it, onTestFinished } from "vitest";
import { openDbReadOnly, type Db } from "../db";
import { catalogReplica, recordLocation } from "../roam/catalog";
import { readLocal, writeLocal } from "../roam/local-state";
import { createReplica } from "../testutil";

const machineId = "00000000-0000-4000-8000-000000000001";
const key = "worktree:fixture:one";
const other = "worktree:fixture:two";

function fixture() {
  const catalog = createReplica("global", machineId);
  onTestFinished(() => catalog.close());
  const store = createReplica("worktree", machineId);
  onTestFinished(() => store.close());
  const global = catalog.db, db = store.db;
  db.prepare("UPDATE roam_meta SET store_key=?").run(key);
  recordLocation(global, { sessionId: "old", stores: [key], home: null });
  writeLocal(global, "catalog-diagnostic", "old", { reason: "previous" });
  db.exec("INSERT INTO sessions(id,started_at) VALUES('new',1)");
  return { global, db };
}

function locations(db: Db) {
  return db.prepare("SELECT session_id, stores_json FROM roam_locations ORDER BY session_id").raw().all();
}

it("merges each actual source once, refreshes homes and removes only the selected location", () => {
  const { global, db } = fixture();
  recordLocation(global, { sessionId: "owner", stores: [other], file: "session.jsonl", cwd: "/fixture", home: null });
  recordLocation(global, { sessionId: "gone", stores: [key, other], home: null });
  global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES('owner',?,2,3)").run(machineId);
  db.exec(`INSERT INTO runs(id,session_id,agent,status) VALUES ('a','run','worker','done'),('b','new','worker','done');
    INSERT INTO run_events(session_id,ts,type) VALUES ('event',1,'done'),('new',2,'done')`);
  db.exec("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES('worktree:fixture:one','owner',1,2),('worktree:fixture:one','new',1,2)");
  const before = db.raw.serialize();
  const reader = openDbReadOnly(db.raw.name)!;
  try {
    catalogReplica(global, key, reader);
    catalogReplica(global, key, reader);
    expect(locations(global)).toEqual([
      ["event", JSON.stringify([key])], ["gone", JSON.stringify([other])], ["new", JSON.stringify([key])],
      ["old", "[]"], ["owner", JSON.stringify([other, key])], ["run", JSON.stringify([key])],
    ]);
    expect(global.prepare("SELECT file,cwd,home_json FROM roam_locations WHERE session_id='owner'").get()).toEqual({
      file: "session.jsonl", cwd: "/fixture",
      home_json: JSON.stringify({ sessionId: "owner", machineId, epoch: 2, moveId: null, updatedAt: 3 }),
    });
    expect(readLocal(global, "catalog-diagnostic", "old")).toBeUndefined();
    expect(db.raw.serialize().equals(before)).toBe(true);
    db.exec("DELETE FROM ledger_owners");
    catalogReplica(global, key, reader);
    expect(locations(global)).toContainEqual(["owner", JSON.stringify([other])]);
    expect(locations(global)).toContainEqual(["new", JSON.stringify([key])]);
  } finally { reader.close(); }
});

it("keeps malformed locations and their diagnostics until repaired", () => {
  const { global, db } = fixture();
  global.exec(`INSERT INTO roam_locations(session_id,stores_json) VALUES('new','broken'),('absent','["global","global"]')`);
  catalogReplica(global, key, db);
  expect(locations(global)).toEqual([["absent", '["global","global"]'], ["new", "broken"], ["old", "[]"]]);
  for (const id of ["new", "absent"]) expect(readLocal(global, "catalog-diagnostic", id)).toEqual({ reason: "location-stores-invalid" });
  global.exec("UPDATE roam_locations SET stores_json='[]' WHERE session_id='new'");
  catalogReplica(global, key, db);
  expect(locations(global)).toContainEqual(["new", JSON.stringify([key])]);
  expect(readLocal(global, "catalog-diagnostic", "new")).toBeUndefined();
  expect(readLocal(global, "catalog-diagnostic", "absent")).toEqual({ reason: "location-stores-invalid" });
});

it("rolls back removals and diagnostic changes if publication fails", () => {
  const { global, db } = fixture();
  global.exec(`CREATE TRIGGER refuse_new BEFORE INSERT ON roam_locations WHEN NEW.session_id='new'
    BEGIN SELECT RAISE(ABORT,'catalog unavailable'); END`);
  const before = global.raw.serialize();
  expect(() => catalogReplica(global, key, db)).toThrow(/catalog unavailable/);
  expect(global.raw.serialize().equals(before)).toBe(true);
});

it("ignores other tiers", () => {
  const { global, db } = fixture();
  const before = global.raw.serialize();
  catalogReplica(global, "global", db);
  catalogReplica(global, "repo:fixture", db);
  expect(global.raw.serialize().equals(before)).toBe(true);
});
