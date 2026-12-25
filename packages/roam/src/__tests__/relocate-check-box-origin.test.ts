import { expect, it } from "vitest";
import { join } from "node:path";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { applicationTree, snapshotDatabase } from "./relocate-check-snapshot";

it("checks a box-born agent without assigning its first home or stopping it", async () => {
  const { f, id, work } = await boxBorn({ liveHub: true });
  const before = f.hub.options.globalDb.prepare("SELECT * FROM session_homes ORDER BY session_id").all();
  const databases = () => [f.hub.options.globalDb, f.runtimes.get(BOX)!.options.globalDb,
    f.runtimes.get(OTHER)!.options.globalDb, work].map(snapshotDatabase);
  const beforeDatabases = databases(), beforeFiles = applicationTree(f.f.root);
  const stops = [...f.stops], launches = [...f.launches];
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const checked = await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: HUB });
  expect(checked, JSON.stringify(checked)).toMatchObject({ ok: true, value: { sourceMachine: BOX, destinationMachine: HUB,
    folder: join(f.f.root, HUB, "workspaces", "project"), sourceState: "running" } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.hub.options.globalDb.prepare("SELECT * FROM session_homes ORDER BY session_id").all()).toEqual(before);
  expect(f.stops).toEqual(stops); expect(f.launches).toEqual(launches);
  const other = await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: OTHER });
  expect(other).toMatchObject({ ok: false, refusal: { code: "home-conflict", nextStep: expect.stringMatching(/mac/i) } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(databases()).toEqual(beforeDatabases);
  expect(applicationTree(f.f.root)).toEqual(beforeFiles);
}, 90_000);
