import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("relays a box-born session to another box without starting it on the hub", async () => {
  const { f, id, work, before } = await boxBorn({ liveHub: true });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([OTHER]);
  expect(f.stops.filter(stop => stop.id === id)).toEqual([{ id, machine: BOX }]);
  expect(f.launches.filter(launch => launch.id === id)).toEqual([{ id, machine: OTHER }]);
  expect(f.launches.filter(launch => launch.id === id && launch.machine === HUB)).toEqual([]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
