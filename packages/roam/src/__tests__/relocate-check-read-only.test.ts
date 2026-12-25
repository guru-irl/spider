import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import { applicationTree, snapshotDatabase } from "./relocate-check-snapshot";

it("reports a partial check without changing the home, stores, or destination folder", async () => {
  const f = await contextRelocateFixture();
  const home = await f.runtime.homes.initialize(id, mac);
  const rows = () => ({ homes: f.hub.db.prepare("SELECT * FROM session_homes ORDER BY session_id").all(),
    links: f.box.db.prepare("SELECT * FROM roam_store_links ORDER BY store_key").all() });
  const folders = () => {
    const path = join(f.box.root, "roam", "move-folders");
    return existsSync(path) ? readdirSync(path).sort() : [];
  };
  const before = rows(), folderBefore = folders();
  const databases = () => [f.hub.db, f.box.db, f.project, f.repo].map(snapshotDatabase);
  const trees = () => [applicationTree(f.hub.root), applicationTree(f.box.root)];
  const beforeDatabases = databases(), beforeTrees = trees();
  const result = await f.runtime.services.relocateCheck!({ sessionId: id, destinationMachine: destination });
  expect(result).toMatchObject({ ok: true, value: { sessionId: id, sourceMachine: mac, destinationMachine: destination, folder: null,
    policy: { freeBytes: expect.stringMatching(/^\d+$/), floorBytes: expect.any(Number) },
    notChecked: expect.arrayContaining([expect.stringContaining("folder"), expect.stringContaining("Ledger proofs, store joins")]) } });
  expect(await f.runtime.homes.read(id)).toEqual(home);
  expect(rows()).toEqual(before);
  expect(folders()).toEqual(folderBefore);
  expect(databases()).toEqual(beforeDatabases);
  expect(trees()).toEqual(beforeTrees);
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.map(call => call.input.kind)).toEqual(["check-hello", "check-policy"]);
  expect(f.stops).toEqual([]);
  expect(f.launches).toEqual([]);
});

it("refuses an older destination before any preparation", async () => {
  const f = await contextRelocateFixture();
  const home = await f.runtime.homes.initialize(id, mac);
  f.oldBox();
  const result = await f.runtime.services.relocateCheck!({ sessionId: id, destinationMachine: destination });
  expect(result).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required" } });
  expect(await f.runtime.homes.read(id)).toEqual(home);
  expect(f.calls.map(call => call.input.kind)).toEqual(["check-hello"]);
  expect(f.arrivalExists()).toBe(false);
  expect(f.stops).toEqual([]);
  expect(f.launches).toEqual([]);
});

it("refuses an older source before any preparation", async () => {
  const f = await contextRelocateFixture();
  await f.runtime.homes.initialize(id, mac);
  f.hub.db.prepare("UPDATE session_homes SET machine_id=? WHERE session_id=?").run(destination, id);
  const home = await f.runtime.homes.read(id);
  f.oldBox();
  const result = await f.runtime.services.relocateCheck!({ sessionId: id, destinationMachine: mac });
  expect(result).toMatchObject({ ok: false, refusal: { code: "source-upgrade-required" } });
  expect(await f.runtime.homes.read(id)).toEqual(home);
  expect(f.calls.map(call => call.input.kind)).toEqual(["check-hello"]);
  expect(f.stops).toEqual([]);
  expect(f.launches).toEqual([]);
});
